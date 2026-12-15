import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prStateTag, showPrStateTag } from './prStateLabels.ts'

test('prStateTag: #番号と状態の言葉（#937）', () => {
  assert.deepEqual(prStateTag({ repo: 'owner-a/repo-a', number: 3, state: 'merged' }), { text: '#3 マージ済み', title: 'owner-a/repo-a#3 はマージ済みです' })
  assert.equal(prStateTag({ repo: 'owner-a/repo-a', number: 3, state: 'closed' }).text, '#3 クローズ')
  assert.equal(prStateTag({ repo: 'owner-a/repo-a', number: 3, state: 'open' }).text, '#3 open')
})

test('showPrStateTag: ブランチの PR の印と同じ番号なら出さない（#937）', () => {
  const info = { repo: 'owner-a/repo-a', number: 3, state: 'open' as const }
  assert.equal(showPrStateTag(undefined, null), false)
  assert.equal(showPrStateTag(info, null), true)
  assert.equal(showPrStateTag(info, { number: 3 }), false)
  assert.equal(showPrStateTag(info, { number: 4 }), true)
})
