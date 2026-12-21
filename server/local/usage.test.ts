import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexUsage } from '../../shared/types.ts'
import {
  CACHE_MS,
  claudeProjectsDir,
  codexSessionsDir,
  isClaudeUsageFile,
  readClaudeUsage,
  readStatusLineUsage,
  readCodexUsage,
  recentRollouts,
  recentTranscripts,
  REFRESH_MIN_MS,
  TAILNET_WAKE_MIN_MS,
  tailLines,
  TAIL_BYTES,
  UsageStore,
} from './usage.ts'

const tmp = () => mkdtemp(join(tmpdir(), 'sai-usage-'))

/** rate_limits を持つ token_count の行（手元の rollout と同じ形） */
const tokenCount = (percent: number, at: string, resetsAt = 1788956513) =>
  JSON.stringify({
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { model_context_window: 258400 },
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: percent, window_minutes: 300, resets_at: resetsAt },
        secondary: { used_percent: 20, window_minutes: 10080, resets_at: resetsAt + 500_000 },
        plan_type: 'plus',
      },
    },
  })

/** 使用量を持たない、ふつうの行。ファイルのかさ増しにも使う */
const chatter = (i: number) => JSON.stringify({ type: 'response_item', payload: { type: 'message', text: `x${i}` } })

async function writeRollout(dir: string, name: string, lines: string[], mtime?: Date): Promise<string> {
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, `${lines.join('\n')}\n`)
  if (mtime) await utimes(path, mtime, mtime)
  return path
}

test('codexSessionsDir: CODEX_HOME を尊重する（~ も展開する）。無ければ ~/.codex', () => {
  assert.equal(codexSessionsDir({}, '/home/me'), join('/home/me', '.codex', 'sessions'))
  assert.equal(codexSessionsDir({ CODEX_HOME: '/opt/codex' }, '/home/me'), join('/opt/codex', 'sessions'))
  assert.equal(codexSessionsDir({ CODEX_HOME: '~/alt' }, '/home/me'), join('/home/me', 'alt', 'sessions'))
  assert.equal(codexSessionsDir({ CODEX_HOME: '  ' }, '/home/me'), join('/home/me', '.codex', 'sessions'))
  assert.equal(claudeProjectsDir('/home/me'), join('/home/me', '.claude', 'projects'))
})

test('tailLines: 大きいファイルでも末尾しか読まず、切れた先頭行は捨てる', async () => {
  const dir = await tmp()
  // 1MB 超（手元の rollout は 12MB。全部読まないことを、読めた行の数で見る）
  const filler = Array.from({ length: 20_000 }, (_, i) => chatter(i))
  const path = await writeRollout(dir, 'big.jsonl', [...filler, tokenCount(59, '2026-09-09T08:39:28.618Z')])
  const lines = await tailLines(path)
  assert.ok(lines.length < filler.length, `末尾だけのはず: ${lines.length} 行`)
  assert.ok(lines.join('\n').length <= TAIL_BYTES)
  // 途中から始まった 1 行目を捨てているので、残りは全部 JSON として読める
  for (const line of lines) if (line.trim()) JSON.parse(line)
  assert.equal(JSON.parse(lines.at(-2)!).payload.type, 'token_count')

  // ファイルの頭から読めるときは 1 行目を捨てない
  const small = await writeRollout(dir, 'small.jsonl', [chatter(1), chatter(2)])
  assert.deepEqual(await tailLines(small), [chatter(1), chatter(2), ''])
  assert.deepEqual(await tailLines(join(dir, 'nope.jsonl')), [], '無いファイルは空')
})

test('recentRollouts: mtime の新しい順。開きっぱなしで古い日付のディレクトリにあるものも拾う', async () => {
  const root = await tmp()
  const old = new Date('2026-09-09T00:00:00Z')
  const fresh = new Date('2026-09-09T18:00:00Z')
  // 9/9 のディレクトリにあるが古い、9/4 のディレクトリにあるが新しい（手元で実際にこうなっていた）
  await writeRollout(join(root, '2026', '09', '09'), 'rollout-a.jsonl', [chatter(1)], old)
  const newest = await writeRollout(join(root, '2026', '09', '04'), 'rollout-b.jsonl', [chatter(1)], fresh)
  await writeRollout(join(root, '2026', '09', '04'), 'notes.txt', ['x'], fresh)
  // 古い Codex が sessions/ 直下に置いた .json（rate_limits を持たない）は拾わない
  await writeFile(join(root, 'rollout-2025-04-22-old.json'), '{}\n')

  const found = await recentRollouts(root)
  assert.equal(found[0], newest, 'mtime の新しい方が先')
  assert.equal(found.length, 2)
  assert.deepEqual(await recentRollouts(root, 1), [newest])
  assert.deepEqual(await recentRollouts(join(root, 'missing')), [], '置き場が無ければ空')
})

