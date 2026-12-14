// チャットの行をバブルの塊にまとめる。DOM に依存しないので node:test で回す（chatGroups.test.ts）
import { splitHandedReplies } from '../../shared/agentMessages.ts'
import { isLoopPrompt, loopPromptLabel } from '../../shared/loops.ts'
import { isWaitPrompt, waitPromptLabel } from '../../shared/waits.ts'
import type { AgentReplyTag, FeedRow, Profile, SessionSummary } from '../../shared/types.ts'
import { wasClipped } from '../../shared/clipped.ts'
import { isCompactSummaryText } from '../../shared/compactSummary.ts'
import { entityId } from '../../shared/entity.ts'
import { eventKind } from '../../shared/events.ts'
import { dayLabel, minutesBetween, parseTs, ymd } from './format.ts'
import { withSuffix } from '../../shared/sessionLabels.ts'

/** 発言者。自分（ターンの入力）か、エージェント */
export type Speaker = 'me' | FeedRow['agent']

/**
 * 1つのバブル。1行（= 1ターン）は「自分の入力（user_text）」と「エージェントの返答（text）」の
 * 2つの発言に展開する。user_text が無い行（古い JSONL など）はエージェントの発言だけ。
 * Claude は入力した瞬間に UserPromptSubmit の行（user_text だけ）が先に届くので、自分の発言はそこで立て、
 * 続くターン完了の行に載っている同じ入力は重ねない
 */
export interface Utterance {
  speaker: Speaker
  row: FeedRow
  text: string
  key: string
  /** 待ちの行（許可待ち・質問待ち）。text は「何を待っているか」で、Markdown にしない */
  waiting?: boolean
  /** 待ちの行で、後に同じセッションの行が来ている（= もう解消している）。薄く出す */
  resolved?: boolean
  /** エージェントの発言で、そのターンの思考があればそれ。セッション画面だけが出す */
  thinking?: string
  /** エージェントの発言の一言版（digest）。あればバブルの本文はこれで、元の text は「詳細」で開く */
  summary?: string
  /** 一言の「人が次にすること」（#713。本文の文そのまま）。あれば一言の下に 1 行で出す */
  summaryNext?: string
  /** エージェントの発言で、そのターンからモデルが変わったならそのモデル名（毎回は出さない。変わったときだけ） */
  model?: string
  /** この発言の本文が record.py に切られている（#358）。バブルの末尾に印を出す */
  clipped?: boolean
  /**
   * セッションが終わった行（#385。`SessionEnd`）。発言ではないので、バブルではなく日付と同じ**区切り線**にする。
   * `text` は「なぜ終わったか」（`セッション終了: 会話をリセット（/clear）`）
   */
  ended?: boolean
  /**
   * 別のセッションに送ったメッセージへの返答（#588）。行は相手のセッションのターン完了の行で、送り元の画面にだけ並ぶ。
   * 相手に届いた文（見出し付きの入力）は自分のバブルにしない
   */
  reply?: AgentReplyTag
  /** 自分の発言の頭に SAI が足した、待っていなかった返答の数（#594）。塊は text から外してあり、印だけ出す */
  handedReplies?: number
  /** 自分の発言の頭に SAI が足した、頼んだ件の「その後」の件数（#827。ターンと閉じたことの行）。塊は text から外してあり、印だけ出す */
  afterTurns?: number
  /** SAI がループの周として送った入力（#634）。text は「ループ N 周目」にしてあり、印だけ出す */
  loop?: true
  /** 待ちが終わって SAI が起こした入力（#732）。text は渡した本文のまま（結果の要点なので読めるように）で、印だけ出す */
  wait?: true
}

/** 自分の発言の本文。SAI が頭に足した返答の塊（#594）は外し、足した数を添える（記録の `user_text` には残っている） */
function mineOf(userText: string | undefined): { text: string; handedReplies?: number; afterTurns?: number; loop?: true; wait?: true } {
  const { text, handed, after } = splitHandedReplies(userText ?? '')
  // ループの周の本文（#634）は毎周同じ長い文なので、「ループ N 周目」にする（記録の `user_text` には全文が残っている）
  const loop = isLoopPrompt(text)
  return { text: loop ? loopPromptLabel(text) : text, ...(handed > 0 ? { handedReplies: handed } : {}), ...(after > 0 ? { afterTurns: after } : {}), ...(loop ? { loop: true as const } : {}), ...(isWaitPrompt(text) ? { wait: true as const } : {}) }
}

export interface Group {
  speaker: Speaker
  repo: string
  branch: string
  /** どのマシンで記録された行か（#114）。空なら自分のマシン扱い。フィードの見出しに `@host` を出すのに使う */
  host: string
  session: string
  firstTs: string
  lastTs: string
  items: Utterance[]
  /**
   * 発言の塊ではなく区切り線（#385）。`items` は終了の行 1 つだけで、アバターも名前も出さない
   * （エージェントが言ったことではないため）
   */
  divider?: boolean
}

