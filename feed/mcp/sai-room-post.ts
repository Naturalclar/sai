// Writes one new thread to the room and exits. For callers that are not MCP clients, such as scheduled scripts.
//
// - The post is one JSON object on stdin (`{"title","text","client_id"}`). **What to write, when, and where it comes from belong to
//   the caller**, not here (SAI only carries it)
// - It goes out through the sai-mcp-tsnet.ts node. If a relay is running on the same state dir, the post is handed to its socket
//   (`handover()`). Otherwise the relay is started once and closed afterwards. No extra device or key
// - The result is one word on stdout: `posted`, or `already` when a post with the same `client_id` exists (nothing is written, even if
//   the text differs). On failure it prints nothing to stdout and exits with 1. Retrying with the same `client_id` never posts twice
//
// Takes the same arguments as sai-mcp-tsnet.ts:
//
//   echo '{"title":"…","text":"…","client_id":"report:2026-01-05"}' |
//     node feed/mcp/sai-room-post.ts --hostname agent-duet --require-tag tag:agent-duet \
//       --state-dir ~/.sai-duet-tsnet https://<SAI machine>.<tailnet>.ts.net/mcp
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseHandover, parseOptions } from './sai-mcp-tsnet.ts'
import type { HandoverPost, RelayOptions } from './sai-mcp-tsnet.ts'

const RELAY = fileURLToPath(new URL('./sai-mcp-tsnet.ts', import.meta.url))

/** The relay closed before it answered. The post may or may not have been written, but resending is safe with the same `client_id` */
class Dropped extends Error {}

/** Hands the post to the relay's socket and returns SAI's one-line response, or null if nobody is listening */
export function handOver(stateDir: string, post: HandoverPost, timeoutMs = 150_000): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const sock = connect(join(stateDir, 'relay.lock'))
    let connected = false
    let buf = ''
    sock.setEncoding('utf8')
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error('no reply from the relay')))
    sock.once('connect', () => {
      connected = true
      sock.write(JSON.stringify({ post }) + '\n')
    })
    sock.on('data', (chunk: string) => (buf += chunk))
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (!connected && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')) resolve(null)
      // Cut after connecting (EPIPE / ECONNRESET): `close` decides, depending on whether a reply arrived
      else if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') reject(err)
    })
    sock.once('close', () => (buf.includes('\n') ? resolve(buf) : reject(new Dropped('the relay closed without a reply (if this keeps happening, see the lines above; if there are none, the relay is an old one that does not accept posts, so restart the agent that runs it)'))))
  })
}

/** Reads SAI's response. Throws the reason if the post was refused */
export function readReply(line: string): 'posted' | 'already' {
  const r = JSON.parse(line) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } }
  const body = r.result?.content?.[0]?.text ?? ''
  if (r.error) throw new Dropped(`the relay could not send the post: ${(r.error.message ?? '').slice(0, 300)}`)
  if (!r.result || r.result.isError) {
    // SAI refuses a known client_id with different text (this is its message): an earlier post is already there
    if (r.result?.isError && body.includes('その client_id は別の投稿で使っています')) return 'already'
    throw new Error(`SAI refused the post: ${body.slice(0, 300)}`)
  }
  return (JSON.parse(body) as { posted?: unknown }).posted === true ? 'posted' : 'already'
}

/** Hands over the post, up to two more times if the relay closes midway (a one-off relay started for another post, or an agent restart) */
export async function send(opts: RelayOptions, post: HandoverPost, relay: string = RELAY, waitMs = 1000): Promise<'posted' | 'already'> {
  for (let left = 2; ; left--) {
    try {
      return await sendOnce(opts, post, relay)
    } catch (err) {
      if (!(err instanceof Dropped) || left === 0) throw err
      await sleep(waitMs)
    }
  }
}

/** If no relay is running, starts one on the same node (same state dir), hands over the post and closes it */
async function sendOnce(opts: RelayOptions, post: HandoverPost, relay: string): Promise<'posted' | 'already'> {
  const running = await handOver(opts.stateDir, post)
  if (running !== null) return readReply(running)
  const args = ['--hostname', opts.hostname, '--require-tag', opts.requireTag, '--state-dir', opts.stateDir, '--up-timeout', String(opts.upTimeoutMs / 1000), opts.target]
  // Only use a node that has already joined. Never rejoin with a key left in the caller's environment
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TS_')))
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', relay, ...args], { env, stdio: ['pipe', 'ignore', 'inherit'] })
  let gone = false
  const exited = new Promise<void>((resolve) => {
    child.once('error', () => resolve())
    child.once('exit', () => resolve())
  }).then(() => {
    gone = true
  })
  try {
    for (;;) {
      const reply = await handOver(opts.stateDir, post)
      if (reply !== null) return readReply(reply)
      if (gone) throw new Error('could not start the relay (see the lines above)')
      await sleep(200)
    }
  } finally {
    // Closing stdin makes the relay close its node and exit. Wait up to 15 seconds
    child.stdin.on('error', () => undefined)
    child.stdin.end()
    await Promise.race([exited, sleep(15_000, undefined, { ref: false })])
    if (!gone) child.kill()
  }
}

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2))
  if ('error' in opts) throw new Error(opts.error)
  const post = parseHandover(`{"post":${await text(process.stdin)}}`)
  if (!post) throw new Error('pass one JSON object {"title","text","client_id"} on stdin')
  process.stdout.write(`${await send(opts, post)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    (err: unknown) => {
      process.stderr.write(`[sai-room-post] ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    },
  )
}