test('readCodexUsage: 一番新しい token_count を返す。同じファイルの中では最後の行', async () => {
  const root = await tmp()
  await writeRollout(
    join(root, '2026', '09', '09'),
    'rollout-a.jsonl',
    [tokenCount(10, '2026-09-09T01:00:00.000Z'), chatter(1), tokenCount(59, '2026-09-09T08:39:28.618Z')],
    new Date('2026-09-09T18:00:00Z'),
  )
  await writeRollout(join(root, '2026', '09', '08'), 'rollout-b.jsonl', [tokenCount(3, '2026-09-08T10:00:00.000Z')], new Date('2026-09-08T10:00:00Z'))

  const usage = await readCodexUsage(root)
  assert.equal(usage?.primary.used_percent, 59)
  assert.equal(usage?.primary.window_minutes, 300)
  assert.equal(usage?.secondary?.window_minutes, 10080)
  assert.equal(usage?.plan, 'plus')
  assert.equal(usage?.at, '2026-09-09T08:39:28.618Z')
})

test('readCodexUsage: rate_limits がどこにも無ければ null（Codex を使っていない人）', async () => {
  const root = await tmp()
  await writeRollout(join(root, '2026', '09', '09'), 'rollout-a.jsonl', [chatter(1), chatter(2)])
  assert.equal(await readCodexUsage(root), null)
  assert.equal(await readCodexUsage(join(root, 'missing')), null)
})

const rejected = (at: string, resetsAt: number) =>
  JSON.stringify({ timestamp: at, type: 'assistant', isApiErrorMessage: true, quotaLimits: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } })

async function writeTranscript(root: string, project: string, name: string, lines: string[], mtime?: Date): Promise<string> {
  const dir = join(root, project)
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, `${lines.join('\n')}\n`)
  if (mtime) await utimes(path, mtime, mtime)
  return path
}

test('recentTranscripts: since より古いファイルは見ない', async () => {
  const root = await tmp()
  const now = Date.now()
  const fresh = await writeTranscript(root, '-w-a', 'x.jsonl', [chatter(1)], new Date(now - 60_000))
  await writeTranscript(root, '-w-b', 'y.jsonl', [chatter(1)], new Date(now - 30 * 24 * 60 * 60 * 1000))
  await writeTranscript(root, '-w-b', 'notes.md', ['x'], new Date(now))
  assert.deepEqual(await recentTranscripts(root, now - 8 * 24 * 60 * 60 * 1000), [fresh])
  assert.deepEqual(await recentTranscripts(join(root, 'missing'), 0), [])
})

test('readClaudeUsage: 弾かれていて、まだ戻っていない記録だけを返す', async () => {
  const root = await tmp()
  const now = Date.parse('2026-09-09T10:00:00Z')
  const resets = Math.floor(now / 1000) + 42 * 60
  await writeTranscript(root, '-w-a', 'x.jsonl', [chatter(1), rejected('2026-09-09T09:30:00.000Z', resets)], new Date(now))
  const usage = await readClaudeUsage(root, now)
  assert.deepEqual(usage, { limited: { resets_at: resets, kind: 'five_hour' }, at: '2026-09-09T09:30:00.000Z' })
})

test('readClaudeUsage: 空の quotaLimits しか無い（普段）／もう戻った記録だけ、は null', async () => {
  const root = await tmp()
  const now = Date.parse('2026-09-09T10:00:00Z')
  await writeTranscript(root, '-w-a', 'x.jsonl', [JSON.stringify({ type: 'assistant', quotaLimits: {} })], new Date(now))
  await writeTranscript(root, '-w-b', 'y.jsonl', [rejected('2026-09-09T01:00:00.000Z', Math.floor(now / 1000) - 60)], new Date(now))
  assert.equal(await readClaudeUsage(root, now), null)
})

