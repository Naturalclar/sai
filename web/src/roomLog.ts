// チャットルームの画面（#951）の小さな決まり。数え方・上限は `shared/room.ts`
import type { RoomAuthor, RoomMessage, RoomThreadSummary } from '../../shared/room.ts'
import { AGENT_INITIAL, AGENT_LABEL } from './chatGroups.ts'

/** ルームにだけ入る名前（#954）の表示名と頭文字。セッションの一覧には出ないので `AGENT_LABEL` には足さない */
const ROOM_ONLY_LABEL: Record<string, string> = { duet: 'claude duet' }
const ROOM_ONLY_INITIAL: Record<string, string> = { duet: 'Du' }

export const roomAuthorName = (author: RoomAuthor): string => (author === 'human' ? 'あなた' : (ROOM_ONLY_LABEL[author] ?? AGENT_LABEL[author] ?? author))
/** アバターの頭文字 */
export const roomAuthorMark = (author: RoomAuthor): string => (author === 'human' ? '私' : (ROOM_ONLY_INITIAL[author] ?? AGENT_INITIAL[author] ?? '?'))

const QUOTE_MAX = 60

/** 返事の元を 1 行で。読み込んだ範囲に無い・消したものはそう書く */
export function roomReplyLabel(id: string, messages: readonly RoomMessage[]): string {
  const hit = messages.find((m) => m.id === id)
  if (!hit) return '前の投稿への返事'
  if (hit.deleted_at) return `${roomAuthorName(hit.author)}: （消した投稿）`
  const line = [...(hit.text.split('\n').find((l) => l.trim())?.trim() ?? '')]
  return `${roomAuthorName(hit.author)}: ${line.length > QUOTE_MAX ? `${line.slice(0, QUOTE_MAX).join('')}…` : line.join('')}`
}

/** 既読にする番号。画面に出ている一番新しい投稿まで（届いていない投稿まで読んだことにしない）。未読が無ければ null */
export function roomReadCursor(thread: RoomThreadSummary | undefined, messages: readonly RoomMessage[]): number | null {
  const last = messages.at(-1)
  if (!thread || thread.unread === 0 || !last || last.thread !== thread.id) return null
  return last.seq
}
