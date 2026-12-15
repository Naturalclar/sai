// PR の状態（#937。open / マージ済み / クローズ済み）。セッション一覧の印と、閉じた PR の `/brief-pr` セッションの自動アーカイブに使う。
//
// - 引く形は `PrBrowser.refState()`（`gh api -X GET repos/<repo>/issues/<n>`）の 1 本だけ。新しい `gh` の形は足さない
// - 呼ぶ側は**記録で知っているリポジトリの PR だけ**を渡す（任意の名前を `gh` に渡さない）
// - 3 秒のポーリングから呼ぶので**待たない**: `peek()` は前に引いた状態を返し、要るものだけを裏の列に積む。列は 1 本ずつ
// - マージ済みは変わらないので覚えたまま。open・クローズ済み（開き直せる）・引けなかったことは `PR_STATE_RECHECK_MS` ごとに引き直す
import { readFile, rename, writeFile } from 'node:fs/promises'
import type { PrStateName } from '../../shared/types.ts'
import { isPrNumber, isRepoName } from '../../shared/prs.ts'
import type { RefState } from './prs.ts'

/** open・引けなかった状態を引き直す間隔。PR が閉じたことに気づくのはこれだけ遅れてよい */
export const PR_STATE_RECHECK_MS = 10 * 60_000
/** 覚える PR の数の上限（古く入れたものから捨てる） */
export const PR_STATES_MAX = 1000

/** `RefState` から PR の状態。issue・読めないものは null */
export function prStateOf(ref: RefState | null): PrStateName | null {
  if (!ref || ref.kind !== 'pr') return null
  if (ref.open) return 'open'
  return ref.closed_at ? 'merged' : 'closed'
}

/** `/brief-pr <PR の URL>` で始まる最初の指示から、対象の PR。当たらなければ null（名前と番号は `isRepoName()` / `isPrNumber()` を通す） */
export function briefPrRef(firstText: string): { repo: string; number: number } | null {
  const m = /^\/brief-pr\s+https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([0-9]+)(?![0-9A-Za-z])/.exec(firstText ?? '')
  if (!m || !isRepoName(m[1]!) || !isPrNumber(m[2]!)) return null
  return { repo: m[1]!, number: Number(m[2]) }
}

interface Entry {
  state: PrStateName | null
  at: number
}

export class PrStates {
  private readonly entries = new Map<string, Entry>()
  private readonly queued = new Map<string, { repo: string; number: number }>()
  private running = false
  /** 引いた結果が変わった回数。一覧の rev に混ぜる */
  version = 0

  private readonly fetch: (repo: string, number: number) => Promise<RefState | null>
  private readonly now: () => number

  constructor(fetch: (repo: string, number: number) => Promise<RefState | null>, now: () => number = Date.now) {
    this.fetch = fetch
    this.now = now
  }

  /** 前に引いた状態（まだなら undefined、引けなかったら null）。古い・無いなら裏で引く（待たない） */
  peek(repo: string, number: number): PrStateName | null | undefined {
    const key = `${repo.toLowerCase()}#${number}`
    const hit = this.entries.get(key)
    // マージ済みだけが変わらない（マージせずに閉じた PR は開き直せる）
    const settled = hit?.state === 'merged'
    if (!settled && (!hit || this.now() - hit.at >= PR_STATE_RECHECK_MS)) this.enqueue(key, repo, number)
    return hit?.state
  }

  /** 列が空になるまで待つ（テスト用） */
  async idle(): Promise<void> {
    while (this.running || this.queued.size > 0) await new Promise((r) => setTimeout(r, 5))
  }

  private enqueue(key: string, repo: string, number: number): void {
    if (this.queued.has(key)) return
    this.queued.set(key, { repo, number })
    if (!this.running) void this.drain()
  }

  private async drain(): Promise<void> {
    this.running = true
    try {
      for (;;) {
        const next = this.queued.entries().next()
        if (next.done) break
        const [key, { repo, number }] = next.value
        const state = prStateOf(await this.fetch(repo, number).catch(() => null))
        this.queued.delete(key)
        const before = this.entries.get(key)
        this.entries.delete(key)
        this.entries.set(key, { state, at: this.now() })
        if (before?.state !== state) this.version++
        while (this.entries.size > PR_STATES_MAX) this.entries.delete(this.entries.keys().next().value as string)
      }
    } finally {
      this.running = false
    }
  }
}

export const PR_CLOSED_ARCHIVED_FILE = 'pr-closed-archived.json'
/** 覚える数の上限（古いものから捨てる） */
export const PR_CLOSED_ARCHIVED_MAX = 2000

/**
 * 閉じた PR の `/brief-pr` セッションを一度アーカイブした印（#937）。人がアーカイブを外したら、もう一度はアーカイブしない
 * （再起動しても覚えているようにファイルに置く。派生データで、消えても一度だけ戻らなくなるだけ）
 */
export class PrClosedArchived {
  readonly path: string
  private ids: string[] | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(path: string) {
    this.path = path
  }

  private async load(): Promise<string[]> {
    if (this.ids) return this.ids
    let ids: string[] = []
    try {
      const v: unknown = JSON.parse(await readFile(this.path, 'utf-8'))
      if (Array.isArray(v)) ids = v.filter((x): x is string => typeof x === 'string')
    } catch {
      // 無い・壊れているなら空から
    }
    this.ids ??= ids
    return this.ids
  }

  async has(id: string): Promise<boolean> {
    return (await this.load()).includes(id)
  }

  async add(id: string): Promise<void> {
    const ids = await this.load()
    if (ids.includes(id)) return
    ids.push(id)
    while (ids.length > PR_CLOSED_ARCHIVED_MAX) ids.shift()
    const job = this.writing.then(async () => {
      const tmp = `${this.path}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(ids) + '\n', 'utf-8')
      await rename(tmp, this.path)
    })
    this.writing = job.catch(() => {})
    await job
  }
}