test('UsageStore: 読めないときは空の {}。CACHE_MS の間は読み直さない', async () => {
  const root = await tmp()
  const codex = join(root, 'codex')
  const claude = join(root, 'claude')
  let now = 1_000_000
  const store = new UsageStore(codex, claude, join(root, 'feed'), () => now)
  assert.deepEqual(await store.get(), {}, 'どちらも無ければ空。画面は黙って出さない')

  // キャッシュが効いている間は、あとから置いたファイルを拾わない
  await writeRollout(join(codex, '2026', '09', '09'), 'rollout-a.jsonl', [tokenCount(59, '2026-09-09T08:39:28.618Z')])
  assert.deepEqual(await store.get(), {})
  now += CACHE_MS
  assert.equal((await store.get()).codex?.primary.used_percent, 59)
})

test('UsageStore: 同時に呼ばれても読むのは 1 回（画面を開き直すたびに漁らない）', async () => {
  const root = await tmp()
  await writeRollout(join(root, '2026', '09', '09'), 'rollout-a.jsonl', [tokenCount(7, '2026-09-09T08:39:28.618Z')])
  const store = new UsageStore(root, join(root, 'none'), join(root, 'feed'))
  const [a, b] = await Promise.all([store.get(), store.get()])
  assert.equal(a, b, '同じ結果を返す（読み直していない）')
  assert.equal(a.codex?.primary.used_percent, 7)
})

/** 偽の app-server の口（#832）。聞かれた回数を数える */
const fakeLive = (seen: CodexUsage | null, read: CodexUsage | null) => {
  const calls = { read: 0, spawns: [] as (boolean | 'gate')[], gates: [] as boolean[] }
  /** 繋がっているか。false の間は、間引きの関数を渡されたら呼ぶ（本物と同じ） */
  const state = { connected: true }
  return {
    calls,
    state,
    live: {
      seen: () => seen,
      read: async (spawn: boolean | (() => boolean)) => {
        calls.read++
        calls.spawns.push(typeof spawn === 'function' ? 'gate' : spawn)
        if (typeof spawn === 'function' && !state.connected) calls.gates.push(spawn())
        return read
      },
    },
  }
}
const liveUsage = (percent: number, at: string): CodexUsage => ({ primary: { used_percent: percent, window_minutes: 300 }, at })

test('UsageStore: Codex は rollout と app-server の新しいほうを採る。押さなければ app-server には聞かない（#832）', async () => {
  const root = await tmp()
  await writeRollout(join(root, '2026', '10', '28'), 'rollout-a.jsonl', [tokenCount(30, '2026-10-28T02:00:00.000Z')])
  let now = 2_000_000
  const store = new UsageStore(root, join(root, 'none'), join(root, 'feed'), () => now)
  const { live, calls } = fakeLive(liveUsage(31, '2026-10-28T02:30:00.000Z'), liveUsage(35, '2026-10-28T03:00:00.000Z'))
  store.useCodexLive(live)
  assert.equal((await store.get()).codex?.primary.used_percent, 31, '通知で届いた値のほうが新しい')
  now += CACHE_MS
  await store.get()
  assert.equal(calls.read, 0, '開いただけ・5 分おきの取り直しでは聞かない')

  // 押したら聞く。キャッシュも捨てる
  assert.equal((await store.refresh()).codex?.primary.used_percent, 35)
  assert.equal(calls.read, 1)
  assert.equal((await store.get()).codex?.primary.used_percent, 35, '取り直した値をキャッシュに残す')
  // 続けて押しても REFRESH_MIN_MS の間は聞き直さない（ファイルは読み直す）
  now += 1000
  await store.refresh()
  assert.equal(calls.read, 1)
  now += REFRESH_MIN_MS
  await store.refresh()
  assert.equal(calls.read, 2)
  // tailnet の sai_usage（#927）は起こさない口で聞く。間引きは人の口と別に数える
  await store.refresh({ spawn: false })
  now += 1000
  await store.refresh({ spawn: false })
  assert.deepEqual(calls.spawns, [true, true, false], '起こさない口も 10 秒に 1 回まで')
  now += REFRESH_MIN_MS
  await store.refresh({ spawn: false })
  await store.refresh()
  assert.deepEqual(calls.spawns, [true, true, false, false, true], 'tailnet から続けて呼ばれても、人の「いま取り直す」は効く')
})

