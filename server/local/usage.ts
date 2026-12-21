// 各エージェントの使用量（usage limit）を**ローカルのファイルから読むだけ**（#216）。
// API は叩かない（「SAI は外に出さない」。OAuth のトークンにも触らない）。
//
// 読む先はホーム（と CODEX_HOME）から固定で組み立て、リクエストからは受け取らない（permissions.ts / diff.ts と同じ）。
//
//   Codex … CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl の `token_count` の行の rate_limits。
//            手元の一番大きい rollout は 12MB あったので**末尾だけ**読む（TAIL_BYTES）。
//   Claude … 割合は feed dir の `usage-claude[.<host>].json`（feed/statusline.py が
//            ステータスライン経由で書く。#250）。**これが平常時の割合を知る唯一の口**。
//            加えて ~/.claude/projects/*/*.jsonl の `quotaLimits` を見る。こちらは
//            **弾かれたときにしか載らない**ので、戻る時刻がまだ先の記録だけを拾う（＝いま上限中）。
//   Codex の app-server … SAI の app-server（返信と同じ 1 本）の `account/rateLimits/updated` の通知と、
//            人が「いま取り直す」を押したときの `account/rateLimits/read`（#832。CLI 越し。押したときだけは、繋いでいなければ起こす）。
//            rollout と比べて、受け取った時刻の新しいほうを採る。
//
// 3 秒のポーリングには乗せない。画面が開いたときに 1 回取り、CACHE_MS の間は使い回す。
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mergeClaudeUsage, mergeUsageWindows, parseClaudeUsage, parseCodexUsage, parseStatusLineUsage } from '../../shared/usage.ts'
import { isReplyLimitsFile } from '../reply/claudeLimits.ts'
import type { ClaudeUsage, CodexUsage, UsageResponse } from '../../shared/types.ts'

/** ファイルの末尾から読む量。手元の rollout では 64KB で最後の token_count に届いた */
export const TAIL_BYTES = 64 * 1024
/** 見る rollout の数（mtime の新しい順）。一番新しいファイルに枠が載っていないことがあるので少し余分に */
export const CODEX_FILES = 5
/** 候補を集めるために降りる日付ディレクトリの数。これより古い日のファイルは stat もしない */
export const CODEX_DAYS = 14
/** 見る transcript の数（mtime の新しい順） */
export const CLAUDE_FILES = 10
/**
 * transcript を見に行く古さの上限。上限に当たった記録が「いまも効いている」なら、
 * 一番長い枠（週）でもこの中に書かれている
 */
export const CLAUDE_WINDOW_MS = 8 * 24 * 60 * 60 * 1000
/** 結果を使い回す時間。割合は 1 ターンごとにしか動かないので短くなくてよい */
export const CACHE_MS = 30_000
/** 「いま取り直す」（#832）で app-server に聞く間隔の下限。続けて押されても、この間は聞き直さずに覚えている値を使う */
export const REFRESH_MIN_MS = 10_000
/**
 * tailnet の `sai_usage` の `refresh: true` が、`usage_wake` の端末から呼ばれたときに app-server を起こしてよい間隔（#832 の例外）。
 * 数えるのは実際に起こそうとした回だけ（繋がっているときは数えない）。サーバを立て直すと数え直す
 */
export const TAILNET_WAKE_MIN_MS = 30 * 60_000

/** Codex の app-server の使用率（#832。`CodexApp` の 2 つの口）。聞きに行くのは `read()` だけ */
export interface CodexLiveUsage {
  /** 通知で届いた値。聞きに行かない */
  seen(): CodexUsage | null
  /**
   * いま聞く。聞けなければ `seen()` と同じものを返す。`spawn` が true（人が押したとき）だけ、繋いでいなければ app-server を起こす。
   * false（tailnet の `sai_usage`。#927）は繋いでいる（繋ぎかけを含む）ときだけ聞く。関数（`usage_wake` の端末）は、
   * 繋いでいないときだけ呼び、true のときだけ起こす
   */
  read(spawn: boolean | (() => boolean)): Promise<CodexUsage | null>
}

/** `~` 始まりを展開する。CODEX_HOME は人が書く値なので（server/reply/codex.ts と同じ扱い） */
function expand(raw: string, home: string): string {
  if (raw === '~') return home
  return raw.startsWith('~/') ? join(home, raw.slice(2)) : raw
}

