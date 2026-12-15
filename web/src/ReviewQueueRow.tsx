import type { ReviewItem } from './api'
import { agoLabel } from './prLabels'
import { reviewRef } from './reviewQueueLabels'

/**
 * レビュー待ちの 1 行（#933）。`repo#番号` は GitHub の PR へのリンク（写しの url。`https://github.com/` で始まるものだけサーバが通す）。
 * 解説（`brief_html`）は SAI からは配らないので、あることだけを印で出す（パスは title）
 */
export function ReviewQueueRow({ item, now }: { item: ReviewItem; now: number }) {
  const ref = reviewRef(item)
  return (
    <div className="pr-row review-row">
      <span className="pr-title">
        {item.url ? (
          <a className="num" href={item.url} target="_blank" rel="noopener noreferrer" title="Open in GitHub">
            {ref}
          </a>
        ) : (
          <span className="num">{ref}</span>
        )}{' '}
        {item.title ?? '（題名なし）'}
      </span>
      <span className="pr-meta">
        {item.kind && <span className="tag requested">{item.kind}</span>}
        {item.brief_html && (
          <span className="tag brief" title={`解説: ${item.brief_html}`}>
            解説あり
          </span>
        )}
        {item.author && <span className="author">{item.author}</span>}
        {item.updated_at && <span className="ago">{agoLabel(item.updated_at, now)}</span>}
      </span>
    </div>
  )
}
