// Posting from local scripts (feed/mcp/sai-room-post.ts) and the relay socket that accepts the post (handover in sai-mcp-tsnet.ts).
// Never touches a tailnet: the room is a real RoomStore in a temporary folder, and the tsnet node is left out
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { handOver, readReply, send } from '../../feed/mcp/sai-room-post.ts'
import { acquireLock, acquireLockSoon, handover, parseHandover } from '../../feed/mcp/sai-mcp-tsnet.ts'
import type { RelayOptions } from '../../feed/mcp/sai-mcp-tsnet.ts'
import type { BridgeFetch } from '../../feed/mcp/sai-mcp.mjs'
import { RoomStore } from '../room/room.ts'
import type { McpAccess } from './access.ts'
import { handleRpc } from './protocol.ts'
import { roomTools } from './roomTools.ts'

const TARGET = 'https://sai.example.ts.net/mcp'
const post = (text: string) => ({ title: 'Morning report', text, client_id: 'morning:2026-01-05' })

let dir: string
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'srp-'))
})
after(() => rmSync(dir, { recursive: true, force: true }))

/** The real room as seen from a device with the duet tag (only HTTP and whois are left out) */
function room(at: string) {
  const store = new RoomStore(join(at, 'room.json'))
  const access = { scopes: new Set(['room']), roomAs: 'duet' } as unknown as McpAccess
  const send: BridgeFetch = async (target, init) => {
    assert.equal(target, TARGET)
    const reply = await handleRpc(JSON.parse(init.body), roomTools(store, access, async () => undefined), access.scopes)
    return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } })
  }
  return { store, send }
}
const config = (stateDir: string): RelayOptions => ({ target: TARGET, stateDir, hostname: 'agent-duet', requireTag: 'tag:agent-duet', upTimeoutMs: 1000 })

test('a post handed to a running relay appears as duet; the same client_id is not written again, even with different text', async () => {
  const state = mkdtempSync(join(dir, 'run-'))
  const { store, send: toRoom } = room(state)
  let ready: (f: BridgeFetch) => void = () => undefined
  const release = await acquireLock(state, handover(TARGET, new Promise((resolve) => (ready = resolve))))
  try {
    const first = send(config(state), post('16'))
    setTimeout(() => ready(toRoom), 30)
    assert.equal(await first, 'posted', 'waits for the node to come up, then sends')
    assert.equal(await send(config(state), post('16')), 'already')
    assert.equal(await send(config(state), post('17')), 'already')
    const { messages, threads } = await store.current()
    assert.deepEqual(messages.map((m) => [m.author, m.text]), [['duet', '16']])
    assert.equal(threads[0]?.title, 'Morning report')
    // Other relays are still refused while this one is in use (the check only connects, and nothing happens)
    await assert.rejects(acquireLock(state), /別の中継/)
  } finally {
    await release()
  }
})

