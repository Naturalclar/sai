// tailnet から MCP（`/mcp`）で呼ぶときに、誰にどのツールを許すか（#312）。
// 許可の正本は tailnet の ACL（grants）。`tailscale whois` の `CapMap` に載った capability を読む
// （Serve の `Tailscale-App-Capabilities` ヘッダは使わない。identity と同じく、ヘッダはヒントでしかないので whois で引き直した値だけを見る）。
//
// grants の書き方（tailnet の ACL）:
//   "grants": [{
//     "src": ["autogroup:member"], "dst": ["<SAI のマシン>"],
//     "app": { "github.com/naturalclar/sai/cap/mcp": [{ "tools": ["read", "draft", "send"], "origins": ["https://dash.<tailnet>.ts.net"],
//                                                     "unattended_projects": ["owner/repo"] }] }
//   `unattended_projects`（#922）は、許可を聞かないモード（Auto mode・素通し）のセッションにも `sai_send` で送ってよいリポジトリ。
//   書いていないリポジトリのそのモードのセッションには送らない（`send` が無ければ、書いてあっても送れない）
//   }]
// `"room"` と `"room_as": "muse"`（#951）はチャットルームの分。**そのエージェントの端末だけを `src` にした grant に書く**
// （`autogroup:member` に書くと、全部の端末がその名前になる）
import { isRoomAgent } from '../../shared/room.ts'
import type { RoomAgent } from '../../shared/room.ts'
import type { CapMap, Identity } from '../auth.ts'

/** grants の `app` に書く capability の名前 */
export const MCP_CAP = 'github.com/naturalclar/sai/cap/mcp'

/**
 * ツールのまとまり。`read` = 一覧・本文・手順を読む、`draft` = 宛先の入力欄に案を置く（#565。ターンは起こさず、送るのは人）、
 * `archive` = 指定したセッションを一覧とフィードから隠す（明示的な grant が必要）、
 * `send` = 別のセッションに送る・返答を待つ、外部エージェントの会話を記録する（`sai_record`。新しい scope を作らず
 * `send` を流用するのは、tailnet の ACL を書き換えずに済ませるため。記録は行を足すだけでターンは起こさない）、
 * `room` = チャットルーム（#951）を読む・書く。`read` / `send` には含めず、ループバックには出さない
 * （手元のセッションが `read` で読めると、外のエージェントの文がそのままセッションに入る）、
 * `usage_wake` = `sai_usage` の `refresh: true` で、SAI の Codex の app-server が繋がっていなければ起こしてよい
 * （`TAILNET_WAKE_MIN_MS` に 1 回まで。#832 の「起こすのは人が押したときだけ」の例外。ツールは増やさず、`sai_usage` を呼ぶには `read` も要る）
 */
export type McpScope = 'read' | 'draft' | 'send' | 'archive' | 'room' | 'usage_wake'
const SCOPES: readonly McpScope[] = ['read', 'draft', 'send', 'archive', 'room', 'usage_wake']

export interface McpAccess {
  scopes: ReadonlySet<McpScope>
  /** ブラウザから呼んでよいページの Origin（`https://host`。小文字、末尾の `/` なし）。CORS もこれにだけ返す */
  origins: ReadonlySet<string>
  /** 誰か。送った文の見出しに出し、送った回数と `sai_wait` の本人確認の鍵にする */
  caller: string
  /**
   * 呼び出し元を 1 人に決められたか（#929）。tailnet のユーザーはログイン名、タグ付きの端末はノード名があるとき。
   * ループバックと名前の無いタグ付きの端末は false（`caller` が共通の文字になり、ほかの呼び出し元と見分けられない）
   */
  identified: boolean
  /**
   * 許可を聞かないモード（Auto mode・素通し）のセッションにも送ってよいリポジトリ（`owner/repo` を小文字で。#922）。
   * capability に書いたものだけで、既定は空（ループバック・capability の無い tailnet のユーザーには付かない）
   */
  unattendedProjects: ReadonlySet<string>
  /** チャットルームでの名前（#951。capability の `room_as`）。無い・2 つ以上あるときは空（選ばずに断る） */
  roomAs: RoomAgent | ''
}

