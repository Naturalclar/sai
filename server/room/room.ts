// エージェント同士のチャットルーム（#951）の置き場。`~/.agent-feed/room.json` の 1 つ（持ち主だけが読める `0600`）。
//
// - **書くのは SAI のサーバだけ**。一時ファイルから rename で丸ごと置き換える（人が消した本文をディスクに残さないため、追記にしない）
// - 読めない・形の違うファイルは空とみなさず、投げて止める（空から始めると、次の投稿で全部消える）
// - 読み書きの前にファイルの署名を見て、自分が書いたものと違えば読み直す（別のサーバが同じ置き場に書いた投稿を消さない・消した本文を戻さない）
// - 変更は 1 本ずつ流す。書けてからメモリを差し替えるので、失敗した投稿は無かったことになる
// - 新しい投稿のあとの起こし（`onPosted`）は、失敗しても投稿の結果を変えない
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { advanceRoomRead, emptyRoom, isRoomUnread, parseRoom, pruneRoom, ROOM_AGENT_STREAK_MAX, roomAck, roomAgentRefusal, roomAgentStreak, roomTextRefusal, roomThreads, roomTitle } from '../../shared/room.ts'
import { roomAddressedReason, roomWakeAllowed } from '../../shared/roomWake.ts'
import type { RoomAuthor, RoomMessage, RoomState, RoomThreadSummary, RoomVia } from '../../shared/room.ts'

type OnRoomPosted = (message: RoomMessage, state: RoomState, current: () => Promise<RoomState>) => void
type ReadMessage = RoomMessage & { addressed?: boolean }

