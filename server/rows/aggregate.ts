// 行 → セッションの集計。エンティティの単位は (セッション, リポジトリ)。キーは shared/entity.ts。
import { entityId, localDate } from '../../shared/entity.ts'
import { rowProject } from '../../shared/project.ts'
import { matchesProjects } from '../../shared/projectFilter.ts'
import { eventKind } from '../../shared/events.ts'
import { isCompactSummaryText } from '../../shared/compactSummary.ts'
import { isHandedOnly, splitHandedReplies } from '../../shared/agentMessages.ts'
import { githubRepoOf, prRefsIn, REPLY_PRS_MAX } from '../../shared/prs.ts'
import type { Agent, Facets, FeedRow, PrRef, SessionSource, SessionSummary } from '../../shared/types.ts'

export { entityId, localDate, TIME_ZONE } from '../../shared/entity.ts'

export const TITLE_LEN = 60

/**
 * 行の返答に出てきた PR（#890）。行のオブジェクトで覚える（store は変わっていないファイルの行を使い回すので、
 * 集計のたびに全部の返答を正規表現にかけ直さない）。素の `#N` はその行のリモートで読むので、行だけで決まる
 */
const prRefsByRow = new WeakMap<FeedRow, PrRef[]>()
function rowPrRefs(r: FeedRow): PrRef[] {
  let refs = prRefsByRow.get(r)
  if (!refs) {
    const text = r.text ?? ''
    refs = text.includes('#') || text.includes('/pull/') ? prRefsIn(text, githubRepoOf(r.remote)) : []
    prRefsByRow.set(r, refs)
  }
  return refs
}
export const TITLE_FULL_LEN = 300

/** 今日（Asia/Tokyo）から days 日ぶんの YYYY-MM-DD を新しい順に */
export function recentDates(days: number, now: Date = new Date()): string[] {
  const today = localDate(now.toISOString())
  const base = new Date(`${today}T00:00:00Z`)
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(base)
    d.setUTCDate(d.getUTCDate() - i)
    return d.toISOString().slice(0, 10)
  })
}

export function firstLine(text: string): string {
  for (const line of (text ?? '').split('\n')) {
    const t = line.trim()
    if (t) return t
  }
  return ''
}

/** Python の len() と同じくコードポイントで数える */
export function clip(text: string, size: number): string {
  const chars = Array.from(text)
  return chars.length <= size ? text : chars.slice(0, size - 1).join('') + '…'
}

function orderedUnique<T>(values: Iterable<T>): T[] {
  const seen: T[] = []
  for (const v of values) if (!seen.includes(v)) seen.push(v)
  return seen
}

/**
 * 値のある一番新しい行の値（#283）。値の無い行（古い record.py や試作の行はキーごと無い）では上書きしない。
 * `orderedUnique(...)` の最後は「一番新しい行の値」ではなく「**最後に初めて出てきた値**」なので、そちらを使うと
 * `payload` → 空 → `payload` で空に、ブランチ `A` → `B` → `A` で `B` になる（古い行が 1 本混ざっただけで
 * 「IDの出どころが不明」になり、90 日の窓から落ちるまで返信できなかった）
 */
function latestValue(items: FeedRow[], pick: (row: FeedRow) => string | undefined): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const value = (pick(items[i]!) ?? '').trim()
    if (value) return value
  }
  return ''
}

/**
 * セッションのタイトル。一番新しい user_text の1行目。返信や端末での続きの指示があるたびに、最後の入力に追従する。
 * user_text が1行も無ければ first_user_text（毎行に載っているので窓から1行目が落ちても残る）、それも無ければ最初の text の1行目
 */
export function sessionTitle(items: FeedRow[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    // SAI が頭に足した返答の塊（#594）は題名にしない（人が打った文だけ）
    const t = splitHandedReplies(items[i]!.user_text ?? '').text
    // 返答を渡すためだけに SAI が置いた本文（走っているターンに足した・起こした）も題名にしない
    // 自動の要約の文が入力として記録された行（#626）も題名にしない
    if (t.trim() && !isHandedOnly(t) && !isCompactSummaryText(t)) return firstLine(t)
  }
  for (const row of items) {
    if (row.first_user_text?.trim()) return firstLine(row.first_user_text)
  }
  return firstLine(items[0]?.text ?? '')
}

