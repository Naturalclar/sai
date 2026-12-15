// セッション一覧の PR の状態と、閉じた PR の `/brief-pr` セッションの自動アーカイブ（#937）。
// PR を読む口は偽物で、gh には触らない。名前・中身は作り物だけ
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionsResponse } from '../shared/types.ts'
import { createApp } from './app.ts'
import { FeedStore } from './rows/store.ts'
import { localDate } from './rows/aggregate.ts'
import { row } from './rows/aggregate.test.ts'
import { NoPrs, type RefState } from './git/prs.ts'
import { META_FILE, MetaStore } from './meta/meta.ts'

class FakePrs extends NoPrs {
  override readonly available = true as unknown as false
  asked: string[] = []
  states = new Map<string, RefState>()
  async refState(repo: string, number: number): Promise<RefState | null> {
    this.asked.push(`${repo}#${number}`)
    return this.states.get(`${repo}#${number}`) ?? null
  }
}

let dir: string
let base: string
let server: Server
const prs = new FakePrs()
const remote = 'https://github.com/o/known'

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sai-pr-state-'))
  const feedDir = join(dir, 'feed')
  await (await import('node:fs/promises')).mkdir(feedDir)
  const now = new Date()
  const brief = (session: string, url: string, i: number) =>
    row(new Date(now.getTime() - i * 60_000), session, { repo: 'kb', cwd: dir, project: 'o/kb', remote: 'https://github.com/o/kb', text: '作り物の返答', user_text: `/brief-pr ${url}`, first_user_text: `/brief-pr ${url}` })
  const rows = [
    // 記録で知っているリポジトリ（remote があるセッション）
    row(now, 'S-known', { repo: 'known', cwd: dir, project: 'o/known', remote }),
    brief('B-merged', 'https://github.com/o/known/pull/1', 1),
    brief('B-open', 'https://github.com/o/known/pull/2', 2),
    brief('B-closed', 'https://github.com/o/known/pull/3', 3),
    brief('B-unknown', 'https://github.com/x/unknown/pull/4', 4),
    // 人がアーカイブした（あとで人が戻す）・アーカイブのあとに新しい行で戻った。どちらもマージ済みの PR
    brief('B-human', 'https://github.com/o/known/pull/1', 6),
    brief('B-returned', 'https://github.com/o/known/pull/1', 7),
    // ふつうの作業のセッションで、あとから人が /brief-pr を打った（最初の指示ではない）
    row(new Date(now.getTime() - 5 * 60_000), 'D-later', { repo: 'kb', cwd: dir, project: 'o/kb', remote: 'https://github.com/o/kb', text: '作り物の返答', user_text: '/brief-pr https://github.com/o/known/pull/1', first_user_text: '作り物の依頼' }),
  ]
  await writeFile(join(feedDir, `${localDate(now.toISOString())}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const old = new Date(now.getTime() - 60 * 60_000).toISOString()
  const metaStore = new MetaStore(join(feedDir, META_FILE))
  await metaStore.update(`B-returned@kb`, (m) => ({ ...m, archived_at: old }))
  await metaStore.update(`B-human@kb`, (m) => ({ ...m, archived_at: now.toISOString() }))
  prs.states.set('o/known#1', { kind: 'pr', closed_at: '2026-12-01T00:00:00Z', open: false })
  prs.states.set('o/known#2', { kind: 'pr', closed_at: '', open: true })
  prs.states.set('o/known#3', { kind: 'pr', closed_at: '', open: false })
  const terminal = { tmux: { run: async () => { throw new Error('unused') } }, ps: async () => '' }
  const app = createApp(new FeedStore(feedDir), join(dir, 'dist'), undefined, undefined, undefined, undefined, undefined, terminal, undefined, undefined, undefined, undefined, undefined, undefined, prs)
  server = createServer((req, res) => void app(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(dir, { recursive: true, force: true })
})

const list = async (archived = false) => (await (await fetch(`${base}/api/sessions?days=7${archived ? '&archived=1' : ''}`)).json()) as SessionsResponse
const byPrefix = (r: SessionsResponse, p: string) => r.sessions.find((s) => s.id.startsWith(p))

test('一覧は gh を待たない。裏で引いた状態を次から載せ、閉じた PR の brief-pr セッションはアーカイブする（#937）', async () => {
  const first = await list()
  assert.equal(byPrefix(first, 'B-merged')?.pr_state, undefined, '最初は引いていない（待たない）')
  // 裏の列が終わるのを待つ
  for (let i = 0; i < 50 && prs.asked.length < 3; i++) await new Promise((r) => setTimeout(r, 10))
  await new Promise((r) => setTimeout(r, 20))
  const next = await list()
  assert.notEqual(next.rev, first.rev, '状態が載ったら rev が変わる')
  // マージ済み・クローズ済みはアーカイブされて既定の一覧から外れる。open は残る
  assert.equal(byPrefix(next, 'B-merged'), undefined)
  assert.equal(byPrefix(next, 'B-closed'), undefined)
  assert.equal(byPrefix(next, 'B-open')?.pr_state?.state, 'open')
  assert.equal(byPrefix(next, 'B-unknown')?.pr_state, undefined)
  assert.ok(byPrefix(next, 'B-unknown'), '状態が分からないものは触らない')
  assert.ok(!prs.asked.some((a) => a.startsWith('x/unknown')), '記録で知らないリポジトリは gh に渡さない')
  const later = byPrefix(next, 'D-later')
  assert.ok(later, 'あとから /brief-pr を打ったふつうのセッションはアーカイブしない')
  assert.equal(later?.pr_state, undefined, '担当の PR は最初の指示から読む')
  const archived = await list(true)
  assert.ok(byPrefix(archived, 'B-merged'), 'アーカイブ済みに入る')
  assert.ok(byPrefix(archived, 'B-closed'))
  assert.equal(byPrefix(archived, 'B-merged')?.pr_state, undefined, 'アーカイブ済みのセッションは引かない')
  // 人がアーカイブを外したら、もう一度はアーカイブしない
  const id = byPrefix(archived, 'B-merged')!.id
  await fetch(`${base}/api/sessions/${encodeURIComponent(id)}/meta`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived_at: '' }) })
  const after2 = await list()
  assert.deepEqual(byPrefix(after2, 'B-merged')?.pr_state, { repo: 'o/known', number: 1, state: 'merged' }, '外したものに重ねない（一覧に残る）')
  assert.equal(byPrefix(await list(), 'B-merged')?.pr_state?.state, 'merged')
  assert.equal(prs.asked.filter((a) => a === 'o/known#1').length, 1, '閉じたものは引き直さない')
})

test('人がアーカイブしたもの・戻ってきたものは、PR が閉じていても自動では閉じ直さない（#937）', async () => {
  await list()
  for (let i = 0; i < 50 && !byPrefix(await list(), 'B-returned')?.pr_state; i++) await new Promise((r) => setTimeout(r, 10))
  const now = await list()
  assert.equal(byPrefix(now, 'B-returned')?.pr_state?.state, 'merged', '状態は載る')
  assert.ok(byPrefix(now, 'B-returned'), 'アーカイブから戻ったものは閉じ直さない')
  // 人が閉じていたものを人が戻したら、そのまま一覧に残る
  const id = byPrefix(await list(true), 'B-human')!.id
  await fetch(`${base}/api/sessions/${encodeURIComponent(id)}/meta`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived_at: '' }) })
  await list()
  for (let i = 0; i < 50 && !byPrefix(await list(), 'B-human')?.pr_state; i++) await new Promise((r) => setTimeout(r, 10))
  const after3 = await list()
  assert.equal(byPrefix(after3, 'B-human')?.pr_state?.state, 'merged')
  assert.ok(byPrefix(after3, 'B-human'), '人が戻したものは閉じ直さない')
})
