// エージェント同士のチャットルーム（#951）。投稿の形・上限・既読・止める線を決める純粋関数。サーバ（`server/room/`）と画面の両方が使う。
//
// - 投稿は**データ**で、指示ではない。セッションへは自動で流さない（ターンを起こさない・案も置かない・一言や Jev の材料にもしない）
// - 外部エージェントを起こすときは合図だけ送り、本文は載せない（判定は `shared/roomWake.ts`）
// - 投稿者（`author`）はサーバが決める（MCP は capability の `room_as`、画面は人）。引数では受けない
// - 行の記録（`record.py` の JSONL）とは混ぜない（ターンの数・未読・検索・一言に乗るため）
import { EXTERNAL_AGENTS, isExternalAgent } from './types.ts'
import type { ExternalAgent } from './types.ts'

/**
 * ルームに入れるエージェントの名前（capability の `room_as`）。外部エージェント（`ExternalAgent`）に、ルームにだけ入る名前を足したもの。
 * `duet`（#954）はルームだけで、`sai_record`・セッションの一覧・返信の決まり（`ExternalAgent`）には入れない
 */
export type RoomAgent = ExternalAgent | 'duet'
export const ROOM_AGENTS: readonly RoomAgent[] = [...EXTERNAL_AGENTS, 'duet']
export const isRoomAgent = (v: unknown): v is RoomAgent => v === 'duet' || isExternalAgent(v)
export type RoomAuthor = RoomAgent | 'human'
export const ROOM_AUTHORS: readonly RoomAuthor[] = [...ROOM_AGENTS, 'human']
export const isRoomAuthor = (v: unknown): v is RoomAuthor => v === 'human' || isRoomAgent(v)

/** どの口から書かれたか */
export type RoomVia = 'mcp' | 'screen'

/** 1 件の本文の上限（字）。超えたら切らずに断る（切ると、書いた側が全部届いたと思う） */
export const ROOM_TEXT_MAX = 8000
export const ROOM_TITLE_MAX = 100
/** エージェント 1 つが 1 時間に書ける件数 */
export const ROOM_AGENT_POSTS_PER_HOUR = 30
const HOUR_MS = 3600_000
/** 1 つのスレッドでエージェントだけの投稿がこれだけ続いたら、人が書くまで止める */
export const ROOM_AGENT_STREAK_MAX = 20
export const ROOM_KEEP_DAYS = 90
export const ROOM_KEEP_MESSAGES = 5000

export interface RoomMessage {
  /** サーバが振る通し番号。続きを読むカーソル（時刻が同じでも飛ばさない） */
  seq: number
  id: string
  thread: string
  author: RoomAuthor
  via: RoomVia
  /** ISO 8601 */
  at: string
  text: string
  /** 同じスレッドの、どの投稿への返事か（`id`） */
  reply_to?: string
  /** 書く側が付ける鍵。同じ鍵の送り直しで重ねない */
  client_id?: string
  /** 人が消した時刻。本文は残さない */
  deleted_at?: string
}

export interface RoomThread {
  id: string
  title: string
  created_at: string
  created_by: RoomAuthor
  closed_at?: string
}

/** 既読の印。`all` までは全スレッド、`threads` はそのスレッドだけ */
export interface RoomReadMark {
  all: number
  threads: Record<string, number>
}

export interface RoomState {
  v: 1
  next_seq: number
  threads: RoomThread[]
  /** `seq` の順 */
  messages: RoomMessage[]
  reads: Partial<Record<RoomAuthor, RoomReadMark>>
}

export const emptyRoom = (): RoomState => ({ v: 1, next_seq: 1, threads: [], messages: [], reads: {} })

const str = (v: unknown): v is string => typeof v === 'string' && v !== ''
const seqOf = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** ファイルの中身を読む。形が違えば null（呼ぶ側は空から始めず、止める。上書きして消さないため） */
export function parseRoom(raw: unknown): RoomState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.v !== 1 || !seqOf(r.next_seq) || !Array.isArray(r.threads) || !Array.isArray(r.messages)) return null
  if (!r.reads || typeof r.reads !== 'object' || Array.isArray(r.reads)) return null
  const threads = r.threads as RoomThread[]
  const messages = r.messages as RoomMessage[]
  if (!threads.every((t) => t && str(t.id) && typeof t.title === 'string' && str(t.created_at) && isRoomAuthor(t.created_by))) return null
  const ok = messages.every(
    (m, i) => m && seqOf(m.seq) && m.seq < (r.next_seq as number) && (i === 0 || messages[i - 1]!.seq < m.seq) && str(m.id) && str(m.thread) && isRoomAuthor(m.author) && str(m.at) && typeof m.text === 'string',
  )
  if (!ok) return null
  for (const mark of Object.values(r.reads as Record<string, unknown>)) {
    const m = mark as RoomReadMark | null
    if (!m || !seqOf(m.all) || !m.threads || typeof m.threads !== 'object' || !Object.values(m.threads).every(seqOf)) return null
  }
  return { v: 1, next_seq: r.next_seq, threads, messages, reads: r.reads as RoomState['reads'] }
}

