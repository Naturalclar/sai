// 毎朝の件数の投稿（feed/mcp/duet/linear-count.ts）と、それを受ける中継のソケット（sai-mcp-tsnet.ts の handover）。
// Linear・claude.ai・tailnet には出ない: `claude -p` の出力は作り物、ルームは一時フォルダの本物の RoomStore
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LABEL, PAGE, TOOL, childEnv, claudeArgs, countIssues, handOver, listInput, parseConfig, plist, postOf, readPage, readReply, retry, send, stableNode } from '../../feed/mcp/duet/linear-count.ts'
import type { Config } from '../../feed/mcp/duet/linear-count.ts'
import { acquireLock, acquireLockSoon, handover, parseHandover } from '../../feed/mcp/sai-mcp-tsnet.ts'
import type { BridgeFetch } from '../../feed/mcp/sai-mcp.mjs'
import { RoomStore } from '../room/room.ts'
import type { McpAccess } from './access.ts'
import { handleRpc } from './protocol.ts'
import { roomTools } from './roomTools.ts'

const LINK = 'https://example.com/tasks'
const TARGET = 'https://sai.example.ts.net/mcp'
const DAY = new Date(2026, 0, 5, 9, 0)

let dir: string
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'slc-'))
})
after(() => rmSync(dir, { recursive: true, force: true }))

const issues = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `i${from + i}`, statusType: 'started' }))
/** `claude -p --output-format stream-json` の出力（Claude Code 2.1.358 で採った形から、使う所だけ） */
const stream = (input: unknown, result: unknown, over: { name?: string; is_error?: boolean } = {}) =>
  [
    { type: 'system', subtype: 'init', tools: ['ToolSearch', TOOL] },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: over.name ?? TOOL, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: over.is_error, content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'done. 残りは 999 件です' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: '999' },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n')
const page = (list: object[], offset = 0, hasMore = false) => ({ page: { offset, count: list.length, hasMore }, issues: list })

test('件数: ツールの結果だけを数え、モデルの返事の文は使わない。続きのページも数え、同じ id は 1 件', async () => {
  assert.equal(await countIssues(async () => stream(listInput(0), page(issues(16)))), 16)
  assert.equal(await countIssues(async () => stream(listInput(0), page([]))), 0, '0 件は「読めない」と分ける')
  const asked: number[] = []
  const two = await countIssues(async (skip) => {
    asked.push(skip)
    return skip === 0 ? stream(listInput(0), page(issues(PAGE), 0, true)) : stream(listInput(PAGE), page(issues(4, PAGE - 1), PAGE))
  })
  assert.deepEqual([two, asked], [PAGE + 3, [0, PAGE]])
  await assert.rejects(countIssues(async (skip) => stream(listInput(skip), page(issues(PAGE, skip), skip, true))), /超えています/, '終わらない続きで止まる')
})

test('件数: 条件が違う・結果の形が違う・呼ばれなかったときは、数えずに投げる', () => {
  const ok = page(issues(3))
  const bad: [string, string, RegExp][] = [
    ['条件が 1 つ抜けた', stream({ ...listInput(0), filter: { assignee: { $is: 'current' } } }, ok), /違う形で呼ばれました/],
    ['別のページ', stream(listInput(PAGE), ok), /違う形で呼ばれました/],
    ['別のツール', stream(listInput(0), ok, { name: 'mcp__other__ListIssues' }), /呼ばれませんでした/],
    ['断られた', stream(listInput(0), 'denied', { is_error: true }), /読めませんでした/],
    ['件数と並びが合わない', stream(listInput(0), { ...ok, page: { offset: 0, count: 4, hasMore: false } }), /読めませんでした/],
    ['続きがあるか分からない', stream(listInput(0), { ...ok, page: { offset: 0, count: 3 } }), /読めませんでした/],
    ['終わったものが混ざる', stream(listInput(0), page([{ id: 'x', statusType: 'completed' }])), /読めませんでした/],
    ['ログイン切れ', JSON.stringify({ type: 'result', is_error: true, result: 'Please run /login' }), /Please run \/login/],
    ['空', '', /呼ばれませんでした/],
  ]
  for (const [name, out, want] of bad) assert.throws(() => readPage(out, 0), want, name)
})

