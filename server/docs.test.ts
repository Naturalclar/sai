// ドキュメントとコードのずれを見る。環境変数の表（README）が、コードが実際に読む変数と揃っているか。
// 表は README だけに置く（#675。前は CLAUDE.md にも同じ表があった）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NO_RULE_REASONS } from '../shared/approvals.ts'
import { EXPECTED_CLAUDE_HOOKS } from '../shared/hooks.ts'

const ROOT = resolve(import.meta.dirname, '..')

/**
 * コードが読むけれど利用者が設定するものではない変数。表に載せない（README の表の下に一言で書く）
 * - SAI_URL / SAI_ENTITY / SAI_TOKEN_FILE: runner.ts が --mcp-config の env で approve-mcp.ts に渡す内部用（SAI_TOKEN_FILE は #310）
 * - AGENT_FEED_SKIP: SAI が一言を作る `claude -p` に自分で付ける合図（record.py / statusline.py / OpenCode のプラグインが見る。#288）
 * - TMUX_PANE / CLAUDE_PID: エージェントが子（record.py）に渡してくる、居場所を知るための変数
 * - REPO_URL / PROD: Vite の import.meta.env（vite.config.ts の define と組み込み）
 * - PATH: フックのラッパー（`sai-record` など）を引くのにサーバの PATH を見る（#567）。SAI の設定ではない
 */
const INTERNAL = new Set(['SAI_URL', 'SAI_ENTITY', 'SAI_TOKEN_FILE', 'SAI_LOOP', 'SAI_APPROVE_RECONNECT_MS', 'AGENT_FEED_SKIP', 'TMUX_PANE', 'CLAUDE_PID', 'REPO_URL', 'PROD', 'PATH'])

/** 「## 環境変数」の中の 2 つの表の見出し（#288）。区別の無い 1 枚の表だと、全部設定しないと動かないように見える */
const SUBSECTIONS = ['### 設定することがあるもの', '### 切り分け・内部']

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) yield* walk(p)
    else yield p
  }
}

/**
 * コードが読む環境変数。テストは除く（テストは env を偽物で渡すだけ）。
 * **`.js` も見る**: OpenCode のプラグイン（`feed/opencode/sai.js`）は JavaScript で、見ていなかった頃は
 * そこが読む `SAI_HOME` を「コードは読まない」と書いたままになっていた（#288）
 */
function envReadByCode(): Set<string> {
  const out = new Set<string>()
  const pattern = /(?:process\.env\.|\benv\.|os\.environ\.get\("|os\.environ\[")([A-Z][A-Z0-9_]{2,})/g
  for (const dir of ['server', 'shared', 'web/src', 'feed']) {
    for (const file of walk(join(ROOT, dir))) {
      if (!/\.(ts|tsx|js|mjs|py)$/.test(file) || /\.test\.ts$|test_.*\.py$/.test(file)) continue
      const src = readFileSync(file, 'utf-8')
      for (const m of src.matchAll(pattern)) if (!INTERNAL.has(m[1]!)) out.add(m[1]!)
    }
  }
  return out
}

/** 表を置く文書（#675） */
const TABLE_FILE = 'README.md'

/** ドキュメントの「## 環境変数」の節（次の `## ` の手前まで。`###` の小見出しは中に含む） */
function envSection(file: string = TABLE_FILE): string {
  const text = readFileSync(join(ROOT, file), 'utf-8')
  const start = text.indexOf('\n## 環境変数')
  assert.ok(start >= 0, `${file} に「## 環境変数」の節が無い`)
  const rest = text.slice(start + 1)
  const end = rest.indexOf('\n## ', 1)
  return end >= 0 ? rest.slice(0, end) : rest
}

/** 表の行ごとの `VAR`（1 行に複数書いてあってもよい） */
function envRows(): string[][] {
  const rows: string[][] = []
  for (const line of envSection().split('\n')) {
    if (!line.startsWith('| `')) continue
    const cell = line.slice(1).split('|')[0] ?? ''
    rows.push([...cell.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)].map((m) => m[1]!))
  }
  return rows
}

