// tailnet の `/mcp` の `sai_usage`（#927）が返す、使用率とセッションの数のスナップショット。
// 使用率は `UsageStore`（usage.ts）の値をそのまま形にするだけで、読み方を別に持たない。
// セッションの数は、各エージェントがホームに置くファイル（Grok はセッションのフォルダ）の**更新時刻だけ**を数える。中身・題名は読まない。
// 読む先はホームから固定で組み立て、リクエストからは受け取らない（usage.ts と同じ）。
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { localDate } from '../../shared/entity.ts'
import type { ClaudeUsage, CodexUsage, UsageResponse, UsageWindow } from '../../shared/types.ts'

/** 「いま動いている」とみなす、最後の更新からの時間 */
export const ACTIVE_MS = 15 * 60 * 1000

/** Grok のセッションのフォルダの中で、ターンごとに書かれる記録。更新時刻はこの中の一番新しいもの（フォルダの mtime は中のファイルの追記では動かない） */
export const GROK_SESSION_FILES = ['events.jsonl', 'updates.jsonl', 'chat_history.jsonl', 'usage.json', 'summary.json'] as const

/** Grok の枠を返さない理由（#927）。ローカルに枠の記録が無く、SAI は API を叩かない */
export const GROK_NOTE =
  'Grok keeps no rate-limit record on disk (no billing entries in ~/.grok/logs/unified.jsonl; `grok usage <SESSION_ID>` reports per-session tokens and cost, not account windows). SAI does not call provider APIs or read auth files, so windows are not available.'

export const grokSessionsDir = (home: string = homedir()): string => join(home, '.grok', 'sessions')

export interface SessionCounts {
  /** 最後の更新が ACTIVE_MS 以内 */
  active: number
  /** 最後の更新が Asia/Tokyo の今日 */
  today: number
  total: number
}

export interface SnapshotWindow {
  /** `five_hour` / `seven_day`。それ以外の長さは `<分>m` */
  kind: string
  used_percent: number | null
  /** epoch 秒。載っていなければ null */
  resets_at: number | null
  window_minutes: number | null
}

export interface ProviderSnapshot {
  windows: SnapshotWindow[] | null
  sessions: SessionCounts
  /** 値の出どころ（無ければ null） */
  source: string | null
  /** 使用率を観測した時刻（ISO）。無ければ null */
  observed_at: string | null
  plan_type?: string | null
  limited?: { kind: string; resets_at: number } | null
  note?: string
}

export interface UsageSnapshot {
  observed_at: string
  host: string
  providers: { claude: ProviderSnapshot; codex: ProviderSnapshot; grok: ProviderSnapshot }
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

async function mtimeOf(path: string): Promise<number | null> {
  try {
    const st = await stat(path)
    return st.isFile() ? st.mtimeMs : null
  } catch {
    return null
  }
}

/** 同じ ID が 2 か所にあれば新しい方の時刻を採る（ID で重ねない） */
function remember(seen: Map<string, number>, id: string, mtime: number | null): void {
  if (mtime === null) return
  seen.set(id, Math.max(seen.get(id) ?? 0, mtime))
}

/** ID ごとの最後の更新時刻から数える。`today` は Asia/Tokyo の日付で比べる */
export function countSessions(mtimes: Iterable<number>, now: number): SessionCounts {
  const today = localDate(new Date(now).toISOString())
  const counts: SessionCounts = { active: 0, today: 0, total: 0 }
  for (const m of mtimes) {
    counts.total++
    if (now - m <= ACTIVE_MS) counts.active++
    if (localDate(new Date(m).toISOString()) === today) counts.today++
  }
  return counts
}

/** Claude: `<projects>/<プロジェクト>/<セッション ID>.jsonl`。その下のサブエージェントの transcript は数えない */
export async function claudeSessionTimes(projectsDir: string): Promise<Map<string, number>> {
  const seen = new Map<string, number>()
  for (const project of await names(projectsDir)) {
    for (const name of await names(join(projectsDir, project))) {
      if (!name.endsWith('.jsonl')) continue
      remember(seen, name.slice(0, -'.jsonl'.length), await mtimeOf(join(projectsDir, project, name)))
    }
  }
  return seen
}

/** Codex: `<sessions>/YYYY/MM/DD/rollout-<時刻>-<UUID>.jsonl`。ID は名前の末尾の UUID（取れなければ名前） */
export async function codexSessionTimes(sessionsDir: string): Promise<Map<string, number>> {
  const seen = new Map<string, number>()
  const digits = (list: string[]) => list.filter((n) => /^\d+$/.test(n))
  for (const year of digits(await names(sessionsDir))) {
    for (const month of digits(await names(join(sessionsDir, year)))) {
      for (const day of digits(await names(join(sessionsDir, year, month)))) {
        const dir = join(sessionsDir, year, month, day)
        for (const name of await names(dir)) {
          if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
          const id = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name)?.[1] ?? name
          remember(seen, id, await mtimeOf(join(dir, name)))
        }
      }
    }
  }
  return seen
}

