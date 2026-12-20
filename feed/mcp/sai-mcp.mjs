#!/usr/bin/env node
// 呼ぶ側のマシンで動かす stdio の MCP サーバ（#312 の B）。
// Claude Code / Codex からは普通の stdio の MCP サーバに見え、受けた JSON-RPC をそのまま SAI の `/mcp`
// （tailnet の Serve の URL）に POST して、返ってきたものを stdout に書く。
// **ツールの一覧も認可も SAI 側（`/mcp`）が決める**。ここは中継だけで、何も足さない・削らない
// （呼ぶ側の端末の tailnet の身元で Serve を通るので、SAI はその端末に与えた capability でツールを絞る）。
//
// 依存ゼロ・Node 18.3+（fetch・parseArgs）。このファイル 1 つを呼ぶ側のマシンに置けばよい:
//
//   claude mcp add sai -- node /path/to/sai-mcp.mjs https://<SAI のマシン>.<tailnet>.ts.net/mcp
//   codex mcp add sai -- node /path/to/sai-mcp.mjs https://<SAI のマシン>.<tailnet>.ts.net/mcp
//
// **SAI と同じマシンで動くエージェント**（Claude Duet を動かす Claude Code など）は、そのままだと
// ループバックか人のログインの端末として届き、ルーム（#951）に自分の名前で入れない。そのときは、
// そのエージェント専用の 2 つ目の tailscaled（userspace、タグ付き。例: tag:agent-duet）を立て、
// その HTTP プロキシ越しに送る（docs/tailnet.md の「同じマシンのエージェントを別の端末として入れる」）:
//
//   claude mcp add sai-duet -- node /path/to/sai-mcp.mjs \
//     --proxy http://127.0.0.1:18765 --tailscale-socket <2 つ目の tailscaled のソケット> --require-tag tag:agent-duet \
//     https://<SAI のマシン>.<tailnet>.ts.net/mcp
//
// このとき、2 つ目の tailscaled のノードに --require-tag のタグが付いていなければ、何も送らずに終わる
// （人のログインで入ったノードを使わない）。動いている間も、送るたびに確かめ直す（あとからノードが入れ直されても送らない）。
//
// stdout は MCP の配線そのものなので、ログは stderr にだけ書く。
import { execFile } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const log = (message) => process.stderr.write(`[sai-mcp] ${message}\n`)

/** SSE の本文から `data:` の中身（JSON の文字列）を取り出す。イベントは空行で区切られ、`data:` が複数行ならつなぐ */
export function sseMessages(text) {
  const out = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (data.trim()) out.push(data)
  }
  return out
}

/** 中継 1 本ぶんの状態。initialize の応答で決まった版と、サーバが返したセッション ID を以後のリクエストに付ける */
export function createBridge(target, write, fetchFn = fetch) {
  let protocolVersion = ''
  let sessionId = ''

  const errorFor = (id, message) => (id === undefined || id === null ? null : { jsonrpc: '2.0', id, error: { code: -32000, message } })

  return async function forward(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      log(`壊れた行: ${line.slice(0, 80)}`)
      return
    }
    const id = message && typeof message === 'object' ? message.id : undefined
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
    if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion
    if (sessionId) headers['Mcp-Session-Id'] = sessionId
    let res
    try {
      res = await fetchFn(target, { method: 'POST', headers, body: JSON.stringify(message) })
    } catch (err) {
      const reply = errorFor(id, `SAI に届きません（${target}）: ${err instanceof Error ? err.message : String(err)}`)
      if (reply) write(reply)
      return
    }
    const returnedSession = res.headers.get('mcp-session-id')
    if (returnedSession) sessionId = returnedSession
    const body = await res.text()
    if (res.status === 202 || !body.trim()) {
      if (!res.ok) {
        const reply = errorFor(id, `SAI が受け付けませんでした: HTTP ${res.status}`)
        if (reply) write(reply)
      }
      return
    }
    const type = res.headers.get('content-type') ?? ''
    const payloads = type.includes('text/event-stream') ? sseMessages(body) : [body]
    for (const payload of payloads) {
      let parsed
      try {
        parsed = JSON.parse(payload)
      } catch {
        parsed = null
      }
      if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0') {
        if (parsed.id === id && typeof parsed.result?.protocolVersion === 'string' && message.method === 'initialize') protocolVersion = parsed.result.protocolVersion
        write(parsed)
        continue
      }
      // JSON-RPC ではない失敗（401 / 403 / 405 など。SAI は { error } を返す）
      let reason = payload.trim().slice(0, 300)
      try {
        const e = JSON.parse(payload)
        if (typeof e?.error === 'string') reason = e.error
      } catch {
        // そのまま
      }
      const reply = errorFor(id, `SAI が受け付けませんでした: HTTP ${res.status} ${reason}`)
      if (reply) write(reply)
    }
  }
}

