// 自分の未完了の Linear の issue の件数と、決まったリンクを、毎朝 duet としてルームに投稿する（launchd から 1 回だけ動く）。
//
// - **Linear の鍵は持たない**。件数は `claude -p` に claude.ai の Linear コネクタの一覧を 1 回呼ばせて取る。duet がログインしている
//   設定ディレクトリを使うので、新しいログインも要らない（設定そのものは読ませず、使えるのは一覧のツール 1 つだけ）
// - **数えるのはこのスクリプト**で、モデルの返事の文は読まない。`stream-json` に出るツールの入力が決めたものと同じで、結果の形も
//   合っているときだけ数える。モデルに渡るのは id と状態の種類だけ（題名も本文も取らない）。ルームの文は一切渡さない
// - 投稿は sai-mcp-tsnet.ts のソケットに渡す。duet のセッションが中継を動かしていればそのノードで、いなければ同じ state dir で中継を
//   1 回だけ起こして送る（端末も鍵も増やさない）
// - 読めない日は「読めませんでした」と書く。前の件数は残さないので、古い数は出ない
// - `client_id` を日付にして、同じ日に 2 回動いても 1 件しか書かない
//
// 使い方と設定（~/.sai-linear-count/config.json）は docs/tailnet.md の「毎朝、残りの件数を投稿する」。
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { HandoverPost } from '../sai-mcp-tsnet.ts'

export const LABEL = 'dev.sai.linear-count'
const DIR = join(homedir(), '.sai-linear-count')
const RELAY = fileURLToPath(new URL('../sai-mcp-tsnet.ts', import.meta.url))