test('UsageStore: usage_wake の端末（wake）は、繋がっていなければ 30 分に 1 回まで起こしてよい。繋がっているときは数えない（#832 の例外）', async () => {
  const root = await tmp()
  let now = 5_000_000
  const store = new UsageStore(root, join(root, 'none'), join(root, 'feed'), () => now)
  const { live, calls, state } = fakeLive(null, liveUsage(20, '2026-12-21T00:00:00.000Z'))
  store.useCodexLive(live)
  // 繋がっている間は何回呼ばれても 1 回に数えない
  await store.refresh({ spawn: false, wake: true })
  now += REFRESH_MIN_MS
  await store.refresh({ spawn: false, wake: true })
  assert.deepEqual(calls.spawns, ['gate', 'gate'])
  assert.deepEqual(calls.gates, [], '繋がっているときは間引きを使わない')
  // 立て直しなどで切れた: 最初の 1 回は起こしてよい、30 分の間は起こさない
  state.connected = false
  now += REFRESH_MIN_MS
  await store.refresh({ spawn: false, wake: true })
  now += REFRESH_MIN_MS
  await store.refresh({ spawn: false, wake: true })
  now += TAILNET_WAKE_MIN_MS - 2 * REFRESH_MIN_MS
  await store.refresh({ spawn: false, wake: true })
  assert.deepEqual(calls.gates, [true, false, false], '起こしたあと 30 分は起こさない（起こせなかったときも数える）')
  now += 2 * REFRESH_MIN_MS
  await store.refresh({ spawn: false, wake: true })
  assert.deepEqual(calls.gates, [true, false, false, true], '30 分たてばまた起こしてよい')
  // ほかの端末が数秒前に呼んでいても、起こしてよい端末の取り直しは聞く（10 秒の間引きを別に数える）
  now += TAILNET_WAKE_MIN_MS
  await store.refresh({ spawn: false })
  now += 1000
  await store.refresh({ spawn: false, wake: true })
  assert.deepEqual(calls.gates, [true, false, false, true, true], 'ほかの端末の取り直しに間引かれない')
  // usage_wake の無い端末は今までどおり起こさない。人の「いま取り直す」は間引きに関わらず起こす
  now += REFRESH_MIN_MS
  await store.refresh({ spawn: false })
  await store.refresh()
  assert.deepEqual(calls.spawns.slice(-2), [false, true])
})

test('UsageStore: rollout のほうが新しければ rollout。app-server が聞けない・繋いでいないときも rollout のまま（#832）', async () => {
  const root = await tmp()
  await writeRollout(join(root, '2026', '10', '28'), 'rollout-a.jsonl', [tokenCount(40, '2026-10-28T05:00:00.000Z')])
  const older = new UsageStore(root, join(root, 'none'), join(root, 'feed'))
  older.useCodexLive(fakeLive(liveUsage(31, '2026-10-28T02:30:00.000Z'), null).live)
  assert.equal((await older.refresh()).codex?.primary.used_percent, 40)

  const failing = new UsageStore(root, join(root, 'none'), join(root, 'feed'))
  failing.useCodexLive({ seen: () => null, read: () => Promise.reject(new Error('切れた')) })
  assert.equal((await failing.refresh()).codex?.primary.used_percent, 40, '聞けなくても落とさない')

  const none = new UsageStore(root, join(root, 'none'), join(root, 'feed'))
  assert.equal((await none.refresh()).codex?.primary.used_percent, 40, '口を繋いでいなければ今までどおり')
})

// ---- ステータスライン経由の割合（#250）。feed/statusline.py が feed dir に置くファイル
const usageJson = (percent: number, ts: string, resetsAt: number) =>
  JSON.stringify({ v: 1, ts, host: 'mbp', session: 'S1', model: 'claude-opus-5', rate_limits: { five_hour: { used_percentage: percent, resets_at: resetsAt } } })

test('isClaudeUsageFile: usage-claude.json とマシンごとに分けたものだけ', () => {
  assert.equal(isClaudeUsageFile('usage-claude.json'), true)
  assert.equal(isClaudeUsageFile('usage-claude.mbp.json'), true)
  assert.equal(isClaudeUsageFile('2026-09-10.jsonl'), false)
  assert.equal(isClaudeUsageFile('usage-claude.json.1234.tmp'), false, '書きかけの tmp は読まない')
  assert.equal(isClaudeUsageFile('replying.json'), false)
})

