import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregate } from '../rows/aggregate.ts'
import { feedFiles, parseRows } from '../rows/store.ts'
import { appendRecord, parseRecordArgs, recordRow, RECORD_TEXT_MAX } from './record.ts'

const NOW = new Date('2026-12-14T02:00:00Z') // Asia/Tokyo では 2026-12-14 11:00

test('parseRecordArgs: 外部エージェントだけ受け、session の形を確かめる', () => {
  const ok = parseRecordArgs({ agent: 'muse', session: 'chat-a', user_text: '聞く', text: '答える' })
  assert.equal(typeof ok, 'object')
  assert.match(parseRecordArgs({ agent: 'claude', session: 'chat-a', user_text: '', text: 'x' }) as string, /muse \/ grokbot \/ dots/)
  assert.match(parseRecordArgs({ agent: 'dots', session: 'a@b', user_text: '', text: 'x' }) as string, /session/)
  assert.match(parseRecordArgs({ agent: 'dots', session: '../x', user_text: '', text: 'x' }) as string, /session/)
  assert.match(parseRecordArgs({ agent: 'grokbot', session: 'chat-a', text: 'x' }) as string, /user_text/)
  assert.match(parseRecordArgs({ agent: 'grokbot', session: 'chat-a', user_text: '', text: '  ' }) as string, /text/)
})

test('recordRow: ts・host・event・repo はサーバが刻み、本文は 20000 字で切って clipped に載せる', () => {
  const row = recordRow(
    { agent: 'grokbot', session: 'chat-a', user_text: 'あ'.repeat(RECORD_TEXT_MAX + 1), text: '返答', title: '題名', model: 'model-a' },
    'me@example.com',
    NOW,
  )
  assert.equal(row.ts, NOW.toISOString())
  assert.equal(row.agent, 'grokbot')
  assert.equal(row.repo, 'grokbot')
  assert.equal(row.event, 'Stop')
  assert.equal(row.session_source, 'payload')
  assert.equal(row.host, 'me@example.com')
  assert.equal(Array.from(row.user_text ?? '').length, RECORD_TEXT_MAX)
  assert.deepEqual(row.clipped, ['user_text'])
  assert.equal(row.first_user_text, '題名')
  assert.equal(row.model, 'model-a')
  assert.equal(row.no_digest, true)
})

test('appendRecord: <agent> 付きの日付ファイルに足し、集計でセッションになる', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-record-'))
  try {
    const row = recordRow({ agent: 'muse', session: 'chat-a', user_text: '聞く', text: '答える' }, 'me@example.com', NOW)
    const name = await appendRecord(dir, row)
    assert.equal(name, '2026-12-14.muse.jsonl')
    assert.deepEqual(feedFiles([name, 'dots-inbox.jsonl'], ['2026-12-14']), [name], '集計の読みが拾う形')
    const rows = parseRows(await readFile(join(dir, name), 'utf-8'))
    const sessions = aggregate(rows)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0]!.id, 'chat-a@muse')
    assert.equal(sessions[0]!.agent, 'muse')
    assert.equal(sessions[0]!.turns, 1)
    assert.equal(sessions[0]!.last_text, '答える')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
