import type { ReviewItem, ReviewSnapshotView } from './api'

/**
 * 見張りの写しにあるレビュー待ちの PR（#933）の並べ方。描画は `ReviewQueue.tsx`。
 * 写しは見張りが 1 時間ごとに書くので、2 時間を超えて書かれていなければ「古い」と出す（1 回の取りこぼしは許す）
 */
export const REVIEW_STALE_MS = 2 * 60 * 60 * 1000

export type ReviewGroupKey = 'work' | 'oss' | 'other'

export interface ReviewGroup {
  key: ReviewGroupKey
  label: string
  items: ReviewItem[]
}

const GROUPS: readonly { key: ReviewGroupKey; label: string }[] = [
  { key: 'work', label: '仕事' },
  { key: 'oss', label: 'OSS' },
  { key: 'other', label: 'その他' },
]

const time = (iso: string | null): number => {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : -Infinity
}

/** 仕事 → OSS → 分類の無いもの、の順の塊に分ける。塊の中は更新の新しい順。空の塊は落とす */
export function reviewGroups(items: readonly ReviewItem[]): ReviewGroup[] {
  return GROUPS.map(({ key, label }) => ({
    key,
    label,
    items: items.filter((it) => (it.category ?? 'other') === key).sort((a, b) => time(b.updated_at) - time(a.updated_at)),
  })).filter((g) => g.items.length > 0)
}

/**
 * 写しの状態。`missing` は写しが無い・読めない（見張りがまだ書いていない）、`list` は読めた（0 件でも `list`）。
 * 読めた写しのあとで壊れたときは、サーバが前の写しに理由（`note`）を付けて返すので `list` のまま理由も出す
 */
export function reviewState(view: ReviewSnapshotView): 'missing' | 'list' {
  return view.observed_at === null && view.items.length === 0 && view.note !== undefined ? 'missing' : 'list'
}

/** 最終取得から `REVIEW_STALE_MS` を超えたか。時刻が読めなければ古い扱い（新しいと言わない） */
export function reviewStale(observedAt: string | null, now: number): boolean {
  const t = time(observedAt)
  return !Number.isFinite(t) || now - t > REVIEW_STALE_MS
}

/** `owner/repo#12`。番号が無ければ repo だけ */
export function reviewRef(item: ReviewItem): string {
  return item.number === null ? item.repo : `${item.repo}#${item.number}`
}

/** 最終取得の時刻（`12/15 17:26`）。日付の切り方は記録と同じ Asia/Tokyo。読めなければ空 */
export function observedLabel(iso: string | null): string {
  const t = time(iso)
  if (!Number.isFinite(t)) return ''
  return new Date(t).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