/** 窓の中の一番新しい行の記録側の版。v の無い行は 1（試作か古い record.py）、行が無ければ 0。入力は ts 昇順 */
export function recordVersionOf(rows: FeedRow[]): number {
  const last = rows[rows.length - 1]
  if (!last) return 0
  return typeof last.v === 'number' && last.v >= 1 ? last.v : 1
}

/** 行を (セッション, リポジトリ) 単位にまとめる。入力は ts 昇順であること。新しい順に返す */
export function aggregate(rows: FeedRow[]): SessionSummary[] {
  const groups = new Map<string, FeedRow[]>()
  for (const row of rows) {
    const id = entityId(row.session ?? '', row.repo ?? '', String(row.ts ?? ''))
    const list = groups.get(id)
    if (list) list.push(row)
    else groups.set(id, [row])
  }

  const sessions: SessionSummary[] = []
  for (const [id, items] of groups) {
    const first = items[0]!
    const last = items[items.length - 1]!
    const repos = orderedUnique(items.map((r) => r.repo ?? ''))
    // どのリポジトリか。古い行には project が無いので remote から補う（shared/project.ts）
    // 分からない行は空なので混ぜない（worktree 名には落とさない。#182）。空のままならサーバが cwd から埋める
    const projects = orderedUnique(items.map(rowProject)).filter(Boolean)
    const branches = orderedUnique(items.map((r) => r.branch ?? ''))
    const agents = orderedUnique(items.map((r) => (r.agent ?? 'unknown') as Agent))
    const sources = orderedUnique(items.map((r) => (r.session_source ?? '') as SessionSource))

    const rowsByDay: Record<string, number> = {}
    for (const item of items) {
      const day = localDate(item.ts)
      rowsByDay[day] = (rowsByDay[day] ?? 0) + 1
    }
    const titleFull = sessionTitle(items)
    // ターンはターン完了の行だけ。待ち（PermissionRequest など）と再開（UserPromptSubmit）は数えないし、最後の発言にもしない
    const turnRows = items.filter((r) => eventKind(r.event, r.text) === 'turn')
    const lastTurn = turnRows[turnRows.length - 1]
    // 一番新しい自分の入力（#300）。Claude は入力した瞬間の行（再開）に、どのエージェントもターン完了の行に載る。
    // 一覧の 2 行目で、最後に言ったのが自分かを決めるのに使う（ターン完了より新しければ自分の返信）
    const lastInput = [...items].reverse().find((r) => {
      const kind = eventKind(r.event, r.text)
      // 返答を渡すためだけに SAI が置いた本文（#594）は「自分の入力」に数えない
      // 自動の要約の文が入力として記録された行（#626）も数えない（その手前の、入力した瞬間の行に届く）
      return (kind === 'turn' || kind === 'resume') && r.user_text?.trim() && !isHandedOnly(splitHandedReplies(r.user_text).text) && !isCompactSummaryText(r.user_text)
    })
    // 最後の行が待ちなら、まだ人を待っている。後にターン完了か再開が来ていれば解消
    const lastKind = eventKind(last.event, last.text)
    const waiting = lastKind === 'waiting' ? (last.text ?? '') : ''
    // 終わって放置されているだけ（#438）。**`waiting` には入れない**——詰まっているのと同じ重さで
    // 「要対応」に出すと、本当に答えを待っているものが埋もれる
    const idle = lastKind === 'idle' ? (last.text ?? '') : ''
    // モデルはターン完了の行だけが持つ。途中で変わっていれば全部（出てきた順）、表示は一番新しい行のもの
    // どのマシンで記録されたか（#114）。載せない古い行は空のまま数えない（自分のマシン扱い）
    const hosts = orderedUnique(items.map((r) => (r.host ?? '').trim()).filter(Boolean))
    const models = orderedUnique(turnRows.map((r) => (r.model ?? '').trim()).filter(Boolean))
    const lastModelRow = [...turnRows].reverse().find((r) => r.model?.trim())
    // 許可モードは待ちや再開の行にも載る（フックのペイロード）。一番新しい、値のある行のもの
    const lastModeRow = [...items].reverse().find((r) => r.permission_mode?.trim())
    // 返答に出てきた PR（#888 / #890）。全部の返答から、あとに出てきた順・重複なしで、新しい方から REPLY_PRS_MAX 件（人の入力は見ない）。
    // 素の `#N` は、その行のリモートが GitHub のときだけ、そのリポジトリの番号として読む
    const seenPrs = new Map<string, PrRef>()
    for (const r of turnRows) {
      for (const ref of rowPrRefs(r)) {
        const key = `${ref.repo.toLowerCase()}#${ref.number}`
        seenPrs.delete(key)
        seenPrs.set(key, ref)
      }
    }
    const replyPrs = [...seenPrs.values()].slice(-REPLY_PRS_MAX)

    sessions.push({
      id,
      start: first.ts,
      end: last.ts,
      date: localDate(first.ts),
      dates: Object.keys(rowsByDay),
      rows_by_day: rowsByDay,
      // 1 つだけ出す値は「値のある一番新しい行」のもの（#283）。`agents` / `branches` などの一覧は出てきた順のまま
      agent: (latestValue(items, (r) => r.agent) || 'unknown') as Agent,
      agents,
      repo: latestValue(items, (r) => r.repo),
      repos: repos.filter(Boolean),
      project: latestValue(items, rowProject),
      projects,
      remote: latestValue(items, (r) => r.remote),
      branch: latestValue(items, (r) => r.branch),
      branches: branches.filter(Boolean),
      host: latestValue(items, (r) => r.host),
      hosts,
      cwd: last.cwd ?? '',
      turns: turnRows.length,
      waiting,
      idle,
      last_kind: lastKind,
      title: clip(titleFull, TITLE_LEN),
      title_full: clip(titleFull, TITLE_FULL_LEN),
      // 合成（synth）が 1 本でもあれば synth（返信できない方に倒す）。それ以外は値のある一番新しい行の出どころ
      session_source: sources.includes('synth') ? 'synth' : (latestValue(items, (r) => r.session_source) as SessionSource),
      sources,
      last_text: clip(firstLine(lastTurn?.text ?? ''), 120),
      last_user_text: clip(firstLine(splitHandedReplies(lastInput?.user_text ?? '').text), 120),
      last_user_ts: lastInput?.ts ?? '',
      pane: typeof last.pane === 'string' ? last.pane : '',
      pid: typeof last.pid === 'number' && last.pid > 0 ? last.pid : 0,
      last_turn: lastTurn?.ts ?? '',
      last_turn_ts: lastTurn?.ts ?? '',
      model: lastModelRow?.model?.trim() ?? '',
      models,
      permission_mode: lastModeRow?.permission_mode?.trim() ?? '',
      ...(replyPrs.length > 0 ? { reply_prs: replyPrs } : {}),
    })
  }
  sessions.sort((a, b) => (a.end < b.end ? 1 : a.end > b.end ? -1 : 0))
  return sessions
}

