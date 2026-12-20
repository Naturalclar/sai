import { test } from 'node:test'
import assert from 'node:assert/strict'
import { iconHistoryQuery, nextRemoval } from './iconHistory.ts'

test('iconHistoryQuery: セッション・自分・ルームのエージェント', () => {
  assert.equal(iconHistoryQuery({ kind: 'session', id: 'A@o/r' }), 'id=A%40o%2Fr')
  assert.equal(iconHistoryQuery({ kind: 'profile' }), 'profile=1')
  assert.equal(iconHistoryQuery({ kind: 'room', agent: 'duet' }), 'room=duet')
})

test('nextRemoval: 同じものを 2 回押したときだけ消す（#465）', () => {
  assert.deepEqual(nextRemoval(null, 'a'), { confirming: 'a', remove: false })
  assert.deepEqual(nextRemoval('a', 'a'), { confirming: null, remove: true })
  assert.deepEqual(nextRemoval('a', 'b'), { confirming: 'b', remove: false }, '別のものは、そちらの 1 回目')
})
