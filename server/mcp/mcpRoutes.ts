// tailnet から MCP で呼ぶ口（#312）の区分。`createApp()`（app.ts）から外に出したもの（#809）。JSON-RPC は `protocol.ts`、
// 誰に何を許すかは `access.ts`、回数の枠は `sendLimit.ts`。ここは道具の中身（`mcpTools`）と HTTP の口（`mcpHttp`）。
//
// `createMcpRoutes(ctx)` は関数を作って返すだけ。回数の枠（`mcpLimiter`）は起動時にファイルを読むので、`createApp()` が今までの位置で作って渡す。
// 身元の確かめ（whois）は入口のまま。capability と `Origin` の検査は `mcpHttp()` の中で、順番は変えていない
import { appendFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  AGENT_TEXT_MAX_CHARS,
  AGENT_TURN_READ_BUDGET,
  agentEntry,
  ASSIGN_NOTE,
  budgetRefusal,
  clipReply,
  deliveredFromTailnet,
  idleNote,
  resolveTarget,
  SEND_COMPACT_ARG,
  SEND_COMPACT_NOTE,
  SEND_TERMINAL_NOTE,
  SEND_TO_ARG,
  sendHow,
  sessionLabel,
  replierName,
  splitHandedReplies,
  targetRefusal,
  tokensLabel,
  usageRefusal,
} from '../../shared/agentMessages.ts'
import { startsNewWork } from '../../shared/compact.ts'
import { entityId } from '../../shared/entity.ts'
import { eventKind } from '../../shared/events.ts'
import { FREE_NOTE, holdingLabel, START_ASK_NOTE } from '../../shared/holding.ts'
import { isRemoteHost } from '../../shared/host.ts'
import { isArchivedAt } from '../../shared/meta.ts'
import { modeName, modeRefusesMcpSend, modeSkipsRules, replyModeOf, skipModeInArgs } from '../../shared/permissions.ts'
import { stepLabel } from '../../shared/progress.ts'
import { replyBlockedReason } from '../../shared/reply.ts'
import type { ReplyError, ReplyResponse, SessionHolding, SessionSummary } from '../../shared/types.ts'
import { AGENT_POLL_MS, QUEUE_DAYS } from '../appContext.ts'
import type { AppContext } from '../appContext.ts'
import type { Identity } from '../auth.ts'
import { selfHost } from '../host.ts'
import { archiveEvidence } from '../meta/meta.ts'
import { readSessionCounts, usageSnapshot } from '../local/usageSnapshot.ts'
import type { ReviewSnapshot } from '../local/reviewSnapshot.ts'
import { recentDates } from '../rows/aggregate.ts'
import { mcpAccess, normalizeOrigin, unattendedListed } from './access.ts'
import type { McpAccess } from './access.ts'
import { handleRpc, protocolVersionOk, textResult } from './protocol.ts'
import type { McpTool } from './protocol.ts'
import { appendRecord, parseRecordArgs, recordRow } from './record.ts'
import { roomTools } from './roomTools.ts'
import type { McpSendLimiter } from './sendLimit.ts'
import type { RoomStore } from '../room/room.ts'
import { splitArgs } from '../reply/runner.ts'