/** `owner/repo` の形にそろえる（小文字）。形が違えば空（`*` のような書き方で全部を開けない） */
export function normalizeProject(value: string): string {
  const v = value.trim().toLowerCase()
  return /^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(v) ? v : ''
}

/** 相手のリポジトリが `unattended_projects` に書いてあるか（#922） */
export function unattendedListed(access: McpAccess, project: string | undefined): boolean {
  const p = normalizeProject(project ?? '')
  return p !== '' && access.unattendedProjects.has(p)
}

/** Origin の形にそろえる（小文字、末尾の `/` を落とす）。形が違えば空 */
export function normalizeOrigin(value: string): string {
  const v = value.trim().replace(/\/+$/, '').toLowerCase()
  return /^https?:\/\/[^/\s?#]+$/.test(v) ? v : ''
}

/** capability（`MCP_CAP` の値の配列）から、使ってよいツールのまとまりと Origin を集める。知らない値は捨てる */
export function parseMcpCaps(caps: CapMap): { scopes: Set<McpScope>; origins: Set<string>; unattendedProjects: Set<string>; roomNames: Set<RoomAgent> } {
  const scopes = new Set<McpScope>()
  const origins = new Set<string>()
  const unattendedProjects = new Set<string>()
  const roomNames = new Set<RoomAgent>()
  for (const entry of caps[MCP_CAP] ?? []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const e = entry as Record<string, unknown>
    if (Array.isArray(e.tools)) {
      for (const t of e.tools) if (SCOPES.includes(t as McpScope)) scopes.add(t as McpScope)
    }
    if (isRoomAgent(e.room_as)) roomNames.add(e.room_as)
    if (Array.isArray(e.origins)) {
      for (const o of e.origins) {
        const origin = typeof o === 'string' ? normalizeOrigin(o) : ''
        if (origin) origins.add(origin)
      }
    }
    if (Array.isArray(e.unattended_projects)) {
      for (const p of e.unattended_projects) {
        const project = typeof p === 'string' ? normalizeProject(p) : ''
        if (project) unattendedProjects.add(project)
      }
    }
  }
  return { scopes, origins, unattendedProjects, roomNames }
}

/**
 * エージェントの端末か（#951）。capability に `room` か `room_as` があるもの（`room_as` の値が読めなくても当てる）。
 * 人と同じログインで繋がるので、`app.ts` の入口で見て、`/mcp` 以外を全部断る（#953。タグ付きの端末と同じ範囲にする）
 */
export function isRoomDevice(who: Identity): boolean {
  if (who.kind === 'local') return false
  return (who.caps[MCP_CAP] ?? []).some((e) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return false
    const { tools, room_as } = e as Record<string, unknown>
    return room_as !== undefined || (Array.isArray(tools) && tools.includes('room'))
  })
}

/**
 * - ループバックからの直アクセス: `read` と `draft`（#565。置くだけで送らない。このマシンのエージェントが送るのは #310 のエージェント用の口）
 * - tailnet のユーザー: `read` と `draft` は capability が無くても使える（今の画面・REST と同じ範囲。案は人が画面で入れて送るまで何も起きない）。
 *   `send` は capability があるときだけ
 * - タグ付きの端末: capability に書いたものだけ（無ければ何も使えない）
 */
export function mcpAccess(who: Identity): McpAccess {
  if (who.kind === 'local') return { scopes: new Set(['read', 'draft']), origins: new Set(), caller: 'このマシン', identified: false, unattendedProjects: new Set(), roomAs: '' }
  const granted = parseMcpCaps(who.caps)
  if (who.kind === 'tailnet') {
    granted.scopes.add('read')
    granted.scopes.add('draft')
  }
  const roomAs: RoomAgent | '' = granted.roomNames.size === 1 ? [...granted.roomNames][0]! : ''
  const identified = who.kind === 'tailnet' ? !!who.login : !!who.node
  return { scopes: granted.scopes, origins: granted.origins, unattendedProjects: granted.unattendedProjects, caller: who.kind === 'tailnet' ? who.login : `タグ付きの端末 ${who.node || '(名前なし)'}`, identified, roomAs }
}
