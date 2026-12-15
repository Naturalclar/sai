import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACTIVE_MS, claudeSessionTimes, codexSessionTimes, countSessions, grokSessionTimes, usageSnapshot, windowKind } from './usageSnapshot.ts'

const NOW = Date.parse('2026-12-15T05:00:00Z') // Asia/Tokyo の 12/15 14:00

test('countSessions: active は 15 分以内、today は Asia/Tokyo の今日、total は全部（#927）', () => {
  const times = [
    NOW - 60_000, // 1 分前
    NOW - ACTIVE_MS - 1, // 15 分を少し過ぎた
    Date.parse('2026-12-14T15:30:00Z'), // 東京の 12/15 00:30（UTC ではまだ 12/14）
    Date.parse('2026-12-14T14:30:00Z'), // 東京の 12/14 23:30
  ]
  assert.deepEqual(countSessions(times, NOW), { active: 1, today: 3, total: 4 })
  assert.deepEqual(countSessions([], NOW), { active: 0, today: 0, total: 0 })
})

test('windowKind: 5 時間と 1 週間は名前、それ以外は分', () => {
  assert.equal(windowKind(300), 'five_hour')
  assert.equal(windowKind(10080), 'seven_day')
  assert.equal(windowKind(60), '60m')
  assert.equal(windowKind(undefined), 'unknown')
})

test('usageSnapshot: 値はそのまま形にし、無いものは作らない。古い値も観測時刻つきで返す。Grok は null と理由', () => {
  const counts = { claude: { active: 1, today: 2, total: 3 }, codex: { active: 0, today: 0, total: 5 }, grok: { active: 0, today: 0, total: 0 } }
  const snap = usageSnapshot(
    {
      claude: { secondary: { used_percent: 14, window_minutes: 10080, resets_at: 1797440400 }, limited: { kind: 'five_hour', resets_at: 1797000000 }, at: '2026-12-15T04:00:00.000Z' },
      codex: { primary: { used_percent: 13, window_minutes: 10080, resets_at: 1794988138 }, plan: 'plus', at: '2026-11-18T07:07:56.636Z' },
    },
    counts,
    NOW,
    'host-a',
  )
  assert.equal(snap.observed_at, '2026-12-15T05:00:00.000Z')
  assert.equal(snap.host, 'host-a')
  assert.deepEqual(snap.providers.claude.windows, [{ kind: 'seven_day', used_percent: 14, resets_at: 1797440400, window_minutes: 10080 }], '無い 5 時間の枠は作らない')
  assert.deepEqual(snap.providers.claude.limited, { kind: 'five_hour', resets_at: 1797000000 })
  assert.deepEqual(snap.providers.codex.windows, [{ kind: 'seven_day', used_percent: 13, resets_at: 1794988138, window_minutes: 10080 }], '戻る時刻を過ぎていてもそのまま')
  assert.equal(snap.providers.codex.plan_type, 'plus')
  assert.equal(snap.providers.codex.observed_at, '2026-11-18T07:07:56.636Z')
  assert.equal(snap.providers.grok.windows, null)
  assert.ok(snap.providers.grok.note)
  assert.deepEqual(snap.providers.codex.sessions, counts.codex)

  const empty = usageSnapshot({}, counts, NOW, 'host-a')
  assert.deepEqual(empty.providers.claude.windows, [])
  assert.equal(empty.providers.claude.observed_at, null)
  assert.equal(empty.providers.codex.plan_type, null)
})

test('セッションの数え方: Claude はサブエージェントを数えず、Codex は UUID で重ね、Grok は記録のファイルの一番新しい時刻（#927）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-usage-snap-'))
  try {
    const claude = join(dir, 'claude')
    await mkdir(join(claude, 'p1', 's1', 'subagents'), { recursive: true })
    await writeFile(join(claude, 'p1', 's1.jsonl'), '')
    await writeFile(join(claude, 'p1', 's1', 'subagents', 'agent-a.jsonl'), '')
    await mkdir(join(claude, 'p2'), { recursive: true })
    await writeFile(join(claude, 'p2', 's2.jsonl'), '')
    assert.deepEqual([...(await claudeSessionTimes(claude)).keys()].sort(), ['s1', 's2'])

    const codex = join(dir, 'codex')
    const id = '0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'
    await mkdir(join(codex, '2026', '12', '14'), { recursive: true })
    await mkdir(join(codex, '2026', '12', '15'), { recursive: true })
    await writeFile(join(codex, '2026', '12', '14', `rollout-2026-12-14T00-00-00-${id}.jsonl`), '')
    await writeFile(join(codex, '2026', '12', '15', `rollout-2026-12-15T00-00-00-${id}.jsonl`), '')
    await writeFile(join(codex, '2026', '12', '15', 'notes.txt'), '')
    assert.equal((await codexSessionTimes(codex)).size, 1, '同じ UUID は 1 つ')

    const grok = join(dir, 'grok')
    await mkdir(join(grok, 'place', id), { recursive: true })
    await mkdir(join(grok, 'place', 'not-a-session'), { recursive: true })
    await writeFile(join(grok, 'place', 'prompt_history.jsonl'), '')
    await writeFile(join(grok, 'place', id, 'events.jsonl'), '')
    await writeFile(join(grok, 'place', id, 'summary.json'), '')
    const old = new Date(NOW - 86_400_000)
    await utimes(join(grok, 'place', id, 'events.jsonl'), old, old)
    const times = await grokSessionTimes(grok)
    assert.deepEqual([...times.keys()], [id])
    assert.ok(times.get(id)! > old.getTime(), '一番新しいファイル（summary.json）の時刻')
    assert.equal((await grokSessionTimes(join(dir, 'none'))).size, 0, '無ければ 0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
