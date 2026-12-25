// 同じマシンのエージェントを tsnet-node のノード（タグ付き）として SAI へ繋ぐ中継（feed/mcp/sai-mcp-tsnet.ts）。
// 本物の tailnet には入らない: tsnet のノードは偽物（TsnetLike）を渡し、/mcp は偽の HTTP サーバにする
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { MAX_LOCK_PATH_BYTES, acquireLock, parseOptions, runRelay, stopOnSignal, tagProblem, userLogLine } from '../../feed/mcp/sai-mcp-tsnet.ts'
import type { RelayOptions, TsnetLike } from '../../feed/mcp/sai-mcp-tsnet.ts'

const TARGET = 'https://sai.example.ts.net/mcp'
const TAGGED = { BackendState: 'Running', Self: { Tags: ['tag:agent-duet'] } }

let server: Server
let local: string
const posts: { headers: IncomingHttpHeaders; method?: string }[] = []

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { id?: unknown; method?: string }
      posts.push({ headers: req.headers, method: body.method })
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-t' })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }))
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'sai_room_threads' }] } })}\n\n`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  local = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const OPTS: RelayOptions = { target: TARGET, hostname: 'agent-duet', stateDir: '/unused', requireTag: 'tag:agent-duet', upTimeoutMs: 1000 }

/** 偽の tsnet のノード。status は途中で差し替えられる。fetch は送り先を記録して偽の /mcp に回す */
function fakeNode(status: unknown, up: () => Promise<void> = async () => undefined) {
  const node = { status, targets: [] as string[], closed: false }
  const ts: TsnetLike = {
    up,
    status: async () => node.status,
    fetch: async (input, init) => {
      node.targets.push(input)
      return fetch(local, init)
    },
    close: async () => {
      node.closed = true
    },
  }
  return { node, ts }
}

/** 中継を回す。1 通ずつ、前の返事が出てから次を流す（本物のクライアントと同じ順）。between は 1 通目の返事のあとに呼ぶ */
async function relay(ts: TsnetLike, lines: object[], between?: () => void) {
  const stdin = new PassThrough()
  const out: { id?: unknown; result?: unknown; error?: { message: string } }[] = []
  const done = runRelay(OPTS, ts, stdin, (m) => out.push(m as never))
  for (const [i, l] of lines.entries()) {
    stdin.write(JSON.stringify(l) + '\n')
    const want = out.length + 1
    for (let t = 0; t < 200 && out.length < want; t++) await new Promise((r) => setTimeout(r, 10))
    if (i === 0) between?.()
  }
  stdin.end()
  return { code: await done, out }
}

test('sai-mcp-tsnet: タグ付きのノードなら、ノードの fetch で Serve の URL に送り、セッション ID と版を以後に付ける', async () => {
  posts.length = 0
  const { node, ts } = fakeNode(TAGGED)
  const { code, out } = await relay(ts, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ])
  assert.equal(code, 0)
  assert.deepEqual(out[1]?.result, { tools: [{ name: 'sai_room_threads' }] })
  assert.deepEqual(node.targets, [TARGET, TARGET], 'ノードの fetch で Serve の URL に送る')
  assert.equal(posts[1]?.headers['mcp-session-id'], 'sess-t')
  assert.equal(posts[1]?.headers['mcp-protocol-version'], '2025-06-18')
  assert.ok(node.closed, '終わったらノードを閉じる')
})

test('sai-mcp-tsnet: 起動時にタグが無い・動いていない・入れないときは、何も送らずに 1 を返してノードを閉じる', async () => {
  const cases: [string, unknown, (() => Promise<void>) | undefined][] = [
    ['人のログイン', { BackendState: 'Running', Self: { Tags: [] } }, undefined],
    ['別のタグ', { BackendState: 'Running', Self: { Tags: ['tag:agent-dots'] } }, undefined],
    ['入れない', TAGGED, async () => Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))],
  ]
  for (const [name, status, up] of cases) {
    posts.length = 0
    const { node, ts } = fakeNode(status, up)
    const { code, out } = await relay(ts, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }])
    assert.equal(code, 1, name)
    assert.deepEqual([out.length, posts.length, node.targets.length], [0, 0, 0], `${name}: 何も送らない・書かない`)
    assert.ok(node.closed, `${name}: ノードを閉じる`)
  }
})

test('sai-mcp-tsnet: 動いている間にタグが外れたら（人のログインで入れ直されたら）、その要求は送らずにエラーで返す', async () => {
  posts.length = 0
  const { node, ts } = fakeNode(TAGGED)
  const { code, out } = await relay(
    ts,
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ],
    () => {
      node.status = { BackendState: 'Running', Self: { Tags: [] } }
    },
  )
  assert.equal(code, 0)
  assert.ok(out[0]?.result)
  assert.equal(out[1]?.id, 2)
  assert.match(out[1]?.error?.message ?? '', /tag:agent-duet が付いていません/)
  assert.deepEqual(
    posts.map((p) => p.method),
    ['initialize'],
  )
})

test('sai-mcp-tsnet: 引数は 3 つと https の /mcp が揃わないと断る', () => {
  const ok = ['--hostname', 'agent-duet', '--require-tag', 'tag:agent-duet', '--state-dir', '/tmp/x', TARGET]
  const parsed = parseOptions(ok)
  assert.ok(!('error' in parsed) && parsed.upTimeoutMs === 60_000, JSON.stringify(parsed))
  const bad: string[][] = [
    ['--hostname', 'agent-duet', TARGET],
    ['--hostname', 'a', '--require-tag', 'agent-duet', '--state-dir', '/tmp/x', TARGET],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', 'http://sai.example.ts.net/mcp'],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', 'https://sai.example.ts.net/api/room'],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', 'https://u@sai.example.ts.net/mcp'],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', TARGET, 'extra'],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', '--up-timeout', 'x', TARGET],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', '--up-timeout', '0.0015', TARGET],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', '--up-timeout', '0', TARGET],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', '--up-timeout', '2147484', TARGET],
    ['--hostname', 'a', '--require-tag', 'tag:a', '--state-dir', '/tmp/x', '--unknown', TARGET],
  ]
  for (const args of bad) assert.ok('error' in parseOptions(args), args.join(' '))
})

test('sai-mcp-tsnet: タグと状態の判定・ログイン用の URL を出さない', () => {
  assert.equal(tagProblem(TAGGED, 'tag:agent-duet'), null)
  assert.match(tagProblem({ BackendState: 'NeedsLogin', Self: { Tags: ['tag:agent-duet'] } }, 'tag:agent-duet') ?? '', /まだ tailnet に入っていません/)
  assert.match(tagProblem(null, 'tag:agent-duet') ?? '', /まだ tailnet に入っていません/)
  assert.match(tagProblem({ BackendState: 'Running' }, 'tag:agent-duet') ?? '', /付いていません/)
  const line = userLogLine('To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/a/abc123')
  assert.doesNotMatch(line, /login\.tailscale\.com/)
  assert.equal(userLogLine('tsnet running state path /x'), 'tsnet running state path /x')
})

test('sai-mcp-tsnet: 同じ state dir は 1 プロセスだけが使う。同時に取りに行っても片方だけ。外したあとは取り直せる', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smt-'))
  try {
    const release = await acquireLock(dir)
    await assert.rejects(acquireLock(dir), /別の中継/)
    await release()
    assert.ok(!existsSync(join(dir, 'relay.lock')), '外すとソケットのファイルも消える')
    const both = await Promise.allSettled([acquireLock(dir), acquireLock(dir)])
    assert.deepEqual(
      both.map((r) => r.status).sort(),
      ['fulfilled', 'rejected'],
      '同時に取りに行っても片方だけ',
    )
    for (const r of both) if (r.status === 'fulfilled') await r.value()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sai-mcp-tsnet: ロックを持ったプロセスが落ちて残ったソケットは、繋がらないので取り直す', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smt-'))
  try {
    const path = join(dir, 'relay.lock')
    // 別のプロセスでロックのソケットを開き、SIGKILL で落とす（ソケットのファイルだけが残る）
    const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(path)}, () => console.log('ready'))`], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()))
    await assert.rejects(acquireLock(dir), /別の中継/, '生きている間は取れない')
    const exited = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGKILL')
    await exited
    assert.ok(existsSync(path), 'ソケットのファイルが残っている')
    const release = await acquireLock(dir)
    await release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sai-mcp-tsnet: シグナルで止められたら、ノードを閉じてロックを外してから終わる（2 回目以降は何もしない）', async () => {
  const calls: string[] = []
  const stop = stopOnSignal(
    {
      close: async () => {
        calls.push('close')
      },
    },
    async () => {
      calls.push('release')
    },
    (code) => calls.push(`exit ${code}`),
  )
  await stop('SIGTERM')
  await stop('SIGTERM')
  assert.deepEqual(calls, ['close', 'release', 'exit 0'])
})

