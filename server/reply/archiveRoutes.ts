// エージェントがセッションを閉じる（アーカイブする）口（#963。`sai_archive`）。`createApp()`（app.ts）から外に出した区分（#807 の形）。
// - `POST /api/agent/archive`: SAI が起こしていま回しているターンのセッションが、**同じリポジトリの**セッションを id か呼び名で渡す
// 閉じてよいかの判定は `shared/agentArchive.ts` の `archiveSkipOf()`（#937 の自動アーカイブと `sai_sessions` の「空き」にそろえる。
// 作業ディレクトリを別のセッションと共有しているときは git の状態を見ない）。
// 消さずにアーカイブにするだけ（人が画面から戻せる・新しい記録が届けば一覧に戻る）。書き方は `/mcp` の `sai_archive`（#925）と同じ `archiveWithSnapshot()`
import { appendFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { resolveTarget, sessionLabel, splitHandedReplies } from '../../shared/agentMessages.ts'
import { archiveIdsOf, archiveSkipOf } from '../../shared/agentArchive.ts'
import { isRemoteHost } from '../../shared/host.ts'
import { isWaitPrompt } from '../../shared/waits.ts'
import type { AgentArchiveRequest, AgentArchiveResponse, SessionHolding, SessionSummary } from '../../shared/types.ts'
import { MAX_REPLY_BYTES, QUEUE_DAYS } from '../appContext.ts'
import type { AppContext } from '../appContext.ts'
import { selfHost } from '../host.ts'
import { archiveWithSnapshot } from '../meta/meta.ts'

export function createArchiveRoutes(
  ctx: Pick<AppContext, 'store' | 'run' | 'loops' | 'agents' | 'metaStore' | 'agentRefusal' | 'agentFrom' | 'readJson' | 'json' | 'error'> & {
    /** `sai_sessions` と同じ道で組む「いま持っているもの」（`agentRoutes.ts` の `agentHoldingsOf()`） */
    agentHoldingsOf: (list: readonly SessionSummary[]) => Promise<Map<string, SessionHolding>>
    /** リポジトリの PR の解説で使い回しているセッション（#926。#937 の自動アーカイブと同じく閉じない） */
    explainSessionIds: () => Promise<Set<string>>
  },
) {
  const { store, run, loops, agents, metaStore, agentRefusal, agentFrom, readJson, json, error, agentHoldingsOf, explainSessionIds } = ctx

  /** 作業ディレクトリがもう無いか（worktree を消した）。読めない理由が「無い」以外なら false（閉じない側に倒す） */
  const cwdGone = async (cwd: string | undefined): Promise<boolean> => {
    if (!cwd) return false
    try {
      await stat(cwd)
      return false
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT'
    }
  }

  /**
   * `POST /api/agent/archive`（`sai_archive`）。**閉じられるのは、SAI が起こしていま回しているターンの、自分と同じリポジトリ（`project`）の
   * セッションだけ**（`agentFrom()`）。自分自身・回っているもの・作りかけのあるもの・別のマシンのもの・解説で使い回しているものは閉じず、
   * 理由を 1 件ずつ返す。件数が `ARCHIVE_MAX` を超えたら 1 件も閉じない。
   * 人が見ていない間に SAI が起こしたターン（待ちで起きた・別のセッションのメッセージで回っている・ループの周）からは呼ばせない（`sai_start` と同じ線）
   */
  const agentArchive = async (req: IncomingMessage, res: ServerResponse) => {
    const refusal = agentRefusal(req)
    if (refusal) return error(res, 403, refusal)
    let body: unknown
    try {
      body = await readJson(req, MAX_REPLY_BYTES)
    } catch (err) {
      return error(res, 400, err instanceof Error ? err.message : 'bad body')
    }
    const b = (body ?? {}) as Partial<AgentArchiveRequest>
    const found = await agentFrom(b.from)
    if (typeof found === 'string') return error(res, 409, found)
    const { session } = found
    if (agents.isStopped(session.id)) return error(res, 409, '人がこのセッションからの送信を止めているので、セッションも閉じられません')
    const turnText = splitHandedReplies(run.snapshot()[session.id]?.text ?? '').text
    if (isWaitPrompt(turnText)) return error(res, 409, '待ちで起きたターンからは、セッションを閉じられません（結果を報告して終えてください）')
    if (agents.refusal(session.id, found.turn, Number.POSITIVE_INFINITY)) return error(res, 409, '別のセッションから受け取ったメッセージで回っているターンからは、セッションを閉じられません')
    if (loops.get(session.id)?.turn) return error(res, 409, 'ループの周からは、セッションを閉じられません')
    const parsed = archiveIdsOf(b.ids)
    if ('error' in parsed) return error(res, 400, parsed.error)
    const home = session.project ?? ''
    if (!home) return error(res, 409, 'このセッションのリポジトリが分からないので、同じリポジトリのセッションを決められません')

    const all = found.sessions
    const mine = all.filter((s) => s.project === home)
    const open = mine.filter((s) => !s.archived)
    const out: AgentArchiveResponse = { archived: [], skipped: [] }
    const picked = new Map<string, { asked: string; s: SessionSummary }>()
    for (const asked of parsed.ids) {
      // id がそのまま当たれば、リポジトリとアーカイブ済みかを見る（別のリポジトリのものは名前を出さない）
      const byId = all.find((s) => s.id === asked)
      if (byId && byId.project !== home) {
        out.skipped.push({ asked, why: 'other_repo' })
        continue
      }
      // 呼び名は同じリポジトリの、アーカイブしていないものから探す（`sai_send` と同じ `resolveTarget()`）
      const resolved = byId ? { target: byId } : resolveTarget(open, asked)
      if (!resolved.target) {
        out.skipped.push({ asked, why: 'ambiguous' in resolved && resolved.ambiguous ? 'ambiguous' : 'not_found' })
        continue
      }
      const s = resolved.target
      if (s.archived) {
        out.skipped.push({ asked, id: s.id, name: sessionLabel(s), why: 'archived' })
        continue
      }
      if (!picked.has(s.id)) picked.set(s.id, { asked, s })
    }

    const targets = [...picked.values()].map((p) => p.s)
    const [holdings, shared] = await Promise.all([agentHoldingsOf(targets.filter((s) => s.id !== session.id && !isRemoteHost(s.host, selfHost()))), explainSessionIds()])
    // 記録の件数の写しは、一覧と同じ窓（`store.sessions(QUEUE_DAYS)`）の行から取る（`/mcp` の `sai_archive` と同じ）
    const { sessions: raw } = await store.sessions(QUEUE_DAYS)
    const rawById = new Map(raw.map((s) => [s.id, s]))
    // 同じ作業ディレクトリを使っているセッションの数（このマシンの、アーカイブしていないもの。リポジトリは問わない）
    const users = new Map<string, number>()
    for (const s of all) if (s.cwd && !s.archived && !isRemoteHost(s.host, selfHost())) users.set(s.cwd, (users.get(s.cwd) ?? 0) + 1)
    for (const { asked, s } of picked.values()) {
      const name = sessionLabel(s)
      const why = archiveSkipOf({
        self: s.id === session.id,
        remote: isRemoteHost(s.host, selfHost()),
        explain: shared.has(s.id),
        holding: holdings.get(s.id),
        cwdGone: await cwdGone(s.cwd),
        sharedCwd: (users.get(s.cwd ?? '') ?? 0) >= 2,
      })
      const target = rawById.get(s.id)
      if (why || !target) {
        out.skipped.push({ asked, id: s.id, name, why: why || 'not_found' })
        continue
      }
      await archiveWithSnapshot(store, metaStore, target, QUEUE_DAYS)
      out.archived.push({ asked, id: s.id, name })
    }
    // 数だけ残す（id・呼び名は残さない）
    await appendFile(join(store.directory, 'reply.log'), `--- ${new Date().toISOString()} ${session.id} がセッションを閉じた（${out.archived.length} 件。閉じなかったもの ${out.skipped.length} 件）\n`).catch(() => {})
    return json(res, out)
  }

  return { agentArchive }
}
