// 同じマシンで動くエージェントを、tailnet の**別の端末（タグ付き）**として SAI の `/mcp` に繋ぐ stdio の MCP サーバ。
//
// SAI のルーム（#951）は名前（room_as）を端末ごとの grant で決め、ループバックからは使わせない。SAI と同じ Mac mini で
// 動くエージェント（Claude Duet を動かす Claude Code など）は、そのままだとループバックか人のログインの端末として届く。
// この中継は tsnet-node（libtailscale をプロセスの中に埋め込む）でエージェント専用のノード（例: agent-duet、
// tag:agent-duet）を立て、そのノードの身元で Serve の URL に POST する。SAI は whois でタグ付きの端末と見て、
// そのタグの grant（tools: ["room"], room_as: "duet"）だけを渡す。中身の中継は sai-mcp.mjs の createBridge と同じ。
//
// - stdio だけで話す。外から叩ける口を作らない（tsnet が中で 127.0.0.1 に開く LocalAPI は、プロセスの中だけにある資格情報が要る）。
//   tailscaled も要らない
// - 送る前と、送るたびに、ノードが動いていて --require-tag のタグが付いていることを確かめる（人のログインで入ったノードを使わない）
// - ログイン用の URL は出さない（押すと人のアカウントでノードが入る）。tsnet のログは Tailscale に上げない
// - 鍵は最初の 1 回だけ環境変数 TS_AUTHKEY で渡す。引数・ファイルでは受けない
// - 同じ state dir を 2 つのプロセスで使わない（state dir の中の unix ソケットのロックで断る）。SIGTERM などで止められてもノードを閉じる
// - That socket also accepts **one new room post** from the same user on the same machine (`handover()`), so that
//   sai-room-post.ts can post while this node is in use. Reading, acking and other tools are not accepted
//
// 使い方（docs/tailnet.md の「同じマシンのエージェントを別の端末として入れる」）:
//
//   node feed/mcp/sai-mcp-tsnet.ts --hostname agent-duet --require-tag tag:agent-duet \
//     --state-dir ~/.sai-duet-tsnet https://<SAI のマシン>.<tailnet>.ts.net/mcp
//
// stdout は MCP の配線そのものなので、ログは stderr にだけ書く。
import { mkdir, chmod, lstat, unlink } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createBridge } from './sai-mcp.mjs'
import type { BridgeFetch, BridgeResponse } from './sai-mcp.mjs'

const log = (message: string): void => {
  process.stderr.write(`[sai-mcp-tsnet] ${message}\n`)
}

export interface RelayOptions {
  target: string
  hostname: string
  stateDir: string
  requireTag: string
  upTimeoutMs: number
}

export const USAGE = '使い方: node sai-mcp-tsnet.ts --hostname agent-duet --require-tag tag:agent-duet --state-dir <dir> https://<SAI のマシン>.<tailnet>.ts.net/mcp'

/** 引数を読む。足りない・形が違うときは理由を返す */
export function parseOptions(argv: string[]): RelayOptions | { error: string } {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        hostname: { type: 'string' },
        'require-tag': { type: 'string' },
        'state-dir': { type: 'string' },
        'up-timeout': { type: 'string' },
      },
    })
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
  const { values, positionals } = parsed
  const hostname = values.hostname
  const requireTag = values['require-tag']
  const stateDir = values['state-dir']
  if (!hostname || !requireTag || !stateDir) return { error: '--hostname / --require-tag / --state-dir はどれも要ります' }
  if (!requireTag.startsWith('tag:')) return { error: `--require-tag は tag: で始めます（${requireTag}）` }
  if (positionals.length !== 1) return { error: 'SAI の /mcp の URL を 1 つ渡します' }
  const target = positionals[0]!
  let u: URL
  try {
    u = new URL(target)
  } catch {
    return { error: `URL ではありません（${target}）` }
  }
  if (u.protocol !== 'https:' || u.pathname !== '/mcp' || u.search || u.username || u.password) return { error: `https://<SAI のマシン>.<tailnet>.ts.net/mcp の形にします（${target}）` }
  const upTimeoutSec = values['up-timeout'] === undefined ? 60 : Number(values['up-timeout'])
  // AbortSignal.timeout は整数のミリ秒で、約 24.8 日を超えると 1ms に丸められるので、1 秒〜1 日の整数の秒にする
  if (!Number.isInteger(upTimeoutSec) || upTimeoutSec < 1 || upTimeoutSec > 86_400) return { error: `--up-timeout は 1〜86400 の整数の秒です（${values['up-timeout']}）` }
  return { target, hostname, stateDir, requireTag, upTimeoutMs: upTimeoutSec * 1000 }
}

