// ルームの起こし。偽の fetch と時計で、送り先・本文なし・歯止め・失敗しても投げないことを見る
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyRoom } from '../../shared/room.ts'
import type { RoomMessage, RoomState } from '../../shared/room.ts'
import { createServer } from 'node:http'
import { createApp } from '../app.ts'
import { FeedStore } from '../rows/store.ts'
import { RoomStore } from './room.ts'
import { ROOM_WAKE_TIMEOUT_MS, RoomWake, roomWakeFromEnv, roomWakeSetupFromEnv, roomWakeTargetsFromEnv, roomWakeUrl } from './roomWake.ts'
import type { RoomWakeClock, RoomWakeTarget } from './roomWake.ts'

const GROK: RoomWakeTarget = { roomAs: 'grokbot', url: 'https://hooks.example/grok', key: 'secret-key-value' }

function fakeClock(start = 1_000_000) {
  let now = start
  const jobs: { at: number; fn: () => void; cancelled: boolean }[] = []
  const clock: RoomWakeClock = {
    now: () => now,
    schedule: (fn, ms) => {
      const job = { at: now + ms, fn, cancelled: false }
      jobs.push(job)
      return { cancel: () => { job.cancelled = true } }
    },
  }
  const advance = async (ms: number) => {
    now += ms
    for (const job of jobs.filter((j) => !j.cancelled && j.at <= now)) {
      job.cancelled = true
      job.fn()
    }
    await Promise.resolve()
    await Promise.resolve()
  }
  return { clock, advance, now: () => now }
}

function captureFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = []
  const doFetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response('{}', { status })
  }) as typeof fetch
  return { calls, doFetch }
}

const posted = (over: Partial<RoomMessage> = {}): { message: RoomMessage; state: RoomState } => {
  const message: RoomMessage = { seq: 1, id: 'm1', thread: 't1', author: 'human', via: 'screen', at: '2026-12-20T01:00:00.000Z', text: '秘密の本文は送らない', ...over }
  const state: RoomState = { ...emptyRoom(), next_seq: message.seq + 1, threads: [{ id: 't1', title: '調べもの', created_at: message.at, created_by: message.author }], messages: [message] }
  return { message, state }
}

test('roomWakeFromEnv: 揃っていなければ null。HTTPS 以外と片方だけの設定は送らない', () => {
  assert.equal(roomWakeFromEnv({}), null)
  assert.deepEqual(roomWakeTargetsFromEnv({ SAI_ROOM_WAKE_GROKBOT_URL: 'https://hooks.example/g' }), [])
  assert.deepEqual(roomWakeTargetsFromEnv({ SAI_ROOM_WAKE_GROKBOT_KEY: 'k' }), [])
  assert.equal(roomWakeUrl('http://hooks.example/g'), null)
  assert.equal(roomWakeUrl('https://user:pass@hooks.example/g'), null)
  const targets = roomWakeTargetsFromEnv({
    SAI_ROOM_WAKE_GROKBOT_URL: ' https://hooks.example/g ',
    SAI_ROOM_WAKE_GROKBOT_KEY: ' k ',
    SAI_ROOM_WAKE_MUSE_URL: 'https://hooks.example/m',
    SAI_ROOM_WAKE_MUSE_KEY: 'm-key',
  })
  assert.deepEqual(targets.map((t) => t.roomAs).sort(), ['grokbot', 'muse'])
})

test('起動の控えは有効な名前だけ。片方だけ・HTTPS 以外は警告し、URL と鍵は書かない', () => {
  const logs: string[] = []
  assert.equal(roomWakeFromEnv({}, { log: (line) => logs.push(line) }), null)
  assert.deepEqual(logs, [])
  const setup = roomWakeSetupFromEnv({
    SAI_ROOM_WAKE_GROKBOT_URL: 'https://hooks.example/secret-path',
    SAI_ROOM_WAKE_GROKBOT_KEY: 'secret-key-value',
    SAI_ROOM_WAKE_MUSE_URL: 'https://hooks.example/muse',
    SAI_ROOM_WAKE_DOTS_URL: 'http://hooks.example/dots',
    SAI_ROOM_WAKE_DOTS_KEY: 'dots-secret',
  })
  assert.deepEqual(setup.targets.map((t) => t.roomAs), ['grokbot'])
  assert.ok(setup.notes.some((line) => line.includes('有効') && line.includes('grokbot')))
  assert.ok(setup.notes.some((line) => line.includes('muse') && line.includes('片方')))
  assert.ok(setup.notes.some((line) => line.includes('dots') && line.includes('HTTPS')))
  assert.ok(setup.notes.every((line) => !line.includes('secret') && !line.includes('hooks.example') && !line.includes('https://') && !line.includes('http://')))
  const started: string[] = []
  const wake = roomWakeFromEnv(
    { SAI_ROOM_WAKE_GROKBOT_URL: 'https://hooks.example/g', SAI_ROOM_WAKE_GROKBOT_KEY: 'k' },
    { log: (line) => started.push(line) },
  )
  assert.ok(wake)
  assert.deepEqual(started, ['ルームの起こしを有効にしました（grokbot）'])
  wake?.stop()
})

