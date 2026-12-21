// チャットルームの新着で外部エージェントを起こす合図。本文は載せず、誰を起こすかの判定だけをここに置く。
//
// - 投稿の本文は絞り込みにだけ使い、Webhook の中身には入れない（起きた側が /mcp で取りに来る）
// - 自分の投稿では起こさない。消した投稿・閉じたスレッドでも起こさない
// - 止まっているスレッドは、人の投稿で再開するときだけ起こす
import { ROOM_AGENT_STREAK_MAX, roomAgentStreak } from './room.ts'
import type { RoomAgent, RoomAuthor, RoomMessage, RoomState } from './room.ts'

export type RoomWakeReason = 'human_post' | 'mention'
export type DotsAddressedReason = 'mention' | 'direct_reply'

/** Webhook に載せる合図。本文も題名も入れない（どちらも人が書いた・エージェントが書いた自由文） */
export interface RoomWakePayload {
  event: 'room.wake'
  v: 1
  wake_id: string
  room_as: RoomAgent
  thread: string
  cursor: number
  reason: RoomWakeReason
  last_author: RoomAuthor
  at: string
}

// 通常の Webhook は @all も対象。Gmail の呼びかけは @dots だけ。
export function roomMentions(text: string, roomAs: RoomAgent, includeAll = true): boolean {
  const name = includeAll ? `${roomAs}|all` : roomAs
  return new RegExp(`(^|[^A-Za-z0-9_])@(?:${name})(?![A-Za-z0-9_])`, 'i').test(text)
}

function threadOpen(state: RoomState, message: RoomMessage): boolean {
  return state.threads.some((t) => t.id === message.thread && !t.closed_at)
}

/** 通常の Webhook（#960）は人の投稿か、名前・全員への呼びかけで起こす。 */
export function roomWakeReason(message: RoomMessage, roomAs: RoomAgent): RoomWakeReason | null {
  if (message.deleted_at || message.author === roomAs) return null
  if (message.author === 'human') return 'human_post'
  return roomMentions(message.text, roomAs) ? 'mention' : null
}

export function roomWakeAllowed(state: RoomState, message: RoomMessage, roomAs: RoomAgent): RoomWakeReason | null {
  const reason = roomWakeReason(message, roomAs)
  if (!reason || !threadOpen(state, message)) return null
  if (message.author !== 'human' && roomAgentStreak(state.messages, message.thread) >= ROOM_AGENT_STREAK_MAX) return null
  return reason
}

/** Gmail の通知と MCP の対象判定。連投による一時停止は宛先を変えない。 */
export function dotsAddressedReason(state: RoomState, message: RoomMessage): DotsAddressedReason | null {
  if (message.deleted_at || message.author === 'dots' || !threadOpen(state, message)) return null
  if (message.reply_to && state.messages.some((m) =>
    m.id === message.reply_to && m.thread === message.thread && m.author === 'dots' && !m.deleted_at,
  )) return 'direct_reply'
  return roomMentions(message.text, 'dots', false) ? 'mention' : null
}

export function dotsWakeAllowed(state: RoomState, message: RoomMessage): DotsAddressedReason | null {
  const reason = dotsAddressedReason(state, message)
  return reason && roomAgentStreak(state.messages, message.thread) < ROOM_AGENT_STREAK_MAX ? reason : null
}
