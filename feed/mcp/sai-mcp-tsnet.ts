// 同じマシンで動くエージェントを、tailnet の**別の端末（タグ付き）**として SAI の `/mcp` に繋ぐ stdio の MCP サーバ。
//
// SAI のルーム（#951）は名前（room_as）を端末ごとの grant で決め、ループバックからは使わせない。SAI と同じ Mac mini で
// 動くエージェント（Claude Duet を動かす Claude Code など）は、そのままだとループバックか人のログインの端末として届く。
// この中継は tsnet-node（libtailscale をプロセスの中に埋め込む）でエージェント専用のノード（例: agent-duet、
// tag:agent-duet）を立て、そのノードの身元で Serve の URL に POST する。SAI は whois でタグ付きの端末と見て、
// そのタグの grant（tools: ["room"], room_as: "duet"）だけを渡す。中身の中継は sai-mcp.mjs の createBridge と同じ。
//
// - stdio だけで話す。ポートを開けない（ほかのプロセス・ブラウザから叩かれる口を作らない）。tailscaled も要らない
// - 送る前と、送るたびに、ノードが動いていて --require-tag のタグが付いていることを確かめる（人のログインで入ったノードを使わない）
// - ログイン用の URL は出さない（押すと人のアカウントでノードが入る）。tsnet のログは Tailscale に上げない
// - 鍵は最初の 1 回だけ環境変数 TS_AUTHKEY で渡す。引数・ファイルでは受けない
// - 同じ state dir を 2 つのプロセスで使わない（pid のファイルで断る）
//
// 使い方（docs/tailnet.md の「同じマシンのエージェントを別の端末として入れる」）:
//
//   node feed/mcp/sai-mcp-tsnet.ts --hostname agent-duet --require-tag tag:agent-duet \
//     --state-dir ~/.sai-agent-duet https://<SAI のマシン>.<tailnet>.ts.net/mcp
//
// stdout は MCP の配線そのものなので、ログは stderr にだけ書く。
import { mkdir, chmod, open, readFile, unlink } from 'node:fs/promises'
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
  if (!Number.isFinite(upTimeoutSec) || upTimeoutSec <= 0) return { error: `--up-timeout は秒の数です（${values['up-timeout']}）` }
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

/** state dir を 1 つのプロセスだけが使うようにする（pid のファイル）。外す関数を返す */
export async function acquireLock(dir: string, pid: number = process.pid): Promise<() => Promise<void>> {
  const file = join(dir, 'relay.pid')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(file, 'wx', 0o600)
      await fh.writeFile(String(pid))
      await fh.close()
      return async () => {
        const held = await readFile(file, 'utf-8').catch(() => '')
        if (held.trim() === String(pid)) await unlink(file).catch(() => undefined)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const other = Number((await readFile(file, 'utf-8').catch(() => '')).trim())
      if (Number.isInteger(other) && other > 0 && other !== pid && isAlive(other)) throw new Error(`${dir} は別の中継（pid ${other}）が使っています（同じノードを 2 つ立てない）`)
      await unlink(file).catch(() => undefined)
    }
  }
  throw new Error(`${dir} のロックを取れません`)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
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
 */
export async function runRelay(opts: RelayOptions, ts: TsnetLike, stdin: NodeJS.ReadableStream, write: (msg: unknown) => void): Promise<number> {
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

  const forward = createBridge(opts.target, write, guardedFetch((target, init) => ts.fetch(target, init), check))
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
  let release: () => Promise<void>
  try {
    release = await acquireLock(opts.stateDir)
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
  const code = await runRelay(opts, ts, process.stdin, (msg) => process.stdout.write(JSON.stringify(msg) + '\n'))
  await release()
  process.exit(code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
