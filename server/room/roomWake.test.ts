// ルームの起こし。偽の fetch と時計で、送り先・本文なし・歯止め・失敗しても投げないことを見る
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyRoom } from '../../shared/room.ts'
import type { RoomMessage, RoomPostResponse, RoomState } from '../../shared/room.ts'
import { createServer } from 'node:http'
import { createApp } from '../app.ts'
import { Authenticator } from '../auth.ts'
import { MCP_CAP } from '../mcp/access.ts'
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

test('従来の dots Webhook は画面からの一般投稿で従来の JSON を送る', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-room-wake-app-'))
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = roomWakeFromEnv({ SAI_ROOM_WAKE_DOTS_URL: 'https://hook.invalid/old', SAI_ROOM_WAKE_DOTS_KEY: 'old-key' }, { fetch: doFetch, clock })!
  const terminal = { tmux: { run: async () => { throw new Error('unused') } }, ps: async () => '', roomWake: wake }
  const app = createApp(new FeedStore(dir), join(dir, 'dist'), undefined, undefined, undefined, undefined, undefined, terminal)
  const server = createServer((req, res) => void app(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    app.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })
  const addr = server.address()
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const res = await fetch(`${base}/api/room`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ title: '起こす', text: '人が書いた' }) })
  assert.equal(res.status, 200)
  await advance(0)
  await wake.settle()
  assert.equal(calls.length, 1)
  const { message } = await res.json() as RoomPostResponse
  const payload = JSON.parse(String(calls[0]!.init.body))
  assert.match(payload.wake_id, /^[a-f0-9-]{36}$/)
  assert.deepEqual(payload, { event: 'room.wake', v: 1, wake_id: payload.wake_id, room_as: 'dots', thread: message.thread, cursor: message.seq, reason: 'human_post', last_author: 'human', at: message.at })
  assert.equal(calls[0]!.url, 'https://hook.invalid/old')
  assert.equal(new Headers(calls[0]!.init.headers).get('Authorization'), 'Bearer old-key')
})

test('dots の連投は 60 秒で 1 通。待つ間に消えた・閉じた・既読の投稿を外す', async (t) => {
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = roomWakeFromEnv({ SAI_ROOM_WAKE_DOTS_GMAIL_URL: 'https://mail.invalid', SAI_ROOM_WAKE_DOTS_GMAIL_KEY: 'fixture' }, { clock, fetch: doFetch })!
  t.after(() => wake.stop())
  let state = emptyRoom()
  const post = (seq: number) => {
    const { message, state: next } = posted({ id: String(seq), seq, author: 'muse', text: '@dots 合成データ' })
    state = { ...next, messages: [...state.messages, message] }
    wake.note(message, state, async () => state)
  }
  const tick = async (ms: number) => { await advance(ms); await wake.settle() }
  post(1)
  await tick(0)
  assert.equal(calls.length, 1)
  post(2)
  post(3)
  state.messages = state.messages.filter((m) => m.id !== '3')
  await tick(59_999)
  assert.equal(calls.length, 1)
  await tick(1)
  assert.equal(calls.length, 2, '最後の候補が消えても、その前の未読で起こす')
  post(4)
  state.threads[0]!.closed_at = state.messages[0]!.at
  await tick(60_000)
  assert.equal(calls.length, 2)
  post(5)
  state.reads.dots = { all: 5, threads: {} }
  await tick(60_000)
  assert.equal(calls.length, 2)
  post(6)
  state.messages = state.messages.filter((m) => m.id !== '6')
  await tick(60_000)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((c) => JSON.parse(String(c.init.body))), Array(2).fill({ subject: 'SAI room wake', text: 'SAI room wake' }))
})

