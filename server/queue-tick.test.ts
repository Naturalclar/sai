// 預かった返信を、画面のポーリングを待たずにサーバのタイマーで回す（#949）。
// 立て直しで引き取った子の exit は受け取れないので、画面を開いていないと空きのセッションでも預かりが残っていた
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Replying, ReplyResponse } from '../shared/types.ts'
import { createApp } from './app.ts'
import { Approvals } from './approvals/approvals.ts'
import { Authenticator } from './auth.ts'
import { BuildFreshness } from './local/buildFreshness.ts'
import type { CodexApp } from './reply/codexAppServer.ts'
import type { ReplyCommand, Runner } from './reply/runner.ts'
import { localDate } from './rows/aggregate.ts'
import { row } from './rows/aggregate.test.ts'
import { FeedStore } from './rows/store.ts'

class FakeRunner implements Runner {
  started: { id: string; cmd: ReplyCommand }[] = []
  busy = new Map<string, Replying>()
  running(id: string) {
    return this.busy.has(id)
  }
  snapshot() {
    return Object.fromEntries(this.busy)
  }
  async start(id: string, cmd: ReplyCommand) {
    this.started.push({ id, cmd })
  }
}
const codexApp: CodexApp = {
  running: () => false,
  replying: () => ({}),
  snapshot: () => ({}),
  getApproval: () => undefined,
  async start() {},
  answer: () => ({ ok: false, status: 404, error: 'approval not found' }),
}

let dir: string
let work: string
const servers: Server[] = []

before(async () => {
  process.env.AGENT_FEED_HOST = 'testmac'
  dir = await mkdtemp(join(tmpdir(), 'sai-queue-tick-'))
  work = await mkdtemp(join(tmpdir(), 'sai-queue-tick-work-'))
})

after(async () => {
  for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

/** 置き場ごとに別のサーバを立てる（預かりは `reply-queue.json` に残るので、テストごとに置き場を分ける） */
const start = async (queueTickMs: number | undefined) => {
  const feedDir = await mkdtemp(join(dir, 'feed-'))
  const now = new Date()
  await writeFile(join(feedDir, `${localDate(now.toISOString())}.jsonl`), JSON.stringify(row(new Date(now.getTime() - 60_000), 'Q1', { repo: 'r', cwd: work, project: 'o/r', user_text: '見て', text: '見ました' })) + '\n')
  const runner = new FakeRunner()
  const app = createApp(new FeedStore(feedDir), join(feedDir, 'dist'), runner, new Approvals(), new BuildFreshness(join(feedDir, 'dist'), [], 0), undefined, new Authenticator(async () => null), {
    tmux: { run: async () => { throw new Error('unused') } },
    ps: async () => '',
    codexApp,
    loopTickMs: 0,
    ...(queueTickMs === undefined ? {} : { queueTickMs }),
  })
  const server = createServer((req, res) => void app(req, res))
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const post = (text: string) => fetch(`${base}/api/sessions/Q1%40r/reply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, queue: true }) })
  return { runner, post }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('預かりは、前のターンが終わったら画面のポーリングが無くてもタイマーで回る（#949）', async () => {
  const { runner, post } = await start(20)
  // 前のターン（立て直しで引き取った子など。exit は来ない）が回っている間に届いた
  runner.busy.set('Q1@r', { since: new Date().toISOString(), text: '前のターン' })
  const res = await post('あとで見て')
  assert.equal(res.status, 202)
  assert.equal(((await res.json()) as ReplyResponse).via, 'queued')
  await sleep(100)
  assert.equal(runner.started.length, 0, '回っている間は回さない')
  // 前のターンが終わった（exit は受け取らず、画面も開いていない）
  runner.busy.delete('Q1@r')
  for (let i = 0; i < 50 && runner.started.length === 0; i++) await sleep(20)
  assert.equal(runner.started.length, 1, 'タイマーが預かりを回す')
  assert.equal(runner.started[0]!.id, 'Q1@r')
})

test('既定（queueTickMs を渡さない）ではタイマーを立てない。回すのはポーリングのついでだけ（#949）', async () => {
  const { runner, post } = await start(undefined)
  runner.busy.set('Q1@r', { since: new Date().toISOString(), text: '前のターン' })
  assert.equal(((await (await post('あとで見て')).json()) as ReplyResponse).via, 'queued')
  runner.busy.delete('Q1@r')
  await sleep(150)
  assert.equal(runner.started.length, 0)
})
