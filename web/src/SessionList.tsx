import { useState, useEffect, useRef } from 'react'
import type { MouseEvent, PointerEvent } from 'react'
import type { SessionFilters, SessionsResponse } from './api'
import type { Polled } from './hooks'
import { useMediaQuery } from './hooks'
import { DaysSelect } from './DaysSelect'
import { FacetSelect } from './FacetSelect'
import { ProjectPicker } from './ProjectPicker'
import { SessionItem } from './SessionItem'
import { prForSession } from '../../shared/prs.ts'
import type { PrRepo } from '../../shared/types.ts'
import type { NavTarget } from './sessionNav'
import type { PaneItem, PinnedKind } from './paneLayout'
import { isCollapsed, type SessionGroup } from './sessionGroups'
import { pendingItems, todoItems } from '../../shared/todoItems.ts'
import { waitNeedsHuman } from '../../shared/waits.ts'

interface Props {
  /** 一覧の取得結果。ポーリングは App が持つ（フィードの @ の候補にも使う） */
  list: Polled<SessionsResponse>
  filters: SessionFilters
  setFilters: (next: Partial<SessionFilters>) => void
  /** サイドバーで選ばれている項目（固定の「フィード」「要対応」もここに入る） */
  active: NavTarget
  /** 新しいセッションの画面（`#/new`。#314）を開いている。キーボードの移動先ではないので active とは別に持つ */
  creating?: boolean
  /**
   * リポジトリごとの塊（#364）。**App が `sessionGroups()` で作って渡す**（キーボードの `↑↓` の並びも
   * 同じものから作るので、ここで別に組み立てない）
   */
  groups: readonly SessionGroup[]
  /** 畳んでいる塊の key。**覚えるのは畳んだものだけ**（既定は全部開いている） */
  collapsed: readonly string[]
  onToggleGroup: (key: string) => void
  /** GitHub の open な PR（#548。`useSessionPrs()`）。各セッションに紐づくものを印にする */
  prs?: readonly PrRepo[]
  /** 並べて出しているセッション（#633）。フォーカスの無い方にも薄い印を付ける */
  shown?: readonly string[]
  /** 横に並べて開く（#633）。並べられない幅では渡されない */
  onOpenBeside?: ((item: PaneItem) => void) | undefined
  /** フォーカスの無い方のペインに出している固定の画面（要対応・PR の一覧・フィード・新しいセッション。#633 / #759） */
  pinnedShown?: readonly PinnedKind[]
}

const NO_PINNED: readonly PinnedKind[] = []