test('人の投稿で合図だけ送り、本文・鍵・URL はログに出さない。リダイレクトは追わない', async () => {
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const logs: string[] = []
  const wake = new RoomWake([GROK], { fetch: doFetch, clock, log: (line) => logs.push(line) })
  const { message, state } = posted()
  wake.note(message, state)
  await advance(0)
  await wake.settle()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, GROK.url)
  assert.equal(calls[0]!.init.redirect, 'error')
  assert.equal(calls[0]!.init.method, 'POST')
  const headers = calls[0]!.init.headers as Record<string, string>
  assert.equal(headers.Authorization, 'Bearer secret-key-value')
  assert.equal(headers['Content-Type'], 'application/json')
  const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>
  assert.equal(body.event, 'room.wake')
  assert.equal(body.v, 1)
  assert.equal(body.room_as, 'grokbot')
  assert.equal(body.thread, 't1')
  assert.equal('title' in body, false)
  assert.equal(JSON.stringify(body).includes('調べもの'), false)
  assert.equal(body.reason, 'human_post')
  assert.equal(body.last_author, 'human')
  assert.equal(body.cursor, 1)
  assert.equal(typeof body.wake_id, 'string')
  assert.equal('text' in body, false)
  assert.equal(JSON.stringify(body).includes('秘密の本文'), false)
  assert.ok(logs.every((line) => !line.includes('secret-key-value') && !line.includes(GROK.url) && !line.includes('秘密の本文') && !line.includes('Bearer')))
  wake.stop()
})

test('自分の投稿と、呼びかけの無いほかのエージェントの投稿では送らない。@all では送る', async () => {
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = new RoomWake([GROK], { fetch: doFetch, clock, debounceMs: 0, cooldownMs: 0 })
  const own = posted({ author: 'grokbot', via: 'mcp', text: '@all 自分' })
  wake.note(own.message, own.state)
  const other = posted({ author: 'muse', via: 'mcp', text: '独り言' })
  wake.note(other.message, other.state)
  await advance(0)
  await wake.settle()
  assert.equal(calls.length, 0)
  const mention = posted({ author: 'muse', via: 'mcp', text: '続きは @all で' })
  wake.note(mention.message, mention.state)
  await advance(0)
  await wake.settle()
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(String(calls[0]!.init.body)).reason, 'mention')
  wake.stop()
})

test('人の投稿は同じスレッドでも、デバウンスのあとなら 5 分待たずに送る', async () => {
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = new RoomWake([GROK], { fetch: doFetch, clock, debounceMs: 60_000, cooldownMs: 5 * 60_000, maxPerHour: 10 })
  const first = posted()
  wake.note(first.message, first.state)
  await advance(0)
  await wake.settle()
  assert.equal(calls.length, 1)
  const second = posted({ seq: 2, id: 'm2', text: '続き' })
  second.state.messages = [first.message, second.message]
  second.state.next_seq = 3
  wake.note(second.message, second.state)
  await advance(30_000)
  await wake.settle()
  assert.equal(calls.length, 1, 'デバウンス中はまだ送らない')
  await advance(30_000)
  await wake.settle()
  assert.equal(calls.length, 2, '人の投稿は 5 分待たない')
  assert.equal(JSON.parse(String(calls[1]!.init.body)).cursor, 2)
  assert.equal(JSON.parse(String(calls[1]!.init.body)).reason, 'human_post')
  wake.stop()
})

test('mention は同じスレッドの 5 分待ちが明けるまで送らない', async () => {
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = new RoomWake([GROK], { fetch: doFetch, clock, debounceMs: 0, cooldownMs: 5 * 60_000, maxPerHour: 10 })
  const first = posted({ author: 'muse', via: 'mcp', text: '@grokbot 一度目' })
  wake.note(first.message, first.state)
  await advance(0)
  await wake.settle()
  assert.equal(calls.length, 1)
  const second = posted({ seq: 2, id: 'm2', author: 'muse', via: 'mcp', text: '@grokbot 二度目' })
  second.state.messages = [first.message, second.message]
  second.state.next_seq = 3
  wake.note(second.message, second.state)
  await advance(60_000)
  await wake.settle()
  assert.equal(calls.length, 1, 'mention はクールダウン中')
  await advance(4 * 60_000)
  await wake.settle()
  assert.equal(calls.length, 2)
  assert.equal(JSON.parse(String(calls[1]!.init.body)).reason, 'mention')
  wake.stop()
})

