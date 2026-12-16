import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import type { PrRepo, PrsResponse } from '../../shared/types.ts'
import { pollSessionPrs, SESSION_PRS_MS } from './useSessionPrs.ts'

beforeEach(() => mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: SESSION_PRS_MS }))
afterEach(() => mock.timers.reset())

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/** 通信の完了とタブの切り替えをテストから操作する */
function start(hidden = false) {
  const tab = Object.assign(new EventTarget(), { hidden })
  const requests: { reply: (repo: string) => void; fail: () => void }[] = []
  const shown: PrRepo[][] = []
  const fetchPrs = () => new Promise<PrsResponse>((resolve, reject) => {
    requests.push({
      reply: (repo) => resolve({ rev: repo, available: true, repos: [{ repo, prs: [] }] }),
      fail: () => reject(new Error('通信失敗')),
    })
  })
  const stop = pollSessionPrs(tab, fetchPrs, (repos) => shown.push(repos))
  const hide = (value: boolean) => {
    tab.hidden = value
    tab.dispatchEvent(new Event('visibilitychange'))
  }
  return { requests, shown, hide, stop }
}

test('PR 一覧の応答が 60 秒を超えたら見切って取り直し、あとで返った古い応答では巻き戻らない（#941）', async () => {
  const { requests, shown, stop } = start()
  assert.equal(requests.length, 1)
  mock.timers.tick(SESSION_PRS_MS - 1)
  assert.equal(requests.length, 1, '見切るまでは重ねない')
  mock.timers.tick(1)
  assert.equal(requests.length, 2, '返らない 1 本で止まらない')
  requests[1]!.reply('repo-new')
  await flush()
  requests[0]!.reply('repo-old')
  await flush()
  assert.deepEqual(shown.map((repos) => repos[0]?.repo), ['repo-new'], '古い応答は捨てる')
  stop()
})

test('見切った古い応答が先に返れば出し、あとの新しい応答で置き換える', async () => {
  const { requests, shown, stop } = start()
  mock.timers.tick(SESSION_PRS_MS)
  assert.equal(requests.length, 2)
  requests[0]!.reply('repo-old')
  await flush()
  requests[1]!.reply('repo-new')
  await flush()
  assert.deepEqual(shown.map((repos) => repos[0]?.repo), ['repo-old', 'repo-new'])
  stop()
})

test('PR 一覧の定期取得は応答から 60 秒待つ。復帰後また隠れたら保留中の取得も行わない', async () => {
  const { requests, hide, stop } = start()
  mock.timers.tick(SESSION_PRS_MS - 1)
  assert.equal(requests.length, 1)
  requests[0]!.reply('repo-a')
  await flush()
  mock.timers.tick(SESSION_PRS_MS - 1)
  assert.equal(requests.length, 1)
  mock.timers.tick(1)
  assert.equal(requests.length, 2)
  hide(true)
  mock.timers.tick(SESSION_PRS_MS)
  hide(false)
  hide(true)
  requests[1]!.reply('repo-b')
  await flush()
  assert.equal(requests.length, 2)
  hide(false)
  assert.equal(requests.length, 3)
  stop()
})

test('非表示では取得せず、短いタブ切り替えでは間隔を縮めない。失敗しても前の一覧を保って再取得する', async () => {
  const { requests, shown, hide, stop } = start(true)
  await flush()
  mock.timers.tick(SESSION_PRS_MS)
  await flush()
  assert.equal(requests.length, 0)
  hide(false)
  requests[0]!.reply('repo-a')
  await flush()
  mock.timers.tick(SESSION_PRS_MS - 1)
  hide(true)
  hide(false)
  assert.equal(requests.length, 1)
  mock.timers.tick(1)
  assert.equal(requests.length, 2)
  requests[1]!.fail()
  await flush()
  assert.equal(shown.length, 1)
  mock.timers.tick(SESSION_PRS_MS)
  requests[2]!.reply('repo-b')
  await flush()
  assert.equal(shown.at(-1)?.[0]?.repo, 'repo-b')
  stop()
})

test('アンマウント後は遅い応答を捨て、予約済みの再取得もタブ復帰も無視する', async () => {
  const { requests, shown, hide, stop } = start()
  hide(true)
  mock.timers.tick(SESSION_PRS_MS - 1)
  hide(false)
  stop()
  requests[0]!.reply('repo-a')
  await flush()
  mock.timers.tick(SESSION_PRS_MS)
  hide(true)
  hide(false)
  assert.equal(requests.length, 1)
  assert.deepEqual(shown, [])
})