export function codexSessionsDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const raw = env.CODEX_HOME?.trim()
  return join(raw ? expand(raw, home) : join(home, '.codex'), 'sessions')
}

export const claudeProjectsDir = (home: string = homedir()): string => join(home, '.claude', 'projects')

/** feed dir に置かれる使用率のファイル。`usage-claude.json` と、マシンごとに分けた `usage-claude.<host>.json` */
export const isClaudeUsageFile = (name: string): boolean => /^usage-claude(\.[^/]+)?\.json$/.test(name)

/** ファイル 1 つ分。mtime で新しい順に並べるために持つ */
interface Candidate {
  path: string
  mtimeMs: number
}

const newestFirst = (a: Candidate, b: Candidate) => b.mtimeMs - a.mtimeMs

async function statOf(path: string): Promise<Candidate | null> {
  try {
    const st = await stat(path)
    return st.isFile() ? { path, mtimeMs: st.mtimeMs } : null
  } catch {
    return null
  }
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

/**
 * rollout を **mtime の新しい順**に limit 件。`sessions/YYYY/MM/DD/` を新しい日付から CODEX_DAYS 日ぶんだけ降りる
 * （何年ぶんあっても最初の数日しか stat しない。古い Codex が sessions/ 直下に置いた .json は rate_limits を持たないので拾わない）。
 *
 * 日付の新しさで打ち切らないのは、**開きっぱなしのセッションは古い日のファイルに追記され続ける**ため
 * （手元では 9/4 のファイルが 9/9 まで書かれていて、9/9 のどのファイルより新しかった）。
 */
export async function recentRollouts(sessionsDir: string, limit = CODEX_FILES): Promise<string[]> {
  const found: Candidate[] = []
  const desc = (list: string[]) => list.filter((n) => /^\d+$/.test(n)).sort((a, b) => b.localeCompare(a))
  let days = 0
  for (const year of desc(await names(sessionsDir))) {
    for (const month of desc(await names(join(sessionsDir, year)))) {
      for (const day of desc(await names(join(sessionsDir, year, month)))) {
        if (days++ >= CODEX_DAYS) return found.sort(newestFirst).slice(0, limit).map((c) => c.path)
        const dir = join(sessionsDir, year, month, day)
        for (const name of await names(dir)) {
          if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
          const c = await statOf(join(dir, name))
          if (c) found.push(c)
        }
      }
    }
  }
  return found.sort(newestFirst).slice(0, limit).map((c) => c.path)
}

/** transcript を新しい順に limit 件。since より古いものは見ない（もう戻っている記録しか無い） */
export async function recentTranscripts(projectsDir: string, since: number, limit = CLAUDE_FILES): Promise<string[]> {
  const found: Candidate[] = []
  for (const project of await names(projectsDir)) {
    for (const name of await names(join(projectsDir, project))) {
      if (!name.endsWith('.jsonl')) continue
      const c = await statOf(join(projectsDir, project, name))
      if (c && c.mtimeMs >= since) found.push(c)
    }
  }
  return found.sort(newestFirst).slice(0, limit).map((c) => c.path)
}

/**
 * ファイルの末尾 bytes を読む。行の途中から始まるので、最初の改行までは捨てる
 * （小さいファイルは丸ごと読むので捨てない）
 */
export async function tailLines(path: string, bytes = TAIL_BYTES): Promise<string[]> {
  let fh
  try {
    fh = await open(path, 'r')
  } catch {
    return []
  }
  try {
    const size = (await fh.stat()).size
    const start = Math.max(0, size - bytes)
    const buf = Buffer.alloc(Math.min(size, bytes))
    if (buf.length === 0) return []
    await fh.read(buf, 0, buf.length, start)
    const lines = buf.toString('utf-8').split('\n')
    // 先頭は途中で切れている（ファイルの頭から読めたときだけ残す）
    if (start > 0) lines.shift()
    return lines
  } catch {
    return []
  } finally {
    await fh.close()
  }
}

/** 1 行ずつ JSON にして pick に渡し、**最後に取れたもの**を返す（新しい行ほど後ろにある） */
function lastOf<T>(lines: readonly string[], pick: (row: unknown) => T | null): T | null {
  let found: T | null = null
  for (const line of lines) {
    if (!line.trim()) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue // 書きかけの行。壊れていても読めるところだけ使う
    }
    const hit = pick(row)
    if (hit) found = hit
  }
  return found
}

