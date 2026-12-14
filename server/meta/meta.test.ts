import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MetaStore } from './meta.ts'
import { isArchivedAt, isEmptyMeta, mergeMeta, normalizeMeta } from '../../shared/meta.ts'

test('normalizeMeta', () => {
  assert.deepEqual(normalizeMeta({ name: ' a  b ' }), { meta: { name: 'a b' }, error: '' })
  assert.deepEqual(normalizeMeta({}), { meta: {}, error: '' })
  assert.deepEqual(normalizeMeta({ name: '' }), { meta: {}, error: '' }, '空は「消す」')
  assert.deepEqual(normalizeMeta({ name: null }), { meta: {}, error: '' })
  assert.deepEqual(normalizeMeta({ name: 'a', icon: '🧪' }), { meta: { name: 'a' }, error: '' }, '昔の絵文字の icon は知らないキーとして捨てる')
  assert.equal(normalizeMeta(null).error !== '', true)
  assert.equal(normalizeMeta('x').error !== '', true)
})

test('normalizeMeta: archived_at は ISO に正規化、空は消す、読めない時刻は弾く', () => {
  assert.deepEqual(normalizeMeta({ archived_at: '2026-09-02T01:02:03+09:00' }), { meta: { archived_at: '2026-09-01T16:02:03.000Z' }, error: '' })
  assert.deepEqual(normalizeMeta({ archived_at: '' }), { meta: {}, error: '' })
  assert.deepEqual(normalizeMeta({ archived_at: null }), { meta: {}, error: '' })
  assert.notEqual(normalizeMeta({ archived_at: 'yesterday' }).error, '')
  assert.notEqual(normalizeMeta({ archived_at: 1 }).error, '')
  assert.equal(isEmptyMeta({ archived_at: '2026-09-01T16:02:03.000Z' }), false)
})

test('mergeMeta: 無いキーは据え置き、null / 空文字は消す', () => {
  const cur = { name: 'A', archived_at: '2026-09-01T00:00:00.000Z' }
  assert.deepEqual(mergeMeta(cur, { name: 'B' }).meta, { ...cur, name: 'B' })
  assert.deepEqual(mergeMeta(cur, { name: null }).meta, { archived_at: cur.archived_at })
  assert.deepEqual(mergeMeta(cur, { archived_at: '' }).meta, { name: 'A' })
  assert.deepEqual(mergeMeta(cur, {}).meta, cur)
  assert.deepEqual(mergeMeta(cur, { name: '', archived_at: null }).meta, {})
  assert.notEqual(mergeMeta(cur, { name: 1 }).error, '')
  assert.notEqual(mergeMeta(cur, null).error, '')
})

test('mergeMeta: persona は shared/persona.ts の id。空 / null で消え（既定に従う）、知らない値は弾く。他のキーは触らない', () => {
  const cur = { name: 'A' }
  assert.deepEqual(mergeMeta(cur, { persona: 'ISTJ' }).meta, { name: 'A', persona: 'ISTJ' })
  assert.deepEqual(mergeMeta(cur, { persona: ' none ' }).meta, { name: 'A', persona: 'none' }, '「性格なし」も選べる')
  assert.deepEqual(mergeMeta({ name: 'A', persona: 'ISTJ' }, { persona: '' }).meta, { name: 'A' })
  assert.deepEqual(mergeMeta({ name: 'A', persona: 'ISTJ' }, { persona: null }).meta, { name: 'A' })
  assert.deepEqual(mergeMeta({ name: 'A', persona: 'ISTJ' }, { name: 'B' }).meta, { name: 'B', persona: 'ISTJ' }, '名前だけ変えても性格は残る')
  assert.notEqual(mergeMeta(cur, { persona: 'XXXX' }).error, '')
  assert.notEqual(mergeMeta(cur, { persona: 1 }).error, '')
  assert.equal(isEmptyMeta({ persona: 'ISTJ' }), false)
})