// 応答の本文の上限。SAI の応答（sai_room_read の 50 件など）より十分大きく取る
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

/** HTTP プロキシ（2 つ目の tailscaled の --outbound-http-proxy-listen）に CONNECT して、トンネルの socket を返す */
export function openTunnel(proxyUrl, host, port) {
  const proxy = new URL(proxyUrl)
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: proxy.hostname, port: Number(proxy.port || 80), method: 'CONNECT', path: `${host}:${port}`, headers: { Host: `${host}:${port}` } })
    req.setTimeout(30_000, () => req.destroy(new Error('プロキシへの接続が時間切れ')))
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        return reject(new Error(`プロキシが CONNECT を断りました: HTTP ${res.statusCode}`))
      }
      resolve(socket)
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * プロキシ越しに HTTPS で POST する、createBridge 用の最小の fetch（status / ok / headers.get / text だけ）。
 * TLS は Serve まで通しで張る（プロキシは中身を見ない）
 */
export function proxyFetch(proxyUrl) {
  return async (target, { method, headers, body }) => {
    const u = new URL(target)
    const port = Number(u.port || 443)
    const raw = await openTunnel(proxyUrl, u.hostname, port)
    const tlsSocket = tlsConnect({ socket: raw, servername: u.hostname })
    return await new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: u.hostname,
          port,
          path: u.pathname + u.search,
          method,
          headers: { ...headers, 'Content-Length': Buffer.byteLength(body), Connection: 'close' },
          createConnection: () => tlsSocket,
        },
        (res) => {
          const chunks = []
          let size = 0
          res.on('data', (c) => {
            size += c.length
            if (size > MAX_RESPONSE_BYTES) return res.destroy(new Error('SAI の応答が大きすぎます'))
            chunks.push(c)
          })
          res.on('error', reject)
          res.on('end', () => {
            // 1 要求 1 トンネル。使い終えたら閉じる（プロキシに開いたままの接続を残さない）
            tlsSocket.end()
            const text = Buffer.concat(chunks).toString('utf-8')
            const status = res.statusCode ?? 0
            resolve({
              status,
              ok: status >= 200 && status < 300,
              headers: {
                get: (name) => {
                  const v = res.headers[name.toLowerCase()]
                  return Array.isArray(v) ? v.join(', ') : (v ?? null)
                },
              },
              text: async () => text,
            })
          })
        },
      )
      req.setTimeout(150_000, () => req.destroy(new Error('SAI の応答が時間切れ')))
      req.on('error', (err) => {
        tlsSocket.destroy()
        reject(err)
      })
      req.end(body)
    })
  }
}

/** `tailscale status --json` からそのノードの状態とタグを取る。読めなければ null */
export function selfStatus(json) {
  try {
    const s = JSON.parse(json)
    const tags = Array.isArray(s?.Self?.Tags) ? s.Self.Tags.filter((t) => typeof t === 'string') : []
    return { running: s?.BackendState === 'Running', tags }
  } catch {
    return null
  }
}

/** 2 つ目の tailscaled のノードに、求めたタグが付いて動いているか。付いていなければ理由を返す */
export function checkNodeTag({ tailscaleBin, socket, requireTag }) {
  return new Promise((resolve) => {
    execFile(tailscaleBin, ['--socket', socket, 'status', '--json'], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(`tailscale status を読めません（${tailscaleBin} --socket ${socket}）: ${err.message}`)
      const st = selfStatus(stdout)
      if (!st) return resolve('tailscale status の形が読めません')
      if (!st.running) return resolve('2 つ目の tailscaled がまだ tailnet に入っていません')
      if (!st.tags.includes(requireTag)) return resolve(`このノードに ${requireTag} が付いていません（付いているタグ: ${st.tags.join(', ') || 'なし'}）。人のログインで入った可能性があるので送りません`)
      resolve(null)
    })
  })
}