/** ISO の時刻で新しい方。時刻が取れないものは負ける */
const newer = <T extends { at: string }>(a: T | null, b: T | null): T | null => {
  if (!a) return b
  if (!b) return a
  return Date.parse(b.at) > Date.parse(a.at) ? b : a
}

export async function readCodexUsage(sessionsDir: string): Promise<CodexUsage | null> {
  let best: CodexUsage | null = null
  for (const path of await recentRollouts(sessionsDir)) {
    best = newer(best, lastOf(await tailLines(path), parseCodexUsage))
  }
  return best
}

/** feed dir の、名前が `match` に当たる使用率のファイルを全部読み、**一番新しいもの**を採る。ファイルは小さいので丸ごと読む */
async function readUsageFiles(feedDir: string, match: (name: string) => boolean, now: number): Promise<ClaudeUsage | null> {
  let best: ClaudeUsage | null = null
  for (const name of await names(feedDir)) {
    if (!match(name)) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(join(feedDir, name), 'utf-8'))
    } catch {
      continue // 書きかけ・壊れている。読めるものだけ使う
    }
    best = newer(best, parseStatusLineUsage(parsed, now))
  }
  return best
}

/**
 * ステータスライン経由の割合。マシンごとに分かれていることがあるので全部読み、一番新しいものを採る
 * （口座ごとの値なので、どのマシンで測ったかは問わない）
 */
export const readStatusLineUsage = (feedDir: string, now: number): Promise<ClaudeUsage | null> => readUsageFiles(feedDir, isClaudeUsageFile, now)

/**
 * SAI から回した返信の出力から拾った割合（#694。`server/reply/claudeLimits.ts` が書く）。形は `usage-claude.json` と同じ。
 * `at` は**届いた時刻**（ステータスラインのほうは割合が最後に変わった時刻）。こちらもマシンごとに分かれていることがある
 */
export const readReplyLimits = (feedDir: string, now: number): Promise<ClaudeUsage | null> => readUsageFiles(feedDir, isReplyLimitsFile, now)

export async function readClaudeUsage(projectsDir: string, now: number): Promise<ClaudeUsage | null> {
  let best: ClaudeUsage | null = null
  for (const path of await recentTranscripts(projectsDir, now - CLAUDE_WINDOW_MS)) {
    best = newer(best, lastOf(await tailLines(path), (row) => parseClaudeUsage(row, now)))
  }
  return best
}

/**
 * `GET /api/usage` の中身。CACHE_MS の間は使い回す（画面を開き直すたびにファイルを漁らない）。
 * どちらのエージェントも読めなければ空の `{}`（画面は黙って何も出さない）
 */
export class UsageStore {
  readonly codexDir: string
  readonly claudeDir: string
  readonly feedDir: string
  /** Grok のセッションの置き場（#927。`sai_usage` のセッションの数だけに使う）。空なら読まない。既定値は持たせず、本番の組み立てだけが `withGrokDir()` で足す */
  grokDir = ''
  private cached: { at: number; usage: UsageResponse } | null = null
  private pending: Promise<UsageResponse> | null = null
  private readonly now: () => number
  private codexLive: CodexLiveUsage | null = null
  /** 最後に app-server に聞いた時刻（`REFRESH_MIN_MS` の間引き） */
  private askedAt = -Infinity
  /** 最後に起こさない口（tailnet の `sai_usage`。#927）で聞いた時刻。人の口の間引きとは別に数える */
  private quietAskedAt = -Infinity
  /** 最後に `usage_wake` の端末の口で聞いた時刻。ほかの tailnet の口とも別に数える */
  private wakeAskedAt = -Infinity
  /** `usage_wake` の端末からの取り直しで、最後に app-server を起こそうとした時刻（`TAILNET_WAKE_MIN_MS` の間引き） */
  private wokeAt = -Infinity