test('画面と MCP の投稿から固定メール中継まで。通知と毎時の読みが重なっても返信と既読は一度分', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-dots-mail-'))
  const { clock, advance } = fakeClock()
  const relay = 'https://relay.invalid/dots'
  const mail: unknown[] = []
  const requests: { url: string; authorization: string | null }[] = []
  const logs: string[] = []
  const wake = roomWakeFromEnv({
    SAI_ROOM_WAKE_DOTS_URL: 'https://hook.invalid/old', SAI_ROOM_WAKE_DOTS_KEY: 'old-key',
    SAI_ROOM_WAKE_DOTS_GMAIL_URL: relay, SAI_ROOM_WAKE_DOTS_GMAIL_KEY: 'fixture-token',
  }, {
    clock, log: (line) => logs.push(line),
    fetch: async (url, init) => {
      requests.push({ url: String(url), authorization: new Headers(init?.headers).get('Authorization') })
      mail.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: mail.length === 1 ? 200 : 503 })
    },
  })!
  const auth = new Authenticator(async (addr) => {
    const who = addr === '100.64.0.1' ? 'dots' : addr === '100.64.0.2' ? 'muse' : null
    return who ? { login: '', tagged: true, node: who, caps: { [MCP_CAP]: [{ tools: ['room'], room_as: who }] } } : null
  })
  const app = createApp(new FeedStore(dir), join(dir, 'dist'), undefined, undefined, undefined, undefined, auth, {
    roomWake: wake, tmux: { run: async () => { throw new Error('unused') } }, ps: async () => '',
  })
  const server = createServer((req, res) => void app(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    app.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`
  const mcp = async (name: string, args: object, device = '100.64.0.1') => {
    const res = await fetch(base + '/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': device },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const { result } = await res.json() as { result: { isError?: boolean; content: [{ text: string }] } }
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const tick = async (ms: number) => { await advance(ms); await wake.settle() }
  const res = await fetch(base + '/api/room', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '題の見本', text: '@dots 本文の見本' }),
  })
  assert.equal(res.status, 200)
  const { message } = await res.json() as RoomPostResponse
  await tick(0)
  const fixed = { subject: 'SAI room wake', text: 'SAI room wake' }
  assert.deepEqual(mail, [fixed])
  const read = () => mcp('sai_room_read', { thread: message.thread, unread: true })
  const [event, hourly] = await Promise.all([read(), read()])
  for (const page of [event, hourly]) {
    assert.equal(page.you, 'dots')
    assert.equal(page.messages.length, 1)
    assert.equal(page.messages[0].id, message.id)
    assert.equal(page.messages[0].addressed, true)
  }
  const reply = (source: { thread: string; id: string }, text: string, prefix = 'dots-reply') => {
    return mcp('sai_room_post', { thread: source.thread, text, reply_to: source.id, client_id: `${prefix}:${source.id}` })
  }
  const replies = await Promise.all([reply(event.messages[0], '@dots 確認済み'), reply(hourly.messages[0], '@dots 受け取りました', 'dots-watch')])
  assert.deepEqual(replies.map((r) => r.posted).sort(), [false, true])
  assert.equal(replies[0].id, replies[1].id)
  const target = event.messages[0]
  const scoped = { thread: target.thread, cursor: target.cursor }
  await Promise.all([mcp('sai_room_ack', { ...scoped, addressed_only: true }), mcp('sai_room_ack', scoped)])
  assert.deepEqual((await read()).messages, [])
  await tick(60_000)
  assert.equal(mail.length, 1, 'dots 自身の投稿と二重の既読は通知しない')

  const general = await fetch(base + '/api/room', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ thread: message.thread, text: '@all 一般の連絡' }),
  })
  assert.equal(general.status, 200)
  await tick(0)
  assert.equal(mail.length, 1)
  const ordinary = await read()
  assert.equal(ordinary.messages[0].addressed, false)
  const generalId = ordinary.messages[0].id

  const direct = { thread: message.thread, text: '直接の返事', reply_to: replies[0].id, client_id: 'fixture-reply' }
  const first = await mcp('sai_room_post', direct, '100.64.0.2')
  assert.equal(first.posted, true)
  await tick(0)
  assert.deepEqual(mail, [fixed, fixed])
  assert.ok(logs.some((line) => line.includes('HTTP 503')))
  assert.ok(logs.every((line) => !line.includes(relay) && !line.includes('fixture-token')))
  assert.equal((await mcp('sai_room_post', direct, '100.64.0.2')).posted, false)
  await tick(60_000)
  assert.equal(mail.length, 2, '投稿の再送では中継を再度呼ばない')
  const fallback = await read()
  assert.deepEqual(fallback.messages.map((m: { id: string; addressed: boolean }) => [m.id, m.addressed]), [[generalId, false], [first.id, true]])
  const deleted = await fetch(`${base}/api/room/messages/${replies[0].id}`, { method: 'DELETE', headers: { Origin: base } })
  assert.equal(deleted.status, 200)
  await assert.rejects(reply(fallback.messages[1], '遅れて書いた返信'), /現在 dots 宛ての未読ではありません/)
  assert.equal((await read()).messages[1].addressed, false)
  const mention = await mcp('sai_room_post', { ...direct, client_id: 'mention-deleted-parent', text: '@dots 別の呼びかけ' }, '100.64.0.2')
  await tick(0)
  assert.deepEqual(mail, [fixed, fixed, fixed])
  assert.deepEqual(requests, Array(3).fill({ url: relay, authorization: 'Bearer fixture-token' }))
  const latest = (await read()).messages.at(-1)
  assert.equal(latest.id, mention.id)
  assert.equal(latest.addressed, true)
})

test('従来の dots Webhook は人・名指し・@all が対象。60 秒、mention の 5 分、毎時 10 回を維持する', async (t) => {
  const { clock, advance } = fakeClock()
  const { calls, doFetch } = captureFetch()
  const wake = roomWakeFromEnv({ SAI_ROOM_WAKE_DOTS_URL: 'https://hook.invalid', SAI_ROOM_WAKE_DOTS_KEY: 'fixture' }, { clock, fetch: doFetch })!
  t.after(() => wake.stop())
  let seq = 0
  const post = (author: RoomMessage['author'], text: string, reply_to?: string) => {
    seq++
    const { state, message } = posted({ seq, id: String(seq), author, text, ...(reply_to ? { reply_to } : {}) })
    state.messages.unshift({ ...message, id: 'parent', author: 'dots' })
    wake.note(message, state)
  }
  const tick = async (ms: number) => { await advance(ms); await wake.settle() }
  post('dots', '@all')
  post('muse', '直接返信だけ', 'parent')
  await tick(0)
  assert.equal(calls.length, 0)
  post('human', '一般の投稿')
  await tick(0)
  post('human', '@dots')
  post('human', '続き')
  await tick(59_999)
  assert.equal(calls.length, 1)
  await tick(1)
  assert.equal(JSON.parse(String(calls[1]!.init.body)).cursor, seq)
  post('muse', '@all')
  await tick(299_999)
  assert.equal(calls.length, 2)
  await tick(1)
  assert.equal(JSON.parse(String(calls[2]!.init.body)).reason, 'mention')
  post('muse', '@dots')
  await tick(300_000)
  assert.equal(calls.length, 4)
  for (let i = 0; i < 7; i++) {
    post('human', '一般の続き')
    await tick(60_000)
  }
  assert.equal(calls.length, 10)
  await tick(2_520_000)
  assert.equal(calls.length, 11)
})

test('Gmail 設定が不完全なら dots の送信は止める。他のエージェントの設定は使える', () => {
  const legacy = { SAI_ROOM_WAKE_DOTS_URL: 'https://hook.invalid', SAI_ROOM_WAKE_DOTS_KEY: 'old-key', SAI_ROOM_WAKE_MUSE_URL: 'https://muse.invalid', SAI_ROOM_WAKE_MUSE_KEY: 'fixture' }
  for (const invalid of [
    { SAI_ROOM_WAKE_DOTS_GMAIL_URL: 'https://mail.invalid' },
    { SAI_ROOM_WAKE_DOTS_GMAIL_KEY: 'mail-key' },
    { SAI_ROOM_WAKE_DOTS_GMAIL_URL: 'http://mail.invalid', SAI_ROOM_WAKE_DOTS_GMAIL_KEY: 'mail-key' },
  ]) {
    const { targets, notes } = roomWakeSetupFromEnv({ ...legacy, ...invalid })
    assert.deepEqual(targets.map((target) => target.roomAs), ['muse'])
    assert.ok(notes.some((line) => line.includes('Gmail') && line.includes('送りません')))
    assert.ok(notes.every((line) => !line.includes('.invalid') && !line.includes('mail-key')))
  }
})
