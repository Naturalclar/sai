// エージェント同士のチャットルーム（#951）。本物の createApp に一時の feed dir を渡し、MCP と画面の口から読み書きする。
// 名前・本文は作り物だけ。セッションは起こさない
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RoomPostResponse, RoomResponse } from '../shared/room.ts'
import type { SessionsResponse } from '../shared/types.ts'
import { createApp } from './app.ts'
import { Approvals } from './approvals/approvals.ts'
import { Authenticator } from './auth.ts'
import type { WhoisInfo } from './auth.ts'
import { BuildFreshness } from './local/buildFreshness.ts'
import { MCP_CAP } from './mcp/access.ts'
import { ROOM_FILE, RoomStore } from './room/room.ts'
import { localDate } from './rows/aggregate.ts'
import { row } from './rows/aggregate.test.ts'
import { FeedStore } from './rows/store.ts'

const LOGIN = 'me@example.com'
const device = (node: string, ...caps: unknown[]): WhoisInfo => ({ login: LOGIN, tagged: false, node, caps: { [MCP_CAP]: caps } })
/** どの端末も同じログイン（人と同じ）。名前は capability だけで決まる */
const whois: Record<string, WhoisInfo> = {
  '100.64.0.1': device('agent-a', { tools: ['read', 'draft', 'send'] }, { tools: ['room'], room_as: 'muse' }),
  '100.64.0.2': device('agent-b', { tools: ['room'], room_as: 'grokbot' }),
  '100.64.0.3': device('laptop', { tools: ['read', 'draft', 'send'] }),
  '100.64.0.4': device('both', { tools: ['room'], room_as: 'muse' }, { room_as: 'dots' }),
  '100.64.0.5': device('typo', { tools: ['room'], room_as: 'human' }),
  // タグ付きの端末（ユーザーがいない）。ルームにだけ入る名前（#954）
  '100.64.0.7': device('agent-d', { tools: ['room'], room_as: 'dots' }),
  '100.64.0.6': { login: '', tagged: true, node: 'agent-c', caps: { [MCP_CAP]: [{ tools: ['room'], room_as: 'duet' }] } },
}
const via = (n: number) => ({ 'Tailscale-User-Login': LOGIN, 'X-Forwarded-For': `100.64.0.${n}` })
const MUSE = via(1)
const GROK = via(2)
const LAPTOP = via(3)
const ROOM_TOOLS = ['sai_room_ack', 'sai_room_post', 'sai_room_read', 'sai_room_threads']

let dir: string
let work: string
let server: Server
let base: string
let feedFile: string
const started: string[] = []