test('sai-mcp-tsnet: state dir が長すぎてロックのソケットのパスが上限を超えるときは、切り詰めずに断る', async () => {
  const dir = join(tmpdir(), 'x'.repeat(MAX_LOCK_PATH_BYTES))
  await assert.rejects(acquireLock(dir), /--state-dir が長すぎます/)
})

test('duet の Claude Code 設定: 使えるのはルームの 4 つと見回りの予定の 3 つ（作る・消すは人に聞く）だけで、claude.ai のコネクタ・プラグインと会話側の MCP、外へ届く・仕事を始める組み込みの道具は外す', () => {
  const settings = JSON.parse(readFileSync(new URL('../../feed/mcp/duet/settings.json', import.meta.url), 'utf-8')) as {
    disableClaudeAiConnectors?: boolean
    enableArtifact?: boolean
    syncClaudeAiPlugins?: boolean
    permissions: { allow: string[]; ask: string[]; deny: string[] }
  }
  assert.equal(settings.disableClaudeAiConnectors, true)
  assert.equal(settings.enableArtifact, false)
  assert.equal(settings.syncClaudeAiPlugins, false)
  assert.deepEqual(
    settings.permissions.allow,
    [...['threads', 'read', 'post', 'ack'].map((t) => `mcp__sai-duet__sai_room_${t}`), 'CronList'],
  )
  // ルームの投稿に釣られて予定を作らせないため、作る・消すは毎回人に聞く
  assert.deepEqual(settings.permissions.ask, ['CronCreate', 'CronDelete'])
  for (const rule of [
    'Bash', 'WebFetch', 'Artifact', 'Skill', 'Workflow', 'SendMessage', 'SendToProject', 'SendUserFile', 'PushNotification',
    'RemoteTrigger', 'ScheduleWakeup', 'SavePlugin',
    'mcp__claude_ai_*', 'mcp__claude-code-remote', 'mcp__Claude_Code_Remote', 'mcp__claude-artifacts', 'mcp__plugin_*',
  ]) {
    assert.ok(settings.permissions.deny.includes(rule), rule)
  }
  // deny は allow より強いので、sai-duet に当たる deny（mcp__* など）を書くとルームも使えなくなる
  assert.ok(!settings.permissions.deny.some((r) => r === '*' || r === 'mcp__*' || r.startsWith('mcp__sai-duet')))
  // deny は allow・ask より強いので、使うものが deny に残っていれば見回りは動かない
  for (const rule of [...settings.permissions.allow, ...settings.permissions.ask]) assert.ok(!settings.permissions.deny.includes(rule), rule)
  // 遅れて繋がる sai-duet を待つ・読み込む道具と、Duet からの依頼を読む道具は残す
  for (const keep of ['ToolSearch', 'WaitForMcpServers', 'ReadNotifications', 'FetchInboxMessage']) {
    assert.ok(!settings.permissions.deny.includes(keep), keep)
  }
})