test('claude に渡す引数: 使えるのは Linear の一覧 1 つだけ。duet の設定を読まず、ほかの MCP を起こさず、聞かずに断る', () => {
  const args = claudeArgs('haiku', 0)
  const value = (flag: string) => args[args.indexOf(flag) + 1]
  assert.equal(value('--allowedTools'), TOOL)
  assert.equal(value('--tools'), 'ToolSearch')
  assert.equal(value('--setting-sources'), '')
  assert.equal(value('--permission-mode'), 'dontAsk')
  assert.deepEqual(JSON.parse(value('--settings')!), { allowedMcpServers: [{ serverUrl: 'https://mcp.linear.app/*' }] })
  assert.ok(args[1]!.endsWith(JSON.stringify(listInput(0))))
  assert.deepEqual(Object.keys(listInput(0).select), ['statusType'], '題名や本文を取らない')
  // 呼んだシェルの鍵は渡さない（ANTHROPIC_API_KEY があると、claude.ai のコネクタが読み込まれない）
  assert.deepEqual(childEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'x', TS_AUTHKEY: 'y' }, { A: '1' }), { A: '1', PATH: '/bin', HOME: '/h' })
})

test('投稿の文: 件数とリンクと「返信不要」だけ。読めない日はそう書く。鍵は日付', () => {
  assert.deepEqual(postOf(16, LINK, DAY), { title: '残りタスク 2026-01-05', text: `残りタスクは 16 件です。\n\n${LINK}\n\n返信不要`, client_id: 'linear-count:2026-01-05' })
  assert.match(postOf(0, LINK, DAY).text, /^残りタスクは 0 件です。/)
  const unread = postOf(null, LINK, DAY)
  assert.equal(unread.text, `今日は残りタスクの件数を読めませんでした。\n\n${LINK}\n\n返信不要`)
  assert.equal(unread.client_id, 'linear-count:2026-01-05')
})

test('設定: 既定は duet の中継と同じもの。足りない・知らない項目・https でない URL は断る', () => {
  const cfg = parseConfig(JSON.stringify({ target: TARGET, link: LINK, state_dir: '~/x' }))
  assert.deepEqual([cfg.hostname, cfg.tag, cfg.state_dir, cfg.claude_config_dir], ['agent-duet', 'tag:agent-duet', join(homedir(), 'x'), join(homedir(), '.claude-duet')])
  for (const bad of ['[]', 'x', '{}', JSON.stringify({ target: TARGET }), JSON.stringify({ target: TARGET, link: 'http://example.com' }), JSON.stringify({ target: TARGET, link: `${LINK} x` }), JSON.stringify({ target: TARGET, link: LINK, lnk: 'x' }), JSON.stringify({ target: TARGET, link: LINK, tag: '' })]) {
    assert.throws(() => parseConfig(bad), bad)
  }
})

/** duet のタグの端末から見た本物のルーム（HTTP と whois だけ省く） */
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
const config = (state_dir: string): Config => ({ target: TARGET, link: LINK, claude_config_dir: '/unused', state_dir, hostname: 'agent-duet', tag: 'tag:agent-duet', model: 'haiku' })

test('動いている中継に渡すと duet の投稿になる。同じ日の 2 回目は、件数が変わっていても書かない', async () => {
  const state = mkdtempSync(join(dir, 'run-'))
  const { store, send: post } = room(state)
  let ready: (f: BridgeFetch) => void = () => undefined
  const release = await acquireLock(state, handover(TARGET, new Promise((resolve) => (ready = resolve))))
  try {
    const first = send(config(state), postOf(16, LINK, DAY))
    setTimeout(() => ready(post), 30)
    assert.equal(await first, 'posted', 'ノードが上がるまで待ってから送る')
    assert.equal(await send(config(state), postOf(16, LINK, DAY)), 'already')
    assert.equal(await send(config(state), postOf(17, LINK, DAY)), 'already')
    const { messages, threads } = await store.current()
    assert.deepEqual(messages.map((m) => [m.author, m.text]), [['duet', postOf(16, LINK, DAY).text]])
    assert.equal(threads[0]?.title, '残りタスク 2026-01-05')
    // 使っている間は、ほかの中継は今までどおり断られる（確かめに繋ぐだけでは何も起きない）
    await assert.rejects(acquireLock(state), /別の中継/)
  } finally {
    await release()
  }
})