const envInTable = (): Set<string> => new Set(envRows().flat())

test('環境変数: コードが読むものは README の表に載っている', () => {
  const code = envReadByCode()
  assert.ok(code.size >= 10, `コードから環境変数が拾えていない: ${[...code].join(', ')}`)
  const table = envInTable()
  assert.ok(table.size >= 10, `${TABLE_FILE} の表から変数が拾えていない: ${[...table].join(', ')}`)
  const missing = [...code].filter((v) => !table.has(v)).sort()
  assert.deepEqual(missing, [], `${TABLE_FILE} の環境変数の表に無い: ${missing.join(', ')}`)
})

test('環境変数: 表にあるものはコードが読む', () => {
  const code = envReadByCode()
  const stale = [...envInTable()].filter((v) => !code.has(v)).sort()
  assert.deepEqual(stale, [], `${TABLE_FILE} の表にあるがコードが読まない: ${stale.join(', ')}`)
})

test('環境変数: 表は「設定することがあるもの」と「切り分け・内部」に分け、同じ変数を 2 回載せない（#288）', () => {
  const section = envSection()
  for (const heading of SUBSECTIONS) assert.ok(section.includes(`\n${heading}\n`), `${TABLE_FILE} の環境変数の節に「${heading}」が無い`)
  const seen = new Map<string, number>()
  for (const name of envRows().flat()) seen.set(name, (seen.get(name) ?? 0) + 1)
  const twice = [...seen].filter(([, n]) => n > 1).map(([name]) => name)
  assert.deepEqual(twice, [], `${TABLE_FILE} の表に 2 回ある: ${twice.join(', ')}`)
})

test('環境変数: CLAUDE.md には表を置かない（表は README だけ。#675）', () => {
  const rows = envSection('CLAUDE.md').split('\n').filter((line) => line.startsWith('|'))
  assert.deepEqual(rows, [], 'CLAUDE.md の環境変数の節に表がある。README の表に足す')
})

/**
 * README「1. フックを向ける」の Claude Code の JSON の例（#567）。あるべきフックの一覧（`EXPECTED_CLAUDE_HOOKS`）と
 * 揃っていないと、画面と `/setup-sai` が README に無いフックを求めたり、README のフックを見落としたりする
 */
function readmeClaudeHooks(): { event: string; matcher: string }[] {
  const text = readFileSync(join(ROOT, 'README.md'), 'utf-8')
  const start = text.indexOf('### 1. フックを向ける')
  assert.ok(start >= 0, 'README に「### 1. フックを向ける」が無い')
  const block = text.slice(start).match(/```json\n([\s\S]*?)\n```/)
  assert.ok(block, 'README の「1. フックを向ける」に JSON の例が無い')
  const hooks = (JSON.parse(block[1]!) as { hooks: Record<string, { matcher?: string }[]> }).hooks
  return Object.entries(hooks).flatMap(([event, groups]) => groups.map((g) => ({ event, matcher: g.matcher ?? '' })))
}

test('フック: README の Claude Code の例と EXPECTED_CLAUDE_HOOKS が揃っている（#567）', () => {
  const key = (h: { event: string; matcher: string }) => `${h.event}|${h.matcher}`
  assert.deepEqual(readmeClaudeHooks().map(key).sort(), EXPECTED_CLAUDE_HOOKS.map(key).sort())
})

test('docs/data.md の approvals.jsonl の no_rule の一覧が、コードの種類（NO_RULE_REASONS）と揃っている（#724）', () => {
  const line = readFileSync(join(ROOT, 'docs/data.md'), 'utf-8').split('\n').find((l) => l.startsWith('| `approvals.jsonl`')) ?? ''
  const part = line.slice(line.indexOf('`no_rule`'))
  assert.ok(part, 'approvals.jsonl の行に no_rule の説明がある')
  for (const kind of NO_RULE_REASONS) assert.ok(part.includes(`\`${kind}\``), `docs/data.md に ${kind} が無い`)
  // 文書にだけ残った種類も止める（小文字と _ だけの語のうち、行のほかのキーでないもの）
  const known = new Set<string>([...NO_RULE_REASONS, 'no_rule', 'rule', 'cwd'])
  for (const m of part.matchAll(/`([a-z_]+)`/g)) assert.ok(known.has(m[1]!), `docs/data.md の ${m[1]} はコードに無い`)
})


