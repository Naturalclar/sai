// 同じマシンのエージェントを、2 つ目の tailscaled（タグ付き）の HTTP プロキシ越しに SAI へ繋ぐ形（feed/mcp/sai-mcp.mjs の --proxy）。
// 中継を子プロセスで立て、偽の tailscale（status --json）・偽の CONNECT プロキシ・偽の HTTPS の /mcp を相手にする
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { Server as HttpsServer } from 'node:https'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BRIDGE = fileURLToPath(new URL('../../feed/mcp/sai-mcp.mjs', import.meta.url))
const HOST = 'sai.test'
const TARGET = `https://${HOST}/mcp`

let dir: string
let mcp: HttpsServer
let proxy: Server
let proxyUrl: string
const connects: string[] = []
/** CONNECT で張ったトンネルの両端（server.close() は CONNECT のあとの socket を待つので、after で自分で閉じる） */
const tunnels = new Set<Duplex>()
const posts: { method?: string; session?: string }[] = []

/** 偽の tailscale。`--socket <sock> status --json` にだけ、そのときの status ファイルの中身を返す（途中で書き換えられる） */
function fakeTailscale(name: string, status: object): { bin: string; setStatus: (s: object) => void } {
  const bin = join(dir, name)
  const file = join(dir, `${name}.json`)
  const setStatus = (st: object) => writeFileSync(file, JSON.stringify(st))
  setStatus(status)
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--socket" ] && [ "$2" = "${join(dir, 'sock')}" ] && [ "$3" = "status" ] && [ "$4" = "--json" ]; then\n  cat "${file}"\n  exit 0\nfi\necho "unexpected: $*" >&2\nexit 3\n`)
  chmodSync(bin, 0o755)
  return { bin, setStatus }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sai-mcp-proxy-'))
  // sai.test の自己署名の証明書（子プロセスには NODE_EXTRA_CA_CERTS で信じさせる）
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`, '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
  mcp = createHttpsServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { id?: unknown; method?: string }
      posts.push({ method: body.method, session: req.headers['mcp-session-id'] as string | undefined })
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-p' })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }))
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'sai_room_threads' }] } })}\n\n`)
    })
  })
  await new Promise<void>((resolve) => mcp.listen(0, '127.0.0.1', resolve))
  const mcpPort = (mcp.address() as { port: number }).port
  // CONNECT を受けて、宛先を記録してから偽の /mcp に繋ぐ（本物は tailscaled の --outbound-http-proxy-listen）
  proxy = createServer((_req, res) => {
    res.writeHead(405)
    res.end()
  })
  proxy.on('connect', (req, client) => {
    connects.push(String(req.url))
    tunnels.add(client)
    const upstream = connect(mcpPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.pipe(client)
      client.pipe(upstream)
    })
    tunnels.add(upstream)
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
})

after(async () => {
  for (const s of tunnels) s.destroy()
  proxy.closeAllConnections()
  mcp.closeAllConnections()
  await new Promise<void>((resolve) => proxy.close(() => resolve()))
  await new Promise<void>((resolve) => mcp.close(() => resolve()))
  rmSync(dir, { recursive: true, force: true })
})

function run(args: string[], lines: object[]): Promise<{ out: object[]; code: number | null; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, 'cert.pem') } })
    let out = ''
    let err = ''
    child.stdout.on('data', (b: Buffer) => (out += b.toString('utf-8')))
    child.stderr.on('data', (b: Buffer) => (err += b.toString('utf-8')))
    child.on('close', (code) => resolve({ out: out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as object), code, err }))
    const [first, ...rest] = lines
    if (!first) return child.stdin.end()
    child.stdin.write(JSON.stringify(first) + '\n')
    const wait = setInterval(() => {
      if (!out.includes('\n') && child.exitCode === null) return
      clearInterval(wait)
      for (const l of rest) child.stdin.write(JSON.stringify(l) + '\n')
      child.stdin.end()
    }, 10)
  })
}

const proxyArgs = (bin: string) => ['--proxy', proxyUrl, '--tailscale-socket', join(dir, 'sock'), '--require-tag', 'tag:agent-duet', '--tailscale-bin', bin, TARGET]

