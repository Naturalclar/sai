// チャットルームの新着で、設定した外部エージェントの Webhook を叩いて起こす。
//
// **ここが SAI から外へルームの合図を送る場所**。「SAI は外に出さない」の例外で、次で縛る:
// - URL と鍵が揃ったエージェントだけ送る。環境から組むのは `main.ts` の `roomWakeFromEnv()` だけで、`createApp` の既定は送らない
// - 通常の Webhook は `room.wake`、Gmail 中継は固定の件名・本文。投稿の本文もスレッドの題名も載せない
// - 送り先は設定した URL だけ。**リダイレクトは追わない**。HTTPS 以外は受けない
// - URL・鍵・Authorization はログに出さない。送れなくてもルームの投稿は成功のまま
// - 自分の投稿では起こさない。デバウンスと 1 時間の上限はどの理由でも見る。同じスレッドの 5 分待ちは `mention` だけ（人の投稿はライブの会話なので待たない）
import { randomUUID } from 'node:crypto'
import { isRoomUnread, ROOM_AGENTS } from '../../shared/room.ts'
import type { RoomAgent, RoomMessage, RoomState } from '../../shared/room.ts'
import { dotsWakeAllowed, roomWakeAllowed } from '../../shared/roomWake.ts'
import type { DotsAddressedReason, RoomWakePayload, RoomWakeReason } from '../../shared/roomWake.ts'

export const ROOM_WAKE_DEBOUNCE_MS = 60_000
export const ROOM_WAKE_COOLDOWN_MS = 5 * 60_000
export const ROOM_WAKE_MAX_PER_HOUR = 10
export const ROOM_WAKE_TIMEOUT_MS = 15_000
// Gmail 中継に渡すメール全体。送り先・送信元は中継側で固定し、ルームの値は受け取らない。
const DOTS_MAIL = JSON.stringify({ subject: 'SAI room wake', text: 'SAI room wake' })
const HOUR_MS = 3600_000

type WakeRoute = { roomAs: RoomAgent; format?: 'webhook' } | { roomAs: 'dots'; format: 'gmail' }

