// レビュー待ちの PR の一覧（#931。tailnet の `sai_reviews`）。**手元の見張り（gh-review-watch）が書いた写しを読むだけ**。
// SAI は GitHub に聞かない（`gh` を叩かない）。取得と分類（仕事 / OSS、アサイン / レビュー依頼など）は見張りのもので、
// 見張りの既読の印（同じフォルダの `state.json`）には触らない。読む先はホームから固定で組み立て、リクエストからは受け取らない。
//
// 写しの形（見張りが毎回の取得に成功したときに書く。tmp → rename）:
//   { "v": 1, "observed_at": "<ISO>", "items": [ { "repo", "number", "url", "title", "author", "kind", "kinds", "category", "updated_at", "brief_html" } ] }
// 知らない項目は捨て、形の違う値は null にする（作らない）。
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 写しの版。上がったら読み方を足す（知らない版は読まずに理由を返す） */
export const REVIEW_SNAPSHOT_VERSION = 1
/** 写しの置き場（見張りの状態と同じフォルダの別のファイル） */
export const reviewSnapshotPath = (home: string = homedir()): string => join(home, '.cache', 'gh-review-watch', 'open.json')
/** 読む大きさの上限（壊れた・巨大なファイルで詰まらない） */
export const REVIEW_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024
/** 1 件の題名の上限（字） */
export const REVIEW_TITLE_MAX = 300
/** 返す件数の上限 */
export const REVIEW_ITEMS_MAX = 500

export interface ReviewItem {
  repo: string
  number: number | null
  url: string | null
  title: string | null
  author: string | null
  /** 見張りの分類の表示（`レビュー依頼・コメント` など。同じ PR の種類を並べたもの） */
  kind: string | null
  /** 分類の機械向けの名前（`review_requested` / `assign` / `comment` など） */
  kinds: string[]
  category: 'work' | 'oss' | null
  updated_at: string | null
  /** brief-pr の解説の HTML のパス（見張りが知っていれば） */
  brief_html: string | null
}

export interface ReviewSnapshotView {
  /** 写しを見張りが書いた時刻。写しが無ければ null */
  observed_at: string | null
  /** SAI が写しを読んだ時刻 */
  read_at: string
  source: 'gh-review-watch'
  items: ReviewItem[]
  /** 写しが無い・読めないときの理由 */
  note?: string
}

const str = (v: unknown, max = 2000): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null)
/** ISO 8601 の日時だけ（`Date.parse` は括弧の中や文を読み飛ばすので、形と長さで見る） */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/
const iso = (v: unknown): string | null => (typeof v === 'string' && v.length <= 40 && ISO_RE.test(v) && Number.isFinite(Date.parse(v)) ? v : null)

/** 写しの 1 件を返す形にする。`repo` が無いものは捨てる */
export function reviewItemOf(raw: unknown): ReviewItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  // 各部分が `.` だけのもの（`../..` など）は通さない
  const repo = typeof r.repo === 'string' && r.repo.length <= 200 && /^(?!\.+\/)[\w.-]+\/(?!\.+$)[\w.-]+$/.test(r.repo) ? r.repo : null
  if (!repo) return null
  const url = typeof r.url === 'string' && /^https:\/\/github\.com\//.test(r.url) ? r.url.slice(0, 500) : null
  return {
    repo,
    number: typeof r.number === 'number' && Number.isInteger(r.number) && r.number > 0 ? r.number : null,
    url,
    title: str(r.title, REVIEW_TITLE_MAX),
    author: str(r.author, 100),
    kind: str(r.kind, 100),
    kinds: Array.isArray(r.kinds) ? r.kinds.filter((k): k is string => typeof k === 'string' && /^[a-z_]{1,40}$/.test(k)).slice(0, 10) : [],
    category: r.category === 'work' || r.category === 'oss' ? r.category : null,
    updated_at: iso(r.updated_at),
    brief_html: typeof r.brief_html === 'string' && r.brief_html.startsWith('/') && r.brief_html.endsWith('.html') ? r.brief_html.slice(0, 1000) : null,
  }
}

/** 写しのファイルの中身（JSON を読んだもの）から返す形にする。純粋関数 */
export function reviewSnapshotOf(parsed: unknown, readAt: string): ReviewSnapshotView {
  const base = { read_at: readAt, source: 'gh-review-watch' as const }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...base, observed_at: null, items: [], note: '見張りの写しの形が違います' }
  const p = parsed as Record<string, unknown>
  if (p.v !== REVIEW_SNAPSHOT_VERSION) return { ...base, observed_at: null, items: [], note: `見張りの写しの版（${String(p.v)}）を SAI が知りません` }
  const items = Array.isArray(p.items) ? p.items.slice(0, REVIEW_ITEMS_MAX).map(reviewItemOf).filter((i): i is ReviewItem => i !== null) : []
  return { ...base, observed_at: iso(p.observed_at), items }
}

/**
 * 写しを読む。ファイルの (mtime, size) が同じなら前に読んだものを使い回す（見張りは毎時しか書かない）。
 * `refresh` はそれを捨てて読み直すだけで、GitHub には聞かない
 */
export class ReviewSnapshot {
  /** 空なら写しを持たない（読まずに理由だけ返す）。本物の置き場を渡すのは `main.ts` だけ */
  readonly path: string
  private cached: { key: string; view: Omit<ReviewSnapshotView, 'read_at'> } | null = null

  constructor(path: string) {
    this.path = path
  }

  async read(opts: { refresh?: boolean } = {}): Promise<ReviewSnapshotView> {
    const readAt = new Date().toISOString()
    if (!this.path) return { observed_at: null, read_at: readAt, source: 'gh-review-watch', items: [], note: 'このサーバは見張りの写しを読むように組まれていません' }
    let key: string
    try {
      const st = await stat(this.path)
      if (!st.isFile()) return { observed_at: null, read_at: readAt, source: 'gh-review-watch', items: [], note: '見張りの写しがありません' }
      if (st.size > REVIEW_SNAPSHOT_MAX_BYTES) return { observed_at: null, read_at: readAt, source: 'gh-review-watch', items: [], note: '見張りの写しが大きすぎます' }
      key = `${st.mtimeMs}:${st.size}`
    } catch {
      return { observed_at: null, read_at: readAt, source: 'gh-review-watch', items: [], note: '見張りの写しがありません（見張りがまだ一覧を書いていない）' }
    }
    if (!opts.refresh && this.cached?.key === key) return { ...this.cached.view, read_at: readAt }
    let parsed: unknown
    try {
      const raw = await readFile(this.path)
      // stat と読むまでの間に差し替わって大きくなっていても、上限を超えては読まない
      if (raw.length > REVIEW_SNAPSHOT_MAX_BYTES) throw new Error('too large')
      parsed = JSON.parse(raw.toString('utf-8'))
    } catch {
      // 書きかけ・壊れている。覚えている前の写しがあればそれを返し、そうと書く（見張りは tmp → rename で書くので、続くなら壊れている）
      if (this.cached) return { ...this.cached.view, read_at: readAt, note: '見張りの写しが読めないので、前に読んだ写しを返しています' }
      return { observed_at: null, read_at: readAt, source: 'gh-review-watch', items: [], note: '見張りの写しが読めません' }
    }
    const view = reviewSnapshotOf(parsed, readAt)
    const { read_at: _readAt, ...rest } = view
    this.cached = { key, view: rest }
    return view
  }
}