test('sai-mcp.mjs --proxy: タグ付きのノードなら、プロキシに CONNECT して TLS を Serve まで通しで張り、セッション ID も付けて送る', async () => {
  connects.length = 0
  posts.length = 0
  const { bin } = fakeTailscale('ts-tagged', { BackendState: 'Running', Self: { Tags: ['tag:agent-duet'] } })
  const { out, code, err } = await run(proxyArgs(bin), [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ])
  assert.equal(code, 0, err)
  assert.equal(out.length, 2, JSON.stringify(out))
  assert.ok((out[1] as { result?: unknown }).result, JSON.stringify(out))
  assert.deepEqual((out[1] as { result: { tools: { name: string }[] } }).result.tools, [{ name: 'sai_room_threads' }])
  assert.deepEqual(connects, [`${HOST}:443`, `${HOST}:443`], '要求ごとに Serve の名前へ CONNECT する')
  assert.deepEqual(
    posts.map((p) => [p.method, p.session]),
    [
      ['initialize', undefined],
      ['tools/list', 'sess-p'],
    ],
  )
})

test('sai-mcp.mjs --proxy: ノードに求めたタグが無い・まだ動いていない・tailscale が読めないときは、何も送らずに 1 で終わる', async () => {
  const cases: [string, object | null, RegExp][] = [
    ['ts-human', { BackendState: 'Running', Self: { Tags: [] } }, /tag:agent-duet が付いていません/],
    ['ts-other', { BackendState: 'Running', Self: { Tags: ['tag:agent-dots'] } }, /tag:agent-duet が付いていません/],
    ['ts-login', { BackendState: 'NeedsLogin', Self: { Tags: ['tag:agent-duet'] } }, /まだ tailnet に入っていません/],
    ['ts-missing', null, /tailscale status を読めません/],
  ]
  for (const [name, status, message] of cases) {
    posts.length = 0
    connects.length = 0
    const bin = status ? fakeTailscale(name, status).bin : join(dir, 'no-such-tailscale')
    const { out, code, err } = await run(proxyArgs(bin), [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }])
    assert.equal(code, 1, `${name}: ${err}`)
    assert.match(err, message, name)
    assert.deepEqual(out, [], `${name}: 返事を書かない`)
    assert.deepEqual([posts.length, connects.length], [0, 0], `${name}: 何も送らない`)
  }
})

test('sai-mcp.mjs --proxy: 3 つ揃わない・tag: で始まらない・このマシンでないプロキシ・http の URL は、使い方を出して 2 で終わる', async () => {
  const sock = join(dir, 'sock')
  const bad: string[][] = [
    ['--proxy', 'http://127.0.0.1:18765', TARGET],
    ['--proxy', 'http://127.0.0.1:18765', '--tailscale-socket', sock, '--require-tag', 'agent-duet', TARGET],
    ['--proxy', 'http://192.0.2.1:18765', '--tailscale-socket', sock, '--require-tag', 'tag:agent-duet', TARGET],
    ['--proxy', 'http://[::1]:18765', '--tailscale-socket', sock, '--require-tag', 'tag:agent-duet', TARGET],
    ['--proxy', 'http://127.0.0.1:18765', '--tailscale-socket', sock, '--require-tag', 'tag:agent-duet', `http://${HOST}/mcp`],
  ]
  for (const args of bad) {
    const { code, err } = await run(args, [])
    assert.equal(code, 2, args.join(' '))
    assert.match(err, /使い方/)
  }
})

test('sai-mcp.mjs --proxy: 動いている間にノードのタグが外れたら（人のログインで入れ直されたら）、その要求は送らずにエラーで返す', async () => {
  connects.length = 0
  posts.length = 0
  const { bin, setStatus } = fakeTailscale('ts-relogin', { BackendState: 'Running', Self: { Tags: ['tag:agent-duet'] } })
  const child = spawn(process.execPath, [BRIDGE, ...proxyArgs(bin)], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, 'cert.pem') } })
  let out = ''
  let err = ''
  child.stdout.on('data', (b: Buffer) => (out += b.toString('utf-8')))
  child.stderr.on('data', (b: Buffer) => (err += b.toString('utf-8')))
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve))
  const lineCount = (n: number) =>
    new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (out.split('\n').filter(Boolean).length >= n || child.exitCode !== null) {
          clearInterval(t)
          resolve()
        }
      }, 10)
    })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
  await lineCount(1)
  setStatus({ BackendState: 'Running', Self: { Tags: [] } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
  await lineCount(2)
  child.stdin.end()
  assert.equal(await closed, 0, err)
  const lines = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: number; result?: unknown; error?: { message: string } })
  assert.ok(lines[0]?.result, '最初はタグ付きなので送る')
  assert.equal(lines[1]?.id, 2)
  assert.match(lines[1]?.error?.message ?? '', /tag:agent-duet が付いていません/)
  assert.deepEqual(
    posts.map((p) => p.method),
    ['initialize'],
    'タグが外れたあとの要求は送らない',
  )
  assert.equal(connects.length, 1)
})
