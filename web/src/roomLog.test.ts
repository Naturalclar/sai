import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RoomMessage, RoomThreadSummary } from '../../shared/room.ts'
import { parseRoute } from './hooks.ts'
import { roomAuthorMark, roomAuthorName, roomReadCursor, roomReplyLabel } from './roomLog.ts'

const msg = (seq: number, over: Partial<RoomMessage> = {}): RoomMessage => ({ seq, id: `m${seq}`, thread: 't1', author: 'muse', via: 'mcp', at: '2026-12-18T00:00:00.000Z', text: `本文 ${seq}`, ...over })
const thread = (over: Partial<RoomThreadSummary> = {}): RoomThreadSummary => ({ id: 't1', title: '題', created_at: '', created_by: 'muse', updated_at: '', last_author: 'muse', last_seq: 2, count: 2, unread: 1, paused: false, ...over })

test('roomReadCursor: 画面に出ている最後の投稿まで。未読なし・別のスレッドの投稿が残っている間は進めない', () => {
  assert.equal(roomReadCursor(thread({ last_seq: 9 }), [msg(1), msg(2)]), 2, '一覧の last_seq ではなく、描いた投稿まで')
  assert.equal(roomReadCursor(thread({ unread: 0 }), [msg(1)]), null)
  assert.equal(roomReadCursor(thread({ id: 't2' }), [msg(1)]), null)
  assert.equal(roomReadCursor(undefined, [msg(1)]), null)
  assert.equal(roomReadCursor(thread(), []), null)
})

test('roomAuthorName / roomAuthorMark: ルームにだけ入る名前（#954）も表示名と頭文字を持つ', () => {
  assert.deepEqual([roomAuthorName('duet'), roomAuthorMark('duet')], ['claude duet', 'Du'])
  assert.deepEqual([roomAuthorName('muse'), roomAuthorName('human')], ['Muse', 'あなた'])
})

test('roomReplyLabel: 元の 1 行目。消したもの・範囲に無いものは中身を作らない', () => {
  assert.equal(roomReplyLabel('m1', [msg(1, { text: '\n一行目\n二行目' })]), 'Muse: 一行目')
  assert.equal(roomReplyLabel('m1', [msg(1, { text: '', deleted_at: 'x' })]), 'Muse: （消した投稿）')
  assert.equal(roomReplyLabel('zz', [msg(1)]), '前の投稿への返事')
})

test('parseRoute: #/room と #/room/<UUID>。違う形は一覧へ', () => {
  const id = '00000000-0000-4000-8000-000000000000'
  assert.deepEqual(parseRoute('#/room'), { name: 'room' })
  assert.deepEqual(parseRoute(`#/room/${id}`), { name: 'room', thread: id })
  assert.deepEqual(parseRoute('#/room/../x'), { name: 'room' })
})
