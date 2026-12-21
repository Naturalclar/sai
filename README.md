# SAI — 複数 AI エージェントを跨いだチャット風インターフェース

Claude Code と Codex CLI のターン完了をフックで1本の流れに集めて、**左にセッション一覧、右にチャット**の1画面で眺める。「さっきのあれ、どのセッションでやったんだっけ」を、端末のスクロールバックではなく画面で引けるようにするためのもの。

## 最初のセッションを表示する

Node.js 22.18 以上、pnpm 12 系、Python 3.9 以上を用意し、clone した SAI のディレクトリで始める。

1. **使うエージェントの記録を設定する。** Claude Code なら `/setup-sai` を実行する。既存の設定との差分を確認してからフックを追加し、画面をビルドできる。手動なら「[フックを向ける](#1-フックを向ける)」で使うエージェントの項目を設定し、`pnpm install && pnpm build` を実行する。
2. **画面を開く。** サーバーが止まっていれば `pnpm start` を実行する。既定の設定ならブラウザーで [SAI の画面](http://127.0.0.1:8787/) を開く。ホストやポートを変更した場合は、その値に合わせる（例：ポート 9000 なら `http://127.0.0.1:9000/`、ホストが `::1` なら `http://[::1]:8787/`）。
3. **記録を確かめる。** 設定したエージェントに短い質問を送り、返答を待つ。左の一覧にそのセッションが現れ、選ぶと右に今のやりとりが出れば完了。表示されないときは「[確かめる](#3-確かめる)」で記録ファイルを確認する。

## 使い方

以下は手動設定と動作確認の詳細。`/setup-sai` は「記録が来ない」「使用率が出ない」ときの点検だけにも使える。

### 1. フックを向ける

**Claude Code** — `~/.claude/settings.json`（全リポジトリ）か `.claude/settings.json`（そのリポジトリだけ）に。`record.py` の場所は `env` の `SAI_HOME` に1回だけ書き、各フックはそれを参照する:

```json
{
  "env": { "SAI_HOME": "/path/to/sai" },
  "hooks": {
    "Stop": [
      { "hooks": [ { "type": "command", "command": "python3 \"$SAI_HOME/feed/record.py\" || true" } ] }
    ],
    "PermissionRequest": [
      { "hooks": [ { "type": "command", "command": "python3 \"$SAI_HOME/feed/record.py\" || true" } ] }
    ],
    "PreToolUse": [
      { "matcher": "AskUserQuestion|ExitPlanMode", "hooks": [ { "type": "command", "command": "python3 \"$SAI_HOME/feed/record.py\" || true" } ] }
    ],
    "Notification": [
      { "matcher": "idle_prompt|agent_needs_input|elicitation_dialog|elicitation_url_dialog|permission_prompt", "hooks": [ { "type": "command", "command": "python3 \"$SAI_HOME/feed/record.py\" || true" } ] }
    ],
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "command": "python3 \"$SAI_HOME/feed/record.py\" || true" } ] }
    ],
    "SessionEnd": [
      { "hooks": [ { "type": "command", "command": "python3 \"$SAI_HOME/feed/record.py\" || true" } ] }
    ]
  }
}
```

- `env` の値はセッションとそのサブプロセスに渡るので、フックのコマンドからも `$SAI_HOME` で見える。フックのコマンドはシェル（`sh -c`）で動くので変数はそのまま展開される。シェルの rc で `export SAI_HOME=...` しておいても同じ
- `|| true` は保険。`SAI_HOME` が未設定・間違いだと `python3` がファイルを見つけられず exit 2 になり、`Stop` フックの exit 2 は「Claude を止めない」の意味なので、付けないとターンが終われなくなる。`record.py` 自身は常に exit 0 なので、これで潰れるのはパスの間違いだけ

`Stop` だけでもターンは記録される。`UserPromptSubmit` は入力した瞬間に自分の入力をチャットに出すためのもの、`SessionEnd` は会話の切れ目を出すためのもの。残りは**人を待って止まったとき**に「何を待っているか」を出すためのもの:

| フック | いつ鳴るか | 行にするもの |
| --- | --- | --- |
| `PermissionRequest` | ツール実行の許可ダイアログが出た瞬間 | `許可待ち: Bash: rm -rf node_modules` のように、ツール名と入力の要約 |
| `PreToolUse`（`AskUserQuestion` / `ExitPlanMode` だけ） | 質問・プランの承認を求めた | `質問: どのフレームワーク?` / `プランの承認待ち: <先頭3行>`。他のツールで鳴っても何も書かない |
| `Notification` | 入力待ちなどが 6〜60 秒続いた | `入力待ち` など型ごとの日本語。`permission_prompt` は直前が許可待ちの行なら重ねない。`auth_success` や `agent_completed` のような待ちでない型は書かない。**`入力待ち` は「詰まっている」ではなく「終わって次を待っている」として扱う**（#438。要対応では下段に出て、バッジにも通知にも数えない） |
| `SessionEnd` | セッションが終わった | `セッション終了: 会話をリセット（/clear）` のように、なぜ終わったか。チャットには日付と同じ**区切り線**で出る。**`/clear` はここより前をエージェントが覚えていない**という印（会話は新しいセッション ID で続く）。`claude -p` が 1 回終わっただけのときとペインごと消したときは、どちらも区別の付かない `reason` で来るので書かない |
| `UserPromptSubmit` | 人が入力した | `user_text` に打った文をそのまま載せた行（本文 `text` は無い）。ターン完了を待たずに自分側のバブルが出る。直前が待ちの行なら、その解消の合図にもなる。入力が取れなかったときは待ちの直後だけ合図として書く。バックグラウンドのタスク完了で Claude Code が差し込む `<task-notification>` でも鳴るが、人の入力ではないので載せない（同じく待ちの直後だけ合図） |

`record.py` は待ちのフックで **stdout に何も出さない**（`decision` を出すと許可の判断そのものに触ってしまう）。許可するかどうかはいつも通り端末で答える。

Codex の `notify` はターン完了時にしか来ない。Codex が tmux で開いていれば、SAI サーバが画面のポーリング時にそのペインを確認し、質問・許可ダイアログ中なら一覧とチャットに「Codex の画面で回答待ち」を一時表示する。通常起動の Codex TUI から質問内容や選択肢を構造化して受け取る口はないため、回答は tmux の画面で行う。ダイアログが閉じれば表示も消え、JSONL の履歴には残らない。

SAI から閉じた Codex セッションへ返信するときは、SAIサーバー配下で長寿命の `codex app-server --stdio` を保持し、`thread/resume` → `turn/start` を行う。コマンド・ファイル変更・追加権限の承認と `request_user_input` は同じJSON-RPC接続で受け、提示された選択肢だけをSAIに表示して回答を返す。通常起動のTUIは所有しないので、上記のtmux表示または `codex queue` のまま。Codex CLI 0.153.2以降を想定し、問題があれば `SAI_CODEX_APP_SERVER=0` で従来の `codex exec resume` に戻せる（この場合、SAIからCodexの質問・許可には答えられない）。

**フックは足し算で鳴る。** リポジトリ側の `.claude/settings.json` にも `Stop` フックがあると、ユーザー設定の分と両方が動いて同じターンの完了が二重に記録される（試作を置いていたリポジトリで実際に起きた）。SAI を更新したら `record.py` の向け先も同じ checkout を指しているか確かめる。**記録側が古いと画面が知らせる**: 行には `v`（`record.py` の `RECORD_VERSION`）が載り、窓の中の一番新しい行の `v` が最新より小さいとヘッダの下に「記録側の `record.py` が古い」と出る。`v` の無い行は試作か古い `record.py` のもの。**フックが 1 つ足りないことも画面が知らせる**（#567）: サーバが `~/.claude/settings.json` を読み（読むだけ）、上の例のフックのうち `record.py` に届いていないものがあれば「フックが繋がっていません: `SessionEnd`」のように出す。`SessionEnd` は `/clear`・`/exit` でしか書かれないので、行からは欠けていることに気づけないため。コマンドがラッパー（`sai-record` など）なら、サーバの `PATH` で引いた中身が `record.py` を呼ぶかで見る。届くフックが 1 つも見えないとき・このマシンの Claude の行が無いときは何も出さない。`/setup-sai` の点検でも同じものを `node server/hooksCheck.ts` で出す。

**Codex CLI** — `~/.codex/config.toml` に:

```toml
notify = ["python3", "/absolute/path/to/sai/feed/record.py"]
```

こちらは絶対パスで。`notify` は引数の配列をそのまま実行する（シェルを通らない）ので、`$SAI_HOME` のような変数は展開されない。`notify` の JSON が「最後の引数」で来るか stdin で来るかは資料によって食い違うので、`record.py` は両方受ける。

**`notify` は 1 つしか持てない。** Codex Computer Use のクライアントなど、すでに別の受け手を `notify` に入れているなら、上をそのまま書くとそちらが動かなくなる（逆に、そちらを残したままだと SAI に Codex の行が 1 行も来ない）。その場合は受け手を順に呼ぶ小さなラッパーを 1 つ置いて、`notify` はそれだけを指す。Codex が最後の引数に付けるイベントの JSON を `"$@"` でそのまま渡す。どれかが失敗しても他を止めず、常に exit 0:

```sh
#!/usr/bin/env bash
# sai-codex-notify - Codex の notify を複数の受け手に配る
set -uo pipefail
cu="$HOME/.codex/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient"
[ -x "$cu" ] && "$cu" turn-ended "$@" >/dev/null 2>&1 || true
script="${SAI_HOME:-$HOME/src/sai}/feed/record.py"
[ -f "$script" ] && python3 "$script" "$@" >/dev/null 2>&1 || true
exit 0
```

```toml
notify = ["/Users/<me>/.scripts/sai-codex-notify"]
```

ラッパーはシェルスクリプトなので、その中では `$SAI_HOME` が使える。向け直したら Codex で 1 ターン回し、`~/.agent-feed/` の行に `"agent": "codex"` が増えて `session_source` が `rollout` になることを見る（`synth` なら [docs/design-notes.md](docs/design-notes.md) の「Codex の notify ペイロードにセッションIDが無い」を疑う）。

**OpenCode** — フックの仕組みが無く、**プラグイン**でイベントを受ける。このリポジトリの `feed/opencode/sai.js` を OpenCode のプラグイン置き場に置く（全プロジェクトなら `~/.config/opencode/plugin/`、そのプロジェクトだけなら `.opencode/plugin/`）:

```
mkdir -p ~/.config/opencode/plugin
ln -s "$SAI_HOME/feed/opencode/sai.js" ~/.config/opencode/plugin/sai.js
```

`record.py` の在り処はプラグインが `SAI_HOME` から引く。無ければ**置いたファイルの隣**（`feed/opencode/` → `feed/`）から辿るので、symlink ならそのままでも動く（中身をコピーしたなら `SAI_HOME` が要る）。

プラグインは `session.idle`（ターン完了）で最後のアシスタントの発話と直前の入力を、`permission.asked` / `permission.replied` で待ちと再開を `record.py --agent opencode` に渡す。**OpenCode ぶんの payload はプラグインが組み立てるので、形では当てられず送り側が名乗る**（`--agent`）。Claude と Codex の設定は今までどおり形で判定するので触らなくてよい。

向け直したら OpenCode で 1 ターン回し、`~/.agent-feed/` に `"agent": "opencode"` の行が増えることを見る。`session_source` は `payload`（セッションIDがイベントに載っている）。

`permission.asked` は待ちの行として出る。**SAI が起こした `opencode serve` が持っている許可は、SAI の画面から答えられる**（#421。許可 / 拒否。「常に許可」は出さない）。端末の TUI や人が立てた別のサーバの許可は、端末側で答える。

**SAI からの返信は、長寿命の `opencode serve` に HTTP で送る**（#382）。SAI が `127.0.0.1` に 1 つだけ起こし、毎回の起動用の鍵（`OPENCODE_SERVER_PASSWORD`）を付ける。セッションは ID だけで引けて**そのセッションの作業ディレクトリで走る**ので、worktree ごとにサーバは要らない。返信ぶんも今までどおりプラグインが記録する。`SAI_OPENCODE_SERVER=0` で従来の `opencode run -s` に戻せる。**従来の `opencode run -s` は、許可が要るツールを自動で拒否していた**（非対話なので聞けない）。ツールが失敗した時点でターンが終わり、アシスタントは本文を書かないので、チャットには `（本文なし）read の許可が拒否されて終わりました（…）` のように**何が起きたか**を出す（#273）。サーバ経由ではこれに当たらない（手元では read も bash も聞かれずに通った）。`permission` を `ask` にしている設定では答え待ちで止まるが、その許可は SAI の画面から答えられる（#421）。`opencode run` の `--auto`（許可を自動で通す。本人も dangerous と書いている）は **SAI からは付けない**。付けるなら運用者が `SAI_OPENCODE_ARGS` で明示的に渡す（そのセッションへの返信では「同一オリジンの検査」が唯一の砦になる。Claude の素通しと同じ）。プロバイダを差し替えれば手元のモデルでも動く → [docs/local-llm.md](docs/local-llm.md)。

**Grok Build**（xAI の `grok`。#325）— **`~/.claude/settings.json` のフックも読む**（Claude Code との互換）ので、上の Claude Code の設定があれば何も足さなくてよい。`record.py` は payload の形（camelCase の `hookEventName`）で Grok と見分ける。Claude Code を使っていないか、Grok 側で Claude の設定を読まないようにしているときだけ、`~/.grok/hooks/sai.json` に置く（**両方にあると 1 ターンが 2 行になる**。`SAI_HOME` は Grok を起動するシェルの環境に置く）:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "python3 ${SAI_HOME}/feed/record.py --agent grok" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "python3 ${SAI_HOME}/feed/record.py --agent grok" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "python3 ${SAI_HOME}/feed/record.py --agent grok" }] }]
  }
}
```

いまは**記録と画面の表示だけ**で、SAI から Grok のセッションへの返信はまだできない。本文は `Stop` の `lastAssistantMessage`、入力とモデルは `~/.grok/sessions/<cwd>/<session>/chat_history.jsonl`（`GROK_HOME` で場所が変わる）から取る。

### 2. 画面をビルドしてサーバを立てる

```
pnpm install && pnpm build
pnpm start                                   # http://127.0.0.1:8787/
pnpm start --host ::1 --port 9000            # http://[::1]:9000/
pnpm start --port 9000 --feed-dir ~/.agent-feed   # pnpm は「--」もそのまま渡すが、先頭の「--」は落とすので付けてもよい
```

pnpm は 12 系（設定は `pnpm-workspace.yaml`）、Node は 22.18 以上が要る。

`--host` には `127.0.0.1`（既定）、`localhost`、`::1` だけを指定できる。起動時に表示される URL をブラウザで開く。

サーバは `web/dist/` を配る。未ビルドなら `/` にその旨が出る。`file://` で開くと fetch が CORS で止まるので、必ずこのサーバ経由で開く。

画面を触るときはサーバを立てたまま `pnpm dev`。Vite が `/api` をサーバに流す（流す先は `SAI_PORT`。既定は `127.0.0.1:8787`）。**`pnpm start --port 9000` のような起動引数は Vite からは見えない**ので、ポートを変えるなら `SAI_PORT` も同じ値にする（`SAI_PORT` がおかしい値なら既定に落ちて、Vite の起動時に警告が出る）。

`main` を取り込んだときは、サーバを止めずに別のターミナルで `git pull && pnpm build` するだけでいい。 Claude Code からなら `/sync-main`（`.claude/skills/sync-main/SKILL.md`）が、main worktree の fetch → ff-only merge → `pnpm install` → `pnpm build` → サーバが追従したかの確認までをやる（別の worktree から呼んでも main worktree だけを触る）。サーバが古いコードのままなら、動いているペインで一言つき（既定はローカルの `qwen3:8b`）に立て直すところまでやる。止まっているサーバは起動しない。`pnpm build` を忘れて `web/dist/` が `web/src` / `shared` より古いままだと、画面のヘッダの下に「画面のビルドが古い」と出る（サーバが mtime を比べて `build_stale` で伝える。`pnpm dev` では出ない）。サーバは `web/dist/` を毎回ディスクから読み、`/api/*` の応答に `X-SAI-Build`（`dist/index.html` の更新時刻）を付けるので、開いているブラウザは 3 秒以内に自分でリロードする。`server/` や `shared/` が変わったときの再起動まで任せたければ `pnpm start:watch`（`node --watch`）で立てる。

別のリポジトリのセッションとの橋渡しをさせたいときは、このリポジトリで開いた Claude Code で **`/manager`**（`.claude/skills/manager/SKILL.md`。#323）。SAI に並んでいる全セッションの記録を読み、どのセッションに何を送るとよいかを、そのまま貼れる本文つきで提案する（自分からは送らない。送るのはフィードの `@` から）。読むのはリポジトリの `.mcp.json` が足す `sai-read`（手元の SAI の `/mcp`。読むだけ）なので、SAI のサーバが立っている必要がある。端末で開いたセッションでは最初に `.mcp.json` の承認を聞かれる。SAI から返信して回すターンでは承認なしで付く。

```
pnpm lint        # oxlint（web/src, server, shared）
pnpm typecheck   # tsc（web と server の両方）
pnpm test        # node:test（server/、shared/、web/src/）
pnpm test:feed   # python3 -m unittest（feed/）
pnpm feed rows <セッション>   # ~/.agent-feed を調べる（読むだけ。messages / usage も。docs/internals/tooling.md）
pnpm decisions   # 人の判断待ち（「決めること」）を issue と PR から拾って並べる（gh で読むだけ。docs/internals/tooling.md）
pnpm digest:eval # 一言のプロンプトの案を、決まった事例で比べる（手元の口を叩く。docs/internals/digest.md）
pnpm build       # typecheck してから vite build
pnpm start:watch # server/ shared/ が変わったら自動で再起動（node --watch）
```

iPad やスマホから見たいときは、tailnet の中にだけ出せる（[docs/tailnet.md](docs/tailnet.md)）。

### 3. 確かめる

Claude Code に `「青いりんご42」とだけ返して` と送り、返答を待つ。試し直すときは数字を変えると、前の記録と区別できる。

1. **記録ファイルを開く。** フックが受け取る `AGENT_FEED_DIR`（既定は `~/.agent-feed`）で、ターンが完了した日（日本時間）のファイルを見る。出力先を変えた場合は、サーバの `AGENT_FEED_DIR` か起動時の `--feed-dir` にも同じディレクトリを指定する。
   - `AGENT_FEED_HOST` が未設定または空なら `YYYY-MM-DD.jsonl`（既定では `~/.agent-feed/YYYY-MM-DD.jsonl`）
   - `AGENT_FEED_HOST=mini` なら `YYYY-MM-DD.mini.jsonl`（`YYYY-MM-DD.<host>.jsonl`）。ホスト名は最初の `.` より前の最大 64 文字を使い、ファイル名では半角英数字・`_`・`-` 以外を `-` に置き換える。
2. **完了の行を探す。** `青いりんご42` で検索し、`agent` が `claude`、`event` が `Stop`、`session_source` が `payload` の行で、`user_text` が今回の入力、`text` が実際の返答と一致することを確かめる。`UserPromptSubmit` も設定していると入力時に別の行が書かれるので、行数では判定しない。
3. **画面で照らし合わせる。** SAI の左の一覧でそのセッションを選び、右の会話に同じ入力と返答が並んでいれば完了。

Codex で試す場合は、同じ手順で `agent` が `codex`、`event` が `agent-turn-complete` の行を見る。`session_source` は通常 `rollout`（セッション ID が直接届けば `payload`）。`synth` になる場合は [docs/design-notes.md](docs/design-notes.md) を参照。

不正な入力も試すには `echo 'not json at all' | python3 feed/record.py; echo $?` を実行する。`0` が返り、記録は残らない。

テスト:

```
pnpm test && pnpm test:feed && pnpm lint && pnpm typecheck
```

同じ一式（＋ `pnpm build`）を GitHub Actions でも回す（`.github/workflows/ci.yml`）。`main` への push と PR が対象で、Node は 22 系の最新、Python は 3.9 と最新の両方。

### 4. Claude の使用率を出す（任意）

ヘッダの使用量に **Claude の 5 時間・週の使用率**を出すための設定（[#250](https://github.com/Naturalclar/sai/issues/250)）。要らなければ飛ばしてよい（設定しなければ、上限に当たったときだけ「上限中」と出る）。

**割合はステータスライン経由でしか手元に来ない。** `claude` CLI に `usage` のサブコマンドは無く、TUI の `/usage` が叩いている API は OAuth のトークンが要るので SAI は使わない。一方、`statusLine` に指定したコマンドには**描画のたびに** `rate_limits`（5 時間・週の `used_percentage` と復帰時刻）を含む JSON が stdin で渡る。それを受け取って置いておくのが `feed/statusline.py`。

`~/.claude/settings.json` に:

```json
{
  "statusLine": { "type": "command", "command": "python3 \"$SAI_HOME/feed/statusline.py\"" }
}
```

**stdout に出したものがそのままステータスラインになる。** `statusline.py` は `Opus 5 · 5時間 43% · 週 71%` のような1行を出す。

**`statusLine` は 1 つしか持てない。** すでに自分のステータスラインを使っているなら、両方に同じ JSON を配る小さなラッパーを置いて、`statusLine` はそれだけを指す（Codex の `notify` と同じやり方）。SAI 側の出力は捨て、今までの表示をそのまま使う:

```sh
#!/usr/bin/env bash
# sai-statusline - ステータスラインの JSON を SAI にも配る
set -uo pipefail
input=$(cat)
printf '%s' "$input" | python3 "${SAI_HOME:-$HOME/src/sai}/feed/statusline.py" >/dev/null 2>&1 || true
printf '%s' "$input" | 今までのコマンド      # ここの出力がステータスラインになる
exit 0
```

設定したら Claude で1ターン回し、`~/.agent-feed/usage-claude.json` ができて `rate_limits` が入っていることを見る。SAI から Claude に返信していれば、ステータスラインを設定していなくても割合は出る（返信の出力から拾う。#694）。ステータスラインは、端末で使ったぶんもすぐ反映したいときに要る。**`rate_limits` は subscription のときだけ、かつ最初の API 応答の後に載る**（API キー利用では出ない）。

- 割合は **Claude が動いている間しか更新されない**。枠の復帰時刻を過ぎたものは画面に出さない
- `AGENT_FEED_HOST` を設定していればファイルもマシンごとに分かれる（`usage-claude.<host>.json`）。SAI は全部読んで一番新しいものを使う

### 5. 別のマシンの分も見る（任意）

1 台で使うなら要らない。**複数のマシンで回している分を 1 つの画面で眺めたい**ときだけ設定する（[#24](https://github.com/Naturalclar/sai/issues/24)）。SAI 自身は他のマシンに通信しない（「SAI は外に出さない」は変わらない）。集めるのは**外の道具（rsync / 同期フォルダ）の仕事**で、SAI は置き場にあるファイルを読むだけ。

**まず各マシンで `AGENT_FEED_HOST` を設定する。** フックやプラグインの向け先は今までどおり（そのマシンの checkout の `record.py`）で、環境変数を 1 つ足すだけ。**シェルの設定に置くのが確実**で、そこから起動する Claude / Codex / OpenCode のどれもが `record.py` に渡す:

```sh
# ~/.zshrc など
export AGENT_FEED_HOST=mini
```

Claude だけなら `settings.json` の `env` でもよい（`notify` はシェルを通らないので **Codex には効かない**。OpenCode のプラグインは OpenCode のプロセスの環境を継ぐ）:

```json
{
  "env": { "SAI_HOME": "/path/to/sai", "AGENT_FEED_HOST": "mini" }
}
```

これで行に `host` が載り、書き込み先が `~/.agent-feed/YYYY-MM-DD.mini.jsonl` に分かれる（設定しないと今までどおり `YYYY-MM-DD.jsonl`）。**マシンごとに違う短い名前**にする。

**画面を開くマシンでは、サーバも同じ `AGENT_FEED_HOST` を見る。** 自分の名前を記録側と同じ変数・同じ規則で決めるので、シェルの設定に置いていれば、そのシェルから `pnpm start` するだけで揃う（何も設定しなければ両方 `hostname` を見る）。`settings.json` の `env` にだけ書いた場合はサーバに届かないので、起動するときに渡す:

```sh
AGENT_FEED_HOST=mac pnpm start   # シェルの設定に置いていれば不要
```

ずれると SAI は自分のセッションを「別のマシン」と見なし、**自分の返信の口まで消える**。前はサーバ側だけ `SAI_HOST` という別の変数で、片方だけ設定するとずれていた（#288 でやめた。`SAI_HOST` はもう読まない）。

#### 集め方 1: rsync（勧める方）

見る側のマシンで、記録側から `.jsonl` を**片方向に**引いてくる。片方向なので書き込みがぶつからない。

```sh
rsync -a --include='????-??-??.*.jsonl' --exclude='*' mini:~/.agent-feed/ ~/.agent-feed/
```

**`--include` をこの形にするのは大事**（`'*.jsonl'` にしない）。`????-??-??.*.jsonl` は「日付 + host」のファイルだけに当たるので:

- 相手の `digest.jsonl`（一言のキャッシュ）で**自分のを上書きしない**
- 相手が `AGENT_FEED_HOST` を設定し忘れて `YYYY-MM-DD.jsonl` に書いていても、**自分の同名のファイルを潰さない**（代わりに何も来ないので、行が増えなければまずここを疑う）
- `session-meta.json`・`session-icons/`・`attachments/`・`read-marks.json` も持ってこない（表示名やアイコン・未読の印は見る側のものが正）

`--delete` は付けない（相手で消えても手元には残る）。rsync は既定でテンポラリに書いてから rename するので、転送中の半端なファイルが SAI に見えることはない。

1 分ごとに回すなら cron:

```
* * * * * /usr/bin/rsync -a --include='????-??-??.*.jsonl' --exclude='*' mini:~/.agent-feed/ ~/.agent-feed/ >/dev/null 2>&1
```

**tailnet 越しなら Tailscale SSH**（相手で `tailscale up --ssh`、ACL で許可）にしておくと鍵を配らなくてよい。相手側に `rsync` が要る。

#### 集め方 2: 同期フォルダ（iCloud Drive / Syncthing）

両方のマシンの `AGENT_FEED_DIR` を同じ同期フォルダに向ける。日付ファイルがマシンごとに分かれているので、追記がぶつかって競合コピーができることはない。

ただし **`session-meta.json` / `session-icons/` / `digest.jsonl` / `read-marks.json` も同じフォルダに入る**（表示名・アイコン・一言・未読の印はマシンごとではない）。これらは同時に書くと競合するので、**画面を開くのが 1 台のときだけ**にする。同期の途中で末尾が切れた行は SAI が落とすので、次のポーリングで揃う。

#### そのあと

- 一覧・フィード・チャット見出しに `@mini` の印が付き、**別のマシンのセッションには返信の口が出ない**（CLI もその履歴もあちら側にあるので、ここで再開しても続きにならない）。サイドバーに「マシン」の絞り込みが増える
- 自分のセッションにまで `@` の印が付いて返信できないなら、サーバが記録側と違う `AGENT_FEED_HOST` で動いている（上。`settings.json` の `env` にだけ書いてサーバには渡っていない、など）
- **`record.py` は両方のマシンで更新する。** 行の形の版（`v`）はマシンごとに違いうるので、古い方の行が一番新しいと画面に「record.py が古い」が出る

## リポジトリの構成

| ディレクトリ | 役割 |
| --- | --- |
| [feed/](feed/) | agent-feed。エージェントの入力や返答を JSONL に記録する。 |
| [server/](server/) | 記録を集計し、ローカルの HTTP サーバーで API と画面を配信する。 |
| [shared/](shared/) | サーバーと画面で共有する型やセッションの識別規則を定義する。 |
| [web/](web/) | SAI のセッション一覧とチャット画面を表示する。 |

フックの記録処理は Python の標準ライブラリだけで動く。エージェントから最小限の PATH で呼ばれても `node` に依存せず記録できる。

名前は『ヒカルの碁』の藤原佐為から。自分とは別の打ち手の声が自分の側にいる存在で、打たれた碁を全部見ている。

## もっと詳しく

使い方の先（何がどう記録され、画面がどう出し、API が何を返すか）は `docs/` にある。

| | |
| --- | --- |
| [docs/screen.md](docs/screen.md) | 画面の見え方、チャット、返信（tmux への打ち込み / 別プロセス）、許可・質問、差分、使用量、一言コメント |
| [docs/api.md](docs/api.md) | エンドポイントの一覧と、集計・返信の実行の中身 |
| [docs/data.md](docs/data.md) | JSONL の1行の形、表示名とアイコン、アーカイブ |
| [docs/design-notes.md](docs/design-notes.md) | 先に確かめた前提（セッション終了は掴めない、Codex のセッションID、待ちの行、思考の量、リモートの行は見るだけ、クラウドセッションは対象外） |
| [docs/local-llm.md](docs/local-llm.md) | ローカル LLM（Ollama / LM Studio）で使う。CLI の向き先の変え方と、返信の経路ごとの違い |
| [docs/tailnet.md](docs/tailnet.md) | tailnet（Tailscale Serve）に出すときの手順と認証 |

## 守ること

- **`record.py` は絶対に失敗しない。** 必ず exit 0。フックが落ちるとエージェント本体を止めてしまうので、記録に失敗しても黙って諦める。何が起きたか見たいときは `AGENT_FEED_DEBUG=1` で `~/.agent-feed/record-errors.log` に残る。15秒で自分を殺す保険も入っている
- **本物の Slack には投げない。** 投げ先が会社のワークスペースになるので、個人リポジトリのセッション記録がそこに流れるのは避ける
- **SAI は外に出さない。** 待ち受けはループバック（`127.0.0.1`、`localhost`、`::1`）限定。デプロイもホスティングもしない。中身は作業内容そのもの。出してよいのは **tailnet まで**で、それも `tailscale serve`（前段のプロキシ）経由だけ。アプリ自身の bind は変えないし、`tailscale funnel` は使わない。Serve のヘッダは `whois` で突き合わせ、合わなければ `401`。タグ付きの端末（Serve が身元のヘッダを付けない）は画面を使えず、tailnet の ACL で許したときだけ MCP（`/mcp`）を呼べる。**MCP のツールで読んだ本文は、呼んだ側のエージェントの LLM に送られる**（[docs/tailnet.md](docs/tailnet.md)）。**例外は `JEV_API_KEY` を置いたときの許可の予想**（#491）で、許可の要約・コマンド・理由が TypeSafe AI に送られる（自分のメニューで切れる）。**もう 1 つの例外は PR のレビューの投稿**（#526）で、PR の画面で書いた行コメントと全体のコメントを、確認の画面で「GitHub に送る」を押したときだけ `gh` で GitHub に載せる（同一オリジンのみ。宛先は記録で知っているリポジトリ、行の位置はサーバがいまの差分から組み立て、読んだあとに PR が進んでいれば送らない）。**3 つ目の例外はチャットルームの起こし**で、`SAI_ROOM_WAKE_<名前>_URL` と `_KEY` が揃ったエージェントにだけ、新着の合図（本文は載せない）を HTTPS で送る。さらに自分のメニューで「自動で常に許可」の閾値を選ぶと（#499。既定はしない）、**外のモデルの判定で Claude の返信の Bash の許可が自動で通り、ルールが cwd の `.claude/settings.local.json` に書かれる**（この回のコマンドとルールの両方が閾値以上のときだけ）
- **ブラウザからコマンドが走る。** 返信は `claude` / `codex` を任意の `cwd` で起動する。ローカルで開いている別サイトからの CSRF でエージェントを走らせないよう、`POST` は `Origin` / `Sec-Fetch-Site` が同一オリジンでなければ `403`（どちらも無い curl などブラウザ以外は通す）。この確認は外さない。**素通し（`bypassPermissions`）を選んだセッションでは、この検査が唯一の砦になる**（#253。それ以外のセッションでは「CLI が未許可のツールを拒否する」が二重目の歯止めとして残る）。SAI が自分で権限のフラグを付けるのは、PR の画面の「解説を作る」で起こすセッション（`bypassPermissions`。#881）だけ。ほかの返信・新しいセッションには既定で何も付けない
- **一言（digest）は本文を LLM に送る。** 右上の自分のメニューで「一言コメントを作る」を入にしたときだけで、既定はオフ（`~/.agent-feed/settings.json` に残るので、立て直しても入のまま。#288）。口の既定は返信と同じ `claude` CLI 経由で、仕事のリポジトリの返答をそのまま要約に出すことになるのは分かって使う。外に出したくなければ口を「OpenAI 互換」にしてローカルの LLM に向ける（送り先の `SAI_DIGEST_URL` が `127.0.0.1` を指している限り本文は手元から出ない）。口とモデルは切のまま先に選べる。**送り先は環境変数でしか変えられない**（画面から変えられると、同一オリジンの `PUT` 1 つで本文を任意の URL に流せるため）
- **一覧のタイトルに機密が乗りうる。** 仕事のリポジトリのセッションだと issue の内容がそのまま出る。スクリーンショットを撮るときは自分で気をつける

## 環境変数

**どれも省略できる**（何も設定しなくても既定値で動く）。1 台で使うだけなら何も設定しなくてよい。一言（digest）の入切・口・モデルは環境変数ではなく画面（右上の自分のメニュー）で決め、`~/.agent-feed/settings.json` に残る（#288）。

### 設定することがあるもの

| | |
| --- | --- |
| `SAI_HOME` | このリポジトリの場所。上のフック設定例が `$SAI_HOME/feed/record.py` として使い、OpenCode のプラグイン（`feed/opencode/sai.js`）も `record.py` を探すのに読む（無ければ置いたファイルの隣から辿る）。`record.py` とサーバ自身は読まない |
| `AGENT_FEED_DIR` | 出力先（既定 `~/.agent-feed`）。`record.py` とサーバの両方が見る |
| `AGENT_FEED_NO_DIGEST` | `1` を立てたプロセスのターンは、フィードには載るが一言（要約）を作らない。サーバではなく**記録される側**（定時のジョブが回す `claude -p` など）の環境に付ける。`record.py` が行に `no_digest: true` を書き、サーバはそれを見て飛ばす。行ごと載せないなら `AGENT_FEED_SKIP` |
| `SAI_ATTACHMENT_TTL_DAYS` | SAI から添えた画像の**原本**を消すまでの日数（既定 `30`。#792）。消すのは軽い版が置けた 200KB 以上の画像だけで、軽い版は残る（過去の行とギャラリーには軽い版が出る）。`0` で消さない（置き場の大きさを測って `attachments.log` に書くだけ） |
| `SAI_PORT` | サーバの既定ポート（既定 `8787`）。`pnpm dev` の `/api` の proxy 先もこれ（`--port` は見ない。#146） |
| `AGENT_FEED_HOST` | このマシンの名前（既定は `gethostname()` の短い形）。複数のマシンの JSONL を 1 か所に集めるときに、行の出どころを分ける。**設定すると書き込み先も `YYYY-MM-DD.<host>.jsonl` に分かれる**（同期フォルダで同じファイルに追記して壊れるのを避けるため。サーバは両方の形を全部読む）。**サーバも自分の名前をこれで決め**、行の `host` と違うセッションは「別のマシン」として印を付け、返信の口を出さない（記録側とサーバを同じ環境から起動すれば揃う。前はサーバ側だけ `SAI_HOST` だった。#288） |
| `SAI_DIGEST_URL` | 一言の口を「OpenAI 互換」にしたときの base URL（既定 `http://127.0.0.1:11434/v1` = Ollama。LM Studio は `http://127.0.0.1:1234/v1`）。末尾に `/chat/completions` を足して叩く。入切・口・モデルと違って**画面からは変えられない**（本文の送り先なので） |
| `SAI_DIGEST_API_KEY` | `openai` のときの鍵（任意。`Authorization: Bearer`）。Ollama / LM Studio は不要 |
| `JEV_API_KEY` | 許可のバブルに「許可して問題なさそうか」の確率を出すときの、Jev（TypeSafe AI）の鍵（#491）。**あるときだけ、許可のツール名・コマンド・パス・理由を TypeSafe AI に送る**（ファイルやメッセージの本文と cwd は送らない）。自分のメニューの「許可を Jev で予想する」で切れる（既定は入）。画面からは変えられない。「自動で常に許可」（#499。既定はしない）を入にすると、閾値以上の Claude の Bash の許可を自動で通す |
| `SAI_ROOM_WAKE_MUSE_URL` / `SAI_ROOM_WAKE_MUSE_KEY` / `SAI_ROOM_WAKE_GROKBOT_URL` / `SAI_ROOM_WAKE_GROKBOT_KEY` / `SAI_ROOM_WAKE_DOTS_URL` / `SAI_ROOM_WAKE_DOTS_KEY` / `SAI_ROOM_WAKE_DUET_URL` / `SAI_ROOM_WAKE_DUET_KEY` | チャットルームの新着で、その名前の外部エージェントを起こす Webhook。**URL と鍵が両方あるときだけ**、HTTPS の送り先へ `Authorization: Bearer` 付きで合図を送る（投稿の本文も題名も載せない。起きた側が `/mcp` の `sai_room_read` で取りに来る）。dots も従来どおり、人の投稿か `@dots`・`@all` で `room.wake` のメタデータを受け取る。画面からは変えられない。未設定なら何も送らない。送れなくてもルームへの投稿は成功する |
| `SAI_ROOM_WAKE_DOTS_GMAIL_URL` / `SAI_ROOM_WAKE_DOTS_GMAIL_KEY` | dots の Gmail 中継専用。既定は無効。どちらかを設定すると dots はこの中継だけを選び、HTTPS URL と鍵が揃わなければ送信を止める。通常の dots Webhook と二重送信しない。対象は `@dots` と dots 投稿への直接返信。中継に渡すメールの件名・本文はともに `SAI room wake`。Bearer は HTTP 認証専用。実 Gmail の疎通と本番有効化は別途確認する |
| `SAI_CLAUDE_ARGS` | 返信の `claude -p --resume` に足す引数。空白区切りで、空白を含む値は `"…"` か `'…'` で囲む。例: `--allowedTools "Bash(gh *)"`（許可モードとモデルは入力欄でセッションごとに選べる）。「返信と許可」の項を読んでから |
| `SAI_CODEX_ARGS` | 開いている Codex の `codex queue` と、`SAI_CODEX_APP_SERVER=0` の `codex exec resume` に足す引数。例: `-s workspace-write` |
| `SAI_CODEX_APP_SERVER_ARGS` | `codex app-server --stdio` に足す引数。空白を含む値は引用符で囲む。例: `-c sandbox_mode="workspace-write"` |
| `SAI_OPENCODE_ARGS` | 同じく `opencode run` に足す引数。例: `--agent build` |

### 切り分け・内部

普段は設定しない。うまく動かないときに経路を切る・ログを残すためのもの。

**実行ファイル（`claude` / `codex` / `opencode` / `tmux` / `git` / `gh` / `tailscale` / `sips`）はサーバの `PATH` から探す。** launchd などで `PATH` が最小のまま起動するなら、サーバに `PATH` を渡す（`tailscale` は `PATH` に無ければ macOS の GUI 版も試す。`sips` は macOS 付属で、画像の枠に出す軽い版を作るのに使う。無ければ重い画像は押すまで読まない）。前は `SAI_CLAUDE_BIN` などで 1 つずつ差し替えていたが、`PATH` を 1 つ直せば全部に効くのでやめた（#288）。

| | |
| --- | --- |
| `SAI_TERMINAL` | `0` で tmux への打ち込みを切る。Claude と閉じた Codex は別プロセス、開いている Codex は queue |
| `SAI_APPROVE` | `0` で「返信中の許可・質問に画面から答える」配線（`--mcp-config` + `--permission-prompt-tool`）を付けない |
| `SAI_CODEX_APP_SERVER` | `0` で閉じたCodexのapp-server管理を切り、従来の `codex exec resume` に戻す。既定は有効 |
| `SAI_OPENCODE_SERVER` | `0` で OpenCode への返信を従来の `opencode run -s` に戻す。既定は長寿命の `opencode serve` に HTTP で送る |
| `SAI_CLAUDE_AGENTS` | `0` で `claude agents --json` を聞きに行かない（既定は聞く）。**このマシンで生きている Claude のセッション**の一覧で、「端末で止めたターンがまだ処理中に見える」のを打ち消すのに使う。聞けなければ今までどおり transcript の判定のまま |
| `SAI_GH` | `0` で差分ボタンの PR 番号を引かず、PR の一覧（#524）も読まず、レビューの投稿（#526）の口も出さない（既定は読む。SAI が外のネットワークに問い合わせる所の 1 つ。もう 1 つは `JEV_API_KEY`）。叩くのは `PATH` の `gh` の `gh pr view` / `gh pr list` / `gh pr diff` / `gh api user` / 行コメントを読む `gh api -X GET …/pulls/<番号>/comments`（#600）（ここまで読むだけ）と、**人が確認の画面で押したときだけ**のレビューの投稿（`gh api -X POST repos/<owner>/<repo>/pulls/<番号>/reviews`）で、引けなければ番号が付かない・一覧に「読めませんでした」と出るだけ |
| `CODEX_HOME` | Codex のホーム（既定 `~/.codex`）。Codex 自身の変数で、SAI はそれに従うだけ |
| `CLAUDE_CONFIG_DIR` | Claude の設定の置き場（既定 `~/.claude`）。Claude 自身の変数で、SAI は「読むだけなら今回だけ許可」（#863）が止める側のルール（`ask` / `deny`）を読むときに、その下の `settings.json` も足すだけ |
| `GROK_HOME` | Grok Build のホーム（既定 `~/.grok`）。Grok 自身の変数で、`record.py` が `sessions/` から入力とモデルを読むときにそれに従うだけ |
| `AGENT_FEED_DEBUG` | `1` で `record.py` の例外をログに残す（`record-errors.log`）。`statusline.py` は描画ごとの入力の要点を `statusline-debug.log` に足す（使用率が載る描画を調べるため。本文・パスは残さない。5 MB で止まる） |

表に無いもの（SAI が自分で付ける・エージェントが渡してくる）: `AGENT_FEED_SKIP`（SAI が一言を作るために回す `claude -p` に付け、`record.py` に自分自身を記録させない）、`SAI_URL` / `SAI_ENTITY` / `SAI_TOKEN_FILE` / `SAI_LOOP`（返信の `claude` に足す MCP サーバに渡す）、`SAI_APPROVE_RECONNECT_MS`（その MCP サーバが繋ぎ直しを続ける長さ。テスト用）、`TMUX_PANE` / `CLAUDE_PID`（エージェントが `record.py` に渡してくる）、`REPO_URL` / `PROD`（Vite のビルド時の値）、`PATH`（フックのラッパーを引くのにサーバの PATH を見る。#567）。
