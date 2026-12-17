import type { RoomThreadSummary } from '../../shared/room.ts'
import { hm, ymd } from './format'
import { roomAuthorName } from './roomLog.ts'

/** ルームのスレッド 1 つ（#951）。未読の数・閉じた・止まっているの印 */
export function RoomThreadItem({ thread: t, active }: { thread: RoomThreadSummary; active: boolean }) {
  return (
    <a className={`room-thread${active ? ' active' : ''}`} href={`#/room/${t.id}`} aria-current={active ? 'page' : undefined}>
      <span className="title">
        {t.title}
        {t.unread > 0 && <span className="n" title={`未読 ${t.unread} 件`}>{t.unread}</span>}
      </span>
      <span className="sub">
        {roomAuthorName(t.last_author)} {ymd(t.updated_at)} {hm(t.updated_at)}・{t.count} 件{t.closed_at ? '・閉じた' : t.paused ? '・停止中' : ''}
      </span>
    </a>
  )
}