export interface SessionFilter {
  /** リポジトリ（`Naturalclar/sai`）。主軸。**複数選べる**（#529。どれか 1 つに当たれば出す。空ならすべて） */
  projects?: readonly string[]
  /** worktree（git の toplevel の basename）。project の中をさらに絞る */
  repo?: string
  agent?: string
  date?: string
  /** どのマシンで記録されたか（#114） */
  host?: string
}

export function filterSessions(sessions: SessionSummary[], { projects = [], repo = '', agent = '', date = '', host = '' }: SessionFilter): SessionSummary[] {
  let result = sessions
  if (projects.length > 0) result = result.filter((s) => matchesProjects(projects, s.projects))
  if (repo) result = result.filter((s) => s.repos.includes(repo))
  if (agent) result = result.filter((s) => s.agents.includes(agent as Agent))
  if (date) result = result.filter((s) => s.dates.includes(date))
  if (host) result = result.filter((s) => s.hosts.includes(host))
  return result
}

export function facets(sessions: SessionSummary[]): Facets {
  const projects = new Set<string>()
  const repos = new Set<string>()
  const agents = new Set<Agent>()
  const dates = new Set<string>()
  const hosts = new Set<string>()
  for (const s of sessions) {
    for (const p of s.projects) projects.add(p)
    for (const r of s.repos) repos.add(r)
    for (const a of s.agents) agents.add(a)
    for (const d of s.dates) dates.add(d)
    for (const h of s.hosts) hosts.add(h)
  }
  return {
    projects: [...projects].sort(),
    repos: [...repos].sort(),
    agents: [...agents].sort(),
    dates: [...dates].sort().reverse(),
    hosts: [...hosts].sort(),
  }
}