test('1 時間の上限を超えたら、枠が空くまで送らない', async () => {
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = new RoomWake([GROK], { fetch: doFetch, clock, debounceMs: 0, cooldownMs: 0, maxPerHour: 2 })
  for (let i = 1; i <= 3; i++) {
    const p = posted({ seq: i, id: `m${i}`, thread: `t${i}` })
    p.state.threads = [{ id: `t${i}`, title: `題${i}`, created_at: p.message.at, created_by: 'human' }]
    p.message.thread = `t${i}`
    wake.note(p.message, p.state)
    await advance(0)
    await wake.settle()
  }
  assert.equal(calls.length, 2)
  await advance(3600_000)
  await wake.settle()
  assert.equal(calls.length, 3)
  wake.stop()
})

test('応答のあと body を捨て、送信の失敗は flush の外へ漏らさない', async () => {
  const { clock, advance } = fakeClock()
  let cancelled = 0
  const doFetch = (async () => {
    const res = new Response('{}', { status: 200 })
    const body = res.body
    if (body) {
      const cancel = body.cancel.bind(body)
      body.cancel = async (reason?: unknown) => {
        cancelled++
        return cancel(reason)
      }
    }
    return res
  }) as typeof fetch
  const wake = new RoomWake([GROK], { fetch: doFetch, clock })
  const { message, state } = posted()
  wake.note(message, state)
  await advance(0)
  await wake.settle()
  assert.equal(cancelled, 1)
  wake.stop()
})

test('送信が失敗しても投げず、ログに鍵を出さない。時間切れも同じ', async () => {
  const { clock, advance } = fakeClock()
  const logs: string[] = []
  const boom = (async () => {
    throw new Error(`connect ${GROK.url} Bearer ${GROK.key}`)
  }) as typeof fetch
  const wake = new RoomWake([GROK], { fetch: boom, clock, log: (line) => logs.push(line) })
  const { message, state } = posted()
  wake.note(message, state)
  await advance(0)
  await wake.settle()
  assert.ok(logs.some((line) => line.includes('送れませんでした')))
  assert.ok(logs.every((line) => !line.includes(GROK.key) && !line.includes(GROK.url) && !line.includes('Bearer')))

  const timeout = (async () => {
    const err = new Error('aborted')
    err.name = 'TimeoutError'
    throw err
  }) as typeof fetch
  const wake2 = new RoomWake([GROK], { fetch: timeout, clock, debounceMs: 0, log: (line) => logs.push(line) })
  wake2.note(message, state)
  await advance(0)
  await wake2.settle()
  assert.ok(logs.some((line) => line.includes('時間切れ')))
  assert.equal(ROOM_WAKE_TIMEOUT_MS, 15_000)
  wake.stop()
  wake2.stop()
})

test('RoomStore の投稿は、起こしが失敗しても成功する。送り直しでは起こさない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-room-wake-'))
  const { clock, advance } = fakeClock()
  let hits = 0
  const boom = (async () => {
    hits++
    throw new Error('nope')
  }) as typeof fetch
  const wake = new RoomWake([GROK], { fetch: boom, clock, debounceMs: 0, cooldownMs: 0 })
  const room = new RoomStore(join(dir, 'room.json'), Date.now, (message, state) => wake.note(message, state))
  const first = await room.post({ author: 'human', via: 'screen', title: '題', text: '本文', client_id: 'c1' })
  const again = await room.post({ author: 'human', via: 'screen', title: '題', text: '本文', client_id: 'c1' })
  assert.equal(first.repeated, false)
  assert.equal(again.repeated, true)
  await advance(0)
  await wake.settle()
  assert.equal(hits, 1)
  wake.stop()
  await rm(dir, { recursive: true, force: true })
})

test('画面の投稿でも起こす', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-room-wake-app-'))
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = new RoomWake([GROK], { fetch: doFetch, clock, debounceMs: 0, cooldownMs: 0 })
  const terminal = { tmux: { run: async () => { throw new Error('unused') } }, ps: async () => '', roomWake: wake }
  const app = createApp(new FeedStore(dir), join(dir, 'dist'), undefined, undefined, undefined, undefined, undefined, terminal)
  const server = createServer((req, res) => void app(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const res = await fetch(`${base}/api/room`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ title: '起こす', text: '人が書いた' }) })
  assert.equal(res.status, 200)
  await advance(0)
  await wake.settle()
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(String(calls[0]!.init.body)).reason, 'human_post')
  assert.equal(JSON.stringify(JSON.parse(String(calls[0]!.init.body))).includes('人が書いた'), false)
  wake.stop()
  app.dispose()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
})
