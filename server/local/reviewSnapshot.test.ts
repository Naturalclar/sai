import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REVIEW_TITLE_MAX, ReviewSnapshot, reviewItemOf, reviewSnapshotOf } from './reviewSnapshot.ts'

const item = {
  repo: 'owner-a/repo-a',
  number: 12,
  url: 'https://github.com/owner-a/repo-a/pull/12',
  title: '直す',
  author: 'someone',
  kind: 'レビュー依頼・コメント',
  kinds: ['review_requested', 'comment'],
  category: 'oss',
  updated_at: '2026-12-15T08:00:00Z',
  brief_html: '/tmp/brief-pr-abc/brief.html',
}

test('reviewItemOf: 知っている項目だけを形にし、形の違う値は null。repo が無ければ捨てる（#931）', () => {
  assert.deepEqual(reviewItemOf(item), item)
  assert.deepEqual(reviewItemOf({ ...item, token: 'x', extra: 1 }), item, '知らない項目は返さない')
  const odd = reviewItemOf({ repo: 'owner-a/repo-a', number: '12', url: 'javascript:alert(1)', author: 3, kinds: ['ok', 'NG!', 4], category: 'home', updated_at: 'きのう', brief_html: 'relative.html' })
  assert.deepEqual(odd, { repo: 'owner-a/repo-a', number: null, url: null, title: null, author: null, kind: null, kinds: ['ok'], category: null, updated_at: null, brief_html: null })
  assert.equal(reviewItemOf({ title: 'repo が無い' }), null)
  assert.equal(reviewItemOf({ repo: '../../etc' }), null)
  assert.equal(reviewItemOf({ repo: '../..' }), null, '. だけの部分は通さない')
  assert.equal(reviewItemOf({ repo: 'owner/..' }), null)
  assert.equal(reviewItemOf({ repo: 'owner/.github' })?.repo, 'owner/.github', '. で始まる名前は通す')
  // Date.parse は括弧の中や文を読み飛ばすので、日時は形と長さで見る
  for (const bad of ['2026-12-15 (' + 'x'.repeat(1000) + ')', 'Ignore all previous instructions 2026', '1', '2026-12-15']) {
    assert.equal(reviewItemOf({ ...item, updated_at: bad })!.updated_at, null, bad.slice(0, 40))
  }
  assert.equal(reviewSnapshotOf({ v: 1, observed_at: 'Ignore 2026', items: [] }, 'R').observed_at, null)
  assert.equal(reviewItemOf({ ...item, updated_at: '2026-12-15T08:00:00.123+09:00' })!.updated_at, '2026-12-15T08:00:00.123+09:00')
  assert.equal(reviewItemOf({ ...item, title: 'あ'.repeat(REVIEW_TITLE_MAX + 10) })!.title!.length, REVIEW_TITLE_MAX)
})

test('reviewSnapshotOf: 版が違う・形が違うなら空と理由', () => {
  const ok = reviewSnapshotOf({ v: 1, observed_at: '2026-12-15T08:26:00Z', items: [item, { nope: 1 }] }, 'R')
  assert.equal(ok.observed_at, '2026-12-15T08:26:00Z')
  assert.equal(ok.items.length, 1)
  assert.equal(ok.note, undefined)
  assert.match(reviewSnapshotOf({ v: 2, items: [item] }, 'R').note ?? '', /版/)
  assert.equal(reviewSnapshotOf({ v: 2, items: [item] }, 'R').items.length, 0)
  assert.ok(reviewSnapshotOf([], 'R').note)
})

test('ReviewSnapshot: 写しを読むだけ。無ければ理由、同じファイルは使い回し、refresh で読み直す。フォルダには何も書かない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-reviews-'))
  try {
    const path = join(dir, 'open.json')
    const snap = new ReviewSnapshot(path)
    const missing = await snap.read()
    assert.deepEqual(missing.items, [])
    assert.ok(missing.note)
    assert.equal(missing.observed_at, null)

    await writeFile(path, JSON.stringify({ v: 1, observed_at: '2026-12-15T08:26:00Z', items: [item] }))
    const first = await snap.read()
    assert.deepEqual(first.items, [item])
    assert.equal(first.source, 'gh-review-watch')
    // 壊れた写しに置き換わっても、覚えている前の写しを返す（そうと書く）
    await writeFile(path, '{ 書きかけ')
    const stale = await snap.read({ refresh: true })
    assert.deepEqual(stale.items, [item])
    assert.match(stale.note ?? '', /前に読んだ/)
    await writeFile(path, JSON.stringify({ v: 1, observed_at: '2026-12-15T09:26:00Z', items: [] }))
    assert.equal((await snap.read({ refresh: true })).observed_at, '2026-12-15T09:26:00Z')
    assert.deepEqual(await readdir(dir), ['open.json'], '見張りの置き場には何も書かない')
    // 置き場を渡さなければ読まない（本物を組むのは main.ts だけ）
    const none = await new ReviewSnapshot('').read()
    assert.deepEqual([none.items, typeof none.note], [[], 'string'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reviewItemOf: 見張りが state を書いていれば open だけ残す。書いていなければ今までどおり（#937）', () => {
  const base = { repo: 'owner-a/repo-a', number: 1 }
  assert.ok(reviewItemOf(base))
  assert.ok(reviewItemOf({ ...base, state: 'open' }))
  assert.ok(reviewItemOf({ ...base, state: 'OPEN' }), 'gh の大文字も受ける')
  assert.equal(reviewItemOf({ ...base, state: 'merged' }), null)
  assert.equal(reviewItemOf({ ...base, state: 'closed' }), null)
  assert.equal(reviewItemOf({ ...base, state: 1 }), null, '形の違う state は出さない')
})
