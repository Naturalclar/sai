// エージェントがセッションを閉じる（#963。`sai_archive` → `POST /api/agent/archive`）。本物の createApp を、偽の Runner・偽の git で回す。
// **git もプロセスも本物は起こさない**（`claude agents`・`gh` も偽物）。本物の ~/.agent-feed は触らない
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ARCHIVE_MAX } from '../shared/agentArchive.ts'
import type { AgentArchiveResponse, Replying, SessionSummary } from '../shared/types.ts'
import { createApp } from './app.ts'
import type { App } from './app.ts'
import { Approvals } from './approvals/approvals.ts'
import { Authenticator } from './auth.ts'
import { NoPr } from './git/pr.ts'
import { NoPrs } from './git/prs.ts'
import { FakeWorkGit } from './git/workStateFake.ts'
import { BuildFreshness } from './local/buildFreshness.ts'
import { NoAgents } from './local/claudeAgents.ts'
import type { ProgressReader } from './local/progress.ts'
import type { UsageStore } from './local/usage.ts'
import { SkillStore } from './local/skills.ts'
import { META_FILE } from './meta/meta.ts'
import { AGENT_TOKEN_FILE } from './reply/agentMessages.ts'
import type { CodexApp } from './reply/codexAppServer.ts'
import type { ReplyCommand, Runner } from './reply/runner.ts'
import { localDate } from './rows/aggregate.ts'
import { row } from './rows/aggregate.test.ts'
import { FeedStore } from './rows/store.ts'

/** 起動したら「処理中」にする（本物と同じ）。`finish()` で終わらせる */
class FakeRunner implements Runner {
  busy = new Map<string, Replying>()
  running(id: string) {
    const r = this.busy.get(id)
    return r !== undefined && !r.failed
  }
  snapshot() {
    return Object.fromEntries(this.busy)
  }
  async start(id: string, cmd: ReplyCommand) {
    this.busy.set(id, { since: new Date().toISOString(), text: cmd.text })
  }
  finish(id: string) {
    this.busy.delete(id)
  }
}

const codexApp: CodexApp = { running: () => false, replying: () => ({}), snapshot: () => ({}), getApproval: () => undefined, async start() {}, answer: () => ({ ok: false, status: 404, error: 'approval not found' }) }
const usage = { async get() { return {} } }
const progress = { async read(s: Pick<SessionSummary, 'id'>) { return { rev: '', id: s.id, active: false, steps: [], total: 0, updated_at: '', context_tokens: 0 } } }

let dir: string
let feedDir: string
let server: Server
let base: string
let token: string
let app: App
const runner = new FakeRunner()
const git = new FakeWorkGit('clean')
const saved = process.env.AGENT_FEED_HOST

const PROJECT = 'owner-a/repo-a'
const REMOTE = 'https://github.com/owner-a/repo-a'

