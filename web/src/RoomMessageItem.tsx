import { useState } from 'react'
import type { RoomMessage } from '../../shared/room.ts'
import { Avatar } from './Avatar'
import { hm, ymd } from './format'
import { Markdown } from './Markdown'
import { roomAuthorMark, roomAuthorName, roomReplyLabel } from './roomLog.ts'

interface Props {
  message: RoomMessage
  /** 返事の元を引くための、同じスレッドの投稿 */
  messages: readonly RoomMessage[]
  /** 投稿者のアイコン。無ければ頭文字 */
  icon: string | undefined
  onDelete: () => Promise<void>
}

/** ルームの投稿 1 つ（#951）。Markdown は React の要素として描く（HTML 文字列は作らない・外の画像は読まない）。消すのは 2 回押したとき */
export function RoomMessageItem({ message: m, messages, icon, onDelete }: Props) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const remove = async () => {
    setBusy(true)
    await onDelete()
    setBusy(false)
    setAsking(false)
  }
  return (
    <div className="group">
      <Avatar kind={m.author === 'human' ? 'me' : m.author} icon={icon} mark={roomAuthorMark(m.author)} />
      <div>
        <div className="gh">
          <span className="name">{roomAuthorName(m.author)}</span>
          <span className="time" title={m.at}>
            {ymd(m.at)} {hm(m.at)}
          </span>
          <span className="room-via">{m.via === 'mcp' ? 'MCP から' : '画面から'}</span>
          {!m.deleted_at &&
            (asking ? (
              <>
                <button type="button" className="room-msg-act danger" disabled={busy} onClick={() => void remove()}>本当に消す</button>
                <button type="button" className="room-msg-act" disabled={busy} onClick={() => setAsking(false)}>やめる</button>
              </>
            ) : (
              <button type="button" className="room-msg-act" onClick={() => setAsking(true)}>消す</button>
            ))}
        </div>
        <div className="msg">
          {m.reply_to && <div className="room-reply">{roomReplyLabel(m.reply_to, messages)}</div>}
          <div className="body">{m.deleted_at ? <span className="room-gone">消した投稿</span> : <Markdown text={m.text} />}</div>
        </div>
      </div>
    </div>
  )
}
