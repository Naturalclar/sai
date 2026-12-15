import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ReviewItem, ReviewSnapshotView } from '../../shared/types.ts'
import { observedLabel, REVIEW_STALE_MS, reviewGroups, reviewRef, reviewStale, reviewState } from './reviewQueueLabels.ts'

const item = (over: Partial<ReviewItem>): ReviewItem => ({
  repo: 'owner-a/repo-a',
  number: 1,
  url: null,
  title: null,
  author: null,
  kind: null,
  kinds: [],
  category: null,
  updated_at: null,
  brief_html: null,
  ...over,
})
const view = (over: Partial<ReviewSnapshotView>): ReviewSnapshotView => ({ observed_at: null, read_at: '2026-12-15T09:00:00Z', source: 'gh-review-watch', items: [], ...over })

test('reviewGroups: 仕事 → OSS → その他の順、中は更新の新しい順、空の塊は出さない（#933）', () => {
  const groups = reviewGroups([
    item({ number: 1, category: 'oss', updated_at: '2026-12-14T00:00:00Z' }),
    item({ number: 2, category: null }),
    item({ number: 3, category: 'oss', updated_at: '2026-12-15T00:00:00Z' }),
  ])
  assert.deepEqual(
    groups.map((g) => [g.key, g.items.map((i) => i.number)]),
    [
      ['oss', [3, 1]],
      ['other', [2]],
    ],
  )
})

test('reviewState: 写しが無いのと、0 件の写しを分ける。壊れて前の写しを返したときは一覧のまま（#933）', () => {
  assert.equal(reviewState(view({ note: '見張りの写しがありません' })), 'missing')
  assert.equal(reviewState(view({ observed_at: '2026-12-15T08:00:00Z' })), 'list', '0 件の写し')
  assert.equal(reviewState(view({ observed_at: '2026-12-15T08:00:00Z', note: '読めないので前の写し' })), 'list')
  assert.equal(reviewState(view({})), 'list', '理由の無い写しは時刻が無くても一覧（「最終取得 不明・古い」で出る）')
})

test('reviewStale: 見張りは 1 時間ごと。2 時間を超えたら古い、時刻が読めなければ古い扱い（#933）', () => {
  const at = Date.parse('2026-12-15T08:00:00Z')
  assert.equal(reviewStale('2026-12-15T08:00:00Z', at + REVIEW_STALE_MS), false)
  assert.equal(reviewStale('2026-12-15T08:00:00Z', at + REVIEW_STALE_MS + 60_000), true)
  assert.equal(reviewStale(null, at), true)
})

test('reviewRef / observedLabel（#933）', () => {
  assert.equal(reviewRef(item({ number: 12 })), 'owner-a/repo-a#12')
  assert.equal(reviewRef(item({ number: null })), 'owner-a/repo-a')
  assert.match(observedLabel('2026-12-15T08:26:00Z'), /12\/15.*17:26/, 'Asia/Tokyo で出す')
  assert.equal(observedLabel(null), '')
})