test('readStatusLineUsage: マシンごとのファイルが複数あれば一番新しいものを採る', async () => {
  const feed = await tmp()
  const now = Date.parse('2026-09-10T01:00:00+09:00')
  const resets = Math.floor(now / 1000) + 3600
  await writeFile(join(feed, 'usage-claude.mbp.json'), usageJson(20, '2026-09-10T00:10:00+09:00', resets))
  await writeFile(join(feed, 'usage-claude.mini.json'), usageJson(64, '2026-09-10T00:55:00+09:00', resets))
  const usage = await readStatusLineUsage(feed, now)
  assert.equal(usage?.primary?.used_percent, 64)
  assert.equal(usage?.at, '2026-09-10T00:55:00+09:00')
})

test('readStatusLineUsage: 壊れたファイル・ディレクトリごと無いときは null（画面は黙って出さない）', async () => {
  const feed = await tmp()
  assert.equal(await readStatusLineUsage(join(feed, 'none'), Date.now()), null)
  await writeFile(join(feed, 'usage-claude.json'), '{書きかけ')
  assert.equal(await readStatusLineUsage(feed, Date.now()), null)
})

test('UsageStore: 割合（ステータスライン）と上限中（transcript）を重ねて返す', async () => {
  const root = await tmp()
  const feed = join(root, 'feed')
  const claude = join(root, 'claude')
  await mkdir(feed, { recursive: true })
  const now = Date.parse('2026-09-10T01:00:00+09:00')
  const resets = Math.floor(now / 1000) + 3600
  await writeFile(join(feed, 'usage-claude.json'), usageJson(42, '2026-09-10T00:59:00+09:00', resets))
  await writeTranscript(claude, '-w-a', 'x.jsonl', [rejected('2026-09-10T00:30:00.000Z', resets)], new Date(now))
  const usage = await new UsageStore(join(root, 'codex'), claude, feed, () => now).get()
  assert.equal(usage.claude?.primary?.used_percent, 42, 'ステータスラインから割合')
  assert.equal(usage.claude?.limited?.resets_at, resets, 'transcript から「いま上限中」')
})

test('UsageStore: SAI から回した返信の出力の割合を、ステータスラインの古い値より優先する（#694）', async () => {
  const root = await tmp()
  const feed = join(root, 'feed')
  await mkdir(feed, { recursive: true })
  const now = Date.parse('2026-10-06T14:00:00+09:00')
  const week = Math.floor(now / 1000) + 3 * 86400
  const five = Math.floor(now / 1000) + 3600
  // 実測の形: ステータスラインは 27 時間前の週 37% だけ
  await writeFile(join(feed, 'usage-claude.json'), JSON.stringify({ v: 1, ts: '2026-10-05T10:57:58+09:00', rate_limits: { seven_day: { used_percentage: 37, resets_at: week } } }))
  const only = await new UsageStore(join(root, 'codex'), join(root, 'claude'), feed, () => now).get()
  assert.deepEqual([only.claude?.primary, only.claude?.secondary?.used_percent, only.claude?.at], [undefined, 37, '2026-10-05T10:57:58+09:00'])

  await writeFile(
    join(feed, 'usage-claude-replies.json'),
    JSON.stringify({ v: 1, ts: '2026-10-06T04:59:00.000Z', source: 'replies', rate_limits: { five_hour: { used_percentage: 2, resets_at: five }, seven_day: { used_percentage: 61, resets_at: week } } }),
  )
  const both = await new UsageStore(join(root, 'codex'), join(root, 'claude'), feed, () => now).get()
  assert.deepEqual([both.claude?.primary?.used_percent, both.claude?.secondary?.used_percent, both.claude?.at], [2, 61, '2026-10-06T04:59:00.000Z'])

  // マシンごとに分けたファイルも読み、届いたのが新しいほうを採る
  await writeFile(
    join(feed, 'usage-claude-replies.mbp.json'),
    JSON.stringify({ v: 1, ts: '2026-10-06T04:59:30.000Z', source: 'replies', rate_limits: { five_hour: { used_percentage: 3, resets_at: five }, seven_day: { used_percentage: 61, resets_at: week } } }),
  )
  assert.equal((await new UsageStore(join(root, 'codex'), join(root, 'claude'), feed, () => now).get()).claude?.primary?.used_percent, 3)
  await rm(join(feed, 'usage-claude-replies.mbp.json'))

  // 壊れた・期限切れのファイルは無いのと同じ
  await writeFile(join(feed, 'usage-claude-replies.json'), '{"v":1,"ts":')
  assert.equal((await new UsageStore(join(root, 'codex'), join(root, 'claude'), feed, () => now).get()).claude?.secondary?.used_percent, 37)
})
