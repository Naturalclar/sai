import type { ReviewSnapshotView } from './api'
import { agoLabel } from './prLabels'
import { observedLabel, reviewGroups, reviewStale, reviewState } from './reviewQueueLabels'
import { ReviewQueueRow } from './ReviewQueueRow'

/**
 * レビュー待ちの PR（#933）。手元の見張りが書いた写し（`GET /api/reviews`。MCP の `sai_reviews` と同じもの）を並べるだけ。
 * 既読・解説を回すといった操作は置かない。写しが無いときと、レビュー待ちが 0 件のときは別の文で出す
 */
export function ReviewQueue({ view, error }: { view: ReviewSnapshotView | null; error: string }) {
  if (!view) {
    return error ? (
      <div className="pr-repo review-queue">
        <h2>レビュー待ち</h2>
        <div className="none">取得失敗: {error}</div>
      </div>
    ) : null
  }
  if (reviewState(view) === 'missing') {
    return (
      <div className="pr-repo review-queue">
        <h2>レビュー待ち</h2>
        <div className="none">{view.note || '見張りの写しがありません'}</div>
        {error && <div className="none warn">読み直せませんでした: {error}</div>}
      </div>
    )
  }
  // 「何分前」「古い」は SAI が写しを読んだ時刻で数える（描画中に Date.now() を呼ばない。「更新」で読み直せば進む）
  const now = Date.parse(view.read_at)
  const stale = reviewStale(view.observed_at, now)
  const groups = reviewGroups(view.items)
  return (
    <div className="pr-repo review-queue">
      <h2>
        レビュー待ち<span className="n">{view.items.length}</span>
        <span className={`observed${stale ? ' stale' : ''}`} title={view.observed_at ?? undefined}>
          最終取得 {observedLabel(view.observed_at) || '不明'}
          {view.observed_at && `（${agoLabel(view.observed_at, now)}）`}
          {stale && '・古い'}
        </span>
      </h2>
      {error && <div className="none warn">読み直せませんでした（表示は前に読んだもの）: {error}</div>}
      {view.note && <div className="none warn">{view.note}</div>}
      {groups.length === 0 && <div className="none">レビュー待ちの PR はありません</div>}
      {groups.map((g) => (
        <div className="review-group" key={`group:${g.key}`}>
          <h3>
            {g.label}
            <span className="n">{g.items.length}</span>
          </h3>
          {g.items.map((it, i) => (
            // 番号も URL も無い項目は同じ鍵になりうるので、そのときだけ並びの位置で分ける
            <ReviewQueueRow key={it.number === null && it.url === null ? `review:${it.repo}:at${i}` : `review:${it.repo}#${it.number ?? ''}:${it.url ?? ''}`} item={it} now={now} />
          ))}
        </div>
      ))}
    </div>
  )
}
