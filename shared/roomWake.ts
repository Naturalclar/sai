// チャットルームの新着で外部エージェントを起こす合図。本文は載せず、誰を起こすかの判定だけをここに置く。
//
// - 投稿の本文は絞り込みにだけ使い、Webhook の中身には入れない（起きた側が /mcp で取りに来る）
// - 自分の投稿では起こさない。消した投稿・閉じたスレッドでも起こさない
// - 止まっているスレッドは、人の投稿で再開するときだけ起こす
import { ROOM_AGENT_STREAK_MAX, roomAgentStreak } from './room.ts'
import type { RoomAgent, RoomAuthor, RoomMessage, RoomState } from './room.ts'

export type RoomWakeReason = 'human_post' | 'mention' | 'direct_reply'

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

/** 本文に `@<room_as>`（dots 以外は `@all` も）があるか。前後が名前の続きなら呼びかけにしない */
export function roomMentions(text: string, roomAs: RoomAgent): boolean {
  const name = roomAs === 'dots' ? 'dots' : `${roomAs}|all`
  const re = new RegExp(`(^|[^A-Za-z0-9_])@(?:${name})(?![A-Za-z0-9_])`, 'i')
  return re.test(text)
}

/** この投稿でそのエージェントを起こす理由。起こさないなら null */
export function roomWakeReason(message: RoomMessage, roomAs: RoomAgent, messages: readonly RoomMessage[] = []): RoomWakeReason | null {
  if (message.deleted_at || message.author === roomAs) return null
  if (roomAs === 'dots') {
    if (message.reply_to) {
      const parent = messages.find((m) => m.id === message.reply_to && m.thread === message.thread)
      if (parent?.author === 'dots' && !parent.deleted_at) return 'direct_reply'
    }
    return roomMentions(message.text, roomAs) ? 'mention' : null
  }
  if (message.author === 'human') return 'human_post'
  return roomMentions(message.text, roomAs) ? 'mention' : null
}

/** 開いているスレッドでの宛先判定。連投による一時停止は宛先を変えない。 */
export function roomAddressedReason(state: RoomState, message: RoomMessage, roomAs: RoomAgent): RoomWakeReason | null {
  const reason = roomWakeReason(message, roomAs, state.messages)
  if (!reason) return null
  const thread = state.threads.find((t) => t.id === message.thread)
  return thread && !thread.closed_at ? reason : null
}

/** 次の起動を許せるか。連投停止中のエージェントを起こさない。 */
export function roomWakeAllowed(state: RoomState, message: RoomMessage, roomAs: RoomAgent): RoomWakeReason | null {
  const reason = roomAddressedReason(state, message, roomAs)
  if (!reason) return null
  const paused = roomAgentStreak(state.messages, message.thread) >= ROOM_AGENT_STREAK_MAX
  if (paused && (roomAs === 'dots' || message.author !== 'human')) return null
  return reason
}
