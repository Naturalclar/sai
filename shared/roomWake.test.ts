// ルームの起こしの判定。本文は作り物だけ
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ROOM_AGENT_STREAK_MAX, emptyRoom } from './room.ts'
import type { RoomMessage, RoomState, RoomThread } from './room.ts'
import { dotsWakeAllowed, roomMentions, roomWakeAllowed, roomWakeReason } from './roomWake.ts'

const thread = (over: Partial<RoomThread> = {}): RoomThread => ({ id: 't1', title: '題', created_at: '2026-12-20T00:00:00.000Z', created_by: 'human', ...over })
const msg = (over: Partial<RoomMessage> = {}): RoomMessage => ({ seq: 1, id: 'm1', thread: 't1', author: 'human', via: 'screen', at: '2026-12-20T00:00:00.000Z', text: '見て', ...over })
const stateOf = (messages: RoomMessage[], threads: RoomThread[] = [thread()]): RoomState => ({ ...emptyRoom(), next_seq: messages.length + 1, threads, messages })

test('呼びかけは @名前 と @all だけ。名前の続きや自分の投稿では起こさない', () => {
  assert.equal(roomMentions('hello @grokbot please', 'grokbot'), true)
  assert.equal(roomMentions('@ALL 集まって', 'grokbot'), true)
  assert.equal(roomMentions('@grokbotx は別人', 'grokbot'), false)
  assert.equal(roomMentions('mail@grokbot.example', 'grokbot'), false)
  assert.equal(roomWakeReason(msg({ author: 'grokbot', text: '@grokbot 自分' }), 'grokbot'), null)
  assert.equal(roomWakeReason(msg({ author: 'muse', text: '@grokbot 頼む' }), 'grokbot'), 'mention')
  assert.equal(roomWakeReason(msg({ author: 'muse', text: '独り言' }), 'grokbot'), null)
  assert.equal(roomWakeReason(msg({ author: 'human', text: '本文' }), 'grokbot'), 'human_post')
  assert.equal(roomWakeReason(msg({ deleted_at: '2026-12-20T00:01:00.000Z', text: '' }), 'grokbot'), null)
})

test('閉じたスレッドと、人以外で止まっているスレッドでは起こさない。人の投稿は再開として起こす', () => {
  const closed = stateOf([msg()], [thread({ closed_at: '2026-12-20T00:02:00.000Z' })])
  assert.equal(roomWakeAllowed(closed, closed.messages[0]!, 'grokbot'), null)

  const pausedMsgs: RoomMessage[] = []
  for (let i = 0; i < ROOM_AGENT_STREAK_MAX; i++) pausedMsgs.push(msg({ seq: i + 1, id: `a${i}`, author: 'muse', via: 'mcp', text: i === ROOM_AGENT_STREAK_MAX - 1 ? '@grokbot 最後' : `n${i}` }))
  const paused = stateOf(pausedMsgs)
  assert.equal(roomWakeAllowed(paused, pausedMsgs.at(-1)!, 'grokbot'), null, '止まったあとのエージェントの呼びかけでは起こさない')

  const resumed = stateOf([...pausedMsgs, msg({ seq: ROOM_AGENT_STREAK_MAX + 1, id: 'h', text: '再開' })])
  assert.equal(roomWakeAllowed(resumed, resumed.messages.at(-1)!, 'grokbot'), 'human_post')
})

test('dots は名指しか同じスレッドの生きた親投稿への直接返信だけで起こす', () => {
  const parent = msg({ id: 'parent', author: 'dots' })
  const check = (over: Partial<RoomMessage>, history = [parent], threads = [thread()]) => {
    const message = msg(over)
    return dotsWakeAllowed(stateOf([...history, message], threads), message)
  }
  for (const text of ['一般の投稿', '@all', '@dots_extra', 'me@dots.example', '@dots2']) assert.equal(check({ text }), null)
  assert.equal(check({ text: '確認を @DOTS。' }), 'mention')
  assert.equal(check({ author: 'duet', text: '@dots' }), 'mention')
  assert.equal(check({ reply_to: parent.id }), 'direct_reply')
  assert.equal(check({ reply_to: parent.id, author: 'duet' }), 'direct_reply')
  assert.equal(check({ reply_to: parent.id, author: 'dots', text: '@dots' }), null)
  assert.equal(check({ reply_to: parent.id, deleted_at: parent.at }), null)
  assert.equal(check({ reply_to: parent.id }, [{ ...parent, author: 'muse' }]), null)
  assert.equal(check({ reply_to: parent.id }, [{ ...parent, thread: 'other' }]), null)
  for (const history of [[], [{ ...parent, deleted_at: parent.at }]]) {
    assert.equal(check({ reply_to: parent.id }, history), null)
    assert.equal(check({ reply_to: parent.id, text: '@dots' }, history), 'mention')
    assert.equal(check({ reply_to: parent.id, text: '@dots', deleted_at: parent.at }, history), null)
  }
  assert.equal(check({ text: '@dots' }, [], [thread({ closed_at: parent.at })]), null)
  assert.equal(check({ text: '@dots' }, [], []), null)
  const streak = Array.from({ length: ROOM_AGENT_STREAK_MAX }, (_, i) => msg({ id: String(i), author: 'duet' }))
  assert.equal(check({ author: 'duet', text: '@dots' }, streak), null)
  assert.equal(check({ text: '再開' }, streak), null)
  assert.equal(check({ text: '再開 @dots' }, streak), 'mention')
})
