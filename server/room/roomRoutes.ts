// チャットルーム（#951）の画面の口。読む・人が書く・既読・投稿を消す・スレッドを閉じる・エージェントのアイコンを変える。
//
// - 書き込みは**同一オリジンのみ**（`isCrossOrigin()`）。加えて、**エージェントの端末（capability に `room` か `room_as` がある端末）からは断る**:
//   エージェントの端末は人と同じログインで繋がるので、ここを開けると「人」として書ける（人の投稿は、エージェントだけで続く上限も戻す）
// - セッション・cwd・ファイルには触らない。ターンも起こさない
// - `createRoomRoutes(ctx)` は関数を作って返すだけ（`app.ts` を import しない。#807 の形）
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PROFILE_ICON_ID, profileIconUrl } from '../../shared/profile.ts'
import { isRoomAgent, ROOM_AGENTS, ROOM_TEXT_MAX, roomIconId, roomIconUrl } from '../../shared/room.ts'
import type { RoomIconResponse, RoomPostRequest, RoomPostResponse, RoomResponse } from '../../shared/room.ts'
import type { AppContext } from '../appContext.ts'
import type { Identity } from '../auth.ts'
import { isRoomDevice } from '../mcp/access.ts'
import type { IconInfo, IconStore } from '../meta/icons.ts'
import { RoomRefusal } from './room.ts'
import type { RoomStore } from './room.ts'

export const ROOM_PATH = '/api/room'
export const isRoomPath = (path: string): boolean => path === ROOM_PATH || path.startsWith(`${ROOM_PATH}/`)

/** JSON の中で 1 字が最大 12 バイト（`\uXXXX` 2 つ）になっても収まる大きさ */
const MAX_ROOM_BYTES = ROOM_TEXT_MAX * 12 + 2048
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const MESSAGE_PATH = new RegExp(`^${ROOM_PATH}/messages/(${UUID})$`)
const THREAD_PATH = new RegExp(`^${ROOM_PATH}/threads/(${UUID})$`)
const CLOSE_PATH = new RegExp(`^${ROOM_PATH}/threads/(${UUID})/close$`)
const ICON_PATH = new RegExp(`^${ROOM_PATH}/icons/([a-z]+)$`)
/** 画面が 1 度に読む件数の既定と上限 */
const TAIL_DEFAULT = 200
const TAIL_MAX = 5000

/** アイコンの仕組みはセッション・自分と同じもの（置き場・種類と大きさの検査・EXIF 落とし・履歴。`app.ts` が持つ） */
export interface RoomIconDeps {
  iconStore: IconStore
  getIcon: (req: IncomingMessage, res: ServerResponse, id: string, version: string | null) => Promise<void>
  /** body（`history` があれば履歴の画像）を置く。置けなければ応答を書いて null */
  storeIcon: (req: IncomingMessage, res: ServerResponse, id: string, history: string | null) => Promise<IconInfo | null>
}

