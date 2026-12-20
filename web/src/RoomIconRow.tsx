import type { RoomAuthor } from '../../shared/room.ts'
import { Avatar } from './Avatar'
import { roomAuthorMark, roomAuthorName } from './roomLog.ts'

interface Props {
  author: RoomAuthor
  icon: string | undefined
  busy: boolean
  onChoose: () => void
  onHistory: () => void
  onClear: () => void
}

/** ルームのアイコンのモーダルの 1 行。投稿に出るのと同じ見た目と、変える・履歴から・消す */
export function RoomIconRow({ author, icon, busy, onChoose, onHistory, onClear }: Props) {
  const name = roomAuthorName(author)
  return (
    <div className="row" role="group" aria-label={name}>
      <Avatar kind={author === 'human' ? 'me' : author} icon={icon} mark={roomAuthorMark(author)} />
      <span className="name">{name}</span>
      <button type="button" className="linkish" onClick={onChoose} disabled={busy}>{icon ? '変える' : '画像を選ぶ'}</button>
      <button type="button" className="linkish" onClick={onHistory} disabled={busy}>履歴から</button>
      {icon && <button type="button" className="linkish" onClick={onClear} disabled={busy}>消す</button>}
    </div>
  )
}