test('中継のソケットは、新しい投稿 1 件のほかは受けない。外すときは繋がったままのものも切る', async () => {
  const post = { title: 't', text: 'x', client_id: 'c' }
  assert.deepEqual(parseHandover(JSON.stringify({ post: { ...post, thread: 'th', reply_to: 'r' } })), post, '3 つのほかは落とす')
  for (const bad of ['', 'x', 'null', '{}', JSON.stringify({ post: { ...post, title: '' } }), JSON.stringify({ post: { title: 't', text: 'x' } }), JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sai_room_read' } })]) {
    assert.equal(parseHandover(bad), null, bad)
  }
  const state = mkdtempSync(join(dir, 'sock-'))
  let sent = 0
  const release = await acquireLock(state, handover(TARGET, Promise.resolve(async () => (sent++, Promise.reject(new Error('unused'))))))
  const sock = connect(join(state, 'relay.lock'))
  const reply = new Promise<string>((resolve) => sock.once('data', (d) => resolve(String(d))))
  sock.write('{"method":"tools/list"}\n')
  assert.match(await reply, /受けられるのは/)
  assert.equal(sent, 0)
  const idle = connect(join(state, 'relay.lock'))
  await new Promise<void>((resolve) => idle.once('connect', () => resolve()))
  const closed = new Promise<void>((resolve) => idle.once('close', () => resolve()))
  await release()
  await closed
  // SAI に届かないときは、応答のエラーとして返る
  const again = await acquireLock(state, handover(TARGET, Promise.resolve(async () => Promise.reject(new Error('届かない')))))
  await assert.rejects(send(config(state), postOf(1, LINK, DAY)), /届かない/)
  await again()
  // 投稿を受けない古い中継は、繋いだものをすぐ切る
  const old = await acquireLock(state)
  await assert.rejects(handOver(state, postOf(1, LINK, DAY)), /古い中継/)
  await old()
})

test('中継が動いていなければ 1 回だけ起こし、渡したら終わらせる。起きなければ投げる', async () => {
  const state = mkdtempSync(join(dir, 'once-'))
  const relayUrl = new URL('../../feed/mcp/sai-mcp-tsnet.ts', import.meta.url).href
  const relay = join(state, 'relay.mjs')
  // 本物の中継から tsnet だけを抜いたもの。stdin が閉じたら終わる
  writeFileSync(
    relay,
    `import { acquireLock, handover, parseOptions } from ${JSON.stringify(relayUrl)}
const o = parseOptions(process.argv.slice(2))
const reply = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ posted: o.target === ${JSON.stringify(TARGET)} && o.requireTag === 'tag:agent-duet' }) }] } }
const release = await acquireLock(o.stateDir, handover(o.target, Promise.resolve(async () => new Response(JSON.stringify(reply)))))
process.stdin.resume().on('end', async () => { await release(); process.exit(0) })
`,
  )
  assert.equal(await send(config(state), postOf(3, LINK, DAY), relay), 'posted')
  await (await acquireLock(state))()
  const broken = join(state, 'broken.mjs')
  writeFileSync(broken, 'process.exit(1)\n')
  await assert.rejects(send(config(state), postOf(3, LINK, DAY), broken), /起こせませんでした/)
})

test('ロックがすぐ空くなら、待って取る。空かなければ今までどおり断る', async () => {
  const state = mkdtempSync(join(dir, 'soon-'))
  const release = await acquireLock(state)
  await assert.rejects(acquireLockSoon(state, () => undefined, 30, 10), /別の中継/)
  setTimeout(() => void release(), 50)
  await (await acquireLockSoon(state, () => undefined, 5000, 10))()
  await assert.rejects(acquireLockSoon(join(dir, 'x'.repeat(120)), () => undefined, 60_000, 60_000), /長すぎます/, '待っても直らないものは、すぐ返す')
})

test('SAI の断りは投げ、やり直しは決めた回数まで', async () => {
  const refused = (text: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text }] } })
  assert.throws(() => readReply(refused('1 時間に 30 件まで')), /30 件まで/)
  assert.throws(() => readReply(JSON.stringify({ error: { message: 'HTTP 401' } })), /401/)
  let tries = 0
  await assert.rejects(retry('x', [1, 1], async () => (tries++, Promise.reject(new Error('だめ')))), /だめ/)
  assert.equal(tries, 3)
  assert.equal(await retry('x', [1], async () => (tries++ < 4 ? Promise.reject(new Error('一度だけ')) : 'ok')), 'ok')
})

test('launchd の登録: 毎日 9:00、文字は XML として逃がす。node は PATH の入口が同じものならそちら', () => {
  const out = plist('/opt/bin/node', '/r/a&b/linear-count.ts', '/h/.sai-linear-count', '/opt/bin:/bin')
  assert.match(out, new RegExp(`<key>Label</key><string>${LABEL}</string>`))
  assert.match(out, /<string>\/r\/a&amp;b\/linear-count\.ts<\/string>\s*<string>post<\/string>/)
  assert.match(out, /<key>Hour<\/key><integer>9<\/integer><key>Minute<\/key><integer>0<\/integer>/)
  const real = join(dir, 'cellar')
  const bin = join(dir, 'bin')
  const fnm = join(dir, 'fnm_multishells')
  for (const d of [real, bin, fnm]) mkdirSync(d)
  writeFileSync(join(real, 'node'), '')
  chmodSync(join(real, 'node'), 0o755)
  for (const d of [fnm, bin]) symlinkSync(join(real, 'node'), join(d, 'node'))
  assert.equal(stableNode(join(real, 'node'), `${fnm}:${bin}`), join(bin, 'node'))
  assert.equal(stableNode(join(real, 'node'), fnm), join(real, 'node'))
})