/** LocalAPI の status から、送ってはいけない理由を返す（動いていない・タグが無い）。送ってよければ null */
export function tagProblem(status: unknown, requireTag: string): string | null {
  const s = status && typeof status === 'object' ? (status as { BackendState?: unknown; Self?: { Tags?: unknown } }) : {}
  if (s.BackendState !== 'Running') return `ノードがまだ tailnet に入っていません（${String(s.BackendState ?? '不明')}）`
  const tags = Array.isArray(s.Self?.Tags) ? s.Self.Tags.filter((t): t is string => typeof t === 'string') : []
  if (!tags.includes(requireTag)) return `このノードに ${requireTag} が付いていません（付いているタグ: ${tags.join(', ') || 'なし'}）。人のログインで入った可能性があるので送りません`
  return null
}

/** tsnet の利用者向けのログを stderr に出す。ログイン用の URL は出さない（押すと人のアカウントでノードが入る） */
export function userLogLine(line: string): string {
  if (/https?:\/\/\S*login\.tailscale\.com|go to:/i.test(line)) return 'まだ tailnet に入っていません。タグ付きの使い捨ての鍵を TS_AUTHKEY に入れて 1 回だけ起動してください（人のログインでは入れません）'
  return line
}

/** 送るたびにタグを確かめ直してから送る。中継は remote-control の子として何日も動くので、途中で入れ直されたノードには送らない */
export function guardedFetch(inner: BridgeFetch, check: () => Promise<string | null>): BridgeFetch {
  return async (target, init) => {
    const problem = await check()
    if (problem) {
      log(problem)
      throw new Error(problem)
    }
    return inner(target, init)
  }
}

/** ロックのソケットのパスの上限（macOS の sun_path は 104 バイト。終端の分を引く） */
export const MAX_LOCK_PATH_BYTES = 103

/** ロックのソケットに誰かが繋がって待っているか（繋がれば、生きている中継が持っている） */
function lockHeld(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(path)
    sock.once('connect', () => {
      sock.destroy()
      resolve(true)
    })
    sock.once('error', () => resolve(false))
  })
}

function listenOn(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

/**
 * state dir を 1 つのプロセスだけが使うようにする。外す関数を返す。
 * ロックは state dir の中の unix ソケット（`relay.lock`）で、listen は 1 つしか成功しない（2 つ同時に起動しても片方だけ取れる）。
 * 持っていたプロセスが落ちるとソケットのファイルだけが残るが、繋がらないので残り物と分かる（pid の使い回しに惑わされない）。
 * 残り物を消すのは、確かめる前と後で同じファイル（inode）のときだけ（その間に別のプロセスが作り直したものは消さない）
 * Incoming connections go to `onConnection` (closed at once by default). Releasing also closes open connections instead of waiting for them
 */
export async function acquireLock(dir: string, onConnection: (sock: Socket) => void = (sock) => sock.destroy()): Promise<() => Promise<void>> {
  const path = join(dir, 'relay.lock')
  // unix ソケットのパスは macOS で 104 バイトまで。超えると Node は黙って切り詰めて listen し、残り物を消せなくなる
  if (Buffer.byteLength(path) > MAX_LOCK_PATH_BYTES) throw new Error(`--state-dir が長すぎます（${path} が ${MAX_LOCK_PATH_BYTES} バイトを超える）。短い場所にしてください`)
  for (let attempt = 0; attempt < 2; attempt++) {
    const open = new Set<Socket>()
    const server = createServer((sock) => {
      open.add(sock)
      sock.once('close', () => open.delete(sock))
      onConnection(sock)
    })
    try {
      await listenOn(server, path)
      server.on('error', (err) => log(`lock socket: ${err.message}`))
      server.unref()
      return () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          for (const sock of open) sock.destroy()
        })
    } catch (err) {
      server.close()
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
      const before = await lstat(path).catch(() => null)
      if (await lockHeld(path)) throw new Error(`${dir} は別の中継が使っています（同じノードを 2 つ立てない）`)
      const after = await lstat(path).catch(() => null)
      if (before && after && before.ino === after.ino && before.dev === after.dev) await unlink(path).catch(() => undefined)
    }
  }
  throw new Error(`${dir} のロックを取れません（別の中継が同時に起動した可能性があります）`)
}

