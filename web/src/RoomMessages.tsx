import { useEffect, useRef, useState } from 'react'
import type { RoomMessage, RoomResponse, RoomThreadSummary } from '../../shared/room.ts'
import { api } from './api'
import { nearBottom } from './chatScroll.ts'
import { RoomMessageItem } from './RoomMessageItem'
import { roomReadCursor } from './roomLog.ts'

interface Props {
  thread: RoomThreadSummary
  messages: readonly RoomMessage[]
  icons: RoomResponse['icons']
  older: boolean
  updatedAt: Date | null
  onOlder: () => void
  onDelete: (id: string) => Promise<void>
}

/**
 * スレッドの投稿の並び（#951）。一番下を見ているときだけ新しい投稿に付いていき、既読もそのときだけ進める
 * （上を読んでいる間に届いた投稿で飛ばさない・見ていない投稿を既読にしない）。スレッドごとに作り直す（`key`）
 */
export function RoomMessages({ thread, messages, icons, older, updatedAt, onOlder, onDelete }: Props) {
  const [bottom, setBottom] = useState(true)
  const listRef = useRef<HTMLDivElement>(null)
  const last = messages.at(-1)
  const lastSeq = last?.seq ?? 0
  // 自分が書いたら下まで送る
  const follow = bottom || last?.author === 'human'
  const toBottom = () => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }
  // 並びの最後が変わったときだけ（前の投稿を足した・上へ戻っただけでは動かさない）
  useEffect(() => {
    if (follow) toBottom()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastSeq])

  // 箱の高さが変わったとき（上に帯が出た・ソフトキーボードが出た）も、一番下を見ているなら付いていく
  useEffect(() => {
    const el = listRef.current
    if (!el || !bottom) return
    const seen = new ResizeObserver(toBottom)
    seen.observe(el)
    return () => seen.disconnect()
  }, [bottom])

  // 既読にできなくても未読のまま残るだけ（次の取り直しでまた試す）
  const cursor = bottom ? roomReadCursor(thread, messages) : null
  useEffect(() => {
    if (cursor === null || document.hidden) return
    api.roomRead(thread.id, cursor).catch(() => {})
  }, [cursor, thread.id, updatedAt])

  return (
    <>
      <div
        className="chat room-log"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget
          setBottom(nearBottom(el.scrollHeight, el.scrollTop, el.clientHeight))
        }}
      >
        {older && (
          <button type="button" className="room-older" onClick={onOlder}>前の投稿を出す</button>
        )}
        {messages.map((m) => (
          <RoomMessageItem key={`msg:${m.id}`} message={m} messages={messages} icon={icons[m.author]} onDelete={() => onDelete(m.id)} />
        ))}
      </div>
      {!bottom && thread.unread > 0 && (
        <button type="button" className="room-older" onClick={toBottom}>新しい投稿 {thread.unread} 件 ↓</button>
      )}
    </>
  )
}