test('mergeMeta: permission_mode は画面から選べるものだけ。空 / null で消え、他のキーは触らない', () => {
  const cur = { name: 'A' }
  assert.deepEqual(mergeMeta(cur, { permission_mode: 'acceptEdits' }).meta, { name: 'A', permission_mode: 'acceptEdits' })
  assert.deepEqual(mergeMeta(cur, { permission_mode: ' acceptEdits ' }).meta, { name: 'A', permission_mode: 'acceptEdits' })
  assert.deepEqual(mergeMeta({ name: 'A', permission_mode: 'acceptEdits' }, { permission_mode: '' }).meta, { name: 'A' })
  assert.deepEqual(mergeMeta({ name: 'A', permission_mode: 'acceptEdits' }, { permission_mode: null }).meta, { name: 'A' })
  assert.deepEqual(
    mergeMeta({ name: 'A', permission_mode: 'acceptEdits' }, { name: 'B' }).meta,
    { name: 'B', permission_mode: 'acceptEdits' },
    '名前だけ変えてもモードは残る',
  )
  // 素通し（bypassPermissions）は #253 で選べるようにした。受ける
  assert.deepEqual(mergeMeta(cur, { permission_mode: 'bypassPermissions' }).meta, { name: 'A', permission_mode: 'bypassPermissions' })
  // REPLY_MODES に無いものは今までどおり口としても受けない（画面に並べないだけでなく）
  // Auto mode は #691 で選べるようにした
  assert.deepEqual(mergeMeta(cur, { permission_mode: 'auto' }).meta, { name: 'A', permission_mode: 'auto' })
  for (const bad of ['dontAsk', 'default', 'plan', 'manual', 'XXX', 1]) {
    assert.notEqual(mergeMeta(cur, { permission_mode: bad }).error, '', `${String(bad)} は弾く`)
  }
  assert.equal(isEmptyMeta({ permission_mode: 'acceptEdits' }), false, 'モードだけでも空ではない（エントリが消えない）')
})

test('mergeMeta: model は別名かモデル名。空 / null で消え、変な文字と長すぎるものは弾く。他のキーは触らない', () => {
  const cur = { name: 'A' }
  assert.deepEqual(mergeMeta(cur, { model: ' opus ' }).meta, { name: 'A', model: 'opus' })
  assert.deepEqual(mergeMeta(cur, { model: 'claude-opus-5' }).meta, { name: 'A', model: 'claude-opus-5' })
  assert.deepEqual(mergeMeta(cur, { model: 'fable[1m]' }).meta, { name: 'A', model: 'fable[1m]' }, '設定ファイルの書き方も通す')
  assert.deepEqual(mergeMeta({ name: 'A', model: 'opus' }, { model: '' }).meta, { name: 'A' })
  assert.deepEqual(mergeMeta({ name: 'A', model: 'opus' }, { model: null }).meta, { name: 'A' })
  assert.deepEqual(mergeMeta({ name: 'A', model: 'opus' }, { name: 'B' }).meta, { name: 'B', model: 'opus' }, '名前だけ変えてもモデルは残る')
  assert.notEqual(mergeMeta(cur, { model: 'opus; rm -rf /' }).error, '')
  assert.notEqual(mergeMeta(cur, { model: '--dangerously-skip-permissions' }).error, '', '引数に化けない')
  assert.notEqual(mergeMeta(cur, { model: 'a'.repeat(65) }).error, '')
  assert.notEqual(mergeMeta(cur, { model: 1 }).error, '')
  assert.equal(isEmptyMeta({ model: 'opus' }), false, 'モデルだけでもエントリは残る')
})

