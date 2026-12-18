import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EXTERNAL_AGENTS } from './types.ts'
import { advanceRoomRead, isRoomAgent, ROOM_AGENTS, emptyRoom, isRoomUnread, parseRoom, pruneRoom, ROOM_AGENT_POSTS_PER_HOUR, ROOM_AGENT_STREAK_MAX, ROOM_KEEP_DAYS, ROOM_KEEP_MESSAGES, ROOM_TEXT_MAX, roomAgentRefusal, roomSecretKind, roomTextRefusal, roomThreads, roomTitle } from './room.ts'
import type { RoomMessage, RoomState } from './room.ts'

const NOW = Date.parse('2026-12-18T00:00:00Z')
const msg = (seq: number, over: Partial<RoomMessage> = {}): RoomMessage => ({ seq, id: `m${seq}`, thread: 't1', author: 'muse', via: 'mcp', at: new Date(NOW - 2 * 3600_000).toISOString(), text: 'x', ...over })
const stateOf = (messages: RoomMessage[], threads = ['t1', 't2']): RoomState => ({
  ...emptyRoom(),
  next_seq: (messages.at(-1)?.seq ?? 0) + 1,
  threads: threads.map((id) => ({ id, title: id, created_at: new Date(NOW).toISOString(), created_by: 'muse' })),
  messages,
})

test('roomAgentRefusal: エージェントだけの投稿が続いたらそのスレッドは止まり、人が書くと戻る', () => {
  const run = Array.from({ length: ROOM_AGENT_STREAK_MAX }, (_, i) => msg(i + 1, { author: i % 2 ? 'muse' : 'grokbot' }))
  assert.equal(roomAgentRefusal(stateOf(run.slice(1)), 'muse', 't1', NOW), '', '1 件手前は書ける')
  assert.match(roomAgentRefusal(stateOf(run), 'dots', 't1', NOW), /人が書くまで/)
  assert.equal(roomAgentRefusal(stateOf(run), 'dots', 't2', NOW), '', '別のスレッドは止めない')
  assert.match(roomAgentRefusal(stateOf([...run, msg(99, { author: 'human', thread: 't2' })]), 'dots', 't1', NOW), /人が書くまで/, '別のスレッドの人の投稿では戻らない')
  assert.equal(roomAgentRefusal(stateOf([...run, msg(99, { author: 'human' })]), 'dots', 't1', NOW), '')
  const deleted = run.map((m, i) => (i === 5 ? { ...m, text: '', deleted_at: 'x' } : m))
  assert.match(roomAgentRefusal(stateOf(deleted), 'dots', 't1', NOW), /人が書くまで/, '人が消しただけでは戻らない')
})

test('roomAgentRefusal: 1 時間の件数はそのエージェントの分だけを、スレッドをまたいで数える', () => {
  const at = new Date(NOW - 3599_000).toISOString()
  const many = Array.from({ length: ROOM_AGENT_POSTS_PER_HOUR }, (_, i) => msg(i + 1, { at, thread: `t${i % 2}` }))
  assert.match(roomAgentRefusal(stateOf(many), 'muse', undefined, NOW), /1 時間/, '新しいスレッドでも逃げられない')
  assert.equal(roomAgentRefusal(stateOf(many), 'dots', undefined, NOW), '')
  assert.equal(roomAgentRefusal(stateOf(many), 'muse', undefined, NOW + 1000), '', '1 時間たてば書ける')
})

test('pruneRoom: 期限と件数を過ぎた投稿と、空になったスレッドを落とす。変わらなければ同じもの', () => {
  const fresh = stateOf([msg(1)])
  assert.equal(pruneRoom(fresh, NOW), fresh)
  const old = msg(1, { at: new Date(NOW - ROOM_KEEP_DAYS * 86400_000 - 1).toISOString() })
  const got = pruneRoom({ ...stateOf([old, msg(2, { thread: 't2' })]), reads: { muse: { all: 0, threads: { t1: 1, t2: 2 } } } }, NOW)
  assert.deepEqual([got.messages.map((m) => m.seq), got.threads.map((t) => t.id), got.reads.muse?.threads], [[2], ['t2'], { t2: 2 }])
  const lots = stateOf(Array.from({ length: ROOM_KEEP_MESSAGES + 3 }, (_, i) => msg(i + 1)))
  assert.equal(pruneRoom(lots, NOW).messages[0]?.seq, 4)
})