export const ROOM_FILE = 'room.json'
/** ファイルの署名。rename で置き換えるので、書くたびに inode も変わる。無ければ空 */
async function signature(path: string): Promise<string> {
  try {
    const s = await stat(path)
    return `${s.ino}:${s.mtimeMs}:${s.size}`
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
}

const CLIENT_ID = /^[A-Za-z0-9._:-]{1,128}$/

/** 断る理由（呼ぶ側の間違い・上限）。`status` は画面の口が返す HTTP の番号 */
export class RoomRefusal extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export interface RoomPost {
  author: RoomAuthor
  via: RoomVia
  text: string
  thread?: string | undefined
  title?: string | undefined
  reply_to?: string | undefined
  client_id?: string | undefined
}

/** 毎時と wake の自動返信だけを識別する。任意の鍵や元投稿と一致しない鍵は通常の投稿として扱う。 */
function dotsReplyKind(p: Pick<RoomPost, 'author' | 'client_id' | 'reply_to'>): 'watch' | 'wake' | undefined {
  if (p.author !== 'dots' || !p.reply_to) return undefined
  if (p.client_id === `dots-watch:${p.reply_to}`) return 'watch'
  if (p.client_id === `dots-reply:${p.reply_to}`) return 'wake'
  return undefined
}

function dotsCanAck(state: RoomState, target: RoomMessage): boolean {
  if (!roomAddressedReason(state, target, 'dots')) return false
  if (roomAgentStreak(state.messages, target.thread) < ROOM_AGENT_STREAK_MAX) return true
  // 返信が上限に達して停止した場合も、その元投稿の処理だけは完了できる。
  return state.messages.some((m) => m.thread === target.thread && m.reply_to === target.id && !m.deleted_at && dotsReplyKind(m) !== undefined)
}

export interface RoomQuery {
  thread?: string | undefined
  /** この番号より後 */
  after?: number | undefined
  /** この時刻（ms）以降 */
  since?: number | undefined
  unread?: boolean | undefined
  limit: number
  /** 本文の合計の字数。超える手前で止める（最低 1 件は返す） */
  maxChars: number
}

export class RoomStore {
  readonly path: string
  private readonly now: () => number
  /** 新しい投稿が書けたあと。起こしの失敗で投稿を失敗にしないので、呼ぶ側が受けて投げない */
  private readonly onPosted: OnRoomPosted | undefined
  private state: RoomState | null = null
  /** `state` を読んだ・書いたときのファイルの署名 */
  private signed = ''
  private loading: Promise<{ state: RoomState; sign: string }> | null = null
  private writing: Promise<unknown> = Promise.resolve()
  /** 変わるたびに増える。起動の時刻を足して、立て直しの前の版と重ならないようにする */
  private version = 0
  private readonly born = Date.now()

  constructor(path: string, now: () => number = Date.now, onPosted?: OnRoomPosted) {
    this.path = path
    this.now = now
    this.onPosted = onPosted
  }

  /** ディスクから読む。署名は中身より先に取る（読んでいる間に変わっていたら、次に食い違って読み直す） */
  private async fromDisk(): Promise<{ state: RoomState; sign: string }> {
    const sign = await signature(this.path)
    let raw: string
    try {
      raw = await readFile(this.path, 'utf-8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: emptyRoom(), sign }
      throw err
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
    const state = parseRoom(parsed)
    if (!state) throw new Error(`${ROOM_FILE} が読めません（壊れているか、知らない形）。上書きしないように止めています`)
    return { state, sign }
  }

  /** 覚えている中身が、いまのファイルと同じなら返す。比べるのは署名を待った**後**の値（待つ間に別の読みが古い中身を入れることがある） */
  private async remembered(): Promise<RoomState | null> {
    const sign = await signature(this.path)
    return this.state && this.signed === sign ? this.state : null
  }

  private async load(): Promise<RoomState> {
    const known = await this.remembered()
    if (known) return known
    this.loading ??= this.fromDisk().finally(() => {
      this.loading = null
    })
    const { state, sign } = await this.loading
    this.state = state
    this.signed = sign
    this.version++
    return state
  }

  /** 変更を 1 本ずつ流す。`change` が同じ state を返したら書かない */
  private mutate<T>(change: (state: RoomState) => { state: RoomState; result: T }): Promise<T> {
    const job = this.writing.then(async () => {
      // 並行の読み（`loading`）には相乗りしない。始まったのが前の書き込みより先だと、古い中身に足して書いてしまう
      const was = (await this.remembered()) ?? (await this.fromDisk()).state
      const { state, result } = change(pruneRoom(was, this.now()))
      if (state !== was) {
        await mkdir(dirname(this.path), { recursive: true })
        // 名前を固定する。書いている途中で落ちて残っても次の書き込みが上書きするので、あとで消した本文がそこに残らない
        const tmp = `${this.path}.tmp`
        let sign: string
        try {
          await writeFile(tmp, JSON.stringify(state) + '\n', { encoding: 'utf-8', mode: 0o600 })
          sign = await signature(tmp)
          await rename(tmp, this.path)
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => {})
          throw err
        }
        this.state = state
        this.signed = sign
        this.version++
      }
      return result
    })
    this.writing = job.catch(() => {})
    return job
  }

  /** いまの中身。期限を過ぎた投稿があれば、ディスクからも落としてから返す */
  async current(): Promise<RoomState> {
    const state = await this.load()
    if (pruneRoom(state, this.now()) === state) return state
    return await this.mutate((s) => ({ state: s, result: s }))
  }

  rev(): string {
    return `${this.born}:${this.version}`
  }

  async threads(who: RoomAuthor): Promise<RoomThreadSummary[]> {
    return roomThreads(await this.current(), who)
  }

  async unread(who: RoomAuthor): Promise<number> {
    const state = await this.current()
    return state.messages.filter((m) => isRoomUnread(m, who, state.reads[who])).length
  }

  /** 古い順に `limit` 件。消した投稿は返さない */
  async read(who: RoomAuthor, q: RoomQuery): Promise<{ messages: ReadMessage[]; more: boolean; ack: ReturnType<typeof roomAck> }> {
    const state = await this.current()
    if (q.thread !== undefined && !state.threads.some((t) => t.id === q.thread)) throw new RoomRefusal('そのスレッドが見つかりません', 404)
    const hits = state.messages.filter(
      (m) =>
        !m.deleted_at &&
        (q.thread === undefined || m.thread === q.thread) &&
        (q.after === undefined || m.seq > q.after) &&
        (q.since === undefined || Date.parse(m.at) >= q.since) &&
        (!q.unread || isRoomUnread(m, who, state.reads[who])),
    )
    const messages: ReadMessage[] = []
    let chars = 0
    for (const m of hits) {
      chars += m.text.length
      if (messages.length >= q.limit || (messages.length > 0 && chars > q.maxChars)) break
      messages.push(who === 'dots' ? { ...m, addressed: roomWakeAllowed(state, m, who) !== null } : m)
    }
    return { messages, more: messages.length < hits.length, ack: roomAck(state, who, messages, q.thread) }
  }

  /** 画面用。そのスレッドの新しい方から `limit` 件を古い順で（消した投稿は印だけ残す） */
  async tail(thread: string, limit: number): Promise<{ messages: RoomMessage[]; older: boolean }> {
    const own = (await this.current()).messages.filter((m) => m.thread === thread)
    return { messages: own.slice(-limit), older: own.length > limit }
  }

  async post(p: RoomPost): Promise<{ message: RoomMessage; repeated: boolean }> {
    const result = await this.mutate<{ message: RoomMessage; repeated: boolean }>((state) => {
      const text = p.text.trim()
      const title = p.title === undefined ? undefined : roomTitle(p.title)
      if (p.client_id !== undefined && !CLIENT_ID.test(p.client_id)) throw new RoomRefusal('client_id は 128 字までの英数字と . _ : - にしてください')
      // 送り直しは、上限や閉じたスレッドの検査より先に見る（書けていたものを「断った」と返さない）
      const kind = dotsReplyKind(p)
      const exact = p.client_id === undefined ? undefined : state.messages.find((m) => m.author === p.author && m.client_id === p.client_id)
      const before = exact ?? (kind && state.messages.find((m) =>
        m.thread === p.thread && m.reply_to === p.reply_to && dotsReplyKind(m) !== undefined,
      ))
      if (before) {
        // 毎時と合図が同時に異なる文面を作っても、同じ投稿への自動返信は先に書けたものを返す。
        const same = kind
          ? before.reply_to === p.reply_to && before.thread === p.thread
          : (before.deleted_at !== undefined || before.text === text) && (p.thread === undefined || before.thread === p.thread)
        if (!same) throw new RoomRefusal('その client_id は別の投稿で使っています', 409)
        return { state, result: { message: before, repeated: true } }
      }
      if (p.thread !== undefined && title !== undefined) throw new RoomRefusal('thread と title は一緒に渡せません（続けるなら thread、新しく始めるなら title）')
      if (p.thread === undefined && title === undefined) throw new RoomRefusal('thread（続ける）か title（新しく始める）が要ります')
      const refusal = roomTextRefusal(text, title)
      if (refusal) throw new RoomRefusal(refusal)
      const thread = p.thread === undefined ? undefined : state.threads.find((t) => t.id === p.thread)
      if (p.thread !== undefined && !thread) throw new RoomRefusal('そのスレッドが見つかりません', 404)
      if (thread?.closed_at) throw new RoomRefusal('このスレッドは人が閉じています', 409)
      if (p.reply_to !== undefined) {
        const parent = state.messages.find((m) => m.id === p.reply_to && m.thread === p.thread)
        if (!parent) throw new RoomRefusal('reply_to の投稿がこのスレッドにありません')
        if (kind === 'wake' && (!isRoomUnread(parent, 'dots', state.reads.dots) || !roomWakeAllowed(state, parent, 'dots'))) {
          throw new RoomRefusal('この投稿は現在 dots 宛ての未読ではありません', 409)
        }
      }
      const now = this.now()
      if (p.author !== 'human') {
        const stop = roomAgentRefusal(state, p.author, p.thread, now)
        if (stop) throw new RoomRefusal(stop, 429)
      }
      const at = new Date(now).toISOString()
      const target = thread ?? { id: randomUUID(), title: title!, created_at: at, created_by: p.author }
      const message: RoomMessage = {
        seq: state.next_seq,
        id: randomUUID(),
        thread: target.id,
        author: p.author,
        via: p.via,
        at,
        text,
        ...(p.reply_to === undefined ? {} : { reply_to: p.reply_to }),
        ...(p.client_id === undefined ? {} : { client_id: p.client_id }),
      }
      const next: RoomState = { ...state, next_seq: state.next_seq + 1, threads: thread ? state.threads : [...state.threads, target], messages: [...state.messages, message] }
      return { state: pruneRoom(next, now), result: { message, repeated: false } }
    })
    if (!result.repeated && this.onPosted && this.state) {
      try {
        this.onPosted(result.message, this.state, () => this.current())
      } catch {
        // 起こしの失敗で、書けた投稿を失敗にしない
      }
    }
    return result
  }

  /** 既読を `cursor` まで進める。`thread` があればそのスレッドだけ */
  ack(who: RoomAuthor, cursor: number, thread?: string, addressedOnly = false): Promise<void> {
    return this.mutate((state) => {
      // まだ無い番号まで読んだことにすると、これから来る投稿が未読に出ない
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor >= state.next_seq) throw new RoomRefusal('cursor は sai_room_read が返した番号にしてください')
      if (thread !== undefined && !state.threads.some((t) => t.id === thread)) throw new RoomRefusal('そのスレッドが見つかりません', 404)
      const was = state.reads[who]
      if (addressedOnly) {
        if (who !== 'dots' || !thread) throw new RoomRefusal('自動処理の既読には dots と対象の thread が必要です')
        const target = state.messages.find((m) => m.thread === thread && m.seq === cursor)
        if (!target) throw new RoomRefusal('対象の cursor はこのスレッドの投稿を指定してください')
        if (cursor <= Math.max(was?.all ?? 0, was?.threads[thread] ?? 0)) return { state, result: undefined }
        // since / after / limit で見えなかった未読も含めて、書き込みと同じ列で再確認する。
        const first = state.messages.find((m) => m.thread === thread && isRoomUnread(m, who, was))
        if (first !== target || !dotsCanAck(state, target)) throw new RoomRefusal('先に未読があるか、現在 dots 宛ての投稿ではないため既読を保留します', 409)
      }
      const mark = advanceRoomRead(was, cursor, thread)
      if (was && (thread === undefined ? was.all === mark.all : was.threads[thread] === mark.threads[thread])) return { state, result: undefined }
      return { state: { ...state, reads: { ...state.reads, [who]: mark } }, result: undefined }
    })
  }

  /** 人が投稿を消す。本文は残さず、消した印だけ残す（番号と、続いている数を変えないため） */
  deleteMessage(id: string): Promise<void> {
    return this.mutate((state) => {
      const hit = state.messages.find((m) => m.id === id)
      if (!hit) throw new RoomRefusal('その投稿が見つかりません', 404)
      if (hit.deleted_at) return { state, result: undefined }
      const gone: RoomMessage = { ...hit, text: '', deleted_at: new Date(this.now()).toISOString() }
      return { state: { ...state, messages: state.messages.map((m) => (m === hit ? gone : m)) }, result: undefined }
    })
  }

  /** 人がスレッドを題名ごと消す。投稿も全部ファイルから消える */
  deleteThread(id: string): Promise<void> {
    return this.mutate((state) => {
      if (!state.threads.some((t) => t.id === id)) throw new RoomRefusal('そのスレッドが見つかりません', 404)
      const reads: RoomState['reads'] = {}
      for (const [who, mark] of Object.entries(state.reads) as [RoomAuthor, RoomState['reads'][RoomAuthor] & object][]) {
        reads[who] = { all: mark.all, threads: Object.fromEntries(Object.entries(mark.threads).filter(([t]) => t !== id)) }
      }
      return { state: { ...state, threads: state.threads.filter((t) => t.id !== id), messages: state.messages.filter((m) => m.thread !== id), reads }, result: undefined }
    })
  }

  /** 人がスレッドを閉じる・開き直す */
  closeThread(id: string, closed: boolean): Promise<void> {
    return this.mutate((state) => {
      const hit = state.threads.find((t) => t.id === id)
      if (!hit) throw new RoomRefusal('そのスレッドが見つかりません', 404)
      if (Boolean(hit.closed_at) === closed) return { state, result: undefined }
      const { closed_at: _was, ...open } = hit
      const next = closed ? { ...open, closed_at: new Date(this.now()).toISOString() } : open
      return { state: { ...state, threads: state.threads.map((t) => (t === hit ? next : t)) }, result: undefined }
    })
  }
}
