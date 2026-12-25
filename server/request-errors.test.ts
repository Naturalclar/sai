// どんなリクエストでもサーバを落とさない: 入口（`createApp()` の戻り）は必ず解決し、読めない宛先・途中の例外も応答か切断で終わる。
// `main.ts` は結果を待たないので、ここで投げるとプロセスごと終わる（本物のプロセスで見るのは main.test.ts）
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, targetUrl } from './app.ts'
import type { App } from './app.ts'
import { Approvals } from './approvals/approvals.ts'
import { Authenticator } from './auth.ts'
import type { WhoisInfo } from './auth.ts'
import { BuildFreshness } from './local/buildFreshness.ts'
import { FeedStore } from './rows/store.ts'

const LOGIN = 'me@example.com'
const BAD = ['//', '///', '//?x=1', '/\\', 'http://', 'http://[', '//a:b/', '//a:99999/', '//%00/']

let dir: string
let app: App
let server: Server
let port: number
/** 入口が投げたもの。1 つでもあれば、本物のサーバは落ちている */
const thrown: unknown[] = []
/** 次の応答だけ、本文を書くところで投げさせる */
let breakEnd = false

/** 書いたとおりの宛先を送る（fetch は宛先を直してしまう）。応答の全文を返す。何も返さずに切れたら空 */
const raw = (target: string, { method = 'GET', headers = {} }: { method?: string; headers?: Record<string, string> } = {}) =>
  new Promise<string>((resolve, reject) => {
    const lines = Object.entries({ Host: `127.0.0.1:${port}`, Connection: 'close', ...headers }).map(([k, v]) => `${k}: ${v}\r\n`)
    const socket = connect(port, '127.0.0.1', () => socket.write(`${method} ${target} HTTP/1.1\r\n${lines.join('')}\r\n`))
    let got = ''
    socket.setEncoding('utf-8')
    socket.setTimeout(5_000, () => socket.destroy(new Error(`返ってこない: ${method} ${target}`)))
    socket.on('data', (d: string) => (got += d))
    socket.on('error', reject)
    socket.on('close', () => resolve(got))
  })
const status = (response: string) => Number(/^HTTP\/1\.1 (\d+)/.exec(response)?.[1] ?? 0)

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sai-request-'))
  // capability の形が壊れた端末。身元の判定（どの try よりも前）で投げる
  const broken = { login: LOGIN, tagged: false, node: 'broken', caps: null } as unknown as WhoisInfo
  const runner = { running: () => false, snapshot: () => ({}), start: async () => {} }
  const terminal = { tmux: { run: async () => { throw new Error('unused') } }, ps: async () => '' }
  const auth = new Authenticator(async (addr) => (addr === '100.64.0.1' ? broken : null))
  app = createApp(new FeedStore(dir), join(dir, 'dist'), runner as never, new Approvals(), new BuildFreshness(join(dir, 'dist'), [], 0), undefined, auth, terminal)
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (breakEnd) {
      breakEnd = false
      res.end = () => { throw new Error('書けない') }
    }
    app(req, res).catch((err: unknown) => {
      thrown.push(err)
      res.destroy()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const at = server.address()
  port = typeof at === 'object' && at ? at.port : 0
})

after(async () => {
  app.dispose()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
})

test('targetUrl: 読めない宛先は null。読めるものは今までどおり', () => {
  for (const target of BAD) assert.equal(targetUrl(target), null, target)
  assert.equal(targetUrl(undefined)?.pathname, '/')
  assert.equal(targetUrl('/api/feed?days=3')?.searchParams.get('days'), '3')
  assert.equal(targetUrl('/%')?.pathname, '/%', '壊れた %-エンコードは URL としては読める（id の側で 400 にする）')
})

test('URL として読めない宛先は、どのメソッドでも 400 で、サーバは動いたまま', async () => {
  for (const target of BAD) {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
      assert.equal(status(await raw(target, { method, headers: { 'Content-Length': '0' } })), 400, `${method} ${target}`)
    }
  }
  // WebSocket への切り替えを頼まれても、普通のリクエストとして同じ入口を通る
  assert.equal(status(await raw('//', { headers: { Connection: 'Upgrade, close', Upgrade: 'websocket' } })), 400)
  assert.deepEqual(thrown, [])
  assert.equal(status(await raw('/api/health')), 200)
})

test('身元の判定のあたりで投げても 500 で返る', async () => {
  const response = await raw('/api/health', { headers: { 'Tailscale-User-Login': LOGIN, 'X-Forwarded-For': '100.64.0.1' } })
  assert.equal(status(response), 500)
  assert.deepEqual(thrown, [])
})

test('応答を書き始めたあとで投げたら、接続を切る（500 には書き換えられない）', async () => {
  breakEnd = true
  assert.doesNotMatch(await raw('/api/health'), /"ok":true/)
  assert.deepEqual(thrown, [])
  assert.equal(status(await raw('/api/health')), 200)
})