export interface DayGroups {
  day: string
  label: string
  groups: Group[]
}

const GROUP_GAP_MIN = 10

export function toUtterances(rows: FeedRow[]): Utterance[] {
  // 待ちが解消したかは「同じエンティティの行が後にあるか」で見る。最後の行の位置を先に控える
  const lastIndex = new Map<string, number>()
  rows.forEach((row, index) => lastIndex.set(entityId(row.session, row.repo, row.ts), index))

  // エンティティごとに、入力の行で出した直近の入力。次のターン完了の行に同じ入力が載っていたら重ねない
  const prompted = new Map<string, string>()
  // エンティティごとの直前のターンのモデル。変わったバブルにだけモデル名を出す
  const lastModel = new Map<string, string>()

  const out: Utterance[] = []
  rows.forEach((row, index) => {
    const id = entityId(row.session, row.repo, row.ts)
    const kind = eventKind(row.event, row.text)
    // 送ったメッセージへの返答（#588）。相手の返答だけを出す（入力は相手に届いた文で、ここで打ったものではない）
    if (row.agent_reply) {
      out.push({ speaker: row.agent, row, text: row.text ?? '', key: `${row.ts}:${index}:reply`, reply: row.agent_reply, ...(wasClipped(row, 'text') ? { clipped: true } : {}) })
      return
    }
    // 自動の要約の文が入力として記録された行（#626）では、自分のバブルを立てない（人が打った文ではない。
    // そのターンの本当の入力は、入力した瞬間の行でもう出ている）
    const mine = isCompactSummaryText(row.user_text) ? '' : (row.user_text ?? '').trim()
    if (kind === 'resume') {
      // 入力した瞬間の行。user_text があれば自分の発言。無い（合図だけの古い形）ならバブルにしない
      if (mine) {
        out.push({ speaker: 'me', row, ...mineOf(row.user_text), key: `${row.ts}:${index}:me`, ...(wasClipped(row, 'user_text') ? { clipped: true } : {}) })
        prompted.set(id, mine)
      }
      return
    }
    if (kind === 'end') {
      // 終了の行（#385）。誰の発言でもないので speaker はエージェントのまま置き、描くのは区切り線
      out.push({ speaker: row.agent, row, text: row.text ?? '', key: `${row.ts}:${index}:end`, ended: true })
      return
    }
    // 終わって放置されているだけの行（`入力待ち`。#438）はバブルにしない。
    // 「ターンが終わった」のは直前の返答のバブルで分かるので、間に「待っています」を挟むと読み筋が切れる
    if (kind === 'idle') return
    if (kind === 'waiting') {
      const resolved = (lastIndex.get(id) ?? index) > index
      out.push({ speaker: row.agent, row, text: row.text ?? '', key: `${row.ts}:${index}`, waiting: true, resolved })
      return
    }
    // 知らない event（#235）。ここまでで返さないと下のターン完了の経路に落ちてバブルになる。
    // 集計側が数えていないものを出すと「N ターン」と見えているバブルの数が合わなくなる
    if (kind === 'other') return
    if (mine && prompted.get(id) !== mine) out.push({ speaker: 'me', row, ...mineOf(row.user_text), key: `${row.ts}:${index}:me`, ...(wasClipped(row, 'user_text') ? { clipped: true } : {}) })
    prompted.delete(id)
    const theirs: Utterance = { speaker: row.agent, row, text: row.text ?? '', key: `${row.ts}:${index}`, ...(wasClipped(row, 'text') ? { clipped: true } : {}) }
    if (row.thinking?.trim()) theirs.thinking = row.thinking
    if (row.summary?.trim()) {
      theirs.summary = row.summary
      // 一言の「人が次にすること」（#713）。一言があるときだけ（単独では出さない）
      if (row.summary_next?.trim()) theirs.summaryNext = row.summary_next
    }
    const model = (row.model ?? '').trim()
    if (model) {
      const prev = lastModel.get(id)
      if (prev !== undefined && prev !== model) theirs.model = model
      lastModel.set(id, model)
    }
    out.push(theirs)
  })
  return out
}

/** 時計のずれの許容。since はサーバが起動した時刻、行の ts はフックが書いた時刻で、同じマシンだが順序は保証しない */
const PROMPT_SLACK_MS = 60_000

/**
 * 画面から送った返信（text）が、入力の行（UserPromptSubmit）として届いているか。
 * 届いていれば仮バブルの本文はもう要らない（本物の自分バブルが出ている）ので、「処理中」の1行だけにする
 */