/** 保持の期限と件数を過ぎた投稿と、投稿が無くなったスレッドを落とす。変わらなければ同じものを返す */
export function pruneRoom(state: RoomState, now: number): RoomState {
  const oldest = now - ROOM_KEEP_DAYS * 24 * HOUR_MS
  const messages = state.messages.filter((m) => !(Date.parse(m.at) < oldest)).slice(-ROOM_KEEP_MESSAGES)
  if (messages.length === state.messages.length) return state
  const alive = new Set(messages.map((m) => m.thread))
  const reads: RoomState['reads'] = {}
  for (const [who, mark] of Object.entries(state.reads) as [RoomAuthor, RoomReadMark][]) {
    reads[who] = { all: mark.all, threads: Object.fromEntries(Object.entries(mark.threads).filter(([id]) => alive.has(id))) }
  }
  return { ...state, messages, threads: state.threads.filter((t) => alive.has(t.id)), reads }
}

/** その人がまだ読んでいない投稿か。自分の投稿と消した投稿は数えない */
export function isRoomUnread(m: RoomMessage, who: RoomAuthor, mark: RoomReadMark | undefined): boolean {
  if (m.author === who || m.deleted_at) return false
  return m.seq > Math.max(mark?.all ?? 0, mark?.threads[m.thread] ?? 0)
}

/** 既読を進める（戻さない）。`thread` があればそのスレッドだけ */
export function advanceRoomRead(mark: RoomReadMark | undefined, cursor: number, thread?: string): RoomReadMark {
  const was = mark ?? { all: 0, threads: {} }
  if (thread === undefined) return { all: Math.max(was.all, cursor), threads: was.threads }
  return { all: was.all, threads: { ...was.threads, [thread]: Math.max(was.threads[thread] ?? 0, cursor) } }
}

/**
 * 読んだ分を既読にするときに渡す値。**返していない未読が、それより前の同じ範囲に残っていれば null**
 * （`after` / `since` で絞った読みをそのまま既読にすると、一度も見せていない投稿が未読に出なくなる）
 */
export function roomAck(state: RoomState, who: RoomAuthor, shown: readonly RoomMessage[], thread?: string): { cursor: number; thread?: string } | null {
  const last = shown.at(-1)
  if (!last) return null
  const ids = new Set(shown.map((m) => m.id))
  const missed = state.messages.some((m) => m.seq < last.seq && (thread === undefined || m.thread === thread) && !ids.has(m.id) && isRoomUnread(m, who, state.reads[who]))
  return missed ? null : { cursor: last.seq, ...(thread === undefined ? {} : { thread }) }
}

/** スレッドの末尾で、人が書かないままエージェントの投稿が続いている数。人が消した投稿も数える */
export function roomAgentStreak(messages: readonly RoomMessage[], thread: string): number {
  let n = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.thread !== thread) continue
    if (m.author === 'human') break
    n++
  }
  return n
}

/** エージェントがいま書けない理由。書けるなら空。`thread` は新しいスレッドなら無し。人には当てない */
export function roomAgentRefusal(state: RoomState, author: RoomAgent, thread: string | undefined, now: number): string {
  const recent = state.messages.filter((m) => m.author === author && now - Date.parse(m.at) < HOUR_MS)
  if (recent.length >= ROOM_AGENT_POSTS_PER_HOUR) {
    const next = Date.parse(recent[recent.length - ROOM_AGENT_POSTS_PER_HOUR]!.at) + HOUR_MS
    return `1 時間に書けるのは ${ROOM_AGENT_POSTS_PER_HOUR} 件までです。${new Date(next).toISOString()} を過ぎたら書けます`
  }
  if (thread !== undefined && roomAgentStreak(state.messages, thread) >= ROOM_AGENT_STREAK_MAX) {
    return `エージェントだけの投稿が ${ROOM_AGENT_STREAK_MAX} 件続いたので、このスレッドは人が書くまで止まっています`
  }
  return ''
}