/**
 * Takes the lock, waiting a little while another relay holds it. A one-off relay started by sai-room-post.ts normally
 * ends within seconds, so an agent that starts in between is not turned away (MCP clients wait 30 seconds for startup)
 */
export async function acquireLockSoon(dir: string, onConnection: (sock: Socket) => void, waitMs = 20_000, stepMs = 1000): Promise<() => Promise<void>> {
  for (const until = Date.now() + waitMs; ; ) {
    try {
      return await acquireLock(dir, onConnection)
    } catch (err) {
      // Waiting only helps when another relay holds the lock (the message acquireLock() throws). A path that is too long, missing permissions and so on fail at once
      if (Date.now() >= until || !(err instanceof Error && err.message.includes('別の中継'))) throw err
      await new Promise((resolve) => setTimeout(resolve, stepMs))
    }
  }
}

/** One new room post, accepted on the lock socket as a single JSON line: `{"post":{…}}` */
export interface HandoverPost {
  title: string
  text: string
  client_id: string
}

/** Longest accepted line, in characters, not bytes: the room's 8000-character text limit plus some room */
const HANDOVER_MAX_CHARS = 20_000
/** How long a connection may stay idle: the time for the node to come up (60 seconds by default) plus the reply to the post */
const HANDOVER_IDLE_MS = 120_000

/** Reads a received line as a post. Takes only the three strings, and returns null for any other shape (no thread, reply_to or other tools) */
export function parseHandover(line: string): HandoverPost | null {
  let post: Record<string, unknown> | undefined
  try {
    post = (JSON.parse(line) as { post?: Record<string, unknown> } | null)?.post
  } catch {
    return null
  }
  const { title, text, client_id } = post ?? {}
  if (typeof title !== 'string' || typeof text !== 'string' || typeof client_id !== 'string') return null
  return title && text && client_id ? { title, text, client_id } : null
}

/**
 * Sends one post from the lock socket with `sai_room_post` and returns SAI's JSON-RPC response as one line.
 * A post that arrives before the node is up waits for `ready`. A connection that closes without writing (a lock check) is ignored
 */
export function handover(target: string, ready: Promise<BridgeFetch>): (sock: Socket) => void {
  const answer = async (line: string, sock: Socket): Promise<unknown> => {
    const post = parseHandover(line)
    if (!post) return { error: { message: 'only one line of {"post":{"title","text","client_id"}} is accepted' } }
    const send = await ready
    // Drop the post if the sender left while waiting: it has already reported a failure
    if (sock.destroyed) return null
    let reply: unknown
    await createBridge(target, (msg) => (reply = msg), send)(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sai_room_post', arguments: post } }))
    return reply ?? { error: { message: 'no reply from SAI' } }
  }
  return (sock) => {
    let buf = ''
    let taken = false
    sock.on('error', () => sock.destroy())
    sock.setTimeout(HANDOVER_IDLE_MS, () => sock.destroy())
    sock.setEncoding('utf8')
    sock.on('data', (chunk: string) => {
      if (taken) return
      buf += chunk
      const end = buf.indexOf('\n')
      if (end < 0) {
        if (buf.length > HANDOVER_MAX_CHARS) sock.destroy()
        return
      }
      taken = true
      answer(buf.slice(0, end), sock).then(
        (reply) => sock.end(JSON.stringify(reply) + '\n'),
        (err: unknown) => {
          log(`could not send the post: ${err instanceof Error ? err.message : String(err)}`)
          sock.destroy()
        },
      )
    })
  }
}

/**
 * SIGTERM / SIGINT / SIGHUP で止められたときに、ノードを閉じ（5 秒で諦める）、ロックを外して終わる関数を返す。
 * MCP クライアントがシグナルで中継を止めても、ノードとロックを残さないため
 */
export function stopOnSignal(ts: Pick<TsnetLike, 'close'>, release: () => Promise<void>, exit: (code: number) => void): (signal: string) => Promise<void> {
  let stopping = false
  return async (signal) => {
    if (stopping) return
    stopping = true
    log(`${signal} を受けたので止めます`)
    await Promise.race([ts.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000).unref())])
    await release().catch(() => undefined)
    exit(0)
  }
}