/**
 * 送るたびにノードのタグを確かめ直してから送る fetch。中継は remote-control の子として何日も動くので、
 * 途中でノードが入れ直されて（人のログインになって）もそのまま送らないようにする。確かめられなければ送らずに投げる
 */
export function guardedFetch(inner, check) {
  return async (target, init) => {
    const problem = await check()
    if (problem) {
      log(problem)
      throw new Error(problem)
    }
    return inner(target, init)
  }
}

const USAGE = [
  '使い方: node sai-mcp.mjs https://<SAI のマシン>.<tailnet>.ts.net/mcp',
  '   同じマシンのエージェントを別の端末として繋ぐとき:',
  '   node sai-mcp.mjs --proxy http://127.0.0.1:<port> --tailscale-socket <sock> --require-tag tag:<name> [--tailscale-bin tailscale] https://<SAI のマシン>.<tailnet>.ts.net/mcp',
].join('\n')

/** 引数を読む。プロキシを使うときは、タグの確かめに要るものが全部揃っていないと断る */
export function parseOptions(argv) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        proxy: { type: 'string' },
        'tailscale-socket': { type: 'string' },
        'require-tag': { type: 'string' },
        'tailscale-bin': { type: 'string' },
      },
    })
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
  const { values, positionals } = parsed
  const target = positionals[0] ?? ''
  if (positionals.length !== 1 || !/^https?:\/\/\S+$/.test(target)) return { error: 'SAI の /mcp の URL を 1 つ渡します' }
  const proxy = values.proxy
  const socket = values['tailscale-socket']
  const requireTag = values['require-tag']
  const viaProxy = [proxy, socket, requireTag].some((v) => v !== undefined)
  if (!viaProxy) return { target }
  if (!proxy || !socket || !requireTag) return { error: '--proxy / --tailscale-socket / --require-tag は 3 つ揃えて渡します' }
  if (!requireTag.startsWith('tag:')) return { error: `--require-tag は tag: で始めます（${requireTag}）` }
  let p
  try {
    p = new URL(proxy)
  } catch {
    return { error: `--proxy が URL ではありません（${proxy}）` }
  }
  if (p.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(p.hostname)) return { error: `--proxy はこのマシンの http://127.0.0.1:<port> にします（${proxy}）` }
  if (!target.startsWith('https://')) return { error: 'プロキシ越しでは https の URL にします（TLS を Serve まで通しで張るため）' }
  return { target, proxy, socket, requireTag, tailscaleBin: values['tailscale-bin'] || 'tailscale' }
}

async function main() {
  const opts = parseOptions(process.argv.slice(2))
  if (opts.error) {
    log(opts.error)
    log(USAGE)
    process.exit(2)
  }
  const { target } = opts
  let fetchFn = fetch
  if (opts.proxy) {
    // 送る前に、2 つ目の tailscaled のノードがタグ付きで動いていることを確かめる
    const problem = await checkNodeTag(opts)
    if (problem) {
      log(problem)
      process.exit(1)
    }
    log(`${opts.requireTag} のノードとして ${target} に送ります`)
    fetchFn = guardedFetch(proxyFetch(opts.proxy), () => checkNodeTag(opts))
  }
  const forward = createBridge(target, (msg) => process.stdout.write(JSON.stringify(msg) + '\n'), fetchFn)
  const inflight = new Set()
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      // 待つツール（sai_wait）が長くかかっても他の要求を止めないように、並べて投げる
      const p = forward(line).catch((err) => log(`失敗: ${err instanceof Error ? err.message : String(err)}`))
      inflight.add(p)
      void p.finally(() => inflight.delete(p))
    }
  })
  process.stdin.on('end', () => {
    void Promise.allSettled([...inflight]).then(() => process.exit(0))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