/** 回数の枠は持ち主の `createApp()` が作ったものを足して渡す */
export function createMcpRoutes(ctx: AppContext & { mcpLimiter: McpSendLimiter; reviewSnapshot: ReviewSnapshot; room: RoomStore }) {
  const { reviewSnapshot, room } = ctx
  const { store, typed, run, queue, agents, progress, codexApp, opencodeApp, settingsStore, suggestionStore, usageStore, seenContext, mcpLimiter, loopNow } = ctx
  const { launch, sessionsWithMeta, rowsNow, settleWaiting, approvalsNow, holdingsOf, startAskRefusal, agentResult, agentInbox, messageCompactOf, readJson, selfUrl } = ctx

  /** sai_sessions が見る日数 */
  const MCP_LIST_DAYS = 7
  /**
   * sai_wait がサーバ側で待つ既定と上限（秒）。Serve を通る 1 本の HTTP を長く握らないように短めにし、
   * まだならエージェントにもう一度呼ばせる（stdio の sai_wait は最長 30 分繰り返すが、HTTP は間に Serve がいる）
   */
  const MCP_WAIT_DEFAULT_S = 60
  /** sai_inbox の件数（#929） */
  const MCP_INBOX_DEFAULT = 20
  const MCP_INBOX_MAX = 50
  const MCP_WAIT_MAX_S = 120
  const MAX_MCP_BYTES = 256 * 1024
  /** tailnet の MCP から来たメッセージの送り元（sai_wait で本人を確かめる鍵）。セッションの id と混ざらない形 */
  const mcpFrom = (access: McpAccess) => `mcp:${access.caller}`
  const mcpBusy = (id: string) => run.running(id) || codexApp.running(id) || opencodeApp.running(id) || typed.running(id)
  const mcpStr = (v: unknown) => (typeof v === 'string' ? v : '')
  /**
   * `/mcp` から見た「いま持っているもの」（#727 / #795）。**`sai_sessions` の印も、`sai_send` の送る時点の確かめも、ここを通す**。
   * 待ちは画面と同じもの（#323。Manager が本文を読まずに急ぐものを選ぶ）: 端末で人が答えたぶんは畳み（#255）、返信中の答え待ち
   * （承認のバブル）も足す。待ち・答え待ち・預かり・処理中（端末で人が回しているターンも）のどれかがあれば空きではない。
   * 送れない相手（別のマシン・素通し・合成 ID など）には「空き」も理由も付けない
   */
  const mcpHoldingsOf = async (list: SessionSummary[], access: McpAccess, only?: string) => {
    const { sessions } = await settleWaiting(list)
    const pending = await approvalsNow(sessions)
    const byDefault = (await settingsStore.get()).reply_mode
    const queued = queue.snapshot()
    const here = sessions.filter((s) => !isRemoteHost(s.host, selfHost()))
    const read = new Map(await Promise.all(here.map(async (s) => [s.id, await progress.read(s)] as const)))
    const active = new Map([...read].map(([id, p]) => [id, p.active] as const))
    const holdings = await holdingsOf(
      sessions,
      (s) => (mcpBusy(s.id) ? 'busy' : active.get(s.id) ? 'terminal' : s.waiting || (pending[s.id]?.length ?? 0) > 0 ? 'waiting' : (queued[s.id]?.items.length ?? 0) > 0 ? 'queued' : ''),
      (s) => !mcpSendRefusal(s, byDefault, access),
      only === undefined ? {} : { only },
    )
    return { sessions, pending, byDefault, read, active, holdings }
  }
  /** 一覧の 1 行に出す分。待ちの中身を別に出す行では、理由の「（待ち）」を重ねない */
  const mcpHoldingShown = (h: SessionHolding | undefined, waitingShown: boolean): SessionHolding => {
    if (!h) return {}
    if (!waitingShown || h.why !== 'waiting') return h
    const { why: _dropped, ...rest } = h
    return rest
  }
  const mcpNum = (v: unknown, fallback: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback)

  /**
   * 相手が回るときの、ルールに関係なく通るモード（Auto mode・素通し）。無ければ空。見るのは `sai_start`（#896）と同じ 3 か所:
   * いまのメタ（設定の既定が素通しなら、メタに何も無いセッションも素通しで回る。#582。既定が付くのは Claude だけで、
   * `--permission-mode` を渡す先が無い Codex / OpenCode には付けない）・**いま回っているターンを起こしたときのモード**
   * （起こしたあとでメタを戻しても、そのターンはそのモードのまま。預かりはそのターンのあとに回る）・運用者が `SAI_CLAUDE_ARGS` で渡しているモード（Claude だけ）
   */
  const unattendedModeOf = (s: SessionSummary, byDefault: string): string => {
    const mode = replyModeOf(s.meta?.permission_mode, s.agent === 'claude' ? byDefault : '')
    if (modeSkipsRules(mode)) return mode
    const launched = run.snapshot()[s.id]?.permission_mode ?? ''
    if (modeSkipsRules(launched)) return launched
    return s.agent === 'claude' ? skipModeInArgs(splitArgs(process.env.SAI_CLAUDE_ARGS)) : ''
  }

  /**
   * tailnet から送れない相手なら理由。アーカイブ済み・返信できない（別のマシン・合成 ID など）に加えて、
   * **ルールに関係なく通るモード（bypassPermissions / auto）のセッションには、呼び出し元の capability の `unattended_projects` に
   * 相手のリポジトリが書いてあるときだけ送る**（tailnet の呼び出し元の LLM が、許可を聞かないエージェントを動かせてしまう。#253 / #691 / #922）。
   * 判定は modeRefusesMcpSend() の 1 つで、理由は呼び出し元ごとに変わる（`sai_sessions` の「送れない」も呼び出し元の capability で出し分ける）
   */
  const mcpSendRefusal = (s: SessionSummary, byDefault: string, access: McpAccess): string => {
    if (s.archived) return 'アーカイブ済み'
    const blocked = replyBlockedReason(s, selfHost())
    if (blocked) return blocked
    const mode = unattendedModeOf(s, byDefault)
    if (modeRefusesMcpSend(mode, unattendedListed(access, s.project))) return `許可を聞かないモード（${modeName(mode)}）のセッションには、capability の unattended_projects にリポジトリが書いていないので tailnet から送れません`
    return ''
  }

  /**
   * `/mcp` の宛先を引く（#625）。**id がそのまま当たればそれ**（送れない・置けない理由は呼び出し側が今までどおり返す）。
   * 当たらなければ、`allowed` を通るセッションの中から呼び名の完全一致で探し、ちょうど 1 つのときだけ返す。決まらなければ断りの文
   */
  const mcpTarget = (sessions: SessionSummary[], asked: string, allowed: (s: SessionSummary) => boolean): SessionSummary | string => {
    const byId = sessions.find((s) => s.id === asked)
    if (byId) return byId
    // 送れない・置けないが居るセッション（素通し・別のマシンなど）に同じ名前があれば、名前では当てない（別の相手に黙って届かせない）
    const resolved = resolveTarget(sessions.filter(allowed), asked, sessions.filter((s) => !s.archived && !allowed(s)))
    if (resolved.target) return resolved.target
    // 候補は当たりが複数のときだけ並べる（tailnet からは全リポジトリが見えるので、無いときに全部は並べない）
    return resolved.ambiguous ? targetRefusal(asked, resolved, '') : 'そのセッションは見つかりません（sai_sessions で確かめてください）'
  }

  /**
   * MCP のツール。読むもの（read）は画面・REST と同じ範囲。案を置く（draft。#565）は入力欄に置くだけでターンを起こさない。
   * 送る・待つ（send）はエージェント用の口（#310）と同じ規則
   * （見出しで人の入力と見分ける・相手が処理中なら預かり・返答は見出しの id で探して切る・受け取ったターンからは先へ送らせない）
   */
  const mcpTools = (req: IncomingMessage, access: McpAccess): McpTool[] => [
    {
      name: 'sai_sessions',
      scope: 'read',
      description: `SAI に並んでいるセッションの一覧（直近 ${MCP_LIST_DAYS} 日、アーカイブ済みを除く）。id・呼び名・リポジトリ・エージェント・ブランチ・処理中か・**いま持っているもの**（空いているか（${FREE_NOTE}）・ブランチから出ている open な PR と CI・ブランチ名や PR の題名・届いている依頼から引けた issue の番号・頼まれてまだ返していない依頼の数。機械で引けたものだけで、無ければ出ない）・待ち（許可・質問）・送れない理由・読み直す量と最後のターンからの時間（このマシンのセッションだけ。時間は処理中・待ちのセッションには出ない。「キャッシュ切れの見込み」と付いた相手は、送ると文脈をほぼ全部書き直す）・最後の記録の時刻・最後の発言の 1 行目`,
      inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'リポジトリ（owner/repo）で絞る' } } },
      run: async (args) => {
        const project = mcpStr(args.project)
        const { sessions: all } = await sessionsWithMeta(MCP_LIST_DAYS)
        const list = all.filter((s) => !s.archived && (!project || s.project === project))
        if (list.length === 0) return textResult('セッションはありません')
        const { sessions, pending, byDefault, read, active, holdings } = await mcpHoldingsOf(list, access)
        // 呼んだ人が見た量を覚える（#795。着手の依頼を送る時点で、ここから大きく増えていたら送らない）
        seenContext.set(mcpFrom(access), new Map([...read].map(([id, p]) => [id, p.context_tokens])))
        return textResult(
          sessions
            .map((s) => {
              const why = mcpSendRefusal(s, byDefault, access)
              // 送れる相手が許可を聞かないモードなら印を付ける（capability で開けた相手。#922）
              const unattended = why ? '' : unattendedModeOf(s, byDefault)
              const waiting = clipReply((s.waiting || pending[s.id]?.[0]?.text || '').split('\n')[0] ?? '', 120)
              // 読み直す量と間（#761）。割り振る側が、小さくて温かい相手を選べるように。間は、このマシンの、回っても待ってもいないセッションにだけ
              const e = agentEntry(s, mcpBusy(s.id), read.get(s.id)?.context_tokens ?? 0, undefined, read.has(s.id) && !active.get(s.id) && !waiting ? loopNow() : undefined)
              return `- ${e.id}「${e.name}」${e.project} ${e.agent}${e.branch ? ` ${e.branch}` : ''}${e.busy ? '（処理中）' : ''}${holdingLabel(mcpHoldingShown(holdings.get(s.id), waiting !== ''))}${waiting ? `（待ち: ${waiting}）` : ''}${why ? `（送れない: ${why}）` : ''}${unattended ? `（許可を聞かないモード: ${modeName(unattended)}）` : ''}${s.manager_draft ? '（案を置いてある）' : ''}${e.context_tokens ? ` 読み直す量: ${tokensLabel(e.context_tokens)}` : ''}${idleNote(e.idle_ms, e.agent)} 最後の記録: ${s.end}${e.last_text ? ` 最後の発言: ${e.last_text}` : ''}`
            })
            .join('\n'),
        )
      },
    },
    {
      name: 'sai_archive',
      scope: 'archive',
      description: '指定したセッションを SAI の一覧とフィードから隠す。履歴は残り、新しい記録が届くと一覧に戻る。対象は sai_sessions の完全な id で1件ずつ指定する。',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'アーカイブするセッションの完全な id' } }, required: ['id'] },
      run: async (args) => {
        const id = mcpStr(args.id)
        const requestedAt = new Date()
        const { sessions } = await store.sessions(QUEUE_DAYS)
        const target = sessions.find((s) => s.id === id)
        if (!target?.rows_by_day) return textResult('そのセッションは見つかりません（sai_sessions の id を渡してください）', true)
        const snapshot = { since: recentDates(QUEUE_DAYS, requestedAt).at(-1)!, rows_by_day: target.rows_by_day }
        const previous = await ctx.metaStore.get(id)
        const evidence = previous?.archive_snapshot && await archiveEvidence(store, [target], { [id]: previous })
        await ctx.metaStore.update(id, (meta) => {
          const archived = isArchivedAt(meta, (meta.archive_snapshot && evidence?.byId.get(id)) || target)
          if (archived && meta.archive_snapshot) return meta
          return { ...meta, archived_at: archived ? meta.archived_at : requestedAt.toISOString(), archive_snapshot: snapshot }
        })
        return textResult(`アーカイブしました: ${id}`)
      },
    },
    {
      name: 'sai_session',
      scope: 'read',
      description: 'セッションの直近のやりとり（人の入力とエージェントの返答）。長いものは切る',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'sai_sessions の id' }, turns: { type: 'number', description: '何ターンぶん（既定 3、最大 10）' } },
        required: ['id'],
      },
      run: async (args) => {
        const id = mcpStr(args.id)
        const turns = (await rowsNow(QUEUE_DAYS)).filter((r) => eventKind(r.event, r.text) === 'turn' && entityId(r.session ?? '', r.repo ?? '', String(r.ts ?? '')) === id)
        if (turns.length === 0) return textResult('そのセッションのターンは見つかりません（sai_sessions の id を渡してください）', true)
        return textResult(
          turns
            .slice(-mcpNum(args.turns, 3, 1, 10))
            .map((r) => `## ${r.ts}\n${splitHandedReplies(r.user_text ?? '').text ? `人: ${clipReply(splitHandedReplies(r.user_text ?? '').text, 500)}\n` : ''}エージェント: ${clipReply(r.text ?? '', 2000)}`)
            .join('\n\n'),
        )
      },
    },
    {
      name: 'sai_progress',
      scope: 'read',
      description: '処理中のセッションが、いま何をしているか（走っているツール・直近の手順）',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'sai_sessions の id' } }, required: ['id'] },
      run: async (args) => {
        const { sessions } = await store.sessions(QUEUE_DAYS)
        const session = sessions.find((s) => s.id === mcpStr(args.id))
        if (!session) return textResult('そのセッションは見つかりません', true)
        if (isRemoteHost(session.host, selfHost())) return textResult('別のマシンのセッションの手順は読めません', true)
        const p = await progress.read(session)
        if (p.steps.length === 0) return textResult('いまの手順はありません（処理中でないか、読めるファイルがありません）')
        return textResult([p.active ? '処理中:' : '動いていません（最後のターンの手順）:', ...p.steps.map((s) => `- ${stepLabel(s)}${s.kind === 'tool' && !s.ended ? '（実行中）' : ''}`)].join('\n'))
      },
    },
    {
      name: 'sai_usage',
      scope: 'read',
      description:
        'このマシンの Claude / Codex / Grok の使用率（枠の使った割合・戻る時刻・枠の長さ）とセッションの数を、JSON の文字列で返す（#927）。値は SAI が覚えている・ファイルにある最後のもので、観測時刻（observed_at）つき（古い・戻る時刻を過ぎた値もそのまま返す。無いものは null か空）。sessions は active = 15 分以内に更新・today = Asia/Tokyo の今日に更新・total = 全部（Claude は ~/.claude/projects の transcript、Codex は rollout、Grok は ~/.grok/sessions のセッションの更新時刻で、ID で重ねない）。Grok の枠は取れないので windows は null と note。認証情報・会話の中身・題名は返さない',
      inputSchema: {
        type: 'object',
        properties: {
          refresh: {
            type: 'boolean',
            description: 'true なら、SAI の Codex の app-server に使用率をいま聞き直す（10 秒に 1 回まで）。繋がっていなければ、capability に usage_wake がある端末だけ 30 分に 1 回まで起こし、それ以外は起こさずに覚えている値を返す。省略時 false（覚えている値とファイルだけ）',
          },
        },
      },
      run: async (args) => {
        // 人が押す口ではないので app-server は起こさない（#832 の線。#927）。例外は usage_wake の端末の、30 分に 1 回まで
        const usage = args.refresh === true ? await usageStore.refresh({ spawn: false, wake: access.scopes.has('usage_wake') }) : await usageStore.get()
        const now = Date.now()
        const counts = await readSessionCounts({ claude: usageStore.claudeDir, codex: usageStore.codexDir, grok: usageStore.grokDir }, now)
        return textResult(JSON.stringify(usageSnapshot(usage, counts, now, selfHost())))
      },
    },
    {
      name: 'sai_reviews',
      scope: 'read',
      description:
        'いまレビュー待ちの PR の一覧（#931）を JSON の文字列で返す。手元の見張り（gh-review-watch）が毎回の取得で書く写しを読むだけで、SAI は GitHub に聞かない（見張りの既読・新着の判定にも触らない）。各項目は repo・number・url・title・author・kind（見張りの分類の表示）・kinds（機械向けの名前）・category（work / oss）・updated_at・brief_html（brief-pr の解説の HTML のパス）。取れないものは null。observed_at は見張りが写しを書いた時刻（鮮度は呼ぶ側が決める）。写しが無ければ items は空で note に理由',
      inputSchema: {
        type: 'object',
        properties: { refresh: { type: 'boolean', description: 'true なら覚えている写しを捨ててファイルを読み直す（GitHub には聞かない。新しくなるのは見張りが次に書いたとき）' } },
      },
      run: async (args) => textResult(JSON.stringify(await reviewSnapshot.read({ refresh: args.refresh === true }))),
    },
    {
      name: 'sai_suggest',
      scope: 'draft',
      description: `宛先のセッションの入力欄に「案」を置く（送らない・ターンを起こさない）。人が画面で見て、入れて送るか捨てるかを決める。1 セッションに 1 つで、置き直すと前の案は消える。24 時間か、人がそのセッションに何か送ると消える。本文は ${AGENT_TEXT_MAX_CHARS} 字まで`,
      inputSchema: { type: 'object', properties: { to: { type: 'string', description: SEND_TO_ARG }, text: { type: 'string', description: '入力欄に置く本文（そのまま送れる形で）' } }, required: ['to', 'text'] },
      run: async (args) => {
        const asked = mcpStr(args.to)
        const text = mcpStr(args.text).trim()
        if (!asked || !text) return textResult('to と text が要ります', true)
        if (text.length > AGENT_TEXT_MAX_CHARS) return textResult(`置けるのは ${AGENT_TEXT_MAX_CHARS} 字までです。短くまとめてください`, true)
        const { sessions } = await sessionsWithMeta(QUEUE_DAYS)
        // 宛先は id か呼び名（#625）。名前で引くのは、案を置ける相手（アーカイブ済みでない・画面に入力欄が出る）の中からだけ
        const found = mcpTarget(sessions, asked, (s) => !s.archived && !replyBlockedReason(s, selfHost()))
        if (typeof found === 'string') return textResult(found, true)
        const target = found
        const to = target.id
        // 別のリポジトリ・素通しのセッションにも置ける（送るのは人なので）。画面に入力欄が出ないものにだけは置かない
        if (target.archived) return textResult('置けません: アーカイブ済み', true)
        const blocked = replyBlockedReason(target, selfHost())
        if (blocked) return textResult(`置けません: ${blocked}`, true)
        // 回っているターンがあれば覚えておく（そのターンの終わりは人の入力ではないので、そこでは消さない）
        const busy = mcpBusy(to) || (await progress.read(target)).active
        await suggestionStore.put(to, text, access.caller, { busy })
        await appendFile(join(store.directory, 'reply.log'), `--- ${new Date().toISOString()} ${mcpFrom(access)} → ${to} 案を置いた（${text.length} 字）\n`).catch(() => {})
        return textResult(`${to}「${sessionLabel(target)}」の入力欄に案を置きました（送ってはいません。人が SAI の画面で見て、入れて送るか捨てるかを決めます）`)
      },
    },
    {
      name: 'sai_send',
      scope: 'send',
      description: `別のセッションに頼む・聞く。相手が処理中なら終わってから回る。${SEND_TERMINAL_NOTE}。${START_ASK_NOTE}。返答は sai_wait で受け取る。本文は ${AGENT_TEXT_MAX_CHARS} 字まで。${SEND_COMPACT_NOTE}。${ASSIGN_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: { to: { type: 'string', description: SEND_TO_ARG }, text: { type: 'string' }, compact: { type: 'boolean', description: SEND_COMPACT_ARG } },
        required: ['to', 'text'],
      },
      run: async (args) => {
        const asked = mcpStr(args.to)
        const text = mcpStr(args.text).trim()
        if (!asked || !text) return textResult('to と text が要ります', true)
        if (text.length > AGENT_TEXT_MAX_CHARS) return textResult(`送れるのは ${AGENT_TEXT_MAX_CHARS} 字までです。短くまとめてください`, true)
        const { sessions } = await sessionsWithMeta(QUEUE_DAYS)
        // 宛先は id か呼び名（#625）。名前で引くのは送れる相手の中からだけ（id なら、送れない理由をそのまま返す）
        const byDefault = (await settingsStore.get()).reply_mode
        const found = mcpTarget(sessions, asked, (s) => !mcpSendRefusal(s, byDefault, access))
        if (typeof found === 'string') return textResult(found, true)
        const target = found
        const to = target.id
        const why = mcpSendRefusal(target, byDefault, access)
        if (why) return textResult(`送れません: ${why}`, true)
        const limit = mcpLimiter.refusal(access.caller)
        if (limit) return textResult(limit, true)
        // 相手のエージェントの使用量の枠と、相手に読み直させる量の予算（#311 と同じ規則）。
        // tailnet から呼ぶ側には SAI が起動したターンが無いので、予算は呼んだ人ごとに回数と同じ区切り（10 分）で数える
        const overUsage = usageRefusal(await usageStore.get(), target.agent)
        if (overUsage) return textResult(overUsage, true)
        const context = (await progress.read(target)).context_tokens
        const window = mcpLimiter.windowKey()
        const overBudget = budgetRefusal(agents.readInTurn(mcpFrom(access), window), context)
        if (overBudget) return textResult(overBudget, true)
        // 着手の形の依頼は、送る時点で相手が空きでなければ送らない（#795。一覧と同じ `mcpHoldingsOf()`）。
        // 待ちの走査は宛先を引いた窓で回す（一覧の窓より広い。一覧の窓の外に居る相手を、引き直しても直らない「状態不明」で断らない）。
        // git・`claude agents`・マージ済みの PR を読むのは宛先の 1 件だけ
        if (startsNewWork(text)) {
          const { holdings } = await mcpHoldingsOf(sessions.filter((s) => !s.archived), access, to)
          const no = startAskRefusal(holdings.get(to), context, seenContext.get(mcpFrom(access))?.get(to) ?? 0, false)
          if (no) return textResult(no, true)
        }
        const messageId = agents.newId()
        const compact = messageCompactOf(target, text, context, args.compact)
        const out = await launch(to, deliveredFromTailnet(access.caller, messageId, text), [], { days: QUEUE_DAYS, replaceTyped: false, forceProcess: false, url: selfUrl(req), queue: true, origin: messageId, terminalFallback: true, ...compact })
        if (out.status !== 202) return textResult(`送れませんでした: ${(out.body as ReplyError).error}`, true)
        const { via, stuck } = out.body as ReplyResponse
        mcpLimiter.record(access.caller)
        // 送った時点の相手のモード（#922）。許可を聞かないモードの相手に送ったときだけ残す（capability で開けた相手）
        const unattended = unattendedModeOf(target, byDefault)
        agents.record({ message_id: messageId, from: mcpFrom(access), to, text, since: new Date().toISOString(), ...(unattended ? { target_mode: unattended } : {}) }, window, context)
        await appendFile(join(store.directory, 'reply.log'), `--- ${new Date().toISOString()} ${mcpFrom(access)} → ${to} メッセージ ${messageId}（${via}${unattended ? `、${unattended}` : ''}）\n`).catch(() => {})
        const size = tokensLabel(context)
        return textResult(
          `${to}「${sessionLabel(target)}」に送りました（message_id: ${messageId}。${sendHow(via, stuck === true)}）。` +
            `${unattended ? `相手は許可を聞かないモード（${modeName(unattended)}）で、ツールの許可を人に聞かずに進みます。` : ''}` +
            `${size ? `${via === 'compact' ? '要約の前の相手の文脈は' : '相手が読み直す量は'}${size}（予算の残り ${tokensLabel(Math.max(0, AGENT_TURN_READ_BUDGET - agents.readInTurn(mcpFrom(access), window))) || '0'}）。` : ''}返答は sai_wait で受け取れます`,
        )
      },
    },
    {
      name: 'sai_wait',
      scope: 'send',
      description: `sai_send で送ったメッセージへの返答を待って受け取る（最大 ${MCP_WAIT_MAX_S} 秒。まだならもう一度呼ぶ）。前のターンで送った分は sai_inbox で一覧できる`,
      inputSchema: {
        type: 'object',
        properties: { message_id: { type: 'string' }, wait_seconds: { type: 'number', description: `待つ秒数（既定 ${MCP_WAIT_DEFAULT_S}、最大 ${MCP_WAIT_MAX_S}）` } },
        required: ['message_id'],
      },
      run: async (args) => {
        const message = agents.get(mcpStr(args.message_id))
        if (!message || message.from !== mcpFrom(access)) return textResult('そのメッセージは見つかりません（送った本人だけが待てます。SAI を立て直すと見失います）', true)
        const until = Date.now() + mcpNum(args.wait_seconds, MCP_WAIT_DEFAULT_S, 0, MCP_WAIT_MAX_S) * 1000
        for (;;) {
          const result = await agentResult(message)
          if (result) agents.handed([message.message_id])
          if (result?.status === 'done') return textResult(result.text ?? '')
          if (result?.status === 'failed') return textResult(`相手のターンが失敗しました: ${result.error ?? ''}`, true)
          if (Date.now() >= until) return textResult('まだ返答がありません。あとでもう一度 sai_wait を呼んでください')
          await new Promise((r) => setTimeout(r, AGENT_POLL_MS))
        }
      },
    },
    {
      name: 'sai_inbox',
      scope: 'send',
      description: `あなたが sai_send で送ったメッセージのうち、まだ受け取っていないもの（返答待ち pending・返答あり done・失敗 failed）を JSON で返す（#929）。**ターンを終える前や、前のターンで送った分を確かめるときに呼ぶ**。読むだけでは受け取ったことにならない（落ちても取り直せる）。受け取ったら ack に message_id を渡すか sai_wait で受け取る。送った本人の分だけ（ほかの呼び出し元の分は見えない）。受け取れるもの（ackable: true）を先に、それぞれ古い順に limit 件（既定 ${MCP_INBOX_DEFAULT}、最大 ${MCP_INBOX_MAX}）。本文は sai_wait と同じ長さで切る`,
      inputSchema: {
        type: 'object',
        properties: {
          since: { type: 'string', description: 'ISO の時刻。送った時刻がこれ以降のものだけ（省略時は受け取っていない全部）' },
          limit: { type: 'number', description: `返す件数（既定 ${MCP_INBOX_DEFAULT}、最大 ${MCP_INBOX_MAX}）。more: true なら、受け取ったものを ack してからもう一度呼ぶと続きが出る` },
          ack: { type: 'array', items: { type: 'string' }, description: '受け取ったことにする message_id（自分が送った、ackable: true のものだけ。返す一覧からは除く。返答待ちと、届いたか分からないだけの失敗は受け取りにできない）' },
        },
      },
      run: async (args) => {
        // 本人確認は sai_wait と同じ鍵。1 人に決められない呼び出し元（ループバック・名前の無いタグ付きの端末）には一覧を返さない
        if (!access.identified) return textResult('呼び出し元を 1 人に決められないので、受け箱は返せません（tailnet のユーザーか、名前のあるタグ付きの端末から呼んでください）', true)
        const from = mcpFrom(access)
        if (args.since !== undefined && typeof args.since !== 'string') return textResult('since は ISO の時刻（文字列）で渡してください', true)
        const sinceRaw = mcpStr(args.since)
        const since = sinceRaw ? Date.parse(sinceRaw) : 0
        if (sinceRaw && !Number.isFinite(since)) return textResult('since は ISO の時刻で渡してください', true)
        const limit = mcpNum(args.limit, MCP_INBOX_DEFAULT, 1, MCP_INBOX_MAX)
        const ackIds = Array.isArray(args.ack) ? args.ack.filter((v): v is string => typeof v === 'string').slice(0, MCP_INBOX_MAX) : []
        let acked: string[] = []
        if (ackIds.length > 0) {
          const mine = ackIds.map((id) => agents.get(id)).filter((m): m is NonNullable<typeof m> => !!m && m.from === from && !m.handed_at)
          const settled = await agentInbox(mine)
          acked = settled.filter((e) => e.ackable).map((e) => e.message_id)
          agents.handed(acked)
        }
        // 状態は受け取っていない全部（送り元ごとに多くても AGENT_MESSAGES_KEEP 件）で引き、受け取れるもの（返答あり・失敗）を先に、
        // それぞれ古い順に並べてから切る（返答待ちが limit 件を超えて溜まっても、後から来た返答が隠れない）
        const all = await agentInbox(agents.unhanded(from, since))
        // 分けるのは ackable で（受け取れない失敗が先頭を占め続けて、後の返答を隠さない）
        const ordered = [...all.filter((e) => e.ackable), ...all.filter((e) => !e.ackable)]
        const page = ordered.slice(0, limit)
        const { sessions } = page.length > 0 ? await sessionsWithMeta(QUEUE_DAYS) : { sessions: [] }
        // 呼び名は返答の塊と同じ replierName()（届けた見出しが題名になった相手は #<リポジトリ>）
        const names = new Map(sessions.map((s) => [s.id, replierName(s)] as const))
        const items = page.map((e) => ({ message_id: e.message_id, to: { id: e.to, name: names.get(e.to) ?? null }, sent_at: e.sent_at, status: e.status, completed_at: e.completed_at, text: e.text, error: e.error, ackable: e.ackable }))
        return textResult(JSON.stringify({ observed_at: new Date().toISOString(), acked, items, more: ordered.length > page.length }))
      },
    },
    {
      name: 'sai_record',
      // 権限は send を流用する（access.ts）。capability を持つ呼び出し元だけが記録できる
      scope: 'send',
      description:
        '外部エージェント（muse / grokbot / dots）の会話を 1 ターン記録して、SAI のセッション一覧に並べる。session は会話ごとに安定した ID（同じ ID で記録し続けると 1 つのセッションになる）。user_text はそのターンの入力、text はエージェントの返答。本文は 20000 字で切る。記録だけで、ターンは起こさないし SAI から返信もできない',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', enum: ['muse', 'grokbot', 'dots'], description: 'どの外部エージェントの会話か' },
          session: { type: 'string', description: '会話の安定した ID（英数字で始まる 128 字まで、英数字と . _ -）' },
          user_text: { type: 'string', description: 'そのターンの入力（空文字でもよい）' },
          text: { type: 'string', description: 'エージェントの返答' },
          title: { type: 'string', description: '会話の題名（任意）' },
          model: { type: 'string', description: 'そのターンのモデル（任意）' },
        },
        required: ['agent', 'session', 'user_text', 'text'],
      },
      run: async (args) => {
        const input = parseRecordArgs(args)
        if (typeof input === 'string') return textResult(input, true)
        const row = recordRow(input, access.caller, new Date())
        await appendRecord(store.directory, row)
        await appendFile(join(store.directory, 'reply.log'), `--- ${row.ts} ${mcpFrom(access)} → ${input.session}@${input.agent} 記録（${row.text.length} 字）\n`).catch(() => {})
        return textResult(`${input.session}@${input.agent} に 1 ターン記録しました（SAI のセッション一覧に出ます）`)
      },
    },
    // チャットルーム（#951）。ログに本文は残さない
    ...roomTools(room, access, (line) => appendFile(join(store.directory, 'reply.log'), `--- ${new Date().toISOString()} ${mcpFrom(access)} ${line}\n`).catch(() => {})),
  ]

  /**
   * `/mcp`（Streamable HTTP の最小。#312）。POST で 1 通受けて JSON で 1 回返す（SSE・セッションは出さない）。
   * - 使えるツールは身元と tailnet の ACL の capability で決める（`server/mcp/access.ts`）。何も使えなければ 403
   * - **Origin は必ず検査する**（MCP の仕様。DNS rebinding）: 無ければ（CLI・サーバ間）通し、あれば capability の origins に書いたものだけ。CORS もそれにだけ返す
   * - 同一オリジンの検査（`isCrossOrigin()`）は使わない。CLI は Origin を付けないので歯止めにならず、代わりが capability
   */
  const mcpHttp = async (req: IncomingMessage, res: ServerResponse, who: Identity, method: string) => {
    const respond = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const text = body === undefined ? '' : JSON.stringify(body)
      res.writeHead(status, { ...(text ? { 'Content-Type': 'application/json' } : {}), 'Cache-Control': 'no-store', ...headers })
      res.end(text)
    }
    const access = mcpAccess(who)
    if (access.scopes.size === 0) return respond(403, { error: 'MCP を使う許可がありません（タグ付きの端末は、tailnet の ACL の grants で capability を与えてください）' })
    const originHeader = req.headers.origin
    const origin = typeof originHeader === 'string' ? normalizeOrigin(originHeader) : ''
    if (originHeader !== undefined && (!origin || !access.origins.has(origin))) {
      return respond(403, { error: 'この Origin からは呼べません（tailnet の ACL の grants で origins に書いたページだけ）' })
    }
    const cors: Record<string, string> = origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}
    if (method === 'OPTIONS') {
      return respond(204, undefined, {
        ...cors,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
        'Access-Control-Max-Age': '600',
      })
    }
    if (method !== 'POST') return respond(405, { error: 'POST だけです（SSE の GET とセッションの DELETE は出していません）' }, { ...cors, Allow: 'POST, OPTIONS' })
    if (!protocolVersionOk(req.headers['mcp-protocol-version'])) return respond(400, { error: 'MCP-Protocol-Version が対応していない版です' }, cors)
    let message: unknown
    try {
      message = await readJson(req, MAX_MCP_BYTES)
    } catch (err) {
      return respond(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : 'parse error' } }, cors)
    }
    if (Array.isArray(message)) return respond(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'バッチは受けません' } }, cors)
    const response = await handleRpc(message, mcpTools(req, access), access.scopes)
    return response ? respond(200, response, cors) : respond(202, undefined, cors)
  }

  return { mcpBusy, mcpHttp }
}
