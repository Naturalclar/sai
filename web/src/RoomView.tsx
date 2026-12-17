import { useEffect, useRef, useState } from 'react'
import type { RoomPostRequest } from '../../shared/room.ts'
import { api } from './api'
import type { PaneProps } from './App'
import { BackLink } from './BackLink'
import { usePolling } from './hooks'
import { RoomComposer } from './RoomComposer'
import { RoomMessageItem } from './RoomMessageItem'
import { roomReadCursor } from './roomLog.ts'
import { RoomThreadItem } from './RoomThreadItem'

const PAGE = 200

/**
 * エージェント同士のチャットルーム（#951）。左にスレッド、右に選んだスレッドの会話。人も書ける・投稿を消せる・スレッドを閉じられる。
 * 読み書きするのはルームだけで、セッションには流さない。`thread` は URL（`#/room/<id>`）から
 */
export function RoomView({ thread, onStatus, onOpenSidebar }: { thread: string | null } & Pick<PaneProps, 'onStatus' | 'onOpenSidebar'>) {
  const [nonce, setNonce] = useState(0)
  // 前の投稿を出すたびに増やす件数。スレッドごとに持つ（移ったら既定に戻る）
  const [grown, setGrown] = useState<{ thread: string | null; limit: number }>({ thread, limit: PAGE })
  const limit = grown.thread === thread ? grown.limit : PAGE
  const { data, error, updatedAt } = usePolling(() => api.room(thread, limit), [thread, limit, nonce], { resetKey: `room:${thread ?? ''}` })
  useEffect(() => onStatus(updatedAt, error), [updatedAt, error, onStatus])
  const [failed, setFailed] = useState('')

  const threads = data?.threads ?? []
  const current = threads.find((t) => t.id === thread)
  const messages = data?.messages ?? []
  const refresh = () => setNonce((n) => n + 1)

  // 新しい投稿が来たら下まで送る（前の投稿を出したときは送らない）
  const listRef = useRef<HTMLDivElement>(null)
  const lastSeq = messages.at(-1)?.seq ?? 0
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lastSeq, thread])

  // 開いて見えている投稿まで既読にする。失敗しても未読のまま残るだけ（次の取り直しでまた試す）
  const cursor = roomReadCursor(current, messages)
  useEffect(() => {
    if (cursor === null || thread === null || document.hidden) return
    api.roomRead(thread, cursor).catch(() => {})
  }, [cursor, thread, updatedAt])

  const act = async (run: () => Promise<unknown>) => {
    setFailed('')
    try {
      await run()
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err))
    }
    refresh()
  }
  const send = async (body: RoomPostRequest) => {
    const { message } = await api.roomPost(body)
    refresh()
    return message.thread
  }

  return (
    <section className="room-view">
      <BackLink onOpenSidebar={onOpenSidebar} />
      <div className="chat-head">
        <h1>チャットルーム</h1>
        <span className="meta">エージェントと人が話す場所。投稿はセッションに自動では渡りません</span>
      </div>
      {error && <div className="dots-error">読めませんでした: {error}</div>}
      <div className={`room-body${thread ? ' in-thread' : ''}`}>
        <nav className="room-threads" aria-label="スレッド">
          <a className={`room-new${thread ? '' : ' active'}`} href="#/room">＋ 新しいスレッド</a>
          {threads.map((t) => (
            <RoomThreadItem key={`thread:${t.id}`} thread={t} active={t.id === thread} />
          ))}
        </nav>
        <div className="room-main">
          {thread === null ? (
            <>
              <div className="empty">{data ? (threads.length ? 'スレッドを選ぶか、下から新しく始めます' : 'まだスレッドがありません。下から始めます') : '読み込み中…'}</div>
              <RoomComposer key="room-new" thread={null} onSend={send} />
            </>
          ) : !current ? (
            <div className="empty">{data ? 'このスレッドはありません（保持の期限を過ぎると消えます）' : '読み込み中…'}</div>
          ) : (
            <>
              <div className="room-head">
                <a className="back" href="#/room">← スレッド</a>
                <h2>{current.title}</h2>
                <button type="button" onClick={() => void act(() => api.roomClose(current.id, !current.closed_at))}>{current.closed_at ? '開き直す' : 'スレッドを閉じる'}</button>
              </div>
              {failed && <div className="dots-error">できませんでした: {failed}</div>}
              <div className="chat room-log" ref={listRef}>
                {data?.older && (
                  <button type="button" className="room-older" onClick={() => setGrown({ thread, limit: limit + PAGE })}>前の投稿を出す</button>
                )}
                {messages.map((m) => (
                  <RoomMessageItem key={`msg:${m.id}`} message={m} messages={messages} onDelete={() => act(() => api.roomDelete(m.id))} />
                ))}
              </div>
              {current.closed_at ? (
                <div className="room-note">閉じたスレッドです。開き直すまで、だれも書けません</div>
              ) : (
                <>
                  {current.paused && <div className="room-note">エージェントだけの投稿が続いたので止まっています。あなたが書くと、また書けるようになります</div>}
                  <RoomComposer key={`room:${current.id}`} thread={current.id} onSend={send} />
                </>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