export function promptArrived(rows: FeedRow[], id: string, text: string, since: string): boolean {
  // ループの周（#634）は、処理中の本文も記録の入力も「ループ N 周目」に揃えて比べる
  // 待ちで起こしたターン（#732）も、サーバが処理中の本文を短い形にしているので同じ形に揃える
  const want = waitPromptLabel(loopPromptLabel(splitHandedReplies(text).text)).trim()
  const from = (parseTs(since)?.getTime() ?? 0) - PROMPT_SLACK_MS
  return rows.some((r) => {
    const kind = eventKind(r.event, r.text)
    // 入力の行（Claude）だけでなく、**入力を載せたターン完了の行**でも届いたとみなす（#375）。
    // Codex と OpenCode は入力の行を書かず、`user_text` はターン完了の行に載るので、
    // これを見ないと本物の自分バブルと仮バブルで同じ文が 2 つ並ぶ（OpenCode はプロセスが終わらないので残り続けた）
    if (kind !== 'resume' && kind !== 'turn') return false
    return (
      // 記録の入力には SAI が頭に足した返答の塊（#594）が残るので、外して比べる（仮バブルの本文は外してある）
      waitPromptLabel(loopPromptLabel(splitHandedReplies(r.user_text ?? '').text)).trim() === want &&
      entityId(r.session, r.repo, r.ts) === id &&
      (parseTs(r.ts)?.getTime() ?? 0) >= from
    )
  })
}

/** Slack と同じ: 同じ発言者（speaker+session）が10分以内に続けば1つにまとめる */
export function groupRows(rows: FeedRow[]): DayGroups[] {
  const days: DayGroups[] = []
  let current: Group | null = null
  for (const u of toUtterances(rows)) {
    const { row } = u
    const day = ymd(row.ts)
    let bucket = days[days.length - 1]
    if (!bucket || bucket.day !== day) {
      bucket = { day, label: dayLabel(row.ts), groups: [] }
      days.push(bucket)
      current = null
    }
    const same =
      current &&
      !current.divider &&
      !u.ended &&
      current.speaker === u.speaker &&
      current.repo === row.repo &&
      current.session === row.session &&
      minutesBetween(current.lastTs, row.ts) < GROUP_GAP_MIN
    if (same && current) {
      current.items.push(u)
      current.lastTs = row.ts
    } else {
      current = { speaker: u.speaker, repo: row.repo, branch: row.branch, host: row.host ?? '', session: row.session, firstTs: row.ts, lastTs: row.ts, items: [u], ...(u.ended ? { divider: true } : {}) }
      bucket.groups.push(current)
    }
  }
  return days
}

export const AGENT_LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex CLI', opencode: 'OpenCode', grok: 'Grok Build', muse: 'Muse', grokbot: 'Grok Bot', dots: 'dots', unknown: 'unknown' }
// 外部エージェントの頭文字は既存と被らせない（Grok Bot は Grok Build の G と分けて B）
export const AGENT_INITIAL: Record<string, string> = { claude: 'C', codex: 'X', opencode: 'O', grok: 'G', muse: 'M', grokbot: 'B', dots: 'D', unknown: '?' }

/** バブルの見出しに出す発言者。name は名前、mark は頭文字、icon は画像の URL（あれば mark の代わりにアバターに出す） */
export interface SpeakerLabel {
  name: string
  mark: string
  icon?: string
}

/**
 * 発言者の名前とアバター。自分は profile（ヘッダーのメニューで付けた表示名・アイコン）、無ければ「あなた」/「私」。
 * エージェント側は、そのセッションに表示名・アイコン画像が付いていればそれ、無ければエージェントの固定値（Claude Code / C など）。
 * session はセッション一覧（SessionSummary）から引く。一覧の窓に無いセッションの行がフィードに出ることがあるので、
 * 引けなければ固定値に落ちる
 */
export function speakerLabel(speaker: Speaker, session: Pick<SessionSummary, 'meta' | 'icon' | 'label_suffix'> | undefined, profile?: Profile): SpeakerLabel {
  if (speaker === 'me') {
    const me: SpeakerLabel = { name: profile?.name || 'あなた', mark: '私' }
    if (profile?.icon) me.icon = profile.icon
    return me
  }
  const out: SpeakerLabel = {
    name: (session?.meta?.name && withSuffix(session.meta.name, session)) || AGENT_LABEL[speaker] || speaker,
    mark: AGENT_INITIAL[speaker] || '?',
  }
  if (session?.icon) out.icon = session.icon
  return out
}

/**
 * 見出しに出す発言者（#666）。ふつうのバブルは `speakerLabel()` のまま。**送ったメッセージへの返答（#588）は相手の名前とアイコン**
 * （印の `to_name` / `to_icon`）にする。送り元のセッション画面は相手のセッションを一覧に持っていないので、印に載ったものを使う。
 * 印にアイコンが無ければ、一覧から引けたもの（フィード）、それも無ければ頭文字
 */
export function groupSpeaker(
  speaker: Speaker,
  session: Pick<SessionSummary, 'meta' | 'icon' | 'label_suffix'> | undefined,
  profile: Profile | undefined,
  reply?: Pick<AgentReplyTag, 'to_name' | 'to_icon'>,
): SpeakerLabel {
  const who = speakerLabel(speaker, session, profile)
  if (!reply) return who
  const icon = reply.to_icon || who.icon
  return { name: reply.to_name, mark: who.mark, ...(icon ? { icon } : {}) }
}
