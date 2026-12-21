// セッションごとの表示名・アーカイブ。JSONL（記録側）は触らず、同じディレクトリの session-meta.json に別で持つ。
// 形は { "<エンティティID>": { "name": "...", "archived_at": "..." }, ... }。アイコン画像はファイルで別（icons.ts）。(mtime, size) で覚えて変わらなければ再パースしない。
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isArchivedAt, isEmptyMeta, normalizeMeta } from '../../shared/meta.ts'
import { recentDates } from '../rows/aggregate.ts'
import type { FeedStore } from '../rows/store.ts'
import type { SessionMeta, SessionSummary } from '../../shared/types.ts'

export const META_FILE = 'session-meta.json'

export type MetaMap = Record<string, SessionMeta>

/** 一覧とフィードの表示期間が違っても、復帰の判定には同じ範囲の記録を使う。 */
export async function archiveEvidence(store: FeedStore, shown: SessionSummary[], meta: MetaMap): Promise<{ byId: Map<string, SessionSummary>; rev: string }> {
  let since = ''
  for (const session of shown) {
    const start = meta[session.id]?.archive_snapshot?.since
    if (start && (!since || start < since)) since = start
  }
  if (!since) return { byId: new Map(), rev: '' }
  const { sessions, rev } = await store.sessionsSince(since)
  return { byId: new Map(sessions.map((session) => [session.id, session])), rev }
}

/**
 * 1 つのセッションを、そのときの記録の件数を写しにしてアーカイブする（#925 の `/mcp` の `sai_archive` と、#963 のエージェントの `sai_archive`）。
 * 写し（`archive_snapshot`）があると、アーカイブした秒と同じ秒に届いた記録でも一覧に戻せる。既にアーカイブ済みで写しもあれば書かない（冪等）。
 * `target` は `store.sessions(days)` の行（`rows_by_day` が要る）
 */
export async function archiveWithSnapshot(store: FeedStore, metaStore: MetaStore, target: SessionSummary, days: number, requestedAt: Date = new Date()): Promise<void> {
  const id = target.id
  const snapshot = { since: recentDates(days, requestedAt).at(-1)!, rows_by_day: target.rows_by_day ?? {} }
  const previous = await metaStore.get(id)
  const evidence = previous?.archive_snapshot && (await archiveEvidence(store, [target], { [id]: previous }))
  await metaStore.update(id, (meta) => {
    const archived = isArchivedAt(meta, (meta.archive_snapshot && evidence?.byId.get(id)) || target)
    if (archived && meta.archive_snapshot) return meta
    return { ...meta, archived_at: archived ? meta.archived_at : requestedAt.toISOString(), archive_snapshot: snapshot }
  })
}

interface Cached {
  mtimeMs: number
  size: number
  entries: MetaMap
}

/** 壊れた値や知らないキーを落として、正規化済みの entries だけ残す */
function sanitize(obj: unknown): MetaMap {
  const out: MetaMap = {}
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out
  for (const [id, value] of Object.entries(obj as Record<string, unknown>)) {
    const { meta, error } = normalizeMeta(value)
    if (!error && !isEmptyMeta(meta)) out[id] = meta
  }
  return out
}

export class MetaStore {
  readonly path: string
  private cache: Cached | null = null
  private writes: Promise<void> = Promise.resolve()

  constructor(path: string) {
    this.path = path
  }

  /** 全部。ファイルが無ければ空。rev はファイルの (mtime, size) で、変わればセッション一覧の rev も変わる */
  async all(): Promise<{ rev: string; entries: MetaMap }> {
    let st
    try {
      st = await stat(this.path)
    } catch {
      this.cache = null
      return { rev: '', entries: {} }
    }
    const rev = `${st.mtimeMs}:${st.size}`
    if (this.cache && this.cache.mtimeMs === st.mtimeMs && this.cache.size === st.size) return { rev, entries: this.cache.entries }
    let entries: MetaMap = {}
    try {
      entries = sanitize(JSON.parse(await readFile(this.path, 'utf-8')))
    } catch {
      entries = {} // 壊れていたら空扱い。次の set で書き直される
    }
    this.cache = { mtimeMs: st.mtimeMs, size: st.size, entries }
    return { rev, entries }
  }

  async get(id: string): Promise<SessionMeta | undefined> {
    return (await this.all()).entries[id]
  }

  /**
   * 1件を置き換える。空なら消す。tmp に書いて rename するので、途中で落ちても壊れたファイルは残らない。
   * 返り値は保存後の値（消したら undefined）
   */
  async set(id: string, meta: SessionMeta): Promise<SessionMeta | undefined> {
    return this.update(id, () => meta)
  }

  /** 複数セッションを同時に片付けても、一覧や表示名の更新を上書きしないよう、読み取りから保存までを直列にする。 */
  update(id: string, change: (current: SessionMeta) => SessionMeta): Promise<SessionMeta | undefined> {
    const result = this.writes.then(() => this.writeUpdate(id, change))
    this.writes = result.then(() => {}, () => {})
    return result
  }

  private async writeUpdate(id: string, change: (current: SessionMeta) => SessionMeta): Promise<SessionMeta | undefined> {
    const { entries } = await this.all()
    const current = entries[id] ?? {}
    const meta = change(current)
    if (meta === current) return entries[id]
    const next: MetaMap = { ...entries }
    if (isEmptyMeta(meta)) delete next[id]
    else next[id] = meta
    await mkdir(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf-8')
    await rename(tmp, this.path)
    this.cache = null
    return next[id]
  }
}
