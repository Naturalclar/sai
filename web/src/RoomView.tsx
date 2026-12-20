import { useEffect, useRef, useState } from 'react'
import type { RoomPostRequest } from '../../shared/room.ts'
import { api } from './api'
import type { PaneProps } from './App'
import { BackLink } from './BackLink'
import { usePolling } from './hooks'
import { RoomComposer } from './RoomComposer'
import { RoomIconsEditor } from './RoomIconsEditor'
import { RoomMessages } from './RoomMessages'
import { RoomThreadActions } from './RoomThreadActions'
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
  const [failed, setFailed] = useState<{ thread: string | null; text: string } | null>(null)
  const [editingIcons, setEditingIcons] = useState(false)
  const iconsButton = useRef<HTMLButtonElement>(null)
  const [drafts] = useState(() => new Map<string, string>())

  const threads = data?.threads ?? []
  const current = threads.find((t) => t.id === thread)
  const messages = data?.messages ?? []
  const refresh = () => setNonce((n) => n + 1)

  const act = async (run: () => Promise<unknown>) => {
    setFailed(null)
    try {
      await run()
    } catch (err) {
      setFailed({ thread, text: err instanceof Error ? err.message : String(err) })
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
        <button type="button" className="room-icons-open" ref={iconsButton} onClick={() => setEditingIcons(true)} disabled={!data}>アイコンを変える</button>
      </div>
      {error && <div className="room-error">読めませんでした: {error}</div>}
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
              <RoomComposer key="room-new" thread={null} onSend={send} drafts={drafts} />
            </>
          ) : !current ? (
            <div className="empty">
              {data ? 'このスレッドはありません（消したか、保持の期限を過ぎました）' : '読み込み中…'}
              <div><a href="#/room">スレッドの一覧へ</a></div>
            </div>
          ) : (
            <>
              <div className="room-head">
                <a className="back" href="#/room">← スレッド</a>
                <h2>{current.title}</h2>
                <RoomThreadActions key={`act:${current.id}`} closed={current.closed_at !== undefined} onClose={(closed) => act(() => api.roomClose(current.id, closed))} onDelete={() => act(() => api.roomDeleteThread(current.id))} />
              </div>
              {failed?.thread === thread && <div className="room-error">できませんでした: {failed.text}</div>}
              <RoomMessages
                key={`log:${current.id}`}
                thread={current}
                messages={messages}
                icons={data?.icons ?? {}}
                older={data?.older ?? false}
                updatedAt={updatedAt}
                onOlder={() => setGrown({ thread, limit: limit + PAGE })}
                onDelete={(id) => act(() => api.roomDelete(id))}
              />
              {current.closed_at ? (
                <div className="room-note">閉じたスレッドです。開き直すまで、だれも書けません</div>
              ) : (
                <>
                  {current.paused && <div className="room-note">エージェントだけの投稿が続いたので止まっています。あなたが書くと、また書けるようになります</div>}
                  <RoomComposer key={`room:${current.id}`} thread={current.id} onSend={send} drafts={drafts} />
                </>
              )}
            </>
          )}
        </div>
      </div>
      {editingIcons && (
        <RoomIconsEditor
          icons={data?.icons ?? {}}
          onChanged={refresh}
          onClose={() => {
            setEditingIcons(false)
            iconsButton.current?.focus()
          }}
        />
      )}
    </section>
  )
}
