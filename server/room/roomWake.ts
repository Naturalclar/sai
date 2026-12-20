// チャットルームの新着で、設定した外部エージェントの Webhook を叩いて起こす。
//
// **ここが SAI から外へルームの合図を送る場所**。「SAI は外に出さない」の例外で、次で縛る:
// - URL と鍵が揃ったエージェントだけ送る。環境から組むのは `main.ts` の `roomWakeFromEnv()` だけで、`createApp` の既定は送らない
// - 送るのは合図（`room.wake`）だけで、投稿の本文は載せない。題名はスレッドの見出しまで
// - 送り先は設定した URL だけ。**リダイレクトは追わない**。HTTPS 以外は受けない
// - URL・鍵・Authorization はログに出さない。送れなくてもルームの投稿は成功のまま
// - 自分の投稿では起こさない。デバウンス・スレッドごとの待ち・1 時間の上限で連投を抑える
import { randomUUID } from 'node:crypto'
import { ROOM_AGENTS } from '../../shared/room.ts'
import type { RoomAgent, RoomMessage, RoomState } from '../../shared/room.ts'
import { roomWakeAllowed } from '../../shared/roomWake.ts'
import type { RoomWakePayload, RoomWakeReason } from '../../shared/roomWake.ts'

export const ROOM_WAKE_DEBOUNCE_MS = 60_000
export const ROOM_WAKE_COOLDOWN_MS = 5 * 60_000
export const ROOM_WAKE_MAX_PER_HOUR = 10
export const ROOM_WAKE_TIMEOUT_MS = 15_000
const HOUR_MS = 3600_000

export interface RoomWakeTarget {
  roomAs: RoomAgent
  url: string
  key: string
}

export interface RoomWakeClock {
  now: () => number
  schedule: (fn: () => void, ms: number) => { cancel: () => void }
}

export interface RoomWakeOptions {
  fetch?: typeof fetch
  clock?: RoomWakeClock
  debounceMs?: number
  cooldownMs?: number
  maxPerHour?: number
  timeoutMs?: number
  log?: (line: string) => void
}

interface Pending {
  thread: string
  title: string
  cursor: number
  reason: RoomWakeReason
  last_author: RoomMessage['author']
  at: string
}

const realClock: RoomWakeClock = {
  now: Date.now,
  schedule: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref()
    return { cancel: () => clearTimeout(t) }
  },
}

/** HTTPS の URL だけ。ユーザー情報付きは受けない（ログにも値を出さない） */
export function roomWakeUrl(raw: string): string | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password) return null
    return u.toString()
  } catch {
    return null
  }
}

function pair(urlRaw: string | undefined, keyRaw: string | undefined, roomAs: RoomAgent): RoomWakeTarget | null {
  const urlText = urlRaw?.trim() ?? ''
  const key = keyRaw?.trim() ?? ''
  if (!urlText && !key) return null
  const url = urlText ? roomWakeUrl(urlText) : null
  if (!url || !key) return null
  return { roomAs, url, key }
}

/**
 * 環境変数から送る先を読む。1 つも揃っていなければ空。
 * 変数名は `docs.test.ts` が拾えるよう、ここに並べて書く
 */
export function roomWakeTargetsFromEnv(env: NodeJS.ProcessEnv = process.env): RoomWakeTarget[] {
  const rows: { roomAs: RoomAgent; url: string | undefined; key: string | undefined }[] = [
    { roomAs: 'muse', url: env.SAI_ROOM_WAKE_MUSE_URL, key: env.SAI_ROOM_WAKE_MUSE_KEY },
    { roomAs: 'grokbot', url: env.SAI_ROOM_WAKE_GROKBOT_URL, key: env.SAI_ROOM_WAKE_GROKBOT_KEY },
    { roomAs: 'dots', url: env.SAI_ROOM_WAKE_DOTS_URL, key: env.SAI_ROOM_WAKE_DOTS_KEY },
    { roomAs: 'duet', url: env.SAI_ROOM_WAKE_DUET_URL, key: env.SAI_ROOM_WAKE_DUET_KEY },
  ]
  const known = new Set<string>(ROOM_AGENTS)
  return rows.flatMap((row) => {
    if (!known.has(row.roomAs)) return []
    const target = pair(row.url, row.key, row.roomAs)
    return target ? [target] : []
  })
}

export class RoomWake {
  private readonly targets: Map<RoomAgent, RoomWakeTarget>
  private readonly doFetch: typeof fetch
  private readonly clock: RoomWakeClock
  private readonly debounceMs: number
  private readonly cooldownMs: number
  private readonly maxPerHour: number
  private readonly timeoutMs: number
  private readonly log: (line: string) => void
  private readonly pending = new Map<RoomAgent, Pending>()
  private readonly timers = new Map<RoomAgent, { cancel: () => void }>()
  private readonly lastWake = new Map<RoomAgent, number>()
  private readonly lastThread = new Map<string, number>()
  private readonly hour = new Map<RoomAgent, number[]>()
  private readonly inflight = new Set<RoomAgent>()
  private stopped = false