test('MetaStore: 無ければ空、set で書け、空にすると消え、壊れたファイルは空扱い', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-meta-'))
  try {
    const path = join(dir, 'sub', 'session-meta.json')
    const store = new MetaStore(path)
    assert.deepEqual(await store.all(), { rev: '', entries: {} })
    assert.equal(await store.get('a'), undefined)

    assert.deepEqual(await store.set('a', { name: 'A' }), { name: 'A' })
    const first = await store.all()
    assert.ok(first.rev)
    assert.deepEqual(first.entries, { a: { name: 'A' } })
    assert.deepEqual((await readdir(join(dir, 'sub'))), ['session-meta.json'], 'tmp は残らない')

    await store.set('b', { name: 'B' })
    assert.deepEqual((await store.all()).entries, { a: { name: 'A' }, b: { name: 'B' } })
    assert.equal(await store.set('a', {}), undefined)
    assert.deepEqual((await store.all()).entries, { b: { name: 'B' } })

    // 同じ状態なら同じ rev、変われば変わる
    const r1 = (await store.all()).rev
    assert.equal((await store.all()).rev, r1)
    await store.set('c', { name: 'C' })
    assert.notEqual((await store.all()).rev, r1)

    // 壊れたファイル・変な値
    await writeFile(path, '{ broken')
    assert.deepEqual((await store.all()).entries, {})
    await writeFile(path, JSON.stringify({ ok: { name: 'x' }, old: { icon: '🧪' }, bad: { name: 1 }, empty: {}, junk: 1 }))
    assert.deepEqual((await store.all()).entries, { ok: { name: 'x' } }, '通らない値と、昔の絵文字だけのエントリは落とす')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mergeMeta: digest_off は「あることが状態」。false / null / 空 はどれも消す（作るに戻る。#263）', () => {
  const cur = { name: 'A', persona: 'ISTJ' as const }
  // 立てる
  assert.deepEqual(mergeMeta(cur, { digest_off: true }).meta, { ...cur, digest_off: true })
  // 戻す。**boolean の false でも消える**のがこの形の要（`if (value)` の規則を崩さない）
  const off = { ...cur, digest_off: true as const }
  assert.deepEqual(mergeMeta(off, { digest_off: false }).meta, cur)
  assert.deepEqual(mergeMeta(off, { digest_off: null }).meta, cur)
  assert.deepEqual(mergeMeta(off, { digest_off: '' }).meta, cur)
  // 省略は据え置き（persona だけ変えても切れたまま）
  assert.deepEqual(mergeMeta(off, { persona: 'ENFP' }).meta, { ...off, persona: 'ENFP' })
  // これだけでも「何か付いている」扱い（session-meta.json から捨てられない）
  assert.equal(isEmptyMeta({ digest_off: true }), false)
  assert.equal(isEmptyMeta({}), true)
})

test('mergeMeta: continued_from / continued_to / continued_at は入る・消せる。他のキーは触らない（#442）', () => {
  const linked = mergeMeta({ name: 'a' }, { continued_from: ' S1@r ', continued_to: 'S3@r', continued_at: '2026-10-01T11:00:00+09:00' })
  assert.deepEqual(linked, { meta: { name: 'a', continued_from: 'S1@r', continued_to: 'S3@r', continued_at: '2026-10-01T11:00:00+09:00' }, error: '' })
  assert.deepEqual(mergeMeta(linked.meta, { continued_from: null, continued_to: '', continued_at: '' }).meta, { name: 'a' })
  // ファイルの読み込み（normalizeMeta）でも落ちない
  assert.deepEqual(normalizeMeta({ continued_from: 'S1@r' }).meta, { continued_from: 'S1@r' })
  assert.equal(isEmptyMeta({ continued_to: 'S3@r' }), false)
  assert.match(mergeMeta({}, { continued_from: 1 }).error, /文字列/)
  assert.match(mergeMeta({}, { continued_to: 'x'.repeat(301) }).error, /長すぎ/)
  assert.match(mergeMeta({}, { continued_at: 'きのう' }).error, /ISO/)
})

test('MetaStore: 複数のアーカイブと表示名を並行して更新できる', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sai-meta-'))
  try {
    const store = new MetaStore(join(dir, 'session-meta.json'))
    const archived_at = '2026-01-01T00:00:00.000Z'
    await Promise.all([
      store.update('a', (m) => ({ ...m, name: 'A' })),
      store.update('a', (m) => ({ ...m, archived_at })),
      store.update('b', (m) => ({ ...m, archived_at })),
    ])
    assert.deepEqual((await store.all()).entries, { a: { name: 'A', archived_at }, b: { archived_at } })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('アーカイブの記録件数は集計期間に合わせて比較し、手動で戻すと消える', () => {
  const end = '2026-09-02T10:00:00.000Z'
  const counts = { '2026-09-01': 2, '2026-09-02': 1 }
  const meta = { archived_at: end, archive_snapshot: { since: '2026-09-01', rows_by_day: counts } }
  assert.deepEqual(normalizeMeta(meta).meta, meta)
  assert.equal(isArchivedAt(meta, { end, rows_by_day: { '2026-09-02': 1 } }), true)
  assert.equal(isArchivedAt(meta, { end, rows_by_day: { ...counts, '2026-08-31': 4 } }), true)
  assert.equal(isArchivedAt(meta, { end, rows_by_day: { ...counts, '2026-09-01': 3 } }), false)
  assert.equal(isArchivedAt(meta, { end, rows_by_day: { '2026-09-03': 1 } }), false)
  assert.deepEqual(mergeMeta(meta, { archived_at: null }).meta, {})
  assert.equal(isArchivedAt({ archived_at: end }, { end }), true)
})
