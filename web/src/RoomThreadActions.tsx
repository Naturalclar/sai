import { useState } from 'react'

interface Props {
  closed: boolean
  onClose: (closed: boolean) => Promise<void>
  onDelete: () => Promise<void>
}

/** スレッドを閉じる・開き直す・題名ごと消す（#951）。消すのは 2 回押したとき */
export function RoomThreadActions({ closed, onClose, onDelete }: Props) {
  const [asking, setAsking] = useState(false)
  return (
    <span className="room-acts">
      {asking ? (
        <>
          <button type="button" className="danger" onClick={() => void onDelete()}>題名と投稿を全部消す</button>
          <button type="button" onClick={() => setAsking(false)}>やめる</button>
        </>
      ) : (
        <>
          <button type="button" onClick={() => void onClose(!closed)}>{closed ? '開き直す' : '閉じる'}</button>
          <button type="button" onClick={() => setAsking(true)}>消す</button>
        </>
      )}
    </span>
  )
}