test('既読: スレッドごとと全体の進んだ方で見て、戻らない。自分の投稿と消した投稿は未読にしない', () => {
  let mark = advanceRoomRead(undefined, 5, 't1')
  assert.equal(isRoomUnread(msg(5), 'dots', mark), false)
  assert.equal(isRoomUnread(msg(5, { thread: 't2' }), 'dots', mark), true, '別のスレッドは未読のまま')
  mark = advanceRoomRead(advanceRoomRead(mark, 3, 't1'), 4)
  assert.deepEqual(mark, { all: 4, threads: { t1: 5 } })
  assert.equal(isRoomUnread(msg(9), 'muse', undefined), false)
  assert.equal(isRoomUnread(msg(9, { deleted_at: 'x' }), 'dots', undefined), false)
  assert.equal(roomThreads(stateOf([msg(1), msg(2, { author: 'human' })]), 'muse')[0]?.unread, 1)
})

test('roomTextRefusal: 長さは字で数え、秘密に見えるものは中身を出さずに断る', () => {
  assert.equal(roomTextRefusal('😀'.repeat(ROOM_TEXT_MAX), '題'), '')
  assert.match(roomTextRefusal('あ'.repeat(ROOM_TEXT_MAX + 1)), /8000/)
  assert.match(roomTextRefusal(' \n'), /text/)
  assert.match(roomTextRefusal('x', ''), /title/)
  // 作り物のトークン（組み立てて、このファイルが検査に当たらないようにする）
  const fake = ['ghp', 'a'.repeat(36)].join('_')
  const said = roomTextRefusal(`これ ${fake}`)
  assert.match(said, /GitHub/)
  assert.ok(!said.includes(fake))
  assert.match(roomTextRefusal('x', fake), /GitHub/, '題名も見る')
  assert.equal(roomSecretKind(['-----BEGIN', 'OPENSSH PRIVATE', 'KEY-----'].join(' ')), '秘密鍵')
  for (const plain of ['task-force-of-many-words-that-is-long-enough-to-match', 'コミット da1011b9c29585175386002f1c89c12eb5f204cb', 'https://github.com/o/r/pull/1']) assert.equal(roomSecretKind(plain), '', plain)
  assert.equal(roomTitle(' 一行\n二行\t三 '), '一行 二行 三')
})

test('duet はルームにだけ入る名前で、外部エージェント（sai_record・セッションの一覧）には入れない（#954）', () => {
  assert.ok(ROOM_AGENTS.includes('duet') && isRoomAgent('duet'))
  assert.ok(!(EXTERNAL_AGENTS as readonly string[]).includes('duet'))
  for (const bad of ['human', 'claude', 'Duet', '', undefined]) assert.equal(isRoomAgent(bad), false, String(bad))
  const s = { ...emptyRoom(), next_seq: 2, threads: [{ id: 't1', title: '題', created_at: new Date(NOW).toISOString(), created_by: 'duet' as const }], messages: [msg(1, { author: 'duet' })] }
  assert.ok(parseRoom(JSON.parse(JSON.stringify(s))), 'duet の投稿のあるファイルを読める')
})

test('parseRoom: 形が違えば null（空とみなさない）', () => {
  const s = stateOf([msg(1), msg(2)])
  assert.ok(parseRoom(JSON.parse(JSON.stringify(s))))
  for (const bad of [null, [], {}, { ...s, v: 2 }, { ...s, next_seq: 2 }, { ...s, messages: [msg(2), msg(1)] }, { ...s, messages: [{ ...msg(1), author: 'claude' }] }, { ...s, reads: { muse: { all: -1, threads: {} } } }]) assert.equal(parseRoom(bad), null)
})