test('/merge の再レビューの上限（#802）: スキル・docs/internals/tooling.md・AGENTS.md が同じ回数を書き、ひな形の「実行しない」が残っている', () => {
  const skill = readFileSync(join(ROOT, '.claude/skills/merge/SKILL.md'), 'utf8')
  const tooling = readFileSync(join(ROOT, 'docs/internals/tooling.md'), 'utf8')
  const agents = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8')
  assert.match(skill, /^### 再レビューは 2 回まで（#802）$/m)
  assert.match(skill, /最初のレビュー 1 回 \+ 再レビュー 2 回まで/)
  assert.match(tooling, /再レビューは 2 回まで/)
  // 載せ直しの数え方（#803 で人が決めた）: 衝突の無い載せ直しは読ませず数えない。衝突を直したときだけ 1 回
  assert.match(skill, /`main` が進んだだけの載せ直し（衝突なし）は読ませない・回数に数えない/)
  assert.match(skill, /衝突を直して載せ直したときだけ、直した所[^\n]*1 回に数える/)
  assert.doesNotMatch(skill, /載せ直しで増えた分を読ませるのも 1 回/)
  // 載せ直したあとは、その SHA を起点にする（古いままだと main の変更が直した差分に混ざる）
  assert.match(skill, /載せ直したあとの SHA を「前にレビューした SHA」として扱う/)
  // ただし起点を移すのは、載せ直す前の head が読ませた SHA だったときだけ（読ませていない直しを読んだことにしない）
  assert.match(skill, /載せ直す前の head がすでに別の目に読ませた SHA だったときだけ/)
  assert.match(skill, /読ませていない直しを抱えたまま載せ直したときは、起点を移さない/)
  assert.match(skill, /読ませていない直しがあれば、それは読ませる/)
  // 5 の「弾かれたら」も衝突なしの載せ直しは読ませない（「増えた分も読む」だけだと食い違う）
  assert.doesNotMatch(skill, /弾かれたら 1 に戻る（増えた分も読む）/)
  // scope=hold は「だけです」の文ごと置き換えて全体を読ませる（後ろの 1 文だけ外すと差分だけになる）
  assert.match(skill, /2 文を「PR 全体も読んでください。」に置き換えて/)
  assert.match(tooling, /衝突の無い載せ直しは読ませず数えず/)
  assert.match(agents, /at most 2 re-reviews/)
  // 上限に当たったら止まる側（止めて人に返す一覧に入っている）
  assert.match(skill, /^5\. 再レビューの上限/m)
  // 最後の報告に回数を書く
  assert.match(skill, /レビュー N 回・指摘 M 件・直し K 件/)
  // レビューを頼む文の書き出しは残す（候補のコマンドを本物のシェルで実行しない）
  const template = skill.slice(skill.indexOf('### レビューを頼む文のひな形'), skill.indexOf('### 再レビューは 2 回まで'))
  assert.match(template, /本物のシェル・tmux・エージェントの CLI で実行しない/)
  assert.match(template, /PR 全体は読み直さないでください/)
})

test('待ちで起こすときは要約を挟まない（#761、2026-10-15）: 画面の「いま起こす」の説明と docs/screen.md に「大きければ要約してから」を残さない', () => {
  const files = ['web/src/WaitBar.tsx', 'web/src/TodoWaitRow.tsx', 'docs/screen.md']
  for (const f of files) assert.doesNotMatch(readFileSync(join(ROOT, f), 'utf8'), /大きければ要約してから/, f)
  for (const f of ['web/src/WaitBar.tsx', 'web/src/TodoWaitRow.tsx']) assert.match(readFileSync(join(ROOT, f), 'utf8'), /要約は挟まない/, f)
})