test('the relay socket accepts nothing but one new post, and releasing it closes open connections', async () => {
  const one = { title: 't', text: 'x', client_id: 'c' }
  assert.deepEqual(parseHandover(JSON.stringify({ post: { ...one, thread: 'th', reply_to: 'r' } })), one, 'drops everything but the three fields')
  for (const bad of ['', 'x', 'null', '{}', JSON.stringify({ post: { ...one, title: '' } }), JSON.stringify({ post: { title: 't', text: 'x' } }), JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sai_room_read' } })]) {
    assert.equal(parseHandover(bad), null, bad)
  }
  const state = mkdtempSync(join(dir, 'sock-'))
  let sent = 0
  const release = await acquireLock(state, handover(TARGET, Promise.resolve(async () => (sent++, Promise.reject(new Error('unused'))))))
  const sock = connect(join(state, 'relay.lock'))
  const reply = new Promise<string>((resolve) => sock.once('data', (d) => resolve(String(d))))
  sock.write('{"method":"tools/list"}\n')
  assert.match(await reply, /only one line/)
  assert.equal(sent, 0)
  const idle = connect(join(state, 'relay.lock'))
  await new Promise<void>((resolve) => idle.once('connect', () => resolve()))
  const closed = new Promise<void>((resolve) => idle.once('close', () => resolve()))
  await release()
  await closed
  // If SAI stays unreachable after the retries, the error comes back in the response
  const again = await acquireLock(state, handover(TARGET, Promise.resolve(async () => Promise.reject(new Error('unreachable')))))
  await assert.rejects(send(config(state), post('1'), undefined, 1), /unreachable/)
  await again()
  // An old relay that does not accept posts closes the connection at once
  const old = await acquireLock(state)
  await assert.rejects(handOver(state, post('1')), /old one/)
  await old()
})

test('starts a relay once if none is running and ends it afterwards; throws if it does not start', async () => {
  const state = mkdtempSync(join(dir, 'once-'))
  const relayUrl = new URL('../../feed/mcp/sai-mcp-tsnet.ts', import.meta.url).href
  const relay = join(state, 'relay.mjs')
  // The real relay without tsnet. Ends when stdin closes
  writeFileSync(
    relay,
    `import { acquireLock, handover, parseOptions } from ${JSON.stringify(relayUrl)}
const o = parseOptions(process.argv.slice(2))
const reply = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ posted: o.target === ${JSON.stringify(TARGET)} && o.requireTag === 'tag:agent-duet' }) }] } }
const release = await acquireLock(o.stateDir, handover(o.target, Promise.resolve(async () => new Response(JSON.stringify(reply)))))
process.stdin.resume().on('end', async () => { await release(); process.exit(0) })
`,
  )
  assert.equal(await send(config(state), post('3'), relay), 'posted')
  await (await acquireLock(state))()
  const broken = join(state, 'broken.mjs')
  writeFileSync(broken, 'process.exit(1)\n')
  await assert.rejects(send(config(state), post('3'), broken), /could not start/)
})

test('hands the post to the next relay if one closes before replying; a post whose sender has left is not sent later', async () => {
  const state = mkdtempSync(join(dir, 'drop-'))
  const { store, send: toRoom } = room(state)
  let ready: (f: BridgeFetch) => void = () => undefined
  const closing = await acquireLock(state, handover(TARGET, new Promise((resolve) => (ready = resolve))))
  const sent = send(config(state), post('1'), undefined, 300)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await closing()
  ready(async () => assert.fail('sent a post whose sender had left'))
  const next = await acquireLock(state, handover(TARGET, Promise.resolve(toRoom)))
  assert.equal(await sent, 'posted')
  await next()
  assert.equal((await store.current()).messages.length, 1)
})

test('waits for a lock that is about to be free, and still refuses one that is not', async () => {
  const state = mkdtempSync(join(dir, 'soon-'))
  const release = await acquireLock(state)
  await assert.rejects(acquireLockSoon(state, () => undefined, 30, 10), /別の中継/)
  setTimeout(() => void release(), 50)
  await (await acquireLockSoon(state, () => undefined, 5000, 10))()
  await assert.rejects(acquireLockSoon(join(dir, 'x'.repeat(120)), () => undefined, 60_000, 60_000), /長すぎます/, 'fails at once when waiting would not help')
})

test('throws when SAI refuses the post', () => {
  const refused = (text: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text }] } })
  assert.throws(() => readReply(refused('30 per hour')), /30 per hour/)
  assert.throws(() => readReply(JSON.stringify({ error: { message: 'HTTP 401' } })), /401/)
})

test('command: hands over the post on stdin and prints one word; prints nothing and exits with 1 on a wrong shape', async () => {
  const state = mkdtempSync(join(dir, 'cli-'))
  const { send: toRoom, store } = room(state)
  const release = await acquireLock(state, handover(TARGET, Promise.resolve(toRoom)))
  const run = async (input: string, args = ['--hostname', 'agent-duet', '--require-tag', 'tag:agent-duet', '--state-dir', state, TARGET]) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../../feed/mcp/sai-room-post.ts', import.meta.url)), ...args])
    const code = new Promise((resolve) => child.once('exit', resolve))
    child.stdin.end(input)
    const [out, err] = await Promise.all([text(child.stdout), text(child.stderr)])
    return { code: await code, out, err }
  }
  try {
    assert.deepEqual(await run(JSON.stringify(post('two\nlines'))), { code: 0, out: 'posted\n', err: '' })
    assert.equal((await run(JSON.stringify(post('other text')))).out, 'already\n')
    const [bad, noArgs] = await Promise.all([run('{"title":"t"}'), run(JSON.stringify(post('x')), [])])
    assert.deepEqual([bad.code, bad.out, noArgs.code, noArgs.out], [1, '', 1, ''])
    assert.match(bad.err, /on stdin/)
    assert.deepEqual((await store.current()).messages.map((m) => m.text), ['two\nlines'])
  } finally {
    await release()
  }
})
