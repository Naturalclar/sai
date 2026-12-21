// エージェントがセッションを閉じる（アーカイブする）道具（#963。`sai_archive`）。引数の検査・閉じてよいかの判定・返す文の純粋関数だけを置く。
// **閉じてよい条件は #937 の自動アーカイブにそろえる**: 回っているもの（処理中・待ち・端末で作業中・預かり・頼まれ中）・自分自身・
// 別のマシン・リポジトリの解説で使い回しているセッションは閉じない。加えて、未コミットの変更・PR になっていないコミットがあるもの
// （`sai_sessions` の「空き」と同じ `holdingOf()` の答え）も閉じない。ただし作業ディレクトリを別のセッションと共有しているときは、
// git の状態はそのセッションのものと言えないので見ない（#964 のレビュー）。マージ前の PR があるだけ（`pr`）は閉じる（作業は PR に残っている）。
// 消さずにアーカイブにするだけなので（人が画面から戻せる）、人の承認ははさまない（#963 の「決めること」2）
import type { AgentArchiveResponse, ArchiveSkip, SessionHolding } from './types.ts'

/** エージェントに渡す道具の名前（`server/approvals/approve-mcp.ts` の `AGENT_TOOLS`） */
export const ARCHIVE_TOOL = 'sai_archive'

/** 1 回で渡せる数（#963 の「決めること」1）。超えたら 1 件も閉じない */
export const ARCHIVE_MAX = 50

/** 閉じなかった理由の短い文。持ち場（`HoldingWhy`）の分は `sai_sessions` の印と同じ語にする */
export const ARCHIVE_SKIP_LABEL: Record<ArchiveSkip, string> = {
  self: '自分自身',
  not_found: '見つからない（id か呼び名を sai_sessions で確かめてください）',
  ambiguous: '同じ呼び名のセッションが複数ある（id で選び直してください）',
  other_repo: '別のリポジトリのセッション',
  archived: 'もうアーカイブ済み',
  remote: '別のマシンのセッション（作りかけを確かめられない）',
  explain: 'リポジトリの PR の解説で使い回しているセッション',
  busy: '処理中',
  terminal: '端末で作業中',
  waiting: '待ち',
  queued: '預かりあり',
  asked: '頼まれ中',
  background: '裏で動作中',
  dirty: '未コミットの変更',
  unpushed: 'PR 前のコミット',
  pr_unknown: 'PR を確かめられず',
  unknown: '状態不明',
}

/** worktree の git の状態から来る理由（`sharedCwd` のときは見ない） */
const GIT_SKIPS: ReadonlySet<ArchiveSkip> = new Set(['dirty', 'unpushed', 'pr_unknown', 'unknown'])

/** 引数の `ids` を検査する。文字の配列で 1〜`ARCHIVE_MAX` 件。前後の空白を落とし、同じものは 1 つにする */
export function archiveIdsOf(raw: unknown): { ids: string[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'ids に、閉じるセッションの id か呼び名を配列で渡してください' }
  if (raw.length > ARCHIVE_MAX) return { error: `一度に閉じられるのは ${ARCHIVE_MAX} 件までです（${raw.length} 件渡されました。1 件も閉じていません）` }
  const ids: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string' || !v.trim()) return { error: 'ids は空でない文字の配列で渡してください（1 件も閉じていません）' }
    const id = v.trim()
    if (!ids.includes(id)) ids.push(id)
  }
  return { ids }
}

/**
 * 見つかった同じリポジトリのセッションを閉じてよいか。よければ空、だめなら理由。
 * `holding` は `sai_sessions` と同じ道（`holdingsOf()`）で組んだもの。組めなかったときは閉じない（`unknown`）。
 * `cwdGone` は作業ディレクトリがもう無い（worktree を消した）こと。そのときは git が読めず `unknown` になるが、
 * 失うものが残っていないので閉じる。
 * `sharedCwd` は同じ作業ディレクトリを別のセッションも使っていること。そのときの git の状態（未コミット・PR 前のコミット・
 * PR を確かめられず・状態不明）はそのセッションの作りかけとは言えない（同じ main の worktree で回した解説のセッションが、
 * 人がその worktree で進めたブランチのせいで全部止まる）ので、閉じない理由にしない。回っているものは今までどおり閉じない
 */
export function archiveSkipOf(input: { self: boolean; remote: boolean; explain: boolean; holding: SessionHolding | undefined; cwdGone: boolean; sharedCwd: boolean }): ArchiveSkip | '' {
  if (input.self) return 'self'
  if (input.remote) return 'remote'
  if (input.explain) return 'explain'
  const why = input.holding?.why ?? (input.holding?.free ? '' : 'unknown')
  if (why === '' || why === 'pr') return ''
  if (why === 'unknown' && input.cwdGone) return ''
  if (input.sharedCwd && GIT_SKIPS.has(why)) return ''
  return why
}

/** ツールの結果の文。閉じたものと、閉じなかったものを理由ごとにまとめる */
export function archiveResultText(body: AgentArchiveResponse): string {
  const who = (x: { asked: string; id?: string; name?: string }) => (x.id ? `${x.id}${x.name ? `「${x.name}」` : ''}` : x.asked)
  const lines: string[] = []
  lines.push(body.archived.length > 0 ? `アーカイブしました（${body.archived.length} 件）: ${body.archived.map(who).join(', ')}` : 'アーカイブしたものはありません')
  const groups = new Map<ArchiveSkip, string[]>()
  for (const s of body.skipped) groups.set(s.why, [...(groups.get(s.why) ?? []), who(s)])
  if (groups.size > 0) {
    lines.push(`閉じなかったもの（${body.skipped.length} 件）:`)
    for (const [why, list] of groups) lines.push(`- ${ARCHIVE_SKIP_LABEL[why]}: ${list.join(', ')}`)
  }
  if (body.archived.length > 0) lines.push('アーカイブは消すのではなく、人が画面から戻せます。新しい記録が届いたセッションは一覧に戻ります')
  return lines.join('\n')
}