/** Grok: `<sessions>/<cwd>/<セッション ID>/`。更新時刻は GROK_SESSION_FILES の一番新しいもの（どれも無いフォルダは数えない） */
export async function grokSessionTimes(sessionsDir: string): Promise<Map<string, number>> {
  const seen = new Map<string, number>()
  for (const place of await names(sessionsDir)) {
    for (const id of await names(join(sessionsDir, place))) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) continue
      const times = await Promise.all(GROK_SESSION_FILES.map((f) => mtimeOf(join(sessionsDir, place, id, f))))
      const known = times.filter((t): t is number => t !== null)
      if (known.length > 0) remember(seen, id, Math.max(...known))
    }
  }
  return seen
}

/** 枠の長さから名前。5 時間と 1 週間のほかは分のまま */
export function windowKind(minutes: number | undefined): string {
  if (minutes === 300) return 'five_hour'
  if (minutes === 10080) return 'seven_day'
  return minutes ? `${minutes}m` : 'unknown'
}

function windowOf(w: UsageWindow): SnapshotWindow {
  return {
    kind: windowKind(w.window_minutes),
    used_percent: Number.isFinite(w.used_percent) ? w.used_percent : null,
    resets_at: typeof w.resets_at === 'number' && Number.isFinite(w.resets_at) ? w.resets_at : null,
    window_minutes: w.window_minutes || null,
  }
}

const windowsOf = (list: (UsageWindow | undefined)[]): SnapshotWindow[] => list.filter((w): w is UsageWindow => !!w).map(windowOf)

export function claudeSnapshot(usage: ClaudeUsage | undefined, sessions: SessionCounts): ProviderSnapshot {
  if (!usage) return { windows: [], sessions, source: null, observed_at: null, limited: null }
  return {
    windows: windowsOf([usage.primary, usage.secondary]),
    sessions,
    source: 'statusline+reply-output+transcript',
    observed_at: usage.at || null,
    limited: usage.limited ? { kind: usage.limited.kind, resets_at: usage.limited.resets_at } : null,
  }
}

export function codexSnapshot(usage: CodexUsage | undefined, sessions: SessionCounts): ProviderSnapshot {
  if (!usage) return { windows: [], sessions, source: null, observed_at: null, plan_type: null }
  return { windows: windowsOf([usage.primary, usage.secondary]), sessions, source: 'rollout+app-server', observed_at: usage.at || null, plan_type: usage.plan ?? null }
}

/** 使用率（`UsageStore` の値）とセッションの数から、返す形を組む。純粋関数 */
export function usageSnapshot(usage: UsageResponse, counts: { claude: SessionCounts; codex: SessionCounts; grok: SessionCounts }, now: number, host: string): UsageSnapshot {
  return {
    observed_at: new Date(now).toISOString(),
    host,
    providers: {
      claude: claudeSnapshot(usage.claude, counts.claude),
      codex: codexSnapshot(usage.codex, counts.codex),
      grok: { windows: null, sessions: counts.grok, source: null, observed_at: null, note: GROK_NOTE },
    },
  }
}

/** 3 つのエージェントのセッションの数を読む */
export async function readSessionCounts(dirs: { claude: string; codex: string; grok: string }, now: number): Promise<{ claude: SessionCounts; codex: SessionCounts; grok: SessionCounts }> {
  const [claude, codex, grok] = await Promise.all([claudeSessionTimes(dirs.claude), codexSessionTimes(dirs.codex), dirs.grok ? grokSessionTimes(dirs.grok) : new Map<string, number>()])
  return { claude: countSessions(claude.values(), now), codex: countSessions(codex.values(), now), grok: countSessions(grok.values(), now) }
}
