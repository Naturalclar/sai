// エージェントがセッションを閉じる道具（#963）の、引数の検査・閉じてよいかの判定・返す文
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ARCHIVE_MAX, archiveIdsOf, archiveResultText, archiveSkipOf } from './agentArchive.ts'

test('archiveIdsOf: 1〜ARCHIVE_MAX 件の空でない文字。前後の空白を落とし、同じものは 1 つにする（#963）', () => {
  assert.deepEqual(archiveIdsOf([' a@r ', 'b', 'a@r']), { ids: ['a@r', 'b'] })
  assert.ok('error' in archiveIdsOf([]))
  assert.ok('error' in archiveIdsOf('a@r'))
  assert.ok('error' in archiveIdsOf(['a', '  ']))
  assert.ok('error' in archiveIdsOf(['a', 3]))
  assert.deepEqual(archiveIdsOf(Array.from({ length: ARCHIVE_MAX }, (_, i) => `s${i}`)), { ids: Array.from({ length: ARCHIVE_MAX }, (_, i) => `s${i}`) })
  assert.ok('error' in archiveIdsOf(Array.from({ length: ARCHIVE_MAX + 1 }, (_, i) => `s${i}`)), '上限を超えたら全部断る（数えるのは重ねを落とす前）')
})

test('archiveSkipOf: 自分・別のマシン・解説のセッション・空きでない理由は閉じない。マージ前の PR があるだけ・作業ディレクトリが消えたものは閉じる（#963）', () => {
  const base = { self: false, remote: false, explain: false, holding: { free: true as const }, cwdGone: false, sharedCwd: false }
  assert.equal(archiveSkipOf(base), '')
  assert.equal(archiveSkipOf({ ...base, self: true }), 'self')
  assert.equal(archiveSkipOf({ ...base, remote: true }), 'remote')
  assert.equal(archiveSkipOf({ ...base, explain: true }), 'explain')
  for (const why of ['busy', 'terminal', 'waiting', 'queued', 'asked', 'background', 'dirty', 'unpushed', 'pr_unknown', 'unknown'] as const) {
    assert.equal(archiveSkipOf({ ...base, holding: { why } }), why, why)
  }
  assert.equal(archiveSkipOf({ ...base, holding: { why: 'pr', pr: { number: 1, checks: 'success' } } }), '', 'マージ前の PR があるだけなら、作業は PR に残っている')
  assert.equal(archiveSkipOf({ ...base, holding: undefined }), 'unknown', '組めなかったら閉じない')
  assert.equal(archiveSkipOf({ ...base, holding: {} }), 'unknown', '空きとも理由とも言えないなら閉じない')
  assert.equal(archiveSkipOf({ ...base, holding: { why: 'unknown' }, cwdGone: true }), '', '作業ディレクトリが無ければ失うものが無い')
  assert.equal(archiveSkipOf({ ...base, holding: { why: 'busy' }, cwdGone: true }), 'busy', '回っているものは、ディレクトリが無くても閉じない')
  // 作業ディレクトリを共有している（#964 のレビュー）: git の状態はそのセッションのものと言えないので見ない。回っているものは閉じない
  for (const why of ['dirty', 'unpushed', 'pr_unknown', 'unknown'] as const) assert.equal(archiveSkipOf({ ...base, holding: { why }, sharedCwd: true }), '', why)
  for (const why of ['busy', 'terminal', 'waiting', 'queued', 'asked', 'background'] as const) assert.equal(archiveSkipOf({ ...base, holding: { why }, sharedCwd: true }), why, why)
  assert.equal(archiveSkipOf({ ...base, self: true, sharedCwd: true }), 'self')
})

test('archiveResultText: 閉じたものと、閉じなかったものを理由ごとにまとめる（#963）', () => {
  const text = archiveResultText({
    archived: [{ asked: 'a', id: 'a@r', name: '解説 A' }],
    skipped: [
      { asked: 'b@r', id: 'b@r', name: 'B', why: 'dirty' },
      { asked: 'c@r', id: 'c@r', name: 'C', why: 'dirty' },
      { asked: 'x', why: 'not_found' },
    ],
  })
  assert.match(text, /アーカイブしました（1 件）: a@r「解説 A」/)
  assert.match(text, /閉じなかったもの（3 件）/)
  assert.match(text, /- 未コミットの変更: b@r「B」, c@r「C」/)
  assert.match(text, /- 見つからない[^\n]*: x/)
  assert.match(archiveResultText({ archived: [], skipped: [] }), /アーカイブしたものはありません/)
})