before(async () => {
  process.env.AGENT_FEED_HOST = 'testmac'
  dir = await realpath(await mkdtemp(join(tmpdir(), 'sai-agent-archive-')))
  feedDir = join(dir, 'feed')
  await mkdir(feedDir)
  const cwdOf = (name: string) => join(dir, name)
  // 作業ディレクトリ。`dev-gone` だけは作らない（worktree を消したあと）
  for (const name of ['dev-a', 'dev-clean', 'dev-dirty', 'dev-ahead', 'dev-unknown', 'dev-busy', 'dev-remote', 'dev-other', 'dev-twice']) await mkdir(cwdOf(name))
  git.states.set(cwdOf('dev-dirty'), 'dirty')
  git.states.set(cwdOf('dev-ahead'), 'ahead')
  git.states.set(cwdOf('dev-unknown'), 'unknown')
  git.states.set(cwdOf('dev-gone'), 'unknown')
  await mkdir(cwdOf('dev-shared'))
  git.states.set(cwdOf('dev-shared'), 'ahead')
  const now = Date.now()
  const at = (i: number) => new Date(now - 60_000 + i * 1000)
  const mk = (i: number, session: string, repo: string, over: Record<string, string> = {}) => row(at(i), session, { repo, project: PROJECT, remote: REMOTE, cwd: cwdOf(repo), host: 'testmac', ...over })
  const lines = [
    mk(0, 'A1', 'dev-a'),
    mk(1, 'C1', 'dev-clean'),
    mk(2, 'D1', 'dev-dirty'),
    mk(3, 'H1', 'dev-ahead'),
    mk(4, 'U1', 'dev-unknown'),
    mk(5, 'G1', 'dev-gone'),
    mk(6, 'B1', 'dev-busy'),
    mk(7, 'R1', 'dev-remote', { host: 'othermac' }),
    mk(8, 'O1', 'dev-other', { project: 'owner-b/repo-b', remote: 'https://github.com/owner-b/repo-b' }),
    mk(9, 'T1', 'dev-twice'),
    // 同じ作業ディレクトリ（マージ済みで base より先にいる main の worktree の形）を 3 つで共有する。#964 のレビュー
    mk(10, 'S1', 'dev-s1', { cwd: cwdOf('dev-shared') }),
    mk(11, 'S2', 'dev-s2', { cwd: cwdOf('dev-shared') }),
    mk(12, 'S3', 'dev-s3', { cwd: cwdOf('dev-shared') }),
  ]
  await writeFile(join(feedDir, `${localDate(new Date(now).toISOString())}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  app = createApp(
    new FeedStore(feedDir),
    join(dir, 'dist'),
    runner,
    new Approvals(),
    new BuildFreshness(join(dir, 'dist'), [], 0),
    undefined,
    new Authenticator(async () => null),
    { tmux: { run: async () => { throw new Error('unused') } }, ps: async () => '', codexApp },
    new SkillStore(),
    git,
    new NoPr(),
    usage as unknown as UsageStore,
    progress as unknown as ProgressReader,
    new NoAgents(),
    new NoPrs(),
  )
  token = (await readFile(join(feedDir, AGENT_TOKEN_FILE), 'utf-8')).trim()
  server = createServer((req, res) => void app(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

after(async () => {
  app.dispose()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
  if (saved === undefined) delete process.env.AGENT_FEED_HOST
  else process.env.AGENT_FEED_HOST = saved
})

const post = (path: string, body: unknown, headers: Record<string, string> = { 'X-SAI-Agent-Token': token }) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
const turn = async (id: string) => {
  const res = await post(`/api/sessions/${encodeURIComponent(id)}/reply`, { text: '整理して' }, {})
  assert.equal(res.status, 202, await res.clone().text())
}
const archive = (ids: unknown, from = 'A1@dev-a') => post('/api/agent/archive', { from, ids })
const archivedIds = async (): Promise<string[]> => {
  const meta = JSON.parse(await readFile(join(feedDir, META_FILE), 'utf-8').catch(() => '{}')) as Record<string, { archived_at?: string }>
  return Object.keys(meta).filter((id) => meta[id]?.archived_at).sort()
}

test('POST /api/agent/archive: 同じリポジトリの、回っていない・作りかけの無いものだけ閉じ、ほかは理由ごとに返す（#963）', async () => {
  await turn('A1@dev-a')
  await turn('B1@dev-busy')
  const res = await archive(['C1@dev-clean', 'dev-gone', 'D1@dev-dirty', 'H1@dev-ahead', 'U1@dev-unknown', 'B1@dev-busy', 'R1@dev-remote', 'O1@dev-other', 'A1@dev-a', 'no-such', 'C1@dev-clean'])
  assert.equal(res.status, 200, await res.clone().text())
  const body = (await res.json()) as AgentArchiveResponse
  assert.deepEqual(body.archived.map((a) => a.id).sort(), ['C1@dev-clean', 'G1@dev-gone'], '呼び名（worktree 名）でも当たる。作業ディレクトリが消えたものは閉じる。同じものは 1 回')
  assert.deepEqual(
    Object.fromEntries(body.skipped.map((s) => [s.asked, s.why])),
    {
      'D1@dev-dirty': 'dirty',
      'H1@dev-ahead': 'unpushed',
      'U1@dev-unknown': 'unknown',
      'B1@dev-busy': 'busy',
      'R1@dev-remote': 'remote',
      'O1@dev-other': 'other_repo',
      'A1@dev-a': 'self',
      'no-such': 'not_found',
    },
  )
  assert.equal(body.skipped.find((s) => s.asked === 'O1@dev-other')?.name, undefined, '別のリポジトリのセッションは呼び名を出さない')
  assert.deepEqual(await archivedIds(), ['C1@dev-clean', 'G1@dev-gone'], '書いたのは閉じた 2 件だけ')
  // もう一度渡すと「アーカイブ済み」で、書き直さない
  const again = (await (await archive(['C1@dev-clean'])).json()) as AgentArchiveResponse
  assert.deepEqual([again.archived.length, again.skipped[0]?.why], [0, 'archived'])
  runner.finish('B1@dev-busy')
  runner.finish('A1@dev-a')
})

test('POST /api/agent/archive: 件数の上限を超えたら 1 件も閉じない。回していないセッション・トークンの無い呼び出しからは使えない（#963）', async () => {
  await turn('A1@dev-a')
  const before = await archivedIds()
  const many = ['T1@dev-twice', ...Array.from({ length: ARCHIVE_MAX }, (_, i) => `x-${i}`)]
  const over = await archive(many)
  assert.equal(over.status, 400)
  assert.deepEqual(await archivedIds(), before, '上限を超えたら、当たるものがあっても閉じない')
  assert.equal((await archive([])).status, 400)
  assert.equal((await post('/api/agent/archive', { from: 'A1@dev-a', ids: ['T1@dev-twice'] }, {})).status, 403, 'トークンが要る')
  assert.equal((await post('/api/agent/archive', { from: 'A1@dev-a', ids: ['T1@dev-twice'] }, { 'X-SAI-Agent-Token': token, Origin: base })).status, 403, 'ブラウザからは使えない')
  runner.finish('A1@dev-a')
  assert.equal((await archive(['T1@dev-twice'])).status, 409, 'SAI が回しているターンからだけ')
  assert.deepEqual(await archivedIds(), before)
})

test('POST /api/agent/archive: 作業ディレクトリを共有しているセッションは、その場所が base より先（ahead）でも閉じる。回っているものは閉じない（#964 のレビュー）', async () => {
  await turn('A1@dev-a')
  await turn('S3@dev-s3')
  const body = (await (await archive(['S1@dev-s1', 'S2@dev-s2', 'S3@dev-s3'])).json()) as AgentArchiveResponse
  assert.deepEqual(body.archived.map((a) => a.id).sort(), ['S1@dev-s1', 'S2@dev-s2'])
  assert.deepEqual(body.skipped.map((s) => [s.id, s.why]), [['S3@dev-s3', 'busy']])
  // 1 つだけで使っている場所の作りかけは、今までどおり閉じない
  const alone = (await (await archive(['H1@dev-ahead'])).json()) as AgentArchiveResponse
  assert.deepEqual(alone.skipped.map((s) => s.why), ['unpushed'])
  runner.finish('S3@dev-s3')
  runner.finish('A1@dev-a')
})