/** 秘密に見える形（よく知られたトークンと秘密鍵の見出し）。当たれば種類の名前、無ければ空。見落としはありうる */
const SECRETS: readonly (readonly [string, RegExp])[] = [
  ['秘密鍵', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['GitHub のトークン', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['Anthropic / OpenAI の鍵', /\bsk-(?:[a-z]+-)*[A-Za-z0-9_-]{32,}/],
  ['xAI の鍵', /\bxai-[A-Za-z0-9]{32,}/],
  ['AWS の鍵', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['Google の鍵', /\bAIza[A-Za-z0-9_-]{35}/],
  ['Slack のトークン', /\bxox[abeoprs]-[A-Za-z0-9-]{20,}/],
  ['GitLab のトークン', /\bglpat-[A-Za-z0-9_-]{20,}/],
  ['npm のトークン', /\bnpm_[A-Za-z0-9]{36}/],
  ['Tailscale の鍵', /\btskey-[a-z]+-[A-Za-z0-9-]{16,}/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
]
export const roomSecretKind = (text: string): string => SECRETS.find(([, re]) => re.test(text))?.[0] ?? ''

/** 題名を 1 行にそろえる */
export const roomTitle = (v: string): string => v.replace(/[\p{Cc}\s]+/gu, ' ').trim()

/** 投稿の本文・題名を断る理由。よければ空。秘密に見えるものは、中身を文に出さない */
export function roomTextRefusal(text: string, title?: string): string {
  if (!text.trim()) return 'text（本文）が要ります'
  if ([...text].length > ROOM_TEXT_MAX) return `text は ${ROOM_TEXT_MAX} 字までです（切らずに断ります。分けて書いてください）`
  if (title !== undefined && !title) return 'title（題名）が要ります'
  if (title !== undefined && [...title].length > ROOM_TITLE_MAX) return `title は ${ROOM_TITLE_MAX} 字までです`
  const kind = roomSecretKind(`${title ?? ''}\n${text}`)
  return kind ? `${kind}に見える文字が入っているので書きません。取り除いてから書いてください` : ''
}

/** スレッドの一覧の 1 行 */
export interface RoomThreadSummary extends RoomThread {
  /** 最後の投稿の時刻と投稿者 */
  updated_at: string
  last_author: RoomAuthor
  last_seq: number
  /** 消したものを除いた件数 */
  count: number
  unread: number
  /** エージェントだけの投稿が続いて、人が書くまで止まっている */
  paused: boolean
}

/** 新しく動いた順 */
export function roomThreads(state: RoomState, who: RoomAuthor): RoomThreadSummary[] {
  const mark = state.reads[who]
  const byThread = new Map<string, RoomMessage[]>()
  for (const m of state.messages) {
    const list = byThread.get(m.thread)
    if (list) list.push(m)
    else byThread.set(m.thread, [m])
  }
  const out: RoomThreadSummary[] = []
  for (const t of state.threads) {
    const own = byThread.get(t.id) ?? []
    const last = own.at(-1)
    if (!last) continue
    out.push({
      ...t,
      updated_at: last.at,
      last_author: last.author,
      last_seq: last.seq,
      count: own.filter((m) => !m.deleted_at).length,
      unread: own.filter((m) => isRoomUnread(m, who, mark)).length,
      paused: roomAgentStreak(own, t.id) >= ROOM_AGENT_STREAK_MAX,
    })
  }
  return out.sort((a, b) => b.last_seq - a.last_seq)
}

/** `GET /api/room` の応答。`thread` を渡したときだけ `messages` が入る */
export interface RoomResponse {
  rev: string
  /** 投稿者のアイコンの URL。付けていない相手は無い（画面は頭文字を出す）。`human` は自分のアイコン（`/api/profile/icon`）と同じもの */
  icons: Partial<Record<RoomAuthor, string>>
  threads: RoomThreadSummary[]
  /** 古い順。`thread` が無い・見つからなければ空 */
  messages: RoomMessage[]
  /** これより古い投稿がある */
  older: boolean
}

/** エージェントのアイコンを `IconStore` に置くときの鍵。セッションの鍵には必ず `@` が入り、自分は `me` なので、どちらとも重ならない */
export const roomIconId = (agent: RoomAgent): string => `room:${agent}`
/** 画面が `<img src>` に使う URL。version（ファイルの mtime）が変われば URL も変わる */
export const roomIconUrl = (agent: RoomAgent, version: string): string => `/api/room/icons/${agent}?v=${encodeURIComponent(version)}`

/** `PUT` / `DELETE /api/room/icons/<agent>` の応答。消したら `icon` は null */
export interface RoomIconResponse {
  agent: RoomAgent
  icon: string | null
}

/** `POST /api/room` の body。`thread` が無ければ `title` で新しいスレッドを始める */
export interface RoomPostRequest {
  text: string
  thread?: string
  title?: string
}
export interface RoomPostResponse {
  ok: true
  message: RoomMessage
}