export function createRoomRoutes(
  ctx: Pick<AppContext, 'json' | 'error' | 'readJson' | 'isCrossOrigin'> & { room: RoomStore; jsonByRev: (req: IncomingMessage, res: ServerResponse, payload: { rev: string }) => void } & RoomIconDeps,
) {
  const { json, error, readJson, isCrossOrigin, room, jsonByRev, iconStore, getIcon, storeIcon } = ctx

  /** 投稿者のアイコン。人は自分のアイコン（`me`）をそのまま使う */
  const roomIcons = async (): Promise<RoomResponse['icons']> => {
    const icons: RoomResponse['icons'] = {}
    const [mine, ...agents] = await Promise.all([iconStore.get(PROFILE_ICON_ID), ...ROOM_AGENTS.map((a) => iconStore.get(roomIconId(a)))])
    if (mine) icons.human = profileIconUrl(mine.version)
    ROOM_AGENTS.forEach((a, i) => {
      const icon = agents[i]
      if (icon) icons[a] = roomIconUrl(a, icon.version)
    })
    return icons
  }

  const getRoom = async (req: IncomingMessage, res: ServerResponse, q: URLSearchParams) => {
    const thread = q.get('thread') ?? ''
    const asked = Number(q.get('limit') ?? TAIL_DEFAULT)
    const limit = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, TAIL_MAX) : TAIL_DEFAULT
    // rev は読む前に取る（読んでいる間の投稿は、次の取り直しで必ず拾う）
    await room.current()
    const icons = await roomIcons()
    // アイコンを変えただけでも描き直す
    const rev = `${room.rev()}|${Object.values(icons).join(',')}`
    const threads = await room.threads('human')
    const { messages, older } = thread ? await room.tail(thread, limit) : { messages: [], older: false }
    const payload: RoomResponse = { rev, icons, threads, messages, older }
    return jsonByRev(req, res, payload)
  }

  const write = async (req: IncomingMessage, res: ServerResponse, path: string, method: string, q: URLSearchParams) => {
    const agent = ICON_PATH.exec(path)?.[1]
    if (agent !== undefined) {
      if (!isRoomAgent(agent)) return error(res, 404, 'ルームにその名前のエージェントはいません')
      if (method === 'DELETE') {
        await iconStore.remove(roomIconId(agent))
        return json(res, { agent, icon: null } satisfies RoomIconResponse)
      }
      if (method !== 'PUT') return error(res, 405, 'method not allowed')
      const icon = await storeIcon(req, res, roomIconId(agent), q.get('history'))
      if (!icon) return
      return json(res, { agent, icon: roomIconUrl(agent, icon.version) } satisfies RoomIconResponse)
    }
    const message = MESSAGE_PATH.exec(path)
    const whole = THREAD_PATH.exec(path)
    if (message || whole) {
      if (method !== 'DELETE') return error(res, 405, 'method not allowed')
      if (whole) await room.deleteThread(whole[1]!)
      else await room.deleteMessage(message![1]!)
      return json(res, { ok: true })
    }
    const close = CLOSE_PATH.exec(path)
    if (method !== 'POST') return error(res, 405, 'method not allowed')
    if (!close && path !== ROOM_PATH && path !== `${ROOM_PATH}/read`) return error(res, 404, 'not found')
    let body: unknown
    try {
      body = await readJson(req, MAX_ROOM_BYTES)
    } catch (err) {
      return error(res, 400, err instanceof Error ? err.message : 'bad body')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return error(res, 400, 'body はオブジェクトで送ってください')
    const b = body as Record<string, unknown>
    if (close) {
      if (typeof b.closed !== 'boolean') return error(res, 400, 'closed は true か false で送ってください')
      await room.closeThread(close[1]!, b.closed)
      return json(res, { ok: true })
    }
    if (path === `${ROOM_PATH}/read`) {
      if (typeof b.cursor !== 'number' || typeof b.thread !== 'string') return error(res, 400, 'cursor と thread を送ってください')
      await room.ack('human', b.cursor, b.thread)
      return json(res, { ok: true })
    }
    const { text, thread, title } = b as Partial<Record<keyof RoomPostRequest, unknown>>
    if (typeof text !== 'string' || (thread !== undefined && typeof thread !== 'string') || (title !== undefined && typeof title !== 'string')) return error(res, 400, 'text・thread・title は文字列で送ってください')
    const done = await room.post({ author: 'human', via: 'screen', text, thread, title })
    return json(res, { ok: true, message: done.message } satisfies RoomPostResponse)
  }

  const roomHttp = async (req: IncomingMessage, res: ServerResponse, path: string, method: string, who: Identity, q: URLSearchParams) => {
    try {
      const agent = ICON_PATH.exec(path)?.[1]
      if ((method === 'GET' || method === 'HEAD') && isRoomAgent(agent)) return await getIcon(req, res, roomIconId(agent), q.get('v'))
      if (method === 'GET' || method === 'HEAD') return path === ROOM_PATH ? await getRoom(req, res, q) : error(res, 404, 'not found')
      if (isCrossOrigin(req)) return error(res, 403, 'cross-origin request rejected')
      if (isRoomDevice(who)) return error(res, 403, 'エージェントの端末からは、人として書く・変えることはできません（投稿は /mcp の sai_room_post を使ってください）')
      return await write(req, res, path, method, q)
    } catch (err) {
      if (err instanceof RoomRefusal) return error(res, err.status, err.message)
      throw err
    }
  }

  return { roomHttp }
}