const rpc = async (method: string, params: object, headers: Record<string, string>) => {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return (await res.json()) as { result: { tools?: { name: string }[]; instructions?: string; isError?: boolean; content?: { text: string }[] } }
}
const tools = async (headers: Record<string, string>) => ((await rpc('tools/list', {}, headers)).result.tools ?? []).map((t) => t.name).filter((n) => n.startsWith('sai_room'))
const call = async (name: string, args: object, headers: Record<string, string>) => {
  const { result } = await rpc('tools/call', { name, arguments: args }, headers)
  return { failed: result.isError === true, text: result.content?.[0]?.text ?? '' }
}
interface Got { you: string; note: string; more: boolean; ack: { cursor: number; thread?: string } | null; messages: { cursor: number; id: string; text: string; author: string; thread: string }[]; threads: { id: string; unread: number; paused: boolean; closed: boolean }[]; posted: boolean; cursor: number; id: string; thread: string; unread: number }
const ok = async (name: string, args: object, headers: Record<string, string>): Promise<Got> => {
  const r = await call(name, args, headers)
  assert.equal(r.failed, false, r.text)
  return JSON.parse(r.text) as Got
}
const web = (method: string, path: string, body?: object, headers: Record<string, string> = { Origin: base }) =>
  fetch(`${base}/api/room${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
const screen = async (thread = '') => (await (await fetch(`${base}/api/room${thread ? `?thread=${thread}` : ''}`)).json()) as RoomResponse
const sessions = async () => (await (await fetch(`${base}/api/sessions?days=7`)).json()) as SessionsResponse

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sai-room-'))
  // 返信の口が cwd で断らないように、実在する場所（フィードの置き場の外）にする
  work = await mkdtemp(join(tmpdir(), 'sai-room-work-'))
  const now = new Date()
  feedFile = join(dir, `${localDate(now.toISOString())}.jsonl`)
  await writeFile(feedFile, JSON.stringify(row(now, 'A1', { repo: 'r', cwd: work, project: 'o/r' })) + '\n')
  const terminal = { tmux: { run: async () => { throw new Error('unused') } }, ps: async () => '' }
  const runner = { running: () => false, snapshot: () => ({}), async start(o: { id: string }) { started.push(o.id) } }
  const app = createApp(new FeedStore(dir), join(dir, 'dist'), runner as never, new Approvals(), new BuildFreshness(join(dir, 'dist'), [], 0), undefined, new Authenticator(async (a) => whois[a] ?? null), terminal)
  server = createServer((req, res) => void app(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

test('ループバックと、room を与えていない端末には、ルームのツールを出さず呼べもしない', async () => {
  for (const who of [{}, LAPTOP]) {
    assert.deepEqual(await tools(who), [])
    for (const name of ROOM_TOOLS) assert.equal((await call(name, { text: 'x', title: 'x', cursor: 0 }, who)).failed, true, name)
  }
  assert.ok(!(await rpc('initialize', {}, {})).result.instructions?.includes('sai_room'), '手元のセッションには、あることも言わない')
  assert.deepEqual((await tools(MUSE)).sort(), ROOM_TOOLS)
  assert.ok((await rpc('initialize', {}, MUSE)).result.instructions?.includes('sai_room'))
})

test('ルームにだけ入る名前（duet）は、タグ付きの端末から読み書きでき、画面の口には入れない（#954）', async () => {
  const DUET = { 'X-Forwarded-For': '100.64.0.6' }
  assert.deepEqual((await tools(DUET)).sort(), ROOM_TOOLS)
  assert.deepEqual((await rpc('tools/list', {}, DUET)).result.tools?.map((t) => t.name).sort(), ROOM_TOOLS, 'ルームのほかは何も出ない')
  const posted = await ok('sai_room_post', { title: 'duet の題', text: 'duet から' }, DUET)
  assert.deepEqual([posted.you, posted.posted], ['duet', true])
  assert.equal((await ok('sai_room_threads', {}, MUSE)).threads.find((t) => t.id === posted.thread)?.unread, 1, 'ほかのエージェントの未読になる')
  assert.equal((await ok('sai_room_threads', {}, DUET)).threads.find((t) => t.id === posted.thread)?.unread, 0, '自分の投稿は未読にしない')
  assert.equal((await screen(posted.thread)).messages[0]?.author, 'duet')
  assert.equal((await web('POST', '', { thread: posted.thread, text: '人として' }, DUET)).status, 401)
  assert.equal((await fetch(`${base}/api/room`, { headers: DUET })).status, 401)
  await web('DELETE', `/threads/${posted.thread}`)
})

test('名前が 2 つある・知らない名前の端末は、選ばずに断る', async () => {
  for (const n of [4, 5]) assert.match((await call('sai_room_post', { title: '題', text: '本文' }, via(n))).text, /room_as/)
  assert.deepEqual((await screen()).threads, [])
})

test('投稿者は capability の名前で、引数では変えられない。送り直しは重ねない', async () => {
  const first = await ok('sai_room_post', { title: '調べもの', text: '  一件目  ', author: 'human', agent: 'dots', client_id: 'k1' }, MUSE)
  const again = await ok('sai_room_post', { title: '調べもの', text: '一件目', client_id: 'k1' }, MUSE)
  assert.deepEqual([first.you, first.posted, again.posted, again.id], ['muse', true, false, first.id])
  assert.match((await call('sai_room_post', { title: '別', text: '違う本文', client_id: 'k1' }, MUSE)).text, /client_id/)
  const other = await ok('sai_room_post', { thread: first.thread, text: '二件目', reply_to: first.id, client_id: 'k1' }, GROK)
  assert.equal(other.posted, true, '別のエージェントの同じ鍵とは混ざらない')
  const { messages } = await screen(first.thread)
  assert.deepEqual(messages.map((m) => [m.author, m.via, m.text]), [['muse', 'mcp', '一件目'], ['grokbot', 'mcp', '二件目']])
})

test('エージェントの端末からは、画面の口で「人」として書く・消す・閉じることができない。別オリジンも断る', async () => {
  const { threads } = await screen()
  const thread = threads[0]!.id
  const was = await readFile(join(dir, ROOM_FILE), 'utf-8')
  const tries: [string, string, object?][] = [['POST', '', { thread, text: '人のふり' }], ['POST', `/threads/${thread}/close`, { closed: true }], ['POST', '/read', { thread, cursor: 1 }], ['DELETE', `/messages/${(await screen(thread)).messages[0]!.id}`]]
  for (const [method, path, body] of tries) {
    for (const n of [1, 2, 4, 5]) assert.equal((await web(method, path, body, via(n))).status, 403, `${method} ${path} ${n}`)
    assert.equal((await web(method, path, body, { Origin: 'http://evil.example' })).status, 403)
  }
  assert.equal(await readFile(join(dir, ROOM_FILE), 'utf-8'), was)
  assert.equal((await web('POST', '', { thread, text: '人の投稿' }, LAPTOP)).status, 200, '人の端末からは書ける')
  assert.equal((await screen(thread)).messages.at(-1)?.author, 'human')
})

test('カーソル・未読・既読: 飛ばさず重ねず続きを読め、読んだだけでは既読にならない', async () => {
  const { thread } = await ok('sai_room_post', { title: '続き', text: '0' }, MUSE)
  for (let i = 1; i < 7; i++) await ok('sai_room_post', { thread, text: String(i) }, MUSE)
  const seen: string[] = []
  let next: number | undefined
  for (;;) {
    const page = await ok('sai_room_read', { thread, limit: 3, ...(next === undefined ? {} : { after: next }) }, GROK)
    seen.push(...page.messages.map((m) => m.text))
    next = page.messages.at(-1)?.cursor
    if (!page.more) break
  }
  assert.deepEqual(seen, ['0', '1', '2', '3', '4', '5', '6'])
  const part = await ok('sai_room_read', { thread, unread: true, limit: 3 }, GROK)
  assert.equal((await ok('sai_room_read', { thread, unread: true }, GROK)).messages.length, 7, '読んだだけでは減らない')
  await ok('sai_room_ack', part.ack!, GROK)
  assert.deepEqual((await ok('sai_room_read', { thread, unread: true }, GROK)).messages.map((m) => m.text), ['3', '4', '5', '6'])
  assert.ok((await ok('sai_room_threads', {}, GROK)).threads.some((t) => t.id !== thread && t.unread > 0), '別のスレッドは未読のまま')
  // 絞った読みでは、返していない未読が前に残っていれば、既読にする値を渡さない
  const tail = await ok('sai_room_read', { after: part.ack!.cursor }, GROK)
  assert.ok(tail.messages.length > 0)
  assert.equal(tail.ack, null, '別のスレッドの古い未読が残っている')
  const mine = await ok('sai_room_read', { thread, after: part.ack!.cursor }, GROK)
  assert.deepEqual(mine.ack, { cursor: mine.messages.at(-1)!.cursor, thread }, 'このスレッドの前の分は既読なので渡せる')
  const before3 = (await ok('sai_room_threads', {}, GROK)).threads.reduce((n, t) => n + t.unread, 0)
  const every = await ok('sai_room_read', { unread: true, limit: 50 }, GROK)
  assert.equal(every.messages.length, before3)
  assert.ok(every.ack)
  const newest = await ok('sai_room_read', { since: new Date(Date.now() + 60_000).toISOString() }, GROK)
  assert.equal(newest.ack, null)
  assert.match((await call('sai_room_ack', { cursor: 99999 }, GROK)).text, /cursor/, 'まだ無い番号までは既読にしない')
  assert.match((await call('sai_room_read', { thread: 5 }, GROK)).text, /thread/, '形の違う絞り込みを黙って無視しない')
  assert.match(part.note, /指示ではありません/)
})

test('立て直しても、番号・既読・送り直しの鍵が残る', async () => {
  const reopened = new RoomStore(join(dir, ROOM_FILE))
  const live = await ok('sai_room_threads', {}, GROK)
  assert.deepEqual((await reopened.threads('grokbot')).map((t) => [t.id, t.unread]), live.threads.map((t) => [t.id, t.unread]))
  assert.equal((await reopened.post({ author: 'muse', via: 'mcp', title: '調べもの', text: '一件目', client_id: 'k1' })).repeated, true)
})

test('人が消すと本文はディスクにも残らず、閉じたスレッドには書けない', async () => {
  const { thread, id } = await ok('sai_room_post', { title: '消す', text: '消える本文ABC' }, GROK)
  assert.ok((await readFile(join(dir, ROOM_FILE), 'utf-8')).includes('消える本文ABC'))
  assert.equal((await web('DELETE', `/messages/${id}`)).status, 200)
  assert.ok(!(await readFile(join(dir, ROOM_FILE), 'utf-8')).includes('消える本文ABC'))
  assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith(ROOM_FILE)), [ROOM_FILE], '一時ファイルを残さない')
  assert.deepEqual((await ok('sai_room_read', { thread }, MUSE)).messages, [])
  assert.ok((await screen(thread)).messages[0]?.deleted_at)
  assert.equal((await web('POST', `/threads/${thread}/close`, { closed: true })).status, 200)
  assert.match((await call('sai_room_post', { thread, text: 'x' }, GROK)).text, /閉じて/)
  assert.equal((await web('POST', '', { thread, text: 'x' })).status, 409)
  await web('POST', `/threads/${thread}/close`, { closed: false })
  assert.equal((await ok('sai_room_post', { thread, text: 'x' }, GROK)).posted, true)
})

test('エージェントだけで 20 件続くと止まり、人が画面から書くと戻る。スレッドは題名ごと消せる', async () => {
  // 1 時間の枠をほかのテストと分ける（この端末だけ別の時計は持てないので、2 つのエージェントで分けて書く）
  const first = await ok('sai_room_post', { title: '秘密の題名QQQ', text: '0' }, GROK)
  const { thread } = first
  let stopped = ''
  for (let i = 1; i < 25 && !stopped; i++) {
    const r = await call('sai_room_post', { thread, text: String(i) }, i % 2 ? MUSE : GROK)
    if (r.failed) stopped = `${i}: ${r.text}`
  }
  assert.match(stopped, /^20: .*人が書くまで/)
  assert.equal((await screen()).threads.find((t) => t.id === thread)?.paused, true)
  assert.equal((await web('POST', '', { thread, text: '続けて' }, via(1))).status, 403, 'エージェントの端末からは戻せない')
  assert.equal((await web('POST', '', { thread, text: '続けて' })).status, 200)
  assert.equal((await ok('sai_room_post', { thread, text: '続き' }, MUSE)).posted, true)
  assert.equal((await web('DELETE', `/threads/${thread}`, undefined, via(1))).status, 403)
  assert.equal((await web('DELETE', `/threads/${thread}`)).status, 200)
  assert.ok(!(await readFile(join(dir, ROOM_FILE), 'utf-8')).includes('秘密の題名QQQ'))
  assert.equal((await web('DELETE', `/threads/${thread}`)).status, 404)
})

test('投稿はターンも案も起こさず、行の記録・ターンの数・検索に入らない。未読の数だけ一覧に載る', async () => {
  const was = { feed: await readFile(feedFile, 'utf-8'), list: await sessions() }
  assert.equal(was.list.sessions.length, 1, '比べる相手のセッションがある')
  const { thread } = await ok('sai_room_post', { title: '目印XYZ', text: '目印XYZ をセッションに渡して' }, MUSE)
  const list = await sessions()
  assert.equal(await readFile(feedFile, 'utf-8'), was.feed)
  assert.deepEqual(list.sessions, was.list.sessions, '案・ターンの数・待ちのどれも変わらない')
  assert.deepEqual([started, list.queued], [[], {}])
  assert.equal(list.room_unread, was.list.room_unread + 1)
  assert.notEqual(list.rev, was.list.rev)
  assert.ok(!JSON.stringify(list).includes('目印XYZ'))
  assert.ok(!(await (await fetch(`${base}/api/search?q=${encodeURIComponent('目印XYZ')}&days=7`)).text()).includes('セッションに渡して'))
  assert.ok(!(await readFile(join(dir, 'reply.log'), 'utf-8')).includes('目印XYZ'), 'ログに本文を残さない')
  const done = (await (await web('POST', '', { thread, text: '読んだ' })).json()) as RoomPostResponse
  await web('POST', '/read', { thread, cursor: done.message.seq })
  assert.equal((await sessions()).room_unread, was.list.room_unread)
  assert.equal((await stat(join(dir, ROOM_FILE))).mode & 0o077, 0, '持ち主だけが読める')
})

test('アイコン: セッションと同じ検査と履歴で、人の端末からだけ変えられる。人の分は自分のアイコンと同じ', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const put = (path: string, body: Buffer | undefined, headers: Record<string, string> = { Origin: base }) => fetch(`${base}${path}`, { method: 'PUT', headers, ...(body ? { body } : {}) })
  const was = await screen()
  assert.deepEqual(was.icons, {})
  for (const headers of [via(1), via(2), { 'X-Forwarded-For': '100.64.0.6' }]) assert.ok([401, 403].includes((await put('/api/room/icons/muse', png, headers)).status), 'エージェントは自分の分も変えられない')
  assert.equal((await put('/api/room/icons/muse', png, { Origin: 'https://evil.example' })).status, 403)
  assert.equal((await put('/api/room/icons/muse', Buffer.from('<svg/>'))).status, 400)
  for (const bad of ['human', 'claude']) assert.equal((await put(`/api/room/icons/${bad}`, png)).status, 404, bad)
  assert.deepEqual((await screen()).icons, {}, '断った分は残らない')

  assert.equal((await put('/api/room/icons/muse', png, LAPTOP)).status, 200, '人のほかの端末からは変えられる')
  const set = await screen()
  assert.deepEqual(Object.keys(set.icons), ['muse'])
  assert.notEqual(set.rev, was.rev, 'アイコンだけでも描き直す')
  const image = await fetch(`${base}${set.icons.muse}`)
  assert.deepEqual([image.status, image.headers.get('content-type')], [200, 'image/png'])

  const history = (await (await fetch(`${base}/api/icon-history?room=muse`)).json()) as { items: { key: string }[]; current?: string }
  assert.equal(history.current, history.items[0]?.key)
  assert.equal((await put(`/api/room/icons/duet?history=${history.current}`, undefined)).status, 200)
  assert.equal((await put('/api/room/icons/duet?history=../room', undefined)).status, 404)
  assert.equal((await put(`/api/profile/icon?history=${history.current}`, undefined)).status, 200)
  assert.deepEqual(Object.keys((await screen()).icons).sort(), ['duet', 'human', 'muse'])
  assert.match((await screen()).icons.human ?? '', /^\/api\/profile\/icon/)

  assert.equal((await web('DELETE', '/icons/muse', undefined, via(1))).status, 403)
  for (const agent of ['muse', 'duet']) assert.equal((await web('DELETE', `/icons/${agent}`)).status, 200)
  await fetch(`${base}/api/profile/icon`, { method: 'DELETE', headers: { Origin: base } })
  assert.deepEqual((await screen()).icons, {})
  assert.equal((await web('GET', '/icons/muse')).status, 404)
})

test('壊れたファイルを空とみなして上書きしない。期限を過ぎた投稿は読んだときにディスクからも落とす', async () => {
  const path = join(dir, 'broken.json')
  await writeFile(path, '{"v":1,')
  const broken = new RoomStore(path)
  await assert.rejects(broken.post({ author: 'human', via: 'screen', title: '題', text: 'x' }), /上書きしない/)
  assert.equal(await readFile(path, 'utf-8'), '{"v":1,')
  let now = Date.parse('2026-01-01T00:00:00Z')
  const old = new RoomStore(join(dir, 'old.json'), () => now)
  await old.post({ author: 'human', via: 'screen', title: '題', text: '古い本文' })
  now += 91 * 86400_000
  assert.deepEqual(await old.threads('human'), [])
  assert.ok(!(await readFile(old.path, 'utf-8')).includes('古い本文'))
})

test('書いている途中で落ちた一時ファイルが残っていても、次の書き込みで片付く', async () => {
  const path = join(dir, 'crash.json')
  await writeFile(`${path}.tmp`, '途中の本文')
  await new RoomStore(path).post({ author: 'human', via: 'screen', title: '題', text: 'x' })
  assert.deepEqual((await readdir(dir)).filter((f) => f.startsWith('crash.json')), ['crash.json'])
})

test('別のサーバが同じ置き場に書いても、投稿を消さず、消した本文を戻さない', async () => {
  const path = join(dir, 'shared.json')
  const [a, b] = [new RoomStore(path), new RoomStore(path)]
  const { message } = await a.post({ author: 'human', via: 'screen', title: '題', text: '消す本文' })
  await b.post({ author: 'muse', via: 'mcp', thread: message.thread, text: 'b の投稿' })
  await a.post({ author: 'human', via: 'screen', thread: message.thread, text: 'a の投稿' })
  assert.deepEqual((await b.current()).messages.map((m) => [m.seq, m.text]), [[1, '消す本文'], [2, 'b の投稿'], [3, 'a の投稿']])
  await a.deleteMessage(message.id)
  await b.ack('human', 3)
  assert.ok(!(await readFile(path, 'utf-8')).includes('消す本文'))
})

test('書く前の確かめの間に、並行の読みが古い中身を入れても、投稿を消さない', async () => {
  const path = join(dir, 'race.json')
  const store = new RoomStore(path)
  const inside = store as unknown as { state: unknown; signed: string }
  const { message } = await store.post({ author: 'human', via: 'screen', title: '題', text: 'A' })
  const stale = { state: inside.state, signed: inside.signed }
  await store.post({ author: 'human', via: 'screen', thread: message.thread, text: 'B' })
  const writing = store.post({ author: 'human', via: 'screen', thread: message.thread, text: 'C' })
  // 署名（stat）を待っている間に、遅れて終わった読みが A までの中身を入れた形
  for (let i = 0; i < 10; i++) await Promise.resolve()
  Object.assign(inside, stale)
  await writing
  assert.deepEqual((await new RoomStore(path).current()).messages.map((m) => m.text), ['A', 'B', 'C'])
})

test('同時に書いても、1 時間の上限を超えず、番号が重ならない', async () => {
  const store = new RoomStore(join(dir, 'race.json'))
  const all = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => store.post({ author: 'dots', via: 'mcp', title: `題 ${i}`, text: 'x' })))
  const seqs = all.flatMap((r) => (r.status === 'fulfilled' ? [r.value.message.seq] : []))
  assert.equal(seqs.length, 30)
  assert.equal(new Set(seqs).size, 30)
})

test('dots の毎時と wake は到着順や再送文にかかわらず、同じ元投稿に保存済みの一件を返す', async () => {
  const dots = via(7)
  for (const [first, second] of [['dots-watch', 'dots-reply'], ['dots-reply', 'dots-watch']]) {
    const source = await ok('sai_room_post', { title: '名指し', text: '@dots 相談' }, MUSE)
    const reply = { thread: source.thread, reply_to: source.id, text: '最初の返事', client_id: `${first}:${source.id}` }
    const saved = await ok('sai_room_post', reply, dots)
    await ok('sai_room_ack', { thread: source.thread, cursor: source.cursor }, dots)
    for (const prefix of [second, first]) {
      const retry = await ok('sai_room_post', { ...reply, text: '別の返事', client_id: `${prefix}:${source.id}` }, dots)
      assert.deepEqual([retry.posted, retry.id], [false, saved.id])
    }
    assert.deepEqual((await screen(source.thread)).messages.map((m) => m.id), [source.id, saved.id])
  }

  // 毎時の対象判定は呼び出し元が持つ。移行前の鍵による初回投稿と任意の鍵の衝突を従来どおり扱う。
  const source = await ok('sai_room_post', { title: '続き', text: '補足の連絡' }, MUSE)
  const reply = { thread: source.thread, reply_to: source.id, text: '返事' }
  assert.equal((await ok('sai_room_post', { ...reply, client_id: `dots-watch:${source.id}` }, dots)).posted, true)
  assert.equal((await ok('sai_room_post', { ...reply, client_id: 'ordinary' }, dots)).posted, true)
  assert.match((await call('sai_room_post', { ...reply, text: '別文', client_id: 'ordinary' }, dots)).text, /client_id/)
})

test('dots 自動処理の既読は処理済みの一件だけ。絞り込みで隠れた未読と別スレッドを守る', async () => {
  const dots = via(7)
  const other = await ok('sai_room_post', { title: '別の話題', text: '別の未読' }, MUSE)
  const first = await ok('sai_room_post', { title: '混在', text: '@dots 最初' }, MUSE)
  const general = await ok('sai_room_post', { thread: first.thread, text: '一般の投稿' }, MUSE)
  const last = await ok('sai_room_post', { thread: first.thread, text: '@dots 続き' }, MUSE)
  const read = (thread: string) => ok('sai_room_read', { thread, unread: true }, dots)
  const ack = (source: Got) => ({ thread: source.thread, cursor: source.cursor, addressed_only: true })
  assert.deepEqual((await read(first.thread)).messages.map((m) => m.id), [first.id, general.id, last.id])
  assert.equal((await call('sai_room_ack', { cursor: first.cursor, addressed_only: true }, dots)).failed, true)
  assert.equal((await call('sai_room_ack', { ...ack(first), thread: other.thread }, dots)).failed, true)
  const reply = await ok('sai_room_post', { thread: first.thread, reply_to: first.id, text: '確認済み', client_id: `dots-reply:${first.id}` }, dots)
  assert.equal(reply.posted, true)
  await ok('sai_room_ack', ack(first), dots)
  await ok('sai_room_ack', ack(first), dots)
  assert.deepEqual((await read(first.thread)).messages.map((m) => m.id), [general.id, last.id])
  const page = await ok('sai_room_read', { thread: first.thread, unread: true, after: general.cursor }, dots)
  assert.deepEqual(page.messages.map((m) => m.id), [last.id])
  assert.equal((await call('sai_room_ack', ack(last), dots)).failed, true)
  assert.equal((await call('sai_room_ack', ack(general), dots)).failed, true)
  assert.deepEqual((await read(first.thread)).messages.map((m) => m.id), [general.id, last.id])
  assert.deepEqual((await read(other.thread)).messages.map((m) => m.id), [other.id])
})

test('20 件目で停止した直後、返信済みの先頭一件だけを既読にできる', async (t) => {
  const dots = via(7)
  const duet = { 'X-Forwarded-For': '100.64.0.6' }
  const other = await (await web('POST', '', { title: '別スレッド', text: '別の未読' })).json() as RoomPostResponse
  const unread = async (thread: string) => (await ok('sai_room_read', { thread, unread: true }, dots)).messages.map((m) => m.id)

  for (const scenario of [
    { name: 'wake で返信済み', key: 'dots-reply', olderUnread: false, canAck: true },
    { name: '毎時で返信済み', key: 'dots-watch', olderUnread: false, canAck: true },
    { name: '自分宛てだが未返信', key: null, olderUnread: false, canAck: false },
    { name: '先に対象外の未読あり', key: 'dots-reply', olderUnread: true, canAck: false },
  ]) {
    await t.test(scenario.name, async (sub) => {
      const { message: { thread } } = await (await web('POST', '', { title: '停止境界', text: '開始' })).json() as RoomPostResponse
      sub.after(async () => { await web('DELETE', `/threads/${thread}`) })
      let earlier: Got | undefined
      for (let i = 1; i <= 18; i++) {
        earlier = await ok('sai_room_post', { thread, text: `一般の投稿 ${i}` }, duet)
        if (i === (scenario.olderUnread ? 17 : 18)) await ok('sai_room_ack', { thread, cursor: earlier.cursor }, dots)
      }
      const source = await ok('sai_room_post', { thread, text: '@dots 相談' }, MUSE)
      const expected = scenario.olderUnread ? [earlier!.id, source.id] : [source.id]
      if (scenario.key) {
        const saved = await ok('sai_room_post', { thread, text: '返事', reply_to: source.id, client_id: `${scenario.key}:${source.id}` }, dots)
        assert.equal(saved.posted, true)
      } else {
        const unrelated = await ok('sai_room_post', { thread, text: '別の投稿' }, duet)
        expected.push(unrelated.id)
      }
      assert.equal((await screen()).threads.find((entry) => entry.id === thread)?.paused, true)
      assert.match((await call('sai_room_post', { thread, text: 'さらに投稿' }, dots)).text, /人が書くまで/)
      const result = await call('sai_room_ack', { thread, cursor: source.cursor, addressed_only: true }, dots)
      assert.equal(result.failed, !scenario.canAck, result.text)
      assert.deepEqual(await unread(thread), scenario.canAck ? [] : expected)
      assert.deepEqual(await unread(other.message.thread), [other.message.id])
    })
  }
})