  // パラメータプロパティは server/tsconfig.json の erasableSyntaxOnly で使えないので、素直に代入する。
  // 置き場には既定値を持たせない（#275）。持たせるとテストが省略したときに本物のホームを黙って読み、
  // そこにファイルがあるマシンでだけ落ちる。省略は pnpm typecheck で止まる（本番の組み立ては createApp の既定）
  constructor(codexDir: string, claudeDir: string, feedDir: string, now: () => number = Date.now) {
    this.codexDir = codexDir
    this.claudeDir = claudeDir
    this.feedDir = feedDir
    this.now = now
  }

  /** Grok のセッションの置き場を足す（#927）。組み立ての式の中で使えるように自分を返す */
  withGrokDir(dir: string): this {
    this.grokDir = dir
    return this
  }

  /** Codex の app-server の口を繋ぐ（#832。createApp が app-server を組んだあと。`SAI_CODEX_APP_SERVER=0` では繋がない） */
  useCodexLive(live: CodexLiveUsage): void {
    this.codexLive = live
  }

  async get(): Promise<UsageResponse> {
    const at = this.now()
    if (this.cached && at - this.cached.at < CACHE_MS) return this.cached.usage
    // 同時に開かれても読むのは 1 回だけ
    if (this.pending) return this.pending
    this.pending = this.read(at, false).finally(() => {
      this.pending = null
    })
    return this.pending
  }

  /**
   * 「いま取り直す」（#832。人が押したときだけ）。キャッシュを捨てて読み直し、Codex の app-server に使用率を聞く（繋いでいなければ起こす）。
   * Claude は聞く口が無い（使用率のためだけの `-p` は作らない）ので、ファイルを読み直すだけ
   */
  async refresh(opts: { spawn?: boolean; wake?: boolean } = {}): Promise<UsageResponse> {
    // `wake`（tailnet の `usage_wake` の端末）は起こさない口の 1 つ。繋がっていなければ、30 分に 1 回まで起こしてよい
    const spawn = opts.spawn !== false
    // 読みかけがあれば、それが終わってから読み直す（古い読みを返さない）
    await this.pending?.catch(() => {})
    const at = this.now()
    // 間引きは人の口と tailnet の口（#927）で分ける。分けないと、10 秒より短い間隔で呼ばれ続けたときに人の「いま取り直す」が効かなくなる
    // `wake` も別に数える（ほかの端末が数秒前に呼んだだけで、起こしてよい端末の取り直しが覚えている値で終わらないように）
    const lane = spawn ? 'askedAt' : opts.wake === true ? 'wakeAskedAt' : 'quietAskedAt'
    const last = this[lane]
    const ask = at - last >= REFRESH_MIN_MS || at < last
    if (ask) this[lane] = at
    const how: boolean | (() => boolean) = spawn || (opts.wake === true ? () => this.mayWake() : false)
    this.pending = this.read(at, ask, how).finally(() => {
      this.pending = null
    })
    return this.pending
  }

  /** 起こしてよいか。よければ時刻を書く（聞く前に書く。起こせなかった・聞けなかったときも 1 回に数える） */
  private mayWake(): boolean {
    const at = this.now()
    if (at - this.wokeAt < TAILNET_WAKE_MIN_MS && at >= this.wokeAt) return false
    this.wokeAt = at
    return true
  }

  private async read(at: number, ask: boolean, spawn: boolean | (() => boolean) = false): Promise<UsageResponse> {
    const live = this.codexLive
    // 割合（ステータスライン）と「上限中」（transcript）は出どころが別なので、両方読んで重ねる
    const [rollout, appServer, statusLine, replies, limited] = await Promise.all([
      readCodexUsage(this.codexDir),
      live ? (ask ? live.read(spawn) : Promise.resolve(live.seen())).catch(() => null) : Promise.resolve(null),
      readStatusLineUsage(this.feedDir, at),
      readReplyLimits(this.feedDir, at),
      readClaudeUsage(this.claudeDir, at),
    ])
    // 割合の出どころは 2 つ（端末のステータスライン・SAI から回した返信の出力。#694）。どちらも口座の値なので窓ごとにまとめる
    const claude = mergeClaudeUsage(mergeUsageWindows(statusLine, replies), limited)
    // Codex は rollout と app-server のどちらも口座の値なので、受け取った時刻の新しいほうを採る
    const codex = newer(rollout, appServer)
    const usage: UsageResponse = {}
    if (codex) usage.codex = codex
    if (claude) usage.claude = claude
    this.cached = { at, usage }
    return usage
  }
}
