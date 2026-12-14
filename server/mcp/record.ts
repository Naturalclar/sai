// 外部エージェント（Muse / Grok Bot / dots）の会話を 1 ターン記録する口（`sai_record`）。
//
// このマシンでフックを回せない個人エージェントの会話を、ほかのセッションと同じ行の形で
// `~/.agent-feed/YYYY-MM-DD.<agent>.jsonl` に足す。ファイル名は `<host>` 付きの日付ファイルと
// 同じ形なので、集計（server/rows/store.ts の feedFiles）がそのまま拾う。
//
// - 受け付けるのは agent・session・user_text・text・title・model だけ。ts・host・event・
//   session_source・repo・v はサーバが刻む（呼び出し側に時刻や出どころを偽らせない）
// - 権限は既存の `send` scope を流用する（access.ts）。capability を持つ呼び出し元だけが記録できる
// - 本文の上限は feed/record.py の MAX_TEXT / MAX_USER_TEXT と同じ 20000 字。切ったら clipped に載せる
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { localDate } from '../../shared/entity.ts'
import { isExternalAgent, RECORD_VERSION } from '../../shared/types.ts'
import type { ClippedField, ExternalAgent, FeedRow } from '../../shared/types.ts'

/** 本文の上限（字）。feed/record.py の MAX_TEXT / MAX_USER_TEXT と揃える */
export const RECORD_TEXT_MAX = 20_000
const TITLE_MAX = 200
const MODEL_MAX = 100
/** session の形。エンティティ ID（`<session>@<repo>`）の区切りやパスに化ける文字は受けない */
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface RecordInput {
  agent: ExternalAgent
  session: string
  user_text: string
  text: string
  title?: string
  model?: string
}

/** MCP の引数を確かめる。だめなら理由の文、よければ入力 */
export function parseRecordArgs(args: Record<string, unknown>): RecordInput | string {
  if (!isExternalAgent(args.agent)) return 'agent は muse / grokbot / dots のどれかです'
  const session = typeof args.session === 'string' ? args.session.trim() : ''
  if (!SESSION_RE.test(session)) return 'session は英数字で始まる 128 字までの安定した ID（英数字と . _ -）にしてください'
  if (typeof args.user_text !== 'string') return 'user_text が要ります（空文字でもよい）'
  if (typeof args.text !== 'string' || !args.text.trim()) return 'text が要ります'
  const title = typeof args.title === 'string' ? args.title.trim() : ''
  const model = typeof args.model === 'string' ? args.model.trim() : ''
  return {
    agent: args.agent,
    session,
    user_text: args.user_text,
    text: args.text,
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
  }
}

/** コードポイントで数えて切る（record.py の clip と同じ数え方）。切ったら true */
function clipChars(text: string, max: number): { text: string; clipped: boolean } {
  const chars = Array.from(text)
  return chars.length <= max ? { text, clipped: false } : { text: chars.slice(0, max).join(''), clipped: true }
}

/** 記録する 1 行を組む。ts と host はサーバ側の値（呼び出し元の身元） */
export function recordRow(input: RecordInput, caller: string, now: Date): FeedRow {
  const text = clipChars(input.text, RECORD_TEXT_MAX)
  const userText = clipChars(input.user_text, RECORD_TEXT_MAX)
  const clipped: ClippedField[] = [
    ...(text.clipped ? (['text'] as const) : []),
    ...(userText.clipped ? (['user_text'] as const) : []),
  ]
  return {
    ts: now.toISOString(),
    v: RECORD_VERSION,
    agent: input.agent,
    // リポジトリは無いので agent 名を入れる。エンティティ ID は `<session>@<agent>` になる
    repo: input.agent,
    branch: '',
    session: input.session,
    session_source: 'payload',
    cwd: '',
    event: 'Stop',
    text: text.text,
    user_text: userText.text,
    // 題名は first_user_text に置く（user_text が無いターンの題名として集計が拾う）
    first_user_text: clipChars(input.title ?? userText.text, TITLE_MAX).text,
    ...(input.model ? { model: clipChars(input.model, MODEL_MAX).text } : {}),
    // 誰が記録したか（呼び出し元の身元）。このマシンのセッションではないので、返信も手順も引かない
    host: caller.slice(0, 64),
    ...(clipped.length > 0 ? { clipped } : {}),
    // 外部エージェントの本文を一言（digest）の材料にしない（要約の口へ送らない）
    no_digest: true,
  }
}

/** 1 行を日付ファイル（`<agent>` 付き）に足す。足したファイル名を返す */
export async function appendRecord(directory: string, row: FeedRow): Promise<string> {
  const name = `${localDate(row.ts)}.${row.agent}.jsonl`
  await mkdir(directory, { recursive: true })
  await appendFile(join(directory, name), `${JSON.stringify(row)}\n`)
  return name
}