/** この中継が使う tsnet のノードの形（tsnet-node の TsnetServer の一部。テストでは偽物を渡す） */
export interface TsnetLike {
  up(opts?: { signal?: AbortSignal }): Promise<void>
  status(): Promise<unknown>
  fetch(input: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<BridgeResponse>
  close(): Promise<void>
}

/**
 * ノードを上げてタグを確かめ、stdin の 1 行 = 1 通を SAI に中継する。stdin が閉じたら走っているものを待ってノードを閉じる。
 * 終了コードを返す（0: 正常、1: 繋がらない・タグが無い）
 * `onReady` receives the fetch that checks the tag before each send (for `handover()`)
 */
export async function runRelay(opts: RelayOptions, ts: TsnetLike, stdin: NodeJS.ReadableStream, write: (msg: unknown) => void, onReady: (send: BridgeFetch) => void = () => undefined): Promise<number> {
  try {
    await ts.up({ signal: AbortSignal.timeout(opts.upTimeoutMs) })
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    log(name === 'TimeoutError' || name === 'AbortError' ? `${opts.upTimeoutMs / 1000} 秒のあいだに tailnet に入れませんでした。初回ならタグ付きの鍵を TS_AUTHKEY に入れて起動してください` : `tailnet に入れません: ${err instanceof Error ? err.message : String(err)}`)
    await ts.close().catch(() => undefined)
    return 1
  }
  const check = async (): Promise<string | null> => {
    try {
      return tagProblem(await ts.status(), opts.requireTag)
    } catch (err) {
      return `ノードの状態を読めません: ${err instanceof Error ? err.message : String(err)}`
    }
  }
  const first = await check()
  if (first) {
    log(first)
    await ts.close().catch(() => undefined)
    return 1
  }
  log(`${opts.hostname}（${opts.requireTag}）として繋がりました。送り先: ${opts.target}（stdin が閉じたら終わります）`)

  const send = guardedFetch((target, init) => ts.fetch(target, init), check)
  onReady(send)
  const forward = createBridge(opts.target, write, send)
  const inflight = new Set<Promise<void>>()
  let buf = ''
  stdin.setEncoding('utf8')
  await new Promise<void>((resolve) => {
    stdin.on('data', (chunk: string) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        // 長くかかる要求があっても他を止めないように、並べて投げる
        const p = forward(line).catch((err: unknown) => log(`失敗: ${err instanceof Error ? err.message : String(err)}`))
        inflight.add(p)
        void p.finally(() => inflight.delete(p))
      }
    })
    stdin.on('end', () => resolve())
  })
  await Promise.allSettled([...inflight])
  await ts.close().catch(() => undefined)
  return 0
}

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2))
  if ('error' in opts) {
    log(opts.error)
    log(USAGE)
    process.exit(2)
  }
  await mkdir(opts.stateDir, { recursive: true, mode: 0o700 })
  await chmod(opts.stateDir, 0o700)
  let onReady: (send: BridgeFetch) => void = () => undefined
  const ready = new Promise<BridgeFetch>((resolve) => (onReady = resolve))
  let release: () => Promise<void>
  try {
    release = await acquireLockSoon(opts.stateDir, handover(opts.target, ready))
  } catch (err) {
    log(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  // ネイティブのライブラリはここで初めて読む（テストはこのファイルを読んでも libtailscale を読まない）
  const { TsnetServer, disableLogUpload } = await import('tsnet-node')
  disableLogUpload()
  const ts = new TsnetServer({
    hostname: opts.hostname,
    dir: opts.stateDir,
    // 初回だけ。2 回目からは state dir のノードの鍵で入る
    authKey: process.env.TS_AUTHKEY || undefined,
    advertiseTags: [opts.requireTag],
    logger: (line, kind) => {
      if (kind === 'user') log(userLogLine(line))
    },
  })
  const stop = stopOnSignal(ts, release, (code) => process.exit(code))
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => void stop(signal))
  const code = await runRelay(opts, ts, process.stdin, (msg) => process.stdout.write(JSON.stringify(msg) + '\n'), onReady)
  await release()
  process.exit(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