export type RoomWakeTarget = WakeRoute & {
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

type Pending = {
  thread: string
  cursor: number
  last_author: RoomMessage['author']
  at: string
} & (
  | { reason: RoomWakeReason; dotsBatch?: undefined }
  | { reason: DotsAddressedReason; dotsBatch: { ids: Set<string>; current: () => Promise<RoomState> } }
)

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

function wakeEnvRows(env: NodeJS.ProcessEnv): (WakeRoute & { url: string | undefined; key: string | undefined })[] {
  // 変数名は `docs.test.ts` が拾えるよう、ここに並べて書く
  return [
    { roomAs: 'muse', url: env.SAI_ROOM_WAKE_MUSE_URL, key: env.SAI_ROOM_WAKE_MUSE_KEY },
    { roomAs: 'grokbot', url: env.SAI_ROOM_WAKE_GROKBOT_URL, key: env.SAI_ROOM_WAKE_GROKBOT_KEY },
    // 切り替え途中の片方だけの設定でも、別の形式や鍵で送り直さない。
    env.SAI_ROOM_WAKE_DOTS_GMAIL_URL?.trim() || env.SAI_ROOM_WAKE_DOTS_GMAIL_KEY?.trim()
      ? { roomAs: 'dots', format: 'gmail', url: env.SAI_ROOM_WAKE_DOTS_GMAIL_URL, key: env.SAI_ROOM_WAKE_DOTS_GMAIL_KEY }
      : { roomAs: 'dots', url: env.SAI_ROOM_WAKE_DOTS_URL, key: env.SAI_ROOM_WAKE_DOTS_KEY },
    { roomAs: 'duet', url: env.SAI_ROOM_WAKE_DUET_URL, key: env.SAI_ROOM_WAKE_DUET_KEY },
  ]
}

/**
 * 環境変数から送る先と、起動時に残す行を読む。
 * 行にはエージェント名だけを書き、URL と鍵は入れない
 */
export function roomWakeSetupFromEnv(env: NodeJS.ProcessEnv = process.env): { targets: RoomWakeTarget[]; notes: string[] } {
  const known = new Set<string>(ROOM_AGENTS)
  const targets: RoomWakeTarget[] = []
  const notes: string[] = []
  for (const row of wakeEnvRows(env)) {
    if (!known.has(row.roomAs)) continue
    const urlText = row.url?.trim() ?? ''
    const key = row.key?.trim() ?? ''
    if (!urlText && !key) continue
    const label = row.format === 'gmail' ? 'dots Gmail' : row.roomAs
    if (!urlText || !key) {
      notes.push(`ルームの起こし（${label}）: URL と鍵の片方だけが設定されているので送りません`)
      continue
    }
    const url = roomWakeUrl(urlText)
    if (!url) {
      notes.push(`ルームの起こし（${label}）: 送り先を受けられないので送りません（HTTPS 以外か、使えない形）`)
      continue
    }
    targets.push({ ...row, url, key })
  }
  if (targets.length > 0) notes.unshift(`ルームの起こしを有効にしました（${targets.map((t) => t.format === 'gmail' ? 'dots Gmail' : t.roomAs).join('、')}）`)
  return { targets, notes }
}

/** 環境変数から送る先を読む。1 つも揃っていなければ空 */
export function roomWakeTargetsFromEnv(env: NodeJS.ProcessEnv = process.env): RoomWakeTarget[] {
  return roomWakeSetupFromEnv(env).targets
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
  note(message: RoomMessage, state: RoomState, current: () => Promise<RoomState> = async () => state): void {
    if (this.stopped) return
    try {
      const post = { thread: message.thread, cursor: message.seq, last_author: message.author, at: message.at }
      for (const { roomAs, format } of this.targets.values()) {
        if (format === 'gmail') {
          const reason = dotsWakeAllowed(state, message)
          if (!reason) continue
          // 待つ間に閉じた・消えた・既読になったものは送信直前に除く。
          const ids = this.pending.get(roomAs)?.dotsBatch?.ids ?? new Set<string>()
          ids.add(message.id)
          this.pending.set(roomAs, { ...post, reason, dotsBatch: { ids, current } })
        } else {
          const reason = roomWakeAllowed(state, message, roomAs)
          if (!reason) continue
          this.pending.set(roomAs, { ...post, reason })
        }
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
    while (this.inflight.size > 0) await new Promise((r) => setTimeout(r, 1))
    await new Promise((r) => setImmediate(r))
  }

  private arm(roomAs: RoomAgent): void {
    this.timers.get(roomAs)?.cancel()
    const pending = this.pending.get(roomAs)
    if (!pending || this.stopped) return
    const delay = this.delayFor(roomAs, pending)
    this.timers.set(
      roomAs,
      this.clock.schedule(() => {
        this.timers.delete(roomAs)
        void this.flush(roomAs).catch(() => {
          this.log(`ルームの起こし（${roomAs}）に失敗: 送れませんでした`)
        })
      }, delay),
    )
  }

  private delayFor(roomAs: RoomAgent, pending: Pending): number {
    const now = this.clock.now()
    let delay = 0
    const last = this.lastWake.get(roomAs)
    if (last !== undefined) delay = Math.max(delay, this.debounceMs - (now - last))
    // 人の投稿はライブの会話なので、同じスレッドの 5 分待ちは見ない。mention の連鎖だけ抑える
    if (!pending.dotsBatch && pending.reason !== 'human_post') {
      const threadLast = this.lastThread.get(`${roomAs}:${pending.thread}`)
      if (threadLast !== undefined) delay = Math.max(delay, this.cooldownMs - (now - threadLast))
    }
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
    const wait = this.delayFor(roomAs, pending)
    if (wait > 0) {
      this.arm(roomAs)
      return
    }
    this.pending.delete(roomAs)
    this.inflight.add(roomAs)
    try {
      if (pending.dotsBatch) {
        const { ids, current } = pending.dotsBatch
        const state = await current()
        if (this.stopped || !state.messages.some((m) =>
          ids.has(m.id) && isRoomUnread(m, 'dots', state.reads.dots) && dotsWakeAllowed(state, m),
        )) return
      }
      const now = this.clock.now()
      this.lastWake.set(roomAs, now)
      if (!pending.dotsBatch) this.lastThread.set(`${roomAs}:${pending.thread}`, now)
      this.hour.set(roomAs, [...(this.hour.get(roomAs) ?? []).filter((t) => now - t < HOUR_MS), now])
      const body = pending.dotsBatch ? DOTS_MAIL : JSON.stringify({
        event: 'room.wake',
        v: 1,
        wake_id: randomUUID(),
        room_as: roomAs,
        thread: pending.thread,
        cursor: pending.cursor,
        reason: pending.reason,
        last_author: pending.last_author,
        at: pending.at,
      } satisfies RoomWakePayload)
      const res = await this.doFetch(target.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${target.key}`, 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!res.ok) this.log(`ルームの起こし（${roomAs}、${pending.reason}）に失敗: HTTP ${res.status}`)
      else this.log(`ルームの起こし（${roomAs}、${pending.reason}）を送りました`)
      await res.body?.cancel()
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      this.log(`ルームの起こし（${roomAs}、${pending.reason}）に失敗: ${timedOut ? '時間切れ' : '送れませんでした'}`)
    } finally {
      this.inflight.delete(roomAs)
      if (this.pending.has(roomAs)) this.arm(roomAs)
    }
  }
}

/** 送る先があれば RoomWake。無ければ null（何も送らない）。有効な名前と設定ミスは `opts.log` に残す（URL と鍵は書かない） */
export function roomWakeFromEnv(env: NodeJS.ProcessEnv = process.env, opts: RoomWakeOptions = {}): RoomWake | null {
  const { targets, notes } = roomWakeSetupFromEnv(env)
  for (const line of notes) opts.log?.(line)
  return targets.length === 0 ? null : new RoomWake(targets, opts)
}