  constructor(targets: readonly RoomWakeTarget[], opts: RoomWakeOptions = {}) {
    this.targets = new Map(targets.map((t) => [t.roomAs, t]))
    this.doFetch = opts.fetch ?? fetch
    this.clock = opts.clock ?? realClock
    this.debounceMs = opts.debounceMs ?? ROOM_WAKE_DEBOUNCE_MS
    this.cooldownMs = opts.cooldownMs ?? ROOM_WAKE_COOLDOWN_MS
    this.maxPerHour = opts.maxPerHour ?? ROOM_WAKE_MAX_PER_HOUR
    this.timeoutMs = opts.timeoutMs ?? ROOM_WAKE_TIMEOUT_MS
    this.log = opts.log ?? (() => {})
  }

  /** 送る先があるか */
  get ready(): boolean {
    return this.targets.size > 0
  }

  /** 投稿が書けたあとに呼ぶ。失敗しても投げない */
  note(message: RoomMessage, state: RoomState): void {
    if (this.stopped) return
    try {
      for (const roomAs of this.targets.keys()) {
        const reason = roomWakeAllowed(state, message, roomAs)
        if (!reason) continue
        const thread = state.threads.find((t) => t.id === message.thread)
        this.pending.set(roomAs, {
          thread: message.thread,
          title: thread?.title ?? '',
          cursor: message.seq,
          reason,
          last_author: message.author,
          at: message.at,
        })
        this.arm(roomAs)
      }
    } catch {
      this.log('ルームの起こしの判定に失敗')
    }
  }

  stop(): void {
    this.stopped = true
    for (const timer of this.timers.values()) timer.cancel()
    this.timers.clear()
    this.pending.clear()
  }

  /** テスト用。待ちと送信が空になるまで見る */
  busy(): boolean {
    return this.timers.size > 0 || this.inflight.size > 0
  }

  /** テスト用。飛んでいる送信が終わるまで待つ（偽の時計では、待ちのタイマーは呼び出し側が進める） */
  async settle(): Promise<void> {
    await new Promise((r) => setImmediate(r))
    for (let i = 0; i < 50 && this.inflight.size > 0; i++) await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
  }

  private arm(roomAs: RoomAgent): void {
    this.timers.get(roomAs)?.cancel()
    const pending = this.pending.get(roomAs)
    if (!pending || this.stopped) return
    const delay = this.delayFor(roomAs, pending.thread)
    this.timers.set(
      roomAs,
      this.clock.schedule(() => {
        this.timers.delete(roomAs)
        void this.flush(roomAs)
      }, delay),
    )
  }

  private delayFor(roomAs: RoomAgent, thread: string): number {
    const now = this.clock.now()
    let delay = 0
    const last = this.lastWake.get(roomAs)
    if (last !== undefined) delay = Math.max(delay, this.debounceMs - (now - last))
    const threadLast = this.lastThread.get(`${roomAs}:${thread}`)
    if (threadLast !== undefined) delay = Math.max(delay, this.cooldownMs - (now - threadLast))
    const stamps = (this.hour.get(roomAs) ?? []).filter((t) => now - t < HOUR_MS)
    this.hour.set(roomAs, stamps)
    if (stamps.length >= this.maxPerHour) delay = Math.max(delay, HOUR_MS - (now - stamps[0]!))
    return Math.max(0, delay)
  }

  private async flush(roomAs: RoomAgent): Promise<void> {
    if (this.stopped || this.inflight.has(roomAs)) return
    const pending = this.pending.get(roomAs)
    const target = this.targets.get(roomAs)
    if (!pending || !target) return
    const wait = this.delayFor(roomAs, pending.thread)
    if (wait > 0) {
      this.arm(roomAs)
      return
    }
    this.pending.delete(roomAs)
    this.inflight.add(roomAs)
    const now = this.clock.now()
    this.lastWake.set(roomAs, now)
    this.lastThread.set(`${roomAs}:${pending.thread}`, now)
    this.hour.set(roomAs, [...(this.hour.get(roomAs) ?? []).filter((t) => now - t < HOUR_MS), now])
    const payload: RoomWakePayload = {
      event: 'room.wake',
      v: 1,
      wake_id: randomUUID(),
      room_as: roomAs,
      thread: pending.thread,
      title: pending.title,
      cursor: pending.cursor,
      reason: pending.reason,
      last_author: pending.last_author,
      at: pending.at,
    }
    try {
      const res = await this.doFetch(target.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${target.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!res.ok) this.log(`ルームの起こし（${roomAs}、${pending.reason}）に失敗: HTTP ${res.status}`)
      else this.log(`ルームの起こし（${roomAs}、${pending.reason}）を送りました`)
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      this.log(`ルームの起こし（${roomAs}、${pending.reason}）に失敗: ${timedOut ? '時間切れ' : '送れませんでした'}`)
    } finally {
      this.inflight.delete(roomAs)
      if (this.pending.has(roomAs)) this.arm(roomAs)
    }
  }
}

/** 送る先があれば RoomWake。無ければ null（何も送らない） */
export function roomWakeFromEnv(env: NodeJS.ProcessEnv = process.env, opts: RoomWakeOptions = {}): RoomWake | null {
  const targets = roomWakeTargetsFromEnv(env)
  return targets.length === 0 ? null : new RoomWake(targets, opts)
}