const log = (message: string): void => {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`)
}
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// ---- 設定 ----

export interface Config {
  /** SAI の `/mcp` の URL（中継に渡すものと同じ） */
  target: string
  /** 投稿に添えるリンク */
  link: string
  /** duet の Claude Code の設定ディレクトリ（claude.ai のログインを借りる） */
  claude_config_dir: string
  /** 中継の state dir・ノードの名前・タグ（`claude mcp add` で中継に渡したものと同じ） */
  state_dir: string
  hostname: string
  tag: string
  model: string
}

const DEFAULTS = {
  claude_config_dir: join(homedir(), '.claude-duet'),
  state_dir: join(homedir(), '.sai-duet-tsnet'),
  hostname: 'agent-duet',
  tag: 'tag:agent-duet',
  model: 'haiku',
}

/** 設定を読む。知らない項目（打ち間違い）と、形の違う URL は断る。`~/` はホームに開く */
export function parseConfig(raw: string): Config {
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config.json は {…} の形にします')
  const c = { ...DEFAULTS, ...(parsed as Partial<Config>) }
  const known = new Set(['target', 'link', ...Object.keys(DEFAULTS)])
  for (const [key, value] of Object.entries(c)) {
    if (!known.has(key)) throw new Error(`config.json の ${key} は知らない項目です`)
    if (typeof value !== 'string' || !value) throw new Error(`config.json の ${key} は空でない文字列にします`)
  }
  for (const key of ['target', 'link'] as const) {
    if (!c[key]) throw new Error(`config.json に ${key} が要ります`)
    if (!URL.canParse(c[key]) || new URL(c[key]).protocol !== 'https:' || /\s/.test(c[key])) throw new Error(`config.json の ${key} は https の URL にします`)
  }
  const home = (p: string) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)
  return { ...(c as Config), claude_config_dir: home(c.claude_config_dir), state_dir: home(c.state_dir) }
}

// ---- 件数 ----

/** claude.ai のコネクタ「Linear」の一覧。Claude Code の中での名前 */
export const TOOL = 'mcp__claude_ai_Linear__ListIssues'
export const PAGE = 50
/** これより多ければ数え切らずに「読めない」にする（件数が増え続けて終わらないのを防ぐ） */
const MAX_PAGES = 20
const CLOSED = ['completed', 'canceled', 'duplicate']

/** 自分に割り当てられた、終わっていない issue（アーカイブは既定で入らない）。題名は取らない */
export const listInput = (skip: number) => ({
  view: { type: 'All' },
  filter: { assignee: { $is: 'current' }, statusType: { $not: CLOSED } },
  select: { statusType: true },
  orderBy: 'createdAt',
  limit: PAGE,
  skip,
})

/**
 * `claude -p` の引数。使えるのは一覧のツールだけ:
 * - `--setting-sources ''`: duet の設定（コネクタを切り、ルームのツールを許している）を読まない
 * - `allowedMcpServers` を Linear の URL だけにする: ほかのコネクタも、設定ディレクトリに登録してあるルームの中継も起きない
 * - `dontAsk`: 許していないツール（Linear に書くものを含む）は聞かずに断る
 */
export const claudeArgs = (model: string, skip: number): string[] => [
  '-p',
  `Load ${TOOL} with ToolSearch (query "select:${TOOL}"), then call it exactly once with exactly this JSON input. Do not change, add or omit any field. Then reply "done".\n${JSON.stringify(listInput(skip))}`,
  '--system-prompt', 'You make one tool call and nothing else.',
  '--model', model,
  '--output-format', 'stream-json', '--verbose',
  '--setting-sources', '',
  '--settings', JSON.stringify({ allowedMcpServers: [{ serverUrl: 'https://mcp.linear.app/*' }] }),
  '--tools', 'ToolSearch',
  '--allowedTools', TOOL,
  '--permission-mode', 'dontAsk',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--max-turns', '6',
]

interface Block { type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; is_error?: boolean; content?: unknown }

/** 一覧の結果 1 ページ。形が少しでも違えば null（数え間違えるより「読めない」にする） */
function pageOf(content: unknown, skip: number): { ids: string[]; more: boolean } | null {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: { text?: unknown }) => (typeof b?.text === 'string' ? b.text : '')).join('') : ''
  let r: { page?: { offset?: unknown; count?: unknown; hasMore?: unknown }; issues?: { id?: unknown; statusType?: unknown }[] }
  try {
    r = JSON.parse(text)
  } catch {
    return null
  }
  if (!r || !Array.isArray(r.issues) || r.page?.offset !== skip || r.page.count !== r.issues.length || typeof r.page.hasMore !== 'boolean') return null
  const ids: string[] = []
  for (const issue of r.issues) {
    if (typeof issue?.id !== 'string' || typeof issue.statusType !== 'string' || CLOSED.includes(issue.statusType)) return null
    ids.push(issue.id)
  }
  return { ids, more: r.page.hasMore }
}

/** `stream-json` の出力から、決めた入力で呼ばれた一覧の結果を取り出す。無ければ理由を投げる */
export function readPage(output: string, skip: number): { ids: string[]; more: boolean } {
  const calls = new Set<string>()
  let seen = ''
  for (const line of output.split('\n')) {
    let m: { type?: string; subtype?: string; tools?: unknown; result?: unknown; is_error?: unknown; message?: { content?: unknown } }
    try {
      m = JSON.parse(line)
    } catch {
      continue
    }
    if (m?.type === 'result' && m.is_error === true) seen ||= `Claude Code が失敗しました: ${String(m.result ?? '').slice(0, 200)}`
    if ((m?.type !== 'assistant' && m?.type !== 'user') || !Array.isArray(m.message?.content)) continue
    for (const b of m.message.content as Block[]) {
      if (b.type === 'tool_use' && b.name === TOOL && b.id) {
        if (isDeepStrictEqual(b.input, listInput(skip))) calls.add(b.id)
        else seen = '一覧が、決めた条件と違う形で呼ばれました'
      }
      if (b.type === 'tool_result' && b.tool_use_id && calls.has(b.tool_use_id)) {
        const page = b.is_error ? null : pageOf(b.content, skip)
        if (page) return page
        seen = '一覧の結果を読めませんでした（許可されていないか、形が変わっています）'
      }
    }
  }
  throw new Error(seen || `Linear の一覧が呼ばれませんでした（${TOOL} が無い・ログインが切れているなど）`)
}

/** 全ページを数える。ページの間に増減しても二重に数えないよう id で数える */
export async function countIssues(run: (skip: number) => Promise<string>): Promise<number> {
  const ids = new Set<string>()
  for (let page = 0; page < MAX_PAGES; page++) {
    const got = readPage(await run(page * PAGE), page * PAGE)
    for (const id of got.ids) ids.add(id)
    if (!got.more) return ids.size
  }
  throw new Error(`${MAX_PAGES * PAGE} 件を超えています`)
}

/** 子に渡す環境。鍵（ANTHROPIC_API_KEY・TS_AUTHKEY など）や、呼んだシェルの設定は渡さない */
export function childEnv(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...extra }
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG']) if (env[key] !== undefined) out[key] = env[key]
  return out
}

const CLAUDE_TIMEOUT_MS = 180_000

function runClaude(cfg: Config, dir: string, skip: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', claudeArgs(cfg.model, skip), {
      // リポジトリの外の空のフォルダ（CLAUDE.md や .mcp.json を拾わない）
      cwd: dir,
      // 繋がるのを待たずに始めると、一覧のツールが見つからないまま終わることがある
      env: childEnv(process.env, { CLAUDE_CONFIG_DIR: cfg.claude_config_dir, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: '30000' }),
      stdio: ['ignore', 'pipe', 'inherit'],
      // SIGTERM だと claude は 143 で終わり、打ち切ったのかが分からない。残って次の日の分まで止めることも無いようにする
      timeout: CLAUDE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => (out += chunk))
    child.once('error', (err) => reject(new Error(`claude を起動できません: ${err.message}`)))
    // 終了コードでは決めない（結果が取れていれば数えられる。取れていなければ readPage が理由を投げる）
    child.once('close', (_code, signal) => {
      if (signal) log(`claude が ${CLAUDE_TIMEOUT_MS / 1000} 秒で終わらないので止めました`)
      resolve(out)
    })
  })
}

// ---- 投稿 ----

/** その日の投稿。`count` が null なら読めなかった日。日付はこのマシンの時刻で決める（launchd の時刻と揃える） */
export function postOf(count: number | null, link: string, now: Date): HandoverPost {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
  const line = count === null ? '今日は残りタスクの件数を読めませんでした。' : `残りタスクは ${count} 件です。`
  return { title: `残りタスク ${day}`, text: `${line}\n\n${link}\n\n返信不要`, client_id: `linear-count:${day}` }
}

/** 中継のソケットに投稿を渡し、SAI の応答の 1 行を受け取る。誰も待っていなければ null */
export function handOver(stateDir: string, post: HandoverPost, timeoutMs = 150_000): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const sock = connect(join(stateDir, 'relay.lock'))
    let connected = false
    let buf = ''
    sock.setEncoding('utf8')
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error('中継から返事がありません')))
    sock.once('connect', () => {
      connected = true
      sock.write(JSON.stringify({ post }) + '\n')
    })
    sock.on('data', (chunk: string) => (buf += chunk))
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (!connected && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')) resolve(null)
      // 繋がったあとに切られたもの（EPIPE / ECONNRESET）は、返事が届いているかを見て close で決める
      else if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') reject(err)
    })
    sock.once('close', () => (buf.includes('\n') ? resolve(buf) : reject(new Error('中継が返事をせずに切りました（投稿を受けない古い中継なら、duet の remote-control を立て直してください）'))))
  })
}

/** SAI の応答を読む。書けた（`posted`）か、今日の分がもうある（`already`）か。断られたら理由を投げる */
export function readReply(line: string): 'posted' | 'already' {
  const r = JSON.parse(line) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } }
  const text = r.result?.content?.[0]?.text ?? ''
  if (r.error || !r.result || r.result.isError) {
    // 同じ日に先に書いたものと件数が違うと、SAI は「同じ鍵で違う本文」として断る。今日の分はもうある
    if (r.result?.isError && text.includes('その client_id は別の投稿で使っています')) return 'already'
    throw new Error(`SAI が受け付けませんでした: ${(r.error?.message ?? text).slice(0, 300)}`)
  }
  return (JSON.parse(text) as { posted?: unknown }).posted === true ? 'posted' : 'already'
}

/** 投稿を渡す。中継が動いていなければ、同じノード（同じ state dir）で 1 回だけ起こして、渡したら閉じる */
export async function send(cfg: Config, post: HandoverPost, relay: string = RELAY): Promise<'posted' | 'already'> {
  const running = await handOver(cfg.state_dir, post)
  if (running !== null) return readReply(running)
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', relay, '--hostname', cfg.hostname, '--require-tag', cfg.tag, '--state-dir', cfg.state_dir, cfg.target], {
    env: childEnv(process.env),
    stdio: ['pipe', 'ignore', 'inherit'],
  })
  let gone = false
  const exited = new Promise<void>((resolve) => {
    child.once('error', () => resolve())
    child.once('exit', () => resolve())
  }).then(() => {
    gone = true
  })
  try {
    for (;;) {
      const reply = await handOver(cfg.state_dir, post)
      if (reply !== null) return readReply(reply)
      if (gone) throw new Error('中継を起こせませんでした（理由は上の行）')
      await sleep(200)
    }
  } finally {
    // stdin を閉じると、中継はノードを閉じて終わる。残っても次の起動の邪魔になるだけなので、待つのは 15 秒まで
    child.stdin.on('error', () => undefined)
    child.stdin.end()
    await Promise.race([exited, sleep(15_000, undefined, { ref: false })])
    if (!gone) child.kill()
  }
}

/** 失敗したら、決めた間隔をあけてやり直す（スリープから起きた直後は、しばらくネットワークが無い） */
export async function retry<T>(what: string, waitsMs: readonly number[], run: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run()
    } catch (err) {
      const wait = waitsMs[i]
      log(`${what}: ${messageOf(err)}${wait === undefined ? '' : `（${wait / 1000} 秒後にやり直します）`}`)
      if (wait === undefined) throw err
      await sleep(wait)
    }
  }
}

// ---- launchd ----

/** plist に書く node。PATH にある入口（Homebrew の `bin/node` など）が今の node と同じものなら、版が上がっても残るそちらにする */
export function stableNode(execPath: string, path: string): string {
  const real = realpathSync(execPath)
  for (const dir of path.split(delimiter)) {
    // fnm の入口はシェルごとの一時のもの
    if (!dir.startsWith('/') || dir.includes('fnm_multishells')) continue
    const candidate = join(dir, 'node')
    if (existsSync(candidate) && realpathSync(candidate) === real) return candidate
  }
  return execPath
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** launchd の登録（毎日 9:00。このマシンの時刻）。PATH は打ったシェルのもの（`claude` を探すため） */
export function plist(node: string, script: string, dir: string, path: string): string {
  const str = (s: string) => `<string>${xml(s)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${str(node)}
    ${str('--disable-warning=ExperimentalWarning')}
    ${str(script)}
    ${str('post')}
  </array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
  <key>WorkingDirectory</key>${str(dir)}
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key>${str(path)}</dict>
  <key>StandardOutPath</key>${str(join(dir, 'log'))}
  <key>StandardErrorPath</key>${str(join(dir, 'log'))}
  <key>Umask</key><integer>63</integer>
</dict>
</plist>
`
}

const USAGE = '使い方: node feed/mcp/duet/linear-count.ts dry-run | post | plist'

async function main(command: string | undefined): Promise<number> {
  if (command !== 'dry-run' && command !== 'post' && command !== 'plist') {
    log(USAGE)
    return 2
  }
  const cfg = parseConfig(readFileSync(join(DIR, 'config.json'), 'utf-8'))
  if (command === 'plist') {
    process.stdout.write(plist(stableNode(process.execPath, process.env.PATH ?? ''), fileURLToPath(import.meta.url), DIR, process.env.PATH ?? ''))
    return 0
  }
  const count = await retry('件数を読めません', command === 'post' ? [30_000, 120_000] : [], () => countIssues((skip) => runClaude(cfg, DIR, skip))).catch(() => null)
  const post = postOf(count, cfg.link, new Date())
  if (command === 'dry-run') {
    process.stdout.write(`（投稿していません）\n題名: ${post.title}\n\n${post.text}\n`)
    return count === null ? 1 : 0
  }
  const result = await retry('投稿できません', [60_000, 300_000, 600_000], () => send(cfg, post))
  log(result === 'posted' ? `投稿しました（${count === null ? '件数は読めず' : `${count} 件`}）` : '今日の分は投稿済みです（何も書いていません）')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).then(
    (code) => process.exit(code),
    (err: unknown) => {
      log(messageOf(err))
      process.exit(1)
    },
  )
}