/** 左サイドバー。絞り込み、固定の「＋ 新しいセッション」「フィード」「要対応」、その下にセッション一覧（新しい順） */
export function SessionList({ list, filters, setFilters, active, creating = false, groups, collapsed, onToggleGroup, prs = [], shown = [], onOpenBeside, pinnedShown = NO_PINNED }: Props) {
  // キーボードで固定項目に移ったとき、サイドバーの一番上まで見えるようにする（SessionItem と同じ扱い）
  const pinnedRef = useRef<HTMLAnchorElement>(null)
  const pinned = active.kind === 'feed' || active.kind === 'todo' || active.kind === 'prs'
  useEffect(() => {
    if (pinned) pinnedRef.current?.scrollIntoView({ block: 'nearest' })
  }, [pinned])

  // 固定の項目の ⌘ + クリック（Ctrl + クリック）は横に並べて開く（#633 / #759。セッションの項目と同じ）
  const beside = (kind: PinnedKind) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (!onOpenBeside || !(e.metaKey || e.ctrlKey)) return
    e.preventDefault()
    onOpenBeside({ kind })
  }

  const { data, error, updatedAt } = list
  const now = updatedAt?.getTime() ?? 0
  const archived = filters.archived === '1'

  const facets = data?.filters ?? { projects: [], repos: [], agents: [], dates: [], hosts: [] }
  const sessions = data?.sessions ?? []
  // バッジの数は要対応の画面と必ず同じ引数で数える（replying を渡し忘れると件数だけずれる。#232）。
  // **`done`（終わって次を待っているだけ）は数えない**（#438。要対応の下段には出る）
  const todo = data ? pendingItems(todoItems(data.sessions, data.approvals, data.host, data.replying, data.loops, data.waits, data.queued, data.codex_config_holds)).length : 0

  // タッチ端末では項目を左にスワイプしてアーカイブを出す。開いている項目は 1 つだけ
  const swipe = useMediaQuery('(hover: none) and (pointer: coarse)')
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)')
  const [openId, setOpenId] = useState<string | null>(null)
  // 別の項目（か一覧のどこか）に触ったら閉じる
  const onPointerDownCapture = (e: PointerEvent<HTMLElement>) => {
    if (openId === null) return
    const item = (e.target as HTMLElement).closest<HTMLElement>('.item[data-id]')
    if (item?.dataset.id !== openId) setOpenId(null)
  }

  return (
    <>
      <div className="filters">
        {/* 値は repo フィールド（worktree ならそのディレクトリ名）。GitHub のリポジトリではないので画面では「セッション」と呼ぶ（#151） */}
        {/* 複数選べる（#529）。フィードの見出しの切り替えと同じ部品・同じ filters.projects */}
        <ProjectPicker place="side" selected={filters.projects} projects={facets.projects} onChange={(projects) => setFilters({ projects })} />
        {/* worktree（git の toplevel の basename）。bare clone だと 1 リポジトリに複数あるので、2 つ以上あるときだけ出す */}
        {(facets.repos.length > 1 || filters.repo) && (
          <FacetSelect label="worktree" value={filters.repo} options={facets.repos} onChange={(repo) => setFilters({ repo })} />
        )}
        {/* どのマシンで記録されたか（#114）。集めていなければ 1 台しか無いので出さない */}
        {(facets.hosts.length > 1 || filters.host) && (
          <FacetSelect label="マシン" value={filters.host} options={facets.hosts} onChange={(host) => setFilters({ host })} />
        )}
        <FacetSelect label="エージェント" value={filters.agent} options={facets.agents} onChange={(agent) => setFilters({ agent })} />
        <FacetSelect label="日付" value={filters.date} options={facets.dates} onChange={(date) => setFilters({ date })} />
        <DaysSelect value={filters.days} options={[1, 3, 7, 30, 90]} onChange={(days) => setFilters({ days })} />
        <button type="button" onClick={() => setFilters({ projects: [], repo: '', agent: '', date: '', host: '' })}>絞り込みを消す</button>
        <button
          type="button"
          className={archived ? 'on' : ''}
          aria-pressed={archived}
          title="アーカイブ済みのセッションだけを出す。新しい行が届いたものは自動で戻っている"
          onClick={() => setFilters({ archived: archived ? '' : '1' })}
        >
          {archived ? 'アーカイブ済みを見ている' : 'アーカイブ済みを見る'}
        </button>
        {data && <span className="count">{sessions.length} / {data.total} 件</span>}
      </div>
      {error && <div className="side-error">取得失敗: {error}</div>}
      <nav className="channels" onPointerDownCapture={onPointerDownCapture}>
        {/* 新しいセッション（#314）。一番上に置く（フィードの上）。worktree は記録にあるものから選ぶ。
            キーボードで固定項目に移ったときは一番上まで見せたいので、pinnedRef はここ（一番上の項目）に付ける */}
        <a ref={pinnedRef} className={`item new${creating ? ' active' : pinnedShown.includes('new') ? ' beside' : ''}`} href="#/new" onClick={beside('new')}>
          <span className="t">＋ 新しいセッション</span>
          <span className="last">記録にある worktree で Claude / Codex を始める</span>
        </a>
        <a className={`item feed${active.kind === 'feed' && !creating ? ' active' : pinnedShown.includes('feed') ? ' beside' : ''}`} href="#/feed" onClick={beside('feed')}>
          <span className="t">フィード</span>
          <span className="last">{filters.repo ? `#${filters.repo}` : '全セッション'}を時系列に</span>
        </a>
        {/* 要対応（#224）。件数は一覧と同じ取得結果から数えるので、ここでも取りに行かない */}
        <a
          className={`item todo${active.kind === 'todo' ? ' active' : pinnedShown.includes('todo') ? ' beside' : ''}`}
          href="#/todo"
          onClick={beside('todo')}
        >
          <span className="t">要対応{todo > 0 && <span className="n">{todo}</span>}</span>
          <span className="last">{todo > 0 ? 'あなたを待っています' : '待っているものはありません'}</span>
        </a>
        {/* GitHub に出ている PR（#524）。読むだけ。件数は数えない（開いたときにだけ gh で読むので、ここでは取りに行かない） */}
        <a className={`item prs${active.kind === 'prs' ? ' active' : pinnedShown.includes('prs') ? ' beside' : ''}`} href="#/prs" onClick={beside('prs')}>
          <span className="t">PR</span>
          <span className="last">GitHub に出ている PR を見る</span>
        </a>
        {/* エージェント同士のチャットルーム（#951）。全幅の画面。未読は要対応には数えず、ここにだけ出す */}
        <a className={`item room${active.kind === 'room' ? ' active' : ''}`} href="#/room">
          <span className="t">ルーム{(data?.room_unread ?? 0) > 0 && <span className="n" title={`未読 ${data?.room_unread} 件`}>{data?.room_unread}</span>}</span>
          <span className="last">エージェント同士のチャットルーム</span>
        </a>
        {/* dots との会話（#872）。全幅の画面なので横には並べない。件数は数えない（返答が届くのは #873 から） */}
        <a className={`item dots${active.kind === 'dots' ? ' active' : ''}`} href="#/dots">
          <span className="t">dots</span>
          <span className="last">dots との会話を見る</span>
        </a>
        {archived && <div className="head">アーカイブ済み（薄く出る。開いて「戻す」か、新しい行が届けば自動で戻る）</div>}
        {/* リポジトリごとの塊（#364）。**塊が 1 つでも見出しを出す**（並びが場合によって変わらない方が読みやすく、
            畳む場所もいつも同じになる）。畳んでいても中の「要対応」の数は見出しに残す（畳んで見落とさないため） */}
        {groups.map((g) => {
          const closed = isCollapsed(collapsed, g.key)
          return (
            <div className="side-group" key={`group:${g.key}`}>
              <button
                type="button"
                className="side-group-head"
                aria-expanded={!closed}
                onClick={() => onToggleGroup(g.key)}
                title={`${g.label}（${g.sessions.length} 件）を${closed ? '開く' : '畳む'}`}
              >
                <span className="caret" aria-hidden="true">{closed ? '▸' : '▾'}</span>
                <span className="name">{g.label}</span>
                {g.todo > 0 && <span className="todo-n" title={`${g.todo} 件があなたを待っています`}>{g.todo}</span>}
                <span className="n">{g.sessions.length}</span>
              </button>
              {!closed &&
                g.sessions.map((s) => (
                  <SessionItem
                    key={s.id}
                    s={s}
                    active={active.kind === 'session' && s.id === active.id}
                    replying={data?.replying[s.id] ?? null}
                    {...(data?.profile ? { profile: data.profile } : {})}
                    approval={data?.approvals[s.id]?.[0] ?? null}
                    now={now}
                    swipe={swipe}
                    selfHost={data?.host ?? ''}
                    reduced={reduced}
                    open={openId === s.id}
                    onOpenChange={(open) => setOpenId(open ? s.id : openId === s.id ? null : openId)}
                    pr={prForSession(s, prs)?.pr ?? null}
                    loop={data?.loops[s.id] ?? null}
                    doneWait={data?.waits?.[s.id]?.find(waitNeedsHuman) ?? null}
                    agentWaiting={data?.agent_waiting?.[s.id] ?? null}
                    beside={shown.includes(s.id)}
                    onOpenBeside={onOpenBeside ? () => onOpenBeside({ kind: 'session', id: s.id }) : undefined}
                  />
                ))}
            </div>
          )
        })}
      </nav>
      {data && sessions.length === 0 && <div className="empty">{archived ? 'アーカイブ済みのセッションはありません' : 'この条件のセッションはありません'}</div>}
    </>
  )
}

