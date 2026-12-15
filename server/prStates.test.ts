// PR の状態（#937）。引く口は偽物で、gh には触らない。名前は作り物だけ
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RefState } from './git/prs.ts'
import { briefPrRef, PR_STATE_RECHECK_MS, prStateOf, PrStates } from './git/prStates.ts'

test('briefPrRef: /brief-pr <PR の URL> で始まる指示だけ（#937）', () => {
  assert.deepEqual(briefPrRef('/brief-pr https://github.com/owner-a/repo-a/pull/12'), { repo: 'owner-a/repo-a', number: 12 })
  assert.deepEqual(briefPrRef('/brief-pr https://github.com/owner-a/repo-a/pull/12 も見て'), { repo: 'owner-a/repo-a', number: 12 })
  assert.equal(briefPrRef('見て /brief-pr https://github.com/owner-a/repo-a/pull/12'), null, '先頭だけ')
  assert.equal(briefPrRef('/brief-pr https://github.com/owner-a/repo-a/issues/12'), null)
  assert.equal(briefPrRef('/brief-pr https://github.com/owner-a/repo-a/pull/12abc'), null)
  assert.equal(briefPrRef('/brief-pr https://example.com/owner-a/repo-a/pull/12'), null)
  assert.equal(briefPrRef(''), null)
})

test('prStateOf: open / マージ済み / マージせずに閉じた。issue・読めないものは null（#937）', () => {
  assert.equal(prStateOf({ kind: 'pr', closed_at: '', open: true }), 'open')
  assert.equal(prStateOf({ kind: 'pr', closed_at: '2026-12-01T00:00:00Z', open: false }), 'merged')
  assert.equal(prStateOf({ kind: 'pr', closed_at: '', open: false }), 'closed')
  assert.equal(prStateOf({ kind: 'issue', closed_at: '', open: true }), null)
  assert.equal(prStateOf(null), null)
})

test('PrStates: 待たずに前の状態を返し、裏で 1 本ずつ引く。閉じたものは引き直さない、open は間を置いて引き直す（#937）', async () => {
  let now = 1_000_000
  const calls: string[] = []
  const answer = new Map<string, RefState | null>()
  let inflight = 0
  let maxInflight = 0
  const states = new PrStates(async (repo, n) => {
    inflight++
    maxInflight = Math.max(maxInflight, inflight)
    calls.push(`${repo}#${n}`)
    await new Promise((r) => setTimeout(r, 1))
    inflight--
    return answer.get(`${repo}#${n}`) ?? null
  }, () => now)
  answer.set('o/r#1', { kind: 'pr', closed_at: '', open: true })
  answer.set('o/r#2', { kind: 'pr', closed_at: '2026-12-01T00:00:00Z', open: false })
  assert.equal(states.peek('o/r', 1), undefined, 'まだ引いていない')
  assert.equal(states.peek('o/r', 2), undefined)
  assert.equal(states.peek('o/r', 1), undefined, '同じものは列に 1 つ')
  await states.idle()
  assert.deepEqual(calls, ['o/r#1', 'o/r#2'])
  assert.equal(maxInflight, 1, '1 本ずつ')
  const v = states.version
  assert.equal(states.peek('o/r', 1), 'open')
  assert.equal(states.peek('O/R', 2), 'merged', '大文字小文字は見ない')
  await states.idle()
  assert.equal(calls.length, 2, '間が過ぎるまでは引き直さない')
  // 間が過ぎたら open は引き直す。閉じたものは引き直さない
  now += PR_STATE_RECHECK_MS
  answer.set('o/r#1', { kind: 'pr', closed_at: '', open: false })
  states.peek('o/r', 1)
  states.peek('o/r', 2)
  await states.idle()
  assert.deepEqual(calls, ['o/r#1', 'o/r#2', 'o/r#1'])
  assert.equal(states.peek('o/r', 1), 'closed')
  assert.ok(states.version > v, '変わったら版が進む')
})
