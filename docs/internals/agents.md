# セッション同士のメッセージと MCPの仕組み

CLAUDE.md から移した「どう動くか」。守る決まりは CLAUDE.md、経緯は [history/agents.md](../history/agents.md)。

画面から見た動き・送れる相手・回数と予算の数字は [screen.md](../screen.md) の「セッション同士のメッセージ（#310）」、口の形は [api.md](../api.md)、tailnet から呼ぶ手順・ツールの表・grants の例は [tailnet.md](../tailnet.md)。ここにはコードの側の話を置く。

## セッション同士のメッセージ

### ツールと口

- SAI が起動した `claude -p` の MCP サーバ（`server/approvals/approve-mcp.ts`）が、承認の `approve` に加えて `sai_sessions` / `sai_send` / `sai_wait` を出す。出すのは `SAI_TOKEN_FILE` を渡されたときだけ（叩いても断られるツールを見せない）。
- ツールはエージェント用の口 `GET /api/agent/sessions`・`POST /api/agent/send`・`GET /api/agent/wait` を叩く（中身は `agentTool()`）。
- **口と時計の 1 回ぶんは `server/reply/agentRoutes.ts`**（#810。`createAgentRoutes(ctx)` が `agentSessions()`・`agentSend()`・`agentWait()`・`agentStop()`・`drainBacklog()`・`holdingsOf()`・`agentResult()`・`pendingRepliesOf()` などを返し、`createApp()` が振り分け・一覧・ポーリングにつなぐ）。状態の持ち主（処理中・預かり・起動中の印・`seenContext`）は `createApp()` のまま参照を渡し、前のサーバが残した預かりを送り始める `scheduleBacklog()` も `createApp()` が今までの位置で呼ぶ。純粋な部分は `shared/agentMessages.ts` と `server/reply/agentMessages.ts` のまま。
- 鍵は `~/.agent-feed/agent-token`（`server/reply/agentMessages.ts` の `ensureAgentToken()`。0600）の中身で、`X-SAI-Agent-Token` で送る。MCP サーバには中身ではなく場所を渡す。

### 送り元と送り先

- 送り元は、SAI が起動していまターンを回しているセッションだけ（`run.snapshot()` にあって `failed` でない。MCP の `SAI_ENTITY`）。
- 送り先は `shared/agentMessages.ts` の `agentTargets()`（同じ `project`・自分以外・アーカイブ済みでない・`replyBlockedReason()` が空）。人が許した組の先の `project` も足す（下の「別のリポジトリへ送る」）。

### 別のリポジトリへ送る（#747）

- **既定は同じ `project` の中だけ。** 人が自分のメニューで許した組（`settings.json` の `send_across: [{ from, to }]`）だけ、`from` のリポジトリのセッションが `to` のリポジトリのセッションへ送れる。判定は `shared/sendAcross.ts` の `mayCross()` の 1 つ。
- **組は向きつき**（A → B を許しても B → A は送れない）。一括で許す口（「全部」）は無い。**双方向にするなら変えるのは `mayCross()` だけ**（逆向きの組も通す 1 行）。組の数は `SEND_ACROSS_MAX`（30）まで。
- 変える口は `PUT /api/settings` の `send_across_add` / `send_across_remove`（**同一オリジンのみ**。**1 つずつ足す・外す**。丸ごと置き換える形は受けない＝古い写しを持ったタブが、別の端末で外した組を戻さない）。`addPair()` が、**記録で知っているリポジトリ**（`knownProjects()` = `sessionsWithMeta()` の `project`。送信の判定と同じ一覧。読めなければ空）の名前だけを通し、書き方をそれに揃える。**いま持っている組は検査し直さない**（片方が記録の窓から出た古い組があっても、ほかの組を足す・外すのを止めない）。`removePair()` は名前が記録に無くても外せる。組を外したら `cancelCrossQueued()` が、相手の預かり（#305）に並んでいたその向きのメッセージを取り消す（相手でもう回っているターンは止めない）。エージェント用の口（`/api/agent/*`）と MCP の道具には、組を変える道が無い。`GET /api/settings` は `send_across` と、選べる名前 `send_across_projects` を返す。画面は `SendAcrossControls`（名前は打たせず、2 つの select から選ぶ）。
- `agentTargets(sessions, from, host, across)` が、同じ `project` の相手の後ろに、組の先の `project` の相手を並べる。**またいだ先が素通し（Bypass / Auto）でも送れる**（同じリポジトリの中の `sai_send` と同じ扱い。tailnet の `/mcp` が許可を聞かないモードに送るのは `unattended_projects` に書いたときだけ、の線は変えていない）。別のマシン・合成 ID・エージェント不明・アーカイブ済みは今までどおり落ちる。
- `sai_sessions`（SAI が渡す口）は、別のリポジトリの相手を `acrossEntry()` で出す: **呼び名・エージェント・空いているか、まで**（`across: true`。呼び名は `acrossLabel()` = 人が付けた表示名、無ければ `#<worktree 名>`。`sessionLabel()` のように題名（相手のリポジトリの人の入力の 1 行目）には落とさない。`branch`・`last_text` は空、`context_tokens` は 0、`overlap` は空、`holding` は `free` だけ）。PR は引かず（`holdingsOf()` の `prs: false`）、変わっているファイルも読まない。道具の出力は「別のリポジトリ（送れる。…）:」（`ACROSS_HEADING`）の見出しの下に `- <id>「呼び名」<project> <agent>（処理中）（空き）`。
- 宛先を名前で引くとき（#625）は、同じ `project` と組の先の `project` をまとめて `resolveTarget()` に渡す。**別のリポジトリの相手は、id か人が付けた表示名でだけ当たる**（`acrossNames()`。worktree 名・題名では当てない。`main` のような名前はどのリポジトリにもある）。リポジトリをまたいで同じ名前があれば当てず、`targetRefusal()` が送り元と違うリポジトリの候補に `（<project>）` を添えて選び直させる。**名前で別のリポジトリの相手に決まっても、送り元のリポジトリに同じ名前のセッションが居れば（アーカイブ済みでも）送らない**（人が指していたのがそちらかもしれない）。
- 別のリポジトリの相手の読み直す量は、送信の応答（`context_tokens` は 0）にも断りの文にも出さない（`requestRefusal()` の `hidden`）。予算には数えるが、エージェントに返す `read_tokens` からは引く（別のリポジトリだったかは**送ったときに決めて** `AgentMessage.far` / `HeldSend.far` に覚える。`record()` が見せない分を別に数え、`hiddenInTurn()` で引く。そのターンに送った分・預かっている分に見せない分があれば、断りの文の「これまで…」も出さない）。人の画面（`agent.read_tokens`）は実際の量のまま。送れたか預かりになったか（予算に収まったか）からおおよその大きさが分かるのは残る。
- 返答を送り元の会話に渡すときの見出し（`pendingRepliesOf()`）も、別のリポジトリの相手は `acrossLabel()`（表示名か `#<worktree 名>`）で、題名には落とさない。
- 別のリポジトリの相手を起動できなかったときは、理由（相手の cwd のパスなどが入る）を応答に返さず、`reply.log` にだけ残す。あとから失敗した・預かりの先頭で止まったとき（`agentResult()`。`sai_wait` と返答の塊）も、`far` の印のあるメッセージには理由を出さない。見出しの出し分けも同じ印で決める（いまの行の `project` や組から決め直さない）。
- 歯止めは同じ道を通る（1 ターンの回数・読み直しの予算・相手の使用量・預かり・人が止める口・連鎖を作らない）。預かり（#727）を送る `drainBacklog()` も、送る直前に同じ `agentTargets()` で確かめるので、**預かったあとに人が組を外せば、その先へは送らず止めて残す**。
- 見出し（`【SAI】#<project> の「<呼び名>」からのメッセージです`）は送り元の `project` を持っているので、宛先は別のリポジトリから来たと分かる。`cwd` は宛先のセッションの行から（リクエストからは受けない）。返答は今までどおり送り元の画面と次のターンの頭に入る。
- 道具の説明（`ACROSS_NOTE`）に「宛先からは送り元のリポジトリのファイルが読めない前提で、本文だけで動けるように書く」を足してある。
- `/manager`（`.mcp.json` の `sai-read`）は変えていない（送れるようにする件は、送れる範囲が決まっていない）。

### 同じファイルを触っているか（#564）

- エージェント用の `sai_sessions`（`GET /api/agent/sessions`）の 1 件（`AgentSessionEntry`）に `overlap` / `overlap_more` を載せる。**呼んだセッションの worktree と相手の worktree のどちらでも変わっているファイル**で、組み立ては `shared/agentMessages.ts` の `agentOverlap()`（パスの順に先頭 `AGENT_OVERLAP_SHOW`＝5 件と残りの数）。
- 「変わっているファイル」は差分ビューアと同じ範囲（`base...HEAD` + 未コミット + 追跡外）で、`server/git/diff.ts` の `changedPaths()` が `--numstat` だけを読む（本文は作らない。`RealGit` の読むだけの allowlist の中）。**cwd は行から取り**、リクエストからは受けない。別のマシンのセッションは空。**`gh` で PR の files は引かない**（外へ問い合わせる場所を増やさない）。
- パスはどれも**リポジトリのトップからの形**（追跡外は `--full-name`。サブディレクトリで開いたセッションでも `diff` と揃う）、**リネームは `--no-renames` で消した・足した 2 つのパス**にする（`{old => new}` の形では相手の編集と突き合わない）。
- 数えないもの: `CLAUDE.md` / `README.md`（どの階層でも）/ `docs/`（`overlapIgnored()`。ほぼ全部の PR が触る）、同じ worktree の相手（**cwd ではなく `rev-parse --show-toplevel` で比べる**。サブディレクトリで開いたセッションを別の worktree と取り違えると、差分が全部「重なり」になる）。`main` にいる worktree は差分が無いので自然に空になる。
- **ツールが呼ばれたときだけ**計算し（ポーリングには乗せない）、`agentRoutes.ts` の `changedOf()` が `(cwd, last_turn_ts)` で `CHANGED_PATHS_TTL_MS`（30 秒）覚える。時間でも切るのは、呼んだ側はターンの途中で編集していて `last_turn_ts` が変わらないため。
- **知らせるだけで、自動では送らない**。送るかはエージェントが決める（ツールの説明に「使う場面・使わない場面」を先に書いてある。`approve-mcp.ts` の `AGENT_TOOLS`）。MCP の `sai_sessions`（`/mcp`。Manager・tailnet 用）には出さない（呼び出し元に「自分の worktree」が無い）。

### いま何を持っているか（#727 の案 D の読む側）

- `sai_sessions` の 2 つの口（SAI が渡す `sai` = `GET /api/agent/sessions` と、tailnet の `/mcp`）の 1 行に、そのセッションが**いま持っているもの**を足す。組み立ては `shared/holding.ts`（純粋関数）で、`agentRoutes.ts` の `holdingsOf()` が材料を集める。**SAI は持ち場を書いて持たない**（登録する口は無い）。機械で引けたものだけで、引けなければ付けない。
- `pr`: そのセッションのブランチ（`SessionSummary.branch`）から出ている open な PR の番号と CI（`PrSummary.checks`）・下書きか（`prOfBranch()`。fork の同じ名前のブランチは結ばない）。リポジトリは記録の `remote`（`githubRepoOf()`）で、別のマシンのセッションと remote の無いセッションでは引かない。読むのは今ある `gh pr list` の決まった形（`PrBrowser`）だけ。
- **応答を `gh` に待たせない**: `PrBrowser.cached()` が前に引いた一覧をそのまま返し、古ければ（`PRS_CACHE_MS`）裏で引き直す。まだ 1 回も引いていない・前の結果が `HOLDING_PR_STALE_MS`（10 分）より古いリポジトリだけ `HOLDING_PR_WAIT_MS`（1.5 秒）待ち（何時間も前の CI を今の状態として出さない）、間に合わなければ PR の印を付けずに返す（行は落とさない）。**着手の依頼を送る時点の 1 人ぶんの確かめ（`opts.only`）だけは `HOLDING_SEND_PR_WAIT_MS`（5 秒）まで待つ**（#828。open な PR の一覧・マージ済みの一覧・head の親のどれも）。同じリポジトリは 1 回の呼び出しで 1 回しか聞かない（書き方の違いは `knownRepos()` / `pickKnownRepo()` で揃える）。`SAI_GH=0` では引かない。
- `issues`: `issueNumbers()` が、ブランチ名の `issue-<番号>`・PR の題名の**括弧の中**の `#<番号>`（`… (#727)`。その PR 自身の番号・括弧の外の番号・`PR #N` は除く）・届いていてまだ返していない依頼の 1 行目の、**行の頭の `#<番号>`** か **`issue #<番号>`** から引く（`HOLDING_ISSUES_MAX` = 3 件まで）。`PR #734 をレビューして` の番号や、本文の途中の番号は拾わない。
- `asked`: 別のセッションから頼まれて、まだ返していないメッセージの数。`AgentMessages.sentTo()` の `HOLDING_ASK_DAYS`（2 日）以内のもののうち、返答（そのメッセージで回ったターンの完了の行。見出しの id）がまだ無く、**まだ生きている**もの（相手の預かりに並んでいる = `ReplyQueueStore.origins()`、か相手の**いまのターンがその依頼のもの** = どの経路でも、いまのターンの入力がその依頼の見出しを持つ。相手が別のターンを回しているだけでは数えない）と、まだ送っていない預かり（`heldFor()`）。失敗した・人が止めた・預かりから取り消された依頼は数えない。行は 1 回だけ舐める（`HOLDING_ASK_DAYS + 1` 日ぶん）。
- `free` / `why`（#795）: **空きはここ 1 か所で決める**（`shared/holding.ts` の `notFreeWhy()` を `holdingOf()` が呼ぶ。一覧の印も、送る時点の確かめも、この答えを読む）。空きでなければ理由 `why`（`HoldingWhy`）を 1 つ、上から順に見て最初に当たったもの:
  - `busy`（SAI が回しているターン・起動中）→ `terminal`（**端末で人が回しているターン** = `progress.read().active`）→ `waiting`（待ち）→ `queued`（預かり）: 呼び出し側（`agentHoldingsOf()` / `mcpHoldingsOf()`）が渡す。
  - `asked`: 頼まれて返していない依頼がある。
  - `background`: 生きている `claude --bg` が掴んでいて止められない（`backgroundHeld()`。attach している端末がある・ターンが回っている。判定は `launch()` と同じ `backgroundLive()` / `backgroundHold()`）。止められる bg は空きのまま。`claude agents` に聞けなかったときも空きのまま（`launch()` もそのとき bg として扱わない）。
  - `pr`（#816）: そのセッションのブランチから open な PR（`prOfBranch()`。下書きも）が出ていれば、マージされるまで空きにしない（作業の状態に関わらず。`dirty` の次に見る）。
  - `dirty` / `unpushed` / `pr_unknown` / `unknown`: worktree の作りかけ。`server/git/diff.ts` の `workState()` が読むだけのサブコマンド（`rev-parse` / `--no-optional-locks status --porcelain` / `merge-base --is-ancestor` / `diff --numstat -z`）で見る（`status` は index を書き直さない形で呼ぶ。パスは `-z` で受けて `:(top,literal)` で渡すので、cwd がサブディレクトリでも、ASCII 以外の名前でも比べ損ねない）。`dirty` = コミットしていない変更・追跡外のファイル（`.gitignore` 済みは数えない。PR が出ていても空きにしない）。`ahead` = base（`resolveBase()`）に入っていないコミットがあり、その中身が base に無い → そのブランチから open な PR（`prOfBranch()`）が出ていなければ `unpushed`（出ていれば上の `pr`）。ただし `gh` で確かめようとして時間切れ・失敗した（open な PR の一覧・マージ済みの一覧・head の親のどれかが引けない）なら `pr_unknown`（#828。空きにしないのは同じ。`SAI_GH=0`・GitHub のリポジトリでないなど、引きようがないときは `unpushed` のまま）。**squash マージ済みのブランチが残っているだけは空き**。見分け方は 2 段: (1) `workState()` が、ブランチが触ったファイルが base と同じ中身なら `clean` にする（`gh` が無くても分かるが、あとから base がそのファイルを変えると `ahead` 側に倒れる）。(2) `ahead` で open な PR も無いとき、`holdingsOf()` の `mergedLeftover()` が、**マージ済みの PR の head の SHA がいまの HEAD（`git rev-parse HEAD`）そのもの**なら `clean` に直す（`PrBrowser.mergedHeads()` = `gh pr list --repo <repo> --state merged --limit 200 --json headRefName,headRefOid,isCrossRepository` の決まった形の 1 本。`PRS_CACHE_MS` 覚え、待つのは `HOLDING_PR_WAIT_MS` まで。fork の同じ名前のブランチは入れない）。head が違っても、**GitHub 上で base を取り込んでからマージされた**（「Update branch」など。head は手元に無い取り込みのコミット）なら空き: 同じブランチのマージ済みの head（新しい順に 3 本まで）の親を `PrBrowser.commitParents()`（`gh api -X GET repos/<repo>/git/commits/<sha> --jq '[.parents[].sha]'` の決まった形の 1 本。引けた親は捨てず、引けなかったことは `PRS_CACHE_MS` 覚える）で引き、**親が 2 つで 1 つ目がいまの HEAD** なら `clean` に直す（#821。2 つ目の親が base 側かは見ない。待つのはマージ済みの一覧と合わせて `HOLDING_PR_WAIT_MS`（送る時点は `HOLDING_SEND_PR_WAIT_MS`）まで）。マージのあとにコミットを足していれば head が違い、取り込みのコミットでもないので作りかけのまま。引けなければ `pr_unknown`（空きにしない）。git のリポジトリでない cwd は `none`（作りかけを見ない）。git が落ちた・cwd が消えた・base が決まらないは `unknown` で、**空きにしない**。
  - git と `claude agents` を読むのは、ほかの理由が無い、このマシンの頼める相手だけ（理由は 1 つしか出さない）。結果は覚えない（送る時点の確かめが古い答えを読まないように）。
  - `/mcp` では、送れない相手（別のマシン・素通し・合成 ID など）には `free` も `why` も付けない。SAI が渡す口では端末と許可の走査を回さない（画面の走査の結果を、同じリポジトリの相手だけの結果で上書きしないため）ので、待ちは行の `waiting` のまま見る（端末で答えた直後は少しの間「空きではない」側に倒れる）。
  - 別のリポジトリの相手（#747）は `free` だけを `acrossEntry()` に渡し、`why` も PR も載せない。**空きを決めるために、相手のリポジトリの PR の一覧（open とマージ済み）は読む**（#795 から。読まないと、PR を出している・マージ済みのブランチが残っている相手が全部「空きでない」になる。読むのは記録で知っているリポジトリだけで、中身は返さない）。
- 1 行の印は `holdingLabel()`: `（空き） PR #728（CI 緑） issue #727 頼まれ中 1 件`。題名・本文は載せない（#688）。空きでない理由は `WHY_LABEL` の短い語を括弧で足す（`（端末で作業中）`。10 字まで。`busy` と `asked` は行にもう出ているので重ねない。`/mcp` の行で待ちの中身を別に出すときは `（待ち）` も重ねない）。増える字数は 1 行あたり 0〜56 字（空きだけなら 5 字、PR と issue が 1 つずつで 25 字、空き + PR + issue で 31 字。下書きの 5 桁の PR・issue 3 つ・頼まれ中が全部付いて 56 字）。
- エージェント用の応答では `AgentSessionEntry.holding`（`shared/types.ts` の `SessionHolding`。何も分からなければ省略）。

### 送る・待つ

- 送るときは `deliveredText()` の見出し（`【SAI】#<project> の「<呼び名>」からのメッセージです（id: <message_id>）…`）を付けて、`launch()` に `queue: true` と `origin: message_id` で渡す。処理中なら #305 の預かりに並び、`StoredReply.origin` として持ち越す。
- `sai_wait` は `replyOf()` が見出しの id の入った相手のターン完了の行を探し、`clipReply()` で切って返す。相手の `Replying.failed` か、預かりの先頭のまま止まったら `failed`。
- tailnet の `sai_inbox`（#929）は、`AgentMessages.unhanded(mcp:<呼び出し元>, since)` を `agentRoutes.ts` の `agentInbox()` に渡す。状態は画面の枠と同じ `agentStatuses()`（返答あり → 失敗・止まった → 生きていれば返答待ち → 生きていないまま `AGENT_GONE_MS` で失敗）、返答の本文と時刻は `replyOf()` と `clipReply()`（行は 1 回だけ、一番古い送った時刻の日から読む）。生きていないまま失敗に決めたものの理由は `AGENT_GONE_TEXT`。**`handed()` は呼ばない**。`ack` は自分の（`from` が同じ）、`handed_at` が無く `ackable`（返答あり、`agentFailure()` が理由を返す失敗、`AGENT_GONE_SETTLE_MS` を過ぎて `agentSettled` に失敗と決まったもの）のものだけ `handed()` する（生きていないと見えただけの失敗は、あとで返答の行が来ると返答ありに戻るので外す）。並びは `ackable` のもの → それ以外の順で、それぞれ古い順（返答待ちが `limit` を超えて溜まっても後の返答を隠さない）。呼び名は返答の塊と同じ `replierName()`。呼び出し元を 1 人に決められない（`McpAccess.identified` が false。ループバックと名前の無いタグ付きの端末。`caller` が共通の文字になる）なら断る。
- **ターン完了の行の `user_text` が自動の要約の文に置き換わっていたら（#626）、同じセッションの直前の入力した瞬間の行（`UserPromptSubmit`）の見出しで当てる**（`deliveryMatcher()`。`replyOf()` と `agentReplyRows()` が同じものを使うので、行は古い順に渡す）。救うのは `user_text` が要約の行だけで、入力の行の見出しは次のターン完了の 1 つにだけ使う（入力が空のターン・人が打ったターンには当てない）。`入力待ち`・セッションの終了の行が来たら見出しを捨てる（届けたターンのターン完了の行が落ちたまま、あとの関係の無いターンに当てない）。入力の行を覚える・捨てる規則そのものは `shared/turnPrompts.ts` の `promptTracker()` にあり、記録を調べる道具の `pairTurns()`（#703）と同じものを使う。
- 待つのはサーバ側（`wait=1` で `WAIT_MS`、MCP サーバが最長 30 分繰り返す）。
- 受け取った側の目印は見出しそのもの（画面は触っていない）。
- 見出しの「返答はどこへ行くか」は `REPLY_NOTE`（「このターンの最後の発言が返答として送り元の画面に出ます（送り元が sai_wait で待っていれば、そのまま受け取ります）」）。送り元が待たないこともあるので「送り元に返ります」とは言い切らない（#588）。

### 端末で開いている相手へ送る（#800）

- 既定は端末に打ち込む（人の画面からの返信と同じ `startTurn()`）。メッセージの道（`sai_send`・預かった送信の `drainBacklog()`・返答で起こす `wake`・tailnet の MCP・預かりから回す `drain()` の `origin` 付き）だけ、`launch()` に `terminalFallback: true` を渡す。
- 端末で開いている Claude に打ち込めなかった（`can_process: true` の 409。打ちかけ・ダイアログ・読めない。`typeInto()` は何も打たずに断る）ときは、**自動では別プロセスへ回さない**。`terminalTurnHold()` で預かりの先頭に置いて**止め**（`addFirst`。端末を読んでいる間に来た返信に追い越させない。`paused` に `TERMINAL_HELD_PAUSED` の文そのものを置く）、応答に `past_terminal` と `stuck` を付ける。`sendHow()` が「預かったまま止まっています」と返す。止めた預かりの後ろに並んだメッセージにも `stuck` を付ける。打ちかけは消さない（`replaceTyped` は `false` のまま）。
- 要対応は `todoItems()` が `queued` を見て、この文で止まった預かりを `watch` の 1 行（`TERMINAL_STUCK_TEXT`）で出す（そのセッションのほかの `watch` / `done` と重ねない。画面・バッジ・題名と通知の 3 か所が同じ引数で呼ぶ）。
- 人が「続けて送る」（`POST …/queue/resume`）を押したら `terminalForced` に入れて `drain()` を回す。端末に打ち込めればそのまま打ち込む。打ち込めなければ `terminalTurn()` を見て、端末でターンが回っている（打ち込んだ返信の行を待っている・`active`）・ダイアログ中（`inspectPrompt()`。打ち込まずに読むだけ）でなければ、その 1 回だけ `startTurn(…, { forceProcess: true })` で別プロセスで回す（`claude --bg` の手当て（#798）は `-p` の経路そのまま）。回っている・ダイアログ中なら起こさずに待つ（`retry`）。押した分は使ったとき・`drain()` のあとで捨てるので、後続のメッセージは、`-p` のあと端末が空いて見えても、また止まる。
- 端末で開いている相手には、要約（`/compact`）を別プロセスで挟まない（`messageCompactOf()` は端末で開いている相手には選ばない）。自動で別プロセスへ回す道と要約を挟む道は #806（端末のターンの外かを transcript から確かに言えなかった。経緯は `docs/history/agents.md`）。OpenCode は今の線のまま。
- **開いている Codex に打ちかけがあるときは queue で届ける**（#838）。`startTurn()` が `TerminalBusy` の `typed` を受けたとき、`terminalFallback` が付いていて、`codexHeldElsewhere()` が真で、`typed.running(id)` が偽（前の分を確かめ終えた）で、`codexTurnClosed()`（rollout の末尾の最後のターンの印が閉じている = `lastTurnClosed()`。印が無い・読めないなら閉じていると言わない）のときだけ `sendQueue()` に入る（`via: 'queue'`。打ちかけは触らない）。**届いたかの追跡（`typed`）はセッションごとに 1 件で、回っているターンの完了の行で消える**ので、続けて送る・ターンの途中はこの道に入れず、今までどおり `409` で送り元に返す。許可のダイアログはターンの途中なので同じく入らない。読めない画面・人の返信も `409`。返答を渡す「起こす」（`noCodexQueue`）は、届いた証拠なしに渡した扱いになるので使わない。届かなかった分は `agentFailure()` が `typed.snapshot()` も見て送り元に返す。

### 着手の依頼は送る時点で確かめる（#795）

- `agentSendOne()`（`POST /api/agent/send`）と `/mcp` の `sai_send` は、本文が**着手の形**（`shared/compact.ts` の `startsNewWork()`。要約の判定と同じ関数）のとき、送る前に `startAskRefusal()` を通す。空きでなければ `409`（`/mcp` は `isError`）で `startRefusal(why)` の文を返し、**相手には何もしない**（`launch()` を呼ばない・預かりにも並べない・記録にも数えない）。複数の宛先（`items`）は、1 つでも当たれば 1 件も送らない（ほかの検査と同じ）。**1 つの依頼の中で、着手の依頼と別の依頼を同じ相手に重ねると `409`**（確かめは 1 件も送る前に済ませるので、重ねると先の 1 件が相手を起こしたあとに、後ろの着手の依頼が空きでない相手の預かりに並ぶ）。
- 材料は一覧と同じ道: セッション同士の口は `agentHoldingsOf()`、`/mcp` は `mcpHoldingsOf()`（待ちの走査は宛先を引いた窓 `QUEUE_DAYS` のセッションで回す。一覧の窓 `MCP_LIST_DAYS` より広い。一覧に出ない古いセッションを、引き直しても直らない理由で断らない。git・`claude agents`・マージ済みの PR を読むのは宛先の 1 件だけ = `opts.only`）。どちらも `holdingsOf()` → `holdingOf()` で、`free` が無ければ断る。組めなかった（走査が落ちた・一覧の窓の外）ときも断る（`unknown`）。
- **読み直す量の差**: `seenContext`（送り元 → 相手 → トークン。`sai_sessions` を返すたびに覚える。メモリだけ）と、いまの `context_tokens` を `grownSinceSeen()` で比べる。`SEEN_CONTEXT_FACTOR`（2 倍）を超え、かつ `SEEN_CONTEXT_MIN_TOKENS`（30 万）を超えていれば `grownRefusal()` で返す。見ていない（立て直しで忘れた）相手は比べない。別のリポジトリの相手は量を出していないので覚えず、比べない。
- 預かった送信（#727）も、送る直前に同じ確かめを通す（`drainBacklog()`。当たれば `haltHeld()` で止めて理由を画面に残す）。このときは、**まだ送っていない預かりを「頼まれ中」に数えない**（`holdingsOf()` の `opts.draining`。数えると、いま送ろうとしている 1 件が自分で、または同じ相手宛ての後ろの預かりで必ず止まる）。先に送った 1 件が相手を起こせば、後ろの着手の依頼は「処理中」「頼まれ中」で止まる。
- 別のリポジトリの相手には、理由の中身を返さない（`startRefusal(why, true)`）。
- 着手の形でない本文は通さない。無理に送る引数は作っていない。人が画面から送る返信（`POST …/reply`）はこの道を通らない。
- 道具の説明に足す文は `FREE_NOTE` / `START_ASK_NOTE`（セッション同士の口と `/mcp` で同じ文）。
- テストは `server/git/workStateFake.ts` の `FakeWorkGit`（cwd ごとの状態で `workState()` のコマンドに答える）を渡す。`workState()` 自体は `server/git/diff.test.ts` が一時ディレクトリの実物の git で見る。

### 送り元の画面に返答を出す（#588）

- 送り元が `sai_wait` せずにターンを終えても、相手の返答を**送り元のセッション画面**に並べる。詳細の応答の `agent_replies` に、`shared/agentMessages.ts` の `agentReplyRows()` が作った行（相手のターン完了の行に `agent_reply`＝`message_id` / `to_name` / `sent_at` を付けたもの）を載せる。
- 行は 1 回だけ舐め、見出しの id（`deliveredId()`）で引き当てる（メッセージごとに `replyOf()` を呼ぶと 3 秒のポーリングのたびに 送った数 × 行 になる）。相手が違う行（見出しを写しただけ）は数えず、1 つのメッセージに 1 本（最初のターン完了）。描いている窓（`recent`）より前の返答は載せない。返答の id を詳細の `rev` に混ぜる。
- 呼び名は `replierName()`（表示名 → 題名。受け取った側の題名は届けた見出しそのものになっているので、そのときは worktree 名）。
- 画面は `SessionView` が `web/src/agentReplies.ts` の `withAgentReplies()` で時刻の順に混ぜて `Chat` に渡す。`toUtterances()` は `agent_reply` の行を相手のバブル 1 つにし（届いた文を自分のバブルにしない）、見出しに相手の呼び名と「送ったメッセージへの返答」（相手のセッションへのリンク）を出す。**このセッションの未読には数えず**（`firstUnreadKey()`）、「ここから未読にする」も出さない。
- 送り元の記録（JSONL）には書かない（SAI は行を起こさない）。フィードと要対応の未読の段には出さない（決まっていない）。

### 返答のバブルから、その場で相手へ返信する（#700）

- 送るのは**人**で、口は画面の返信（`POST /api/sessions/<相手>/reply`）のまま。`ReplyRequest.sent_from`（`{ id: 送り元, anchor: どのバブルの下か = その行の ts }`）を添えるだけで、送り方（端末・別プロセス・預かり）は変わらない。`sai_send` は通さないので、送り元のターンは起こさず、返答を送り元の会話に返答としては渡さない（`handed_at` は付かない）。人の入力で始まったターンなので、頼んだ件の「その後」の 1 行としては添わる（#827）。
- サーバは受け付けた（`202`）あとに `AgentMessages.follow()` で覚える（`server/reply/agentMessages.ts`。`agent-messages.json` の `followups`。`AGENT_FOLLOWUPS_KEEP` = 200 件、本文は 500 字まで）。**覚えるのは、送り元がその相手にメッセージを送ったことがあるときだけ**（返答のバブルが出うる組）。そうでない `sent_from` は黙って捨て、返信そのものは届く。`anchor` は表示にしか使わない。
- 送り元の詳細の応答に 3 つ載せる: `agent_followups`（バブルの下の 1 行。`AgentFollowupLine`。本文は `followupHead()` で 1 行目の頭 40 字）、`agent_replies` に混ぜる相手の返答（`agent_reply.followup: true`）、`agent_reply_sessions`（返答の相手の `SessionSummary`。セッション画面は一覧を持たないので、入力欄・`replyBlockedReason()`・相手の `next_ask`・行数（`turns`）はここから取る。一覧の窓の外の相手は載らず、そのときは返信の口を出さない）。
- 相手の返答の引き当ては `shared/agentMessages.ts` の `followupReplyRows()`。見出しの id が無いので、**相手のセッションの、送ったあとのターン完了の行のうち、入力（`deliveryMatcher().headOf()`）の頭 `FOLLOWUP_MATCH_CHARS`（200 字）が送った文と同じ最初の 1 つ**を当てる（SAI が頭に足した返答の塊 #594 は `splitHandedReplies()` で外してから比べる）。預かりに並ぶと間に別のターンが終わるので「次のターン完了」では当てない。1 つの行は 1 つの返信にだけ（同じ文を 2 回送ったら古い順に 1 つずつ）。**入力が記録に無いターン（入力の行を書かないエージェント・要約で入力が置き換わった行・スキルの展開で入力が変わる場合）には当たらず、そのときは 1 行だけが残る**（返答は相手のセッションで読む）。
- 画面は `web/src/replyAcross.ts` の `replyFooter()`（純粋関数）が、バブルごとに「出す行・返信できるか・1 押しの案」を決め、`AgentReplyFooter` が描く。`Chat` は `renderReplyFooter` を返答のバブルの下に呼ぶだけ（フィードには渡さない）。入力欄は要対応と同じ `TodoReplyBox`（中身は `ReplyBox`。`key` と打ちかけは相手の ID）で、送るのは `SessionView` の 1 つの `useReply`（相手の行数は `agent_reply_sessions` の `turns`）。確認（端末の打ちかけ）から送り直すときも `sent_from` を付け直す（`ReplaceConfirm.sentFrom`）。送り直して空にする入力欄は返信先ごとに数える（`useReply` の `confirmedSentBy`。全体の数で見ると、相手への送り直しで送り元自身の打ちかけが消える）。相手への送り直しが受け付けられたら入力欄を閉じ、戻してあった相手の打ちかけは `SessionView` が直接消す（閉じた `ReplyBox` は増えた数を見ないまま外れるため）。
- 1 押しの案は**相手の** `next_ask` で、相手の最新のターン（`last_turn_ts`）のバブルにだけ、相手が処理中でも預かりが残ってもいないときだけ出す。押したら `reportDigestUsage(…, 'next_ask_accepted')` を残す。
- 確認・失敗を拾うのは、この画面から送った相手のぶんだけ（`Across.sentTo`。ほかの画面から送った返信の失敗は拾わない）。失敗の案内は最後に送ったバブルの下にだけ出す。送った直後は、サーバの行が届くまで手元の 1 行（`JustSent`）で繋ぐ。届いたかは**そのバブルの下の行の数**（`known` より増えたか）で見て、時計では比べない（`withJustSent()`）。
- `App` の入力欄へのフォーカス（`applyFocus()`）は `.reply-footer` の中の入力欄を飛ばす（そのセッション自身の入力欄に当てる）。

### 返答を送り元の会話に戻す（#594）

- **送り元の次のターンの頭に、まだ渡していない返答を足す**（既定。ターンは増えない）。`launch()` が `startTurn()` の直前に `pendingRepliesOf(id)` を呼び、`shared/agentMessages.ts` の `withHandedReplies()` で本文の頭に塊を付ける。塊は `HANDED_MARK`（`【SAI 返答】`）で始まり `HANDED_END` で終わる。**`【SAI】` では始めない**（`deliveredId()` が届けた見出しと取り違えないため。id も `message_id: …` と書き、`（id: …）` の形にしない）。塊の中の文字（返答・呼び名・失敗の理由）に `HANDED_END` があれば `[`〜`]` の括りに置き換える（`splitHandedReplies()` は最初の印で切るので、そのままだと残りが人の入力になる。#852。すでに記録された行は書き換えない）。
- 足すのは、送ってから `HANDED_KEEP_DAYS`（7 日）以内で、相手のターンが終わった（`agentResult()` が `done`）か失敗した（`failed`。1 行で知らせる）もので、まだ返っていない依頼は足さない。古い順に `HANDED_MAX_ITEMS`（8 件）・本文の合計 `HANDED_MAX_CHARS`（12,000 字）まで本文を載せ、入りきらない分は名前と id だけの 1 行にする。1 件は `clipReply()`（4,000 字）のまま。
- 起動できたとき（`202`）だけ `AgentMessages.handed()` で `AgentMessage.handed_at` を付け、`agent-messages.json` に残す（立て直しても 2 回は足さない）。**`sai_wait` で受け取ったもの（エージェント用の口と `/mcp` の両方）も渡した扱い**にする。
- 足す経路は SAI が送り元のターンを起こすものすべて（人の返信・預かりが回る・端末への打ち込み）。**要約だけのターン（#579）には足さない**（`/compact` の本文には付けず、預かりの本文を回すときに足す）。**端末で直接続けたターンには足せない**ので、未渡しのまま残し、次に SAI から回したときに渡す。
- **足さない場面**: 別のセッションから届いたメッセージで起こすターン（`o.origin`。見出し `【SAI】…` が頭に無いと `deliveredId()` / `replyOf()` が当たらず、送り元が返答を引き当てられない）と、`/`・`$` で始まる指示（スキル・コマンドは頭に無いと CLI が展開しない）。どちらも未渡しのまま残り、次のふつうのターンで渡る。
- **足したターンが失敗したら「渡した」を取り消す**（`AgentMessages.unhand()`）: `launch()` が `handedTurns` に覚え、`replyingOf()` がそのターンの `failed` を見たら取り消す（エージェントは読んでいないので、次のターンでもう一度足す）。覚えはメモリだけ（立て直しをまたいだ失敗は渡した扱いのまま）。
- **応答の `replying[].text` からは塊を外す**（`replyingOf()`）。入力欄への戻し（`useReply`）・一覧の 2 行目（`sessionPreview()`）・↑ の履歴の `extra` がこの文を使うため。`promptArrived()` は記録の `user_text` の側も外して比べる。
- 記録の `user_text` には塊ごと残る（SAI は行を書き換えない）。画面は `splitHandedReplies()` で塊を外して見せる: 自分のバブル（`chatGroups.ts` の `Utterance.handedReplies` →「返答 N 件を添えました」）・仮バブル（`PendingBubble`）・題名と最後の入力（`aggregate.ts`）・フィードの宛先の題名（`feedReplyTargets()`）・↑ の履歴（`replyHistory.ts`）・本文の検索（`rows/search.ts`）。
- 返答のバブルの見出しには、送り元の会話に渡したか（`AgentReplyTag.handed_at`）を「会話に渡した / 次のターンで渡す」で出す。
- 見出しの `REPLY_NOTE` と `sai_send` / `sai_wait` の説明（`approve-mcp.ts` の `AGENT_TOOLS`）は「待たずに終えてよい・返答は次のターンの頭に届く・`sai_wait` はその場で答えが要る短い質問だけ」に合わせた。
- **送り元がまだ回っていれば、その場で足す**（#594 の 2）: `app.ts` の `deliverReplies()` が、入力の口（#386 の stream-json）が開いている送り元（`run.snapshot()[from].interruptible`。要約だけのターンは除く）に、返答の塊＋`STEERED_NOTE` を `run.steer()` で書く。足せたら「渡した」にする（次のターンには重ねない）。読み直しは増えない。呼ぶのは相手のターンが終わったとき（`-p` の `onExit`・Codex の `onTurnEnd`）と、画面のポーリングのついで（`drainAll()`）。
- **「返答が来たら起こす」**（#594 の 3。`sai_send` の `wake` → `AgentSendRequest.wake` → `AgentMessage.wake` / `turn` / `url`）: 同じ送り元・同じターンで `wake` を付けたもの（`AgentMessages.wakeGroups()`）が**全部返った（か失敗した）**ら、`deliverReplies()` が送り元のターンを **1 回だけ**起こす（本文は返答の塊＋`WAKE_NOTE`。ほかの未渡しの返答も一緒に渡す）。
  - 起こすのは `launch(from, …, { queue: true, origin })` で、**メッセージで起こしたターンと同じ扱い**にする: 起こしたターンからは送れない（連鎖 1 段。#311）、送り元が処理中なら預かりに並ぶ、人が「送信を止める」を押せば預かりからも取り消される。
  - 起こさない場面: 送ったターンがまだ回っている（上の「その場で足す」に任せる）・人が「送信を止める」にしている・送り元のエージェントの使用量の枠が残り少ない（`usageRefusal()`）・一度起こせなかった組（ポーリングのたびに繰り返さない）。起こさなかった分は未渡しのまま残り、次に SAI から回るターンの頭で渡る。理由は reply.log に 1 回だけ残す。
  - `/mcp`（tailnet）の `sai_send` には `wake` を出さない（送り元がセッションではない）。
- **「渡した」にする時点**（#607 のレビュー）: その場で足した分は、そのターンが失敗したら取り消す（`rememberHanded()` → `replyingOf()`）。**`sai_wait` で待っている返答は入力の口からは足さない**（`waitedAt`。その応答で渡るので、両方から渡すと同じターンで 2 回読ませる）。**預かりに並んだ「起こす」は、回るまで渡した扱いにしない**（`wakeQueued`。人が取り消す・「送信を止める」で消えたら未渡しのまま残し、もう起こさない）。
- `STEERED_NOTE` / `WAKE_NOTE` だけの入力は人の入力ではないので、題名・一覧の「最後の入力」（`aggregate.ts`）・↑ の履歴には使わない（`isHandedOnly()`）。


### 頼んだ件のその後を添える（#827）

- 材料集めは `server/reply/agentAfter.ts` の `createAfterTurns()`、組み方は `shared/agentAfter.ts` の `afterTurns()`（純粋関数）。足すのは `launch()` の返答の塊と同じ 1 か所で、並びは返答の塊 → その後の塊（`AFTER_MARK` 〜 `AFTER_END`）→ 人の本文。`o.origin` のターンと `/`・`$` で始まる本文には足さない。`steer` / `wake` の本文にも足さない。
- 見るのは送って `AFTER_KEEP_MS`（3 日）以内で、`far` も `after_done` も無い記録だけ。返答の行がまだの頼みには添えない。
- 添えるターン: 返答の行より後のターン完了のうち、人の入力で始まったもの（`humanTurn()`。届いたメッセージ・ループ・待ち・要約・空は人ではない）と、閉じた時刻をそのあいだに含むもの（ターンの始まりは入力の行、無ければ完了の `AFTER_TURN_SPAN_MS` 前）。送り元からのメッセージのターンは外す。閉じたあとに始まったターンも外す。
- 頼んだ番号（`askRefs()`）は本文の 1 行目の `#N` だけで、送る前から閉じていた番号は数えず、複数あれば全部閉じたら終わる（`closesOf()`）。閉じたかは `PrBrowser.refState()`（相手の remote のリポジトリ）で、待つのは `AFTER_GH_WAIT_MS` まで。間に合わない・引けない番号は開いている扱いで、3 日で止まる。マージせずに閉じた PR は終わりにしない。
- どこまで添えたかは `AgentMessage.after_at`、閉じたことまで添えたら `after_done`（`AgentMessages.setAfter()`）。`after_done` のあとも 3 日のあいだは頼みを見て、閉じる前に始まったターンは完了してから添える（「閉じました」は二度添えない）。起動できた（`202`）ときだけ書く。足したターンが失敗したら `rememberHanded()` の覚えから前の値に戻す。返答より前に閉じていた件は、添えずにその場で `after_done` にする。
- 塊は `splitHandedReplies()` が外す（`after` に件数。ターンと閉じたことの行）ので、画面・題名・フィードの宛先・↑ の履歴・本文の検索・記録を調べる道具・一言と案の入力・引き継ぎの判定（`isHandoffPrompt()`）・`sai_session` は人の本文を見る。

### トークンの歯止め（#311）

- 回数: `AgentMessages` が 1 ターン（送り元の `Replying.since`）に `AGENT_SEND_MAX`（3）回まで数える。**その場で送れるのがこの回数まで**で、超えた分は断らずに預かる（下の「上限を超えた送信を預かる」）。
- 連鎖: `launch()` がメッセージで起動したターンを `agents.launched(id, origin)` で覚えて、そこからは送らせない（連鎖 1 段。人の返信で起動し直すと忘れる）。
- 使用量: `usageRefusal()` が相手のエージェントの枠（`UsageStore.get()`。5 時間 `AGENT_USAGE_STOP_PERCENT` = 80%、週 `AGENT_WEEKLY_STOP_PERCENT` = 95%、Claude の `limited`）を見て `429`。戻った枠と取れない使用量では止めない。
- 読み直させる量の予算 `AGENT_TURN_READ_BUDGET`（300 万トークン）:
  - 相手の大きさは `ProgressReader.read()` の `context_tokens`。`shared/progress.ts` が transcript の assistant の `usage` の入力 3 つの和 / rollout の `token_count` の `last_token_usage.input_tokens` を拾う（`total_token_usage` は積算なので使わない）。
  - `AgentMessages.readInTurn()` に足していき、`budgetRefusal()` が超えるなら `429`。大きさが分からない相手は足さない。
  - `sai_sessions` と `sai_send` の返事にも出す（エージェントが小さい相手を選べるように）。
- 走り出したターンの費用の上限 `AGENT_TURN_MAX_BUDGET_USD`（50 ドル。#388）:
  - `launch()` の続き（`startTurn()`）が、`LaunchOptions.origin` があるときだけ `replyCommand()` の最後の引数に渡し、`claudeHead()` が `--max-budget-usd 50` を足す。`origin` が付くのは `sai_send`・預かった送信（`drainBacklog()`）・`/mcp` の `sai_send`・返答がそろって送り元を起こすターン・それらが預かりから回るとき。要約を挟むとき（#624）は要約のターンにも本文のターンにも付く。**人の返信（`POST …/reply`）・ループ・待ち・新しいセッションは `origin` を持たないので付かない**。
  - **権限のフラグとの関係**: `--max-budget-usd` は許可にも道具にも触らず、ターンを**早く終わらせる側**にしか働かない（一言の `claude -p` が道具・MCP を外して起こす #740 と同じ「足すのは減らす側だけ」）。
  - 運用者が `SAI_CLAUDE_ARGS` に自分の `--max-budget-usd` を書いていれば足さない（2 つ並べない。`--max-budget-usd=5` の形も見る）。その額は人の返信にも効く。
  - 上限は起動 1 回ぶんなので、メッセージで起きたターンに人がその場で足した指示（steer）や、そこへ足された返答も同じ上限の内側で走る。
  - 付くのは Claude の別プロセスの経路だけ。端末（tmux）に打ち込む経路・Codex（app-server / queue / `exec resume`）・OpenCode には同じ口が無い。
  - 当たったときの形（2.1.296 で実測）: 終了コード 1、`result` の行は `subtype: "error_max_budget_usd"`・`is_error: true`・`errors: ["Reached maximum budget ($<額>)"]`（当てたのは 0.0001 ドル。50 ドルのときの額の書き方は見ていない）・`terminal_reason: "budget_exhausted"` で、**`result`（本文）は無い**。`failureTail()` がこの `subtype` を見て `maxBudgetText()` の 1 行にする（額は `errors` の文から拾う。読めなければ額なし）。失敗は今までどおり `Replying.failed` に載り、送り元には `agentResult()` が `failed` で返す。
  - 比べられるのは**その 1 回の起動で使った分**で、`total_cost_usd`（セッションの積み上げ。#602）とではない。検査は API の呼び出しのあとなので、最後の 1 回ぶんは超える。**止まったターンでは Stop のフックが動かない**（記録には `UserPromptSubmit` の行だけが残る）。
- テストは `createApp` に偽の `UsageStore` / `ProgressReader` を渡す（本物は ~/.claude と ~/.codex を読む）。
- **宛先は id か呼び名**（#625）: `shared/agentMessages.ts` の `resolveTarget(targets, to)` が、id がそのまま当たればそれ、当たらなければ `targetNames()`（id・表示名・worktree 名 `repo`・`sessionLabel()`。前後の空白と大文字小文字だけ無視）の完全一致で探し、**ちょうど 1 つのときだけ**返す。引く範囲は今までどおり `agentTargets()` の中だけ。**送れないが居るセッション（素通し・別のマシンなど。アーカイブ済みは除く）に同じ名前があれば、送れる方が 1 つでも当てない**（第 3 引数 `blocked`。送れる相手だけで数えると、指していた方が送れないときに別の相手へ黙って届く。#662 のレビュー）。決まらなければ `targetRefusal()` が候補を並べた文を返す（複数 `409`・無し `403`）。`/mcp` の `sai_send` / `sai_suggest` は `mcpTarget()`（id は今までどおり全セッションから、名前は送れる・置ける相手の中からだけ。無いときに全リポジトリの一覧は並べない）。宛先の説明は `SEND_TO_ARG`。
- **着手の依頼は要約してから始める**（#624）: `agentSend` と `/mcp` の `sai_send` が `messageCompactOf()` → `shared/compact.ts` の `messageCompacts()`（画面と同じ `sendModes()`。着手の形のときだけ。相手の間があいて大きくても、着手の形でなければ要約しない（#761、2026-10-15）。指定 `AgentSendRequest.compact` があれば指定、ただし `canCompact()` でなければ要約しない）で決め、`launch()` に `compact` と `compactFrom`（**見出しを付ける前の文**。`compactPrompt()` はここから作る）を渡す。
  - 相手の大きさは予算の検査で読んだ `context_tokens` をそのまま使う（読み直しは増やさない）。予算に足す量も今のまま（要約の前の大きさ）。
  - 本文（見出し付き）は `launch()` が預かりの先頭に `origin` 付きで置くので、要約のあとに回る本文のターンも「メッセージで起動したターン」のままで、返答は `replyOf()` で引き当たる。要約が失敗すれば預かりが止まり、送り元には `failed` が返る（`agentResult()` の「預かりの先頭のまま止まった」）。
  - 相手が処理中・預かりが残っているときは `launch()` が今までどおり預かりに並べる（要約は挟まない）。
  - 返事の文は `shared/agentMessages.ts` の `sendHow()`、ツールの説明に足す文は `SEND_COMPACT_NOTE` / `SEND_COMPACT_ARG`（セッション同士の口と `/mcp` で同じ文）。

### 上限を超えた送信を預かる（#727）

- `POST /api/agent/send` は、1 ターンの回数（`AGENT_SEND_MAX`）か 1 ターンの読み直しの予算（`AGENT_TURN_READ_BUDGET`）を超える送信を `429` にせず**預かる**（応答は `202` で `held: true`。`message_id` は預かるときに決める）。預かりが残っている間は、あとから来た送信も後ろに並べる（追い越さない）。同じ送り元からの送信は 1 つずつ通す（`sendLocks`。ツールを並べて呼ばれても、どれも「まだ 0 回」を見ない）。**1 件だけで 1 ターンの予算を超える相手**は、預かっても 1 巡で送れないので今までどおり `429`。空の `items` は付いていないのと同じ。
- **預かる前に数える**: 宛先を全部引き当て、相手の使用量の枠と読み直す量（`progress.read().context_tokens`）を見てから、`requestRefusal()`（`shared/agentMessages.ts`）が依頼 1 つの上限を見る。依頼＝送り元のそのターンで頼んだ分（もう送った分 + 預かっている分 + 今回）で、上限は **`AGENT_REQUEST_MAX`（8 件）と `AGENT_REQUEST_READ_BUDGET`（600 万トークン）**。超えるなら 1 件も送らず・預からずに `429`（宛先ごとの量を理由に書く）。**仮の値で、変えるならこの 2 つの定数**（と巡の間 `AGENT_BACKLOG_ROUND_MS`）。
- 複数の宛先を 1 つの依頼として渡す形（body の `items: [{ to, text, compact? }]`。ツールでは `sai_send` の `items`）は、同じ道を通る: 全部を確かめてから、上から順にその場で送れる分を送り、残りを預かる。応答は `AgentSendManyResponse`（1 件ずつ `via` / `held` / `error`）。
- 人が止めている・受け取ったメッセージで回っているターン（連鎖）からは、預かりもしない（`AgentMessages.refusal(from, turn, Infinity)`。回数だけを見ない）。
- 送るのは `drainBacklog()`（`server/reply/agentRoutes.ts`）: **送り元のターンが終わってから**（`run.running(from)` の間は送らない）、1 巡に `AGENT_SEND_MAX` 件・`AGENT_TURN_READ_BUDGET` まで、巡と巡の間は `AGENT_BACKLOG_ROUND_MS`（60 秒）空ける。呼ばれるのはターンの終わり・画面のポーリング（`drainAll()`）・前の巡が掛けたタイマー（`unref()`）。送り方は `sai_send` と同じ `launch()`（相手が処理中なら相手の預かりに並ぶ。権限のフラグは足さない）で、送れたらいつもの記録に載る（`recordHeld()`。返答は送り元の画面と次のターンの頭に届く。1 ターンの回数・量 `sends` には足さない＝送り元がいま回している別のターンの数を潰さない）。巡の途中で呼ばれたら終わったあとにもう 1 回見る（`backlogAgain`）。立て直したあとは `BACKLOG_STARTUP_MS`（5 秒）後に、前のサーバが残した預かりを見始める。
- 送る直前にもう一度確かめる: 相手がまだ送ってよい相手か・相手の使用量の枠・相手が 1 件で 1 巡の予算を超えていないか。通らない 1 件・起動できなかった 1 件・途中で例外になった 1 件は、**捨てずに理由を付けて止める**（`haltHeld()`。エージェントには「預かった」と返してあるので黙って消さない。画面に「送っていません」と出て、`reply.log` にも残る）。止まった分は自動では送らず、人が「送信を止める」で捨てる。
- 置き場は `AgentMessages` の `backlog`（メモリと `agent-messages.json`）。**送る前に送りかけの印を書く**（`beginHeld()`）。印が付いたまま立て直されたものは、届いたか分からないので送り直さず、理由（`HALTED_ON_RESTART`）を付けて残す（画面に「送っていません」と出る。人が「送信を止める」で捨てる）。記録の済んだ預かりは読み込むときに捨てる。順番待ちの預かりはそのまま残り、立て直したあとの最初の巡で送る。
- 「返答が来たら起こす」（`wake`）は、同じ依頼の `wake` 付きの預かりが残っている間は起こさない（送り切って、その返答がそろってから 1 回）。
- 画面: 詳細の `agent.held`（`AgentHeldMessage`。古い順＝送る順）を `AgentActivityBar` が「預かり（N 番目に送ります）」で出し、見出しに「預かり N 件」を足す。**止める口は今までどおり「送信を止める」**（`POST /api/sessions/<id>/agent/stop`）で、預かりを全部捨てる（`dropHeldBy()`。応答の `cancelled` に数える）。
- tailnet の `/mcp` の `sai_send` は変えていない（回数は `McpSendLimiter` のまま、超えたら断る）。

### 記録

- `agent-messages.json`（`AGENT_MESSAGES_FILE`）に書き、立て直しても残る（#440）。中身は送った記録・止めたこと・1 ターンの回数と量・連鎖の印。tailnet から許可を聞かないモードの相手に送った記録には、送った時点のモード（`target_mode`。#922）も残る。

### 人が止める（#311）

- `SessionView` のチャットの末尾の `AgentActivityBar`。サーバが詳細の応答に `agent`（`agentActivityOf()`）を載せるのは送ったことがあるか止めているセッションで、**画面が枠を出すのは `shared/agentWaiting.ts` の `agentActivityShown()` が真のときだけ**（#823。返答待ち・預かり・失敗があるか止めている）。並べるのは `openMessages()`（返答ありを除く）と預かり。往復数・読み直させた量は `sentNear()` / `readNear()`（`AGENT_SENT_NEAR` = 2/3、`AGENT_READ_NEAR` = 1/2）を越えたときだけ。枠を出さないときの「送信を止める」は `SessionHeadActions` の `agentStop`（どちらも `AgentStopButton`）。
- 状態は `agentStatuses()`（#823。返答 → 失敗・止まった（`agentFailure()`）→ 生きている（相手の預かりに並んでいるか、相手がそのメッセージのターンを回している。`sai_sessions` の「頼まれ中」と同じ見方）なら返答待ち → 生きていないまま `AGENT_GONE_MS`（1 分。返答の行の遅れを待つ）返答が来なければ失敗。本文は引かない）。**失敗の印（`FAILED_TTL_MS` = 2 分）が消えても返答待ちに戻さない**。生きていないと見えた失敗は、端末に打ち込んだあと後の文に上書きされて見失っただけのこともあるので、`AGENT_GONE_SETTLE_MS`（1 日）までは返答を探し続け、来れば返答ありに戻す。返答ありと、1 日たった失敗は `agentSettled` に覚え、次からは行を舐めない。返答は `answeredIds()` で行を 1 回だけ舐め、読む日数はまだ決まっていないものの一番古い送った時刻まで（90 日ぶんを読まない）。その中でも**一番古い送った時刻（`ANSWER_SLACK_MS` = 5 分の余白つき）より前の行は見ない**。時計は `loopNow()`。`sai_wait`（`agentResult()`）の答え方は変えていない。
- 返答待ちの行の相手の状態（`to_why`）は `agentOccupied()`（`sai_sessions` の空きでない理由のうち、回っているターン・端末（`progress.read()` の `active`）・待ち・預かりだけ。git・PR は見ない）。**詳細の応答でだけ引く**（一覧のポーリングでは引かない）。別のリポジトリの相手（`far`）には付けない。
- 一覧の「返答待ち N」は `agentWaitingOf()`（`AgentMessages.senders()` の送り元ごとに、直近 5 件の状態と預かりを `agentWaitCount()` で数える）を `SessionsResponse.agent_waiting` に載せ、数を rev に混ぜる。見出しは詳細の `agent` を同じ `agentWaitCount()` で数える（`headTags()` の `agent_waiting`）。要対応（`pendingItems()`）には渡さない。
- 「送信を止める」は `POST /api/sessions/<id>/agent/stop`（同一オリジン）。`AgentMessages.stop()` により `refusal()` が真っ先に断り、`ReplyQueueStore.removeWhere()` がそのセッションから送られて預かりに並んでいた分（`StoredReply.origin` のメッセージの送り元で見る）を取り消す。相手でもう回っているターンは止めない。
- 送った・止めた・再開したは `agents.key()` を詳細の rev に混ぜる。
- 端末のセッションから送る・Codex / OpenCode から送る、は次（#310）。

### 依頼ごとの進み具合（#902）

- 送り元の **1 ターン = 1 つの依頼**として、そのターンで送った・預けた相手を束ねる。鍵は送った記録の `AgentMessage.turn`（と預かりの `HeldSend.turn`）＝送り元のそのターンの `Replying.since`。**新しい台帳は持たない**: 詳細の応答のたびに `shared/agentRequests.ts` の `agentRequests()` が、送った記録（`AGENT_MESSAGES_KEEP` の範囲。直近 5 件に限らない）・預かり・`agentStatuses()` の状態・`agentReplyRows()` の返答の行から組み立てる。`turn` の無い記録は束ねない。
- 状態は `held`（預かり）/ `pending`（返答待ち）/ `done`（返答あり）/ `failed`（失敗。預かりのまま止まったものも理由 `halted` を付けてここ）。`done` は返答の行が来たというだけで、成果を確かめたという意味ではない。
- `agentActivityOf()` に `requests`（返答の行の `ts` の表と、下の線）を渡したときだけ `AgentActivity.requests` を付ける（詳細の応答だけ。一覧・「送信を止める」の応答には付けない）。状態は直近 5 件と線より後に始まったターンの記録だけを `agentStatuses()` に 1 回で渡す（窓の外の古い記録まで渡すと、返答の来ないものが決まるまで、ポーリングのたびに古い日から行を舐め直す）。返答の行の `ts` は詳細の応答が `agent_replies` のために引いた `agentReplyRows()` の結果（窓で絞る前）から引き、行を舐め直さない。**返答のバブルを描いていないターンの依頼は載せない**: 線は `requestsWindowStart()` で、描いていない行（`recentRows()` が落とした行）のうち**ターン完了の行**の一番新しい時刻（それより後に始まったターンのターン完了の行＝カードの置き場所は必ず描いているので、入力の行を書かない Codex / OpenCode のターンも、入力の行だけが窓の外に落ちた 7 日の切れ目をまたぐターンも落とさない）。落としたターン完了の行が無ければ `requestsFloor()`＝読んだ日（`recentDates(days)` の一番古い日）の `Asia/Tokyo` の 0 時（送った記録は日数で切られないので、それより古い依頼を窓の中のバブルに付けない）。画面はこの線で重ねて絞らない。状態と返答の行の `ts` は `agentRequestsKey()` で詳細の rev に混ぜる。
- 別のリポジトリの相手（`far`）は呼び名と状態まで（直近の行と同じ）。
- 画面は `web/src/agentRequests.ts` の `placeRequests()` で置き場所を決める: そのターンの始まりの秒より**後の秒**の、このセッションの最初のターン完了の行のバブルの下（`Chat` の `renderAfterTurn`）。同じ秒は数えない（行の時刻は秒までで、前のターンのターン完了の行と同じ秒に次のターンが始まりうる。依頼したターンは送るまでに 1 秒より長くかかる）。いま回しているターン（`Replying.since` が同じ）の依頼と、ターン完了の行がまだ見つからない依頼はチャットの末尾（「別のセッションへのメッセージ」の枠の上）。カードは `RequestProgressCard`（`<details>`。見出しに件数と状態ごとの数、開くと相手ごとに相手の画面へのリンク・状態・返答のバブルへの `返答へ`）。**読むだけ**で、送る・頼み直す・止めるは置かない。返答ありでも返答の行の `ts` が無ければ「返答の行が見つかりません」と書き、飛び先を出さない。

### 成果の確認（#903）

- 依頼の進捗（#902）の上に作る。`shared/agentResults.ts` の `attachResults()` が、`agentRequests()` の結果の `done` の項目のうち、返答の行の本文が `resultNeedsCheck()`（GitHub の PR の URL・`PR #N`・`![名前](パス)`。仮の線）に当たるものに `result` を付ける。本文は詳細の応答が `agent_replies` のために引いた `agentReplyRows()` の結果から渡し、行を舐め直さない。
- 直したあとの成果: 返答のバブルの下からの返信（#700。`agents.followupsBy()` と `followupReplyRows()`）のうち、相手が同じで、`anchor` が今の成果の行と同じ返答のバブルにある（`sameBubble()`。画面は同じ相手の返答が 10 分より短い間で続き、間に自分の行・別の相手の返答が無ければ 1 つのバブルにまとめ、その下から送った返信の `anchor` はバブルの最後の行。日付（`Asia/Tokyo`）が変わっても分かれる。自分の行は `shared/chatBubbles.ts` の `rowMakesBubble()`（`toUtterances()` と同じ線。`web/src/chatBubbles.test.ts` が突き合わせる）でバブルを立てるものだけを、窓で絞る前の行から `selfTs` で渡す。画面はブラウザの時刻帯で日を切るので、別の時刻帯のブラウザから送った直しはずれうる）ものに返答があれば、成果はその行に移る（同じバブルの下に複数返っていれば一番新しいもの。`RESULT_CHAIN_MAX` まで鎖をたどる）。新しい返答が PR を名指ししていなければ前の PR を引き継ぐ。
- 確認の記録は `server/reply/resultChecks.ts` の `ResultChecks`（`result-checks.json`。(mtime, size) で覚え、書くのは tmp → rename を 1 本ずつ）。鍵は `checkKey(送り元, 相手, 成果の ts)` なので、直したあとの成果は別の鍵になり前の確認は付かない。持ち主は `createApp()` で、`createAgentRoutes()` に参照で渡す。
- 書く口は `PUT /api/sessions/<id>/agent/check`（`agentCheck()`）。同一オリジンのみ（`isCrossOrigin()`）。受けるのは相手（送り元が送ったことのある相手だけ）・時刻として読める `ts`・真偽だけで、パス・cwd は受けない。相手・CLI・GitHub には何もしない。
- `prs` は `resultPrs()`（URL と、相手の GitHub のリモートが分かるときの `PR #N`。`#N` だけは読まない）。別のリポジトリの相手（`far`）には付けない。画面は `prHash()` で SAI の PR 画面へ。
- rev: `agentRequestsKey()` に成果の `ts`・`checked_at`・PR を混ぜる。
- 画面: `RequestProgressCard` の項目の 2 段目（`resultLabel()`・返答へ・PR・`ResultCheckButton`）。見出しの `成果確認待ち N` は `uncheckedCount()`。要対応（`todoItems()`）には足さない。

### 新しいセッションの案を置く（`sai_start`。#892 の段階 1）

- ツールは `approve-mcp.ts` の `AGENT_TOOLS` の `sai_start`（名前は `shared/startDraft.ts` の `START_TOOL`）→ `POST /api/agent/start`（`server/reply/startRoutes.ts` の `agentStart()`）。送るのは送り元・名前・エージェント・最初の指示だけ。
- 置き手は `agentFrom()`（SAI が起こしていま回しているターン）。断るのは、送信を止めたセッション（`agents.isStopped()`）・待ちで起きたターン（`isWaitPrompt()`）・別のセッションのメッセージで回っているターン（`agents.refusal()` を回数の上限なしで）・ループの周（`loops.get(id).turn`）・素通しのモード（3 つを見る: いまのメタ（`replyModeOf()`。既定のモードは Claude にだけ当てる）・いま回っているターンを起こしたときのモード（`run.snapshot()[id].permission_mode`）・`SAI_CLAUDE_ARGS`（`skipModeInArgs(args, modeRefusesStartDraft)`）。どれかが `modeRefusesStartDraft()`（`bypassPermissions` だけ）なら断る。Auto mode は通す。ループ・待ちの `modeSkipsRules()`、`/mcp` の送信の `modeRefusesMcpSend()` とは分けてある。#896）・cwd の無い行・worktree を作る口（`addWorktreeTo`）の無い SAI。引数は `startDraftOf()`（`worktreeNameRefusal()`・`START_AGENTS`・`AGENT_TEXT_MAX_CHARS`）。
- **置くだけ**: `StartDraftStore`（`server/reply/startDrafts.ts`。`~/.agent-feed/start-drafts.json`、置いたセッションの ID ごとに 1 つ、24 時間と 200 件で捨てる）に書き、`reply.log` に長さだけ残す。git もプロセスも起こさない。
- 置き場とリポジトリは受けない。押したときに `POST /api/workspaces` がそのセッションの行の cwd から組むので、ほかのリポジトリ（`mayCross()` の組の先も）には作れない。同じ名前があるかは置くときには見ない（押したときに 409）。
- 一覧（`sessionsWithMeta()`）が `liveStartDraft()` を通ったものを `SessionSummary.start_draft` に載せ、`id:at` を rev に混ぜる。要対応は `todoItems()` の `start`（数えるぶんに入る）。
- 画面: 行は `TodoStartRow`（「開く」は `sessionStorage` の `START_DRAFT_PICK_KEY` に置いたセッションの ID を書いて `#/new` へ）。`NewSessionView` が読んだら消して `startDraftChoices()` から引き、`StartDraftBanner` を出す。押すと `startFromDraft()` が `api.addWorktree()` → `api.startSession()`（できた鍵）→ `api.startDraftAction()` の順に呼ぶ。始められなかったら、できた worktree を覚えて押し直しで使う。
- 片付けは `POST /api/sessions/<id>/start-draft`（`startDraftAction()`。同一オリジンのみ。`at` が同じときだけ）。
- 段階 2（`send` の capability がある呼び手が直接始める）は作っていない。`/mcp`（tailnet）には出していない（呼び手のセッションが無いので、置き場を決める行が無い）。

### 同じリポジトリのセッションを閉じる（`sai_archive`。#963）

- ツールは `approve-mcp.ts` の `AGENT_TOOLS` の `sai_archive`（名前は `shared/agentArchive.ts` の `ARCHIVE_TOOL`）→ `POST /api/agent/archive`（`server/reply/archiveRoutes.ts` の `agentArchive()`）。送るのは送り元と `ids`（id か呼び名）だけ。`/mcp`（tailnet）の `sai_archive`（#925。`archive` の capability・id 1 件）とは別の口で、書き方だけ `server/meta/meta.ts` の `archiveWithSnapshot()` を共用する（記録の件数の写しを付けてアーカイブ。消さない。新しい記録が届けば一覧に戻る）。
- 呼び手は `agentFrom()`（SAI が起こしていま回しているターン）。断るのは `sai_start` と同じ線: 送信を止めたセッション・待ちで起きたターン・別のセッションのメッセージで回っているターン・ループの周。素通しのモードは断らない（ターンを起こさず、戻せるため）。
- 引数は `archiveIdsOf()`（1〜`ARCHIVE_MAX`＝50 件。超えたら 1 件も閉じない）。宛先は、id がそのまま当たればそれ（送り元と `project` が違えば `other_repo`。呼び名は返さない）、当たらなければ同じ `project` のアーカイブしていないセッションから `resolveTarget()`（`sai_send` と同じ）。送り元の `project` が分からなければ全部断る。
- 閉じてよいかは `archiveSkipOf()` の 1 つ: 自分自身・別のマシン（`isRemoteHost()`）・リポジトリの PR の解説で使い回しているセッション（`explainSessions.sessionIds()`。#937 の自動アーカイブと同じ）を断り、残りは `sai_sessions` と同じ `agentHoldingsOf()` の答えで、`why` があれば断る（処理中・端末で作業中・待ち・預かり・頼まれ中・裏で動作中・未コミット・PR 前のコミット・PR を確かめられず・状態不明）。`pr`（マージ前の PR があるだけ）は閉じる。`unknown` でも作業ディレクトリが無い（`ENOENT`）ものは閉じる（worktree を消したあと。失うものが無い）。作業ディレクトリをほかのセッション（このマシンの、アーカイブしていないもの。リポジトリは問わない）と共有しているときは、git の状態から来る理由（`dirty` / `unpushed` / `pr_unknown` / `unknown`）を見ない（`sharedCwd`。その状態はそのセッションの作りかけとは言えない）。
- 応答は `{ archived, skipped }`（`skipped` は 1 件ずつ理由つき）。文は `archiveResultText()` が理由ごとにまとめる。`reply.log` には送り元と件数だけ残す。

## チャットルーム（#951）

外部エージェント（`muse` / `grokbot` / `dots`）と、ルームにだけ入る `duet`（#954）と人が書く共通のルーム。名前は `shared/room.ts` の `RoomAgent`（`ExternalAgent` に `duet` を足したもの。`sai_record`・セッションの一覧・返信の決まりは `ExternalAgent` のまま）で、画面の表示名と頭文字は `web/src/roomLog.ts` の `ROOM_ONLY_LABEL` / `ROOM_ONLY_INITIAL`。決まりは `shared/room.ts`（純粋関数）、置き場は `server/room/room.ts` の `RoomStore`（`room.json`）、画面の口は `server/room/roomRoutes.ts`、MCP のツールは `server/mcp/roomTools.ts`。起こしは `shared/roomWake.ts` の判定と `server/room/roomWake.ts` の `RoomWake`。

- **投稿者はサーバが決める**: MCP は capability の `room_as`（`McpAccess.roomAs`。2 つ以上なら空にして断る）、画面は `human`。`access.caller`（ログイン名）は人の端末と同じなので使わない
- **エージェントの端末（`isRoomDevice()`）には `/mcp` しか使わせない**（#953）。人と同じログインで REST にも届くので、`app.ts` の入口で、タグ付きの端末の 401 の直後に全部 403 にする（読む口・静的ファイルも）。断らないと「人」として書けて、エージェントだけで続く上限も戻せるうえ、`send` が無くても返信や新しいセッションでターンを起こせる。`room_as` の値が読めなくても当てる
- **`room` はループバックに出さず、`read` / `send` にも含めない**。`initialize` の説明にも `room` がある相手にだけ書く
- ルームから `launch()`・`sai_send`・案の置き場・一言・Jev を呼ばない。`~/.agent-feed/reply.log` には投稿したことと字数だけで、題名と本文は書かない
- **起こし（Webhook）**: URL と鍵が揃った `room_as` だけ、新しい投稿のあとに合図を送る。環境から組むのは `main.ts` の `roomWakeFromEnv()` だけで、`createApp` の既定は送らない。送るのは `event: "room.wake"` のメタデータ（`wake_id`・`room_as`・`thread`・`cursor`・`reason`・`last_author`・`at`）で、本文も題名も載せない。自分の投稿・消した投稿・閉じたスレッドでは送らない。止まっているスレッドは人の投稿のときだけ。人の投稿か、本文の `@<room_as>` / `@all` で送る。最初の 1 回はすぐ送り、そのあと 60 秒はまとめ、1 時間に 10 回まで。同じスレッドの 5 分待ちは `mention` だけに当て、人の投稿はライブの会話なので待たない。起動時は有効になった名前だけを `reply.log` に書き、URL と鍵の片方だけ・HTTPS 以外は値を出さずに警告する。`fetch` は `redirect: 'error'` と 15 秒の時間切れ。HTTPS 以外は受けない。URL・鍵・Authorization はログに出さない。送れなくても投稿の口は成功のまま
- **塞げていないこと**: ルームの指定（`room` / `room_as`）が無いタグなしのエージェントの端末は、人の端末と見分けられず、`send` が無くても画面の口を直接叩ける（#953 で断るのはルームの指定がある端末だけ。grant に IPv4 か IPv6 の片方しか書いていないときの、もう片方も同じ）。ルームを読めて `send` も持つエージェントは、自分で `sai_send` を呼んで中身をセッションに渡せる（ツールの説明と返す中身の `note` で止めているだけ）。同じマシンの同じユーザーのプロセスは、`room.json` と画面の口に直接触れる
- `RoomStore` の変更は `mutate()` で 1 本ずつ流し、一時ファイルから rename で置き換える（追記にすると、消した本文がディスクに残る。一時ファイルの名前は `room.json.tmp` に固定し、途中で落ちて残っても次の書き込みが上書きする）。書けてからメモリを差し替える。読み書きの前にファイルの署名（inode・mtime・サイズ）を見て、違えば読み直す。比べるのは署名を待った後の値で、書く側は並行の読みに相乗りしない（古い中身に足して書かないため）。2 つのサーバがまったく同時に書く場合までは守らない（書くのは 1 台だけの前提）。検査（1 時間の件数・続いている数）も同じ列の中で見るので、同時に書いても超えない
- カーソルは `seq`（`next_seq` は戻さない）。`client_id` は投稿者ごとで、上限や閉じたスレッドの検査より先に見る。既読の印は全体（`all`）とスレッドごとの 2 つを持ち、進んだ方で見る。`sai_room_read` の `ack` は `roomAck()` が決め、**返していない未読が同じ範囲のそれより前に残っていれば `null`**（`after` / `since` / 件数のどれで絞っても同じ判定。そのまま既読にすると、一度も見せていない投稿が未読に出なくなる）

## tailnet から MCP で呼ぶ口

### 口とツール

- `POST /mcp`。Streamable HTTP の最小で JSON を 1 回返すだけ。
- JSON-RPC は `server/mcp/protocol.ts` の `handleRpc()`（`initialize` / `ping` / `tools/list` / `tools/call`）、ツールの中身は `server/mcp/mcpRoutes.ts` の `mcpTools()`（`sai_sessions` / `sai_session` / `sai_progress` / `sai_usage` / `sai_reviews` が読む、`sai_suggest` が案を置く、`sai_send` / `sai_wait` が送る・待つ）。
- `sai_sessions` の 1 行には、待ちと最後の記録の時刻も載せる（#323）。待ちは画面と同じく、端末で人が答えたぶんは `settleWaiting()` で畳み、返信中の答え待ちの承認 `approvalsNow()` も足す（1 行目だけ）。

### 誰に何を許すか

- tailnet の ACL（grants）で決める。`server/mcp/access.ts` の `mcpAccess()` が `tailscale whois` の最上段の `CapMap` にある `MCP_CAP`（`github.com/naturalclar/sai/cap/mcp`）の `tools` / `origins` / `unattended_projects`（#922）を読む。`unattended_projects` は `normalizeProject()` で `owner/repo` の形だけを小文字にして `McpAccess.unattendedProjects` に集める（ループバックと capability の無いユーザーは空）。Serve の `Tailscale-App-Capabilities` ヘッダは見ない（identity と同じく whois で引き直した値だけ）。
- ループバックと tailnet のユーザーは `read` と `draft` が既定、`send` は capability、タグ付きの端末は capability だけ（無ければ 403）。
- `Origin` は無ければ（CLI）通し、あれば capability の `origins` に書いたものだけ。CORS もそれにだけ返す。

### 送る

- #310 の口に乗せる: 見出しは `deliveredFromTailnet()`（`isDeliveryOf()` / `replyOf()` がそのまま返答を探せる形）、`launch()` に `queue: true` と `origin`（受け取ったターンから先へ送らせない）、返答は `agentResult()`。
- 回数は `server/mcp/sendLimit.ts` の `McpSendLimiter`（呼んだ人ごとに 10 分 5 回。`mcp-sends.json` に残る）。
- 使用量の枠（`usageRefusal()`）と読み直させる量の予算（`budgetRefusal()`）は #311 の口と同じものを見る。予算の「1 ターン」の代わりは `McpSendLimiter.windowKey()`（10 分の区切り）で、`AgentMessages.record()` / `readInTurn()` にその鍵で載せる。
- 許可を聞かないモード（`bypassPermissions` / `auto`）のセッションには、呼び出し元の `unattended_projects` に相手の `project` があるときだけ送る（#922。`mcpSendRefusal(s, byDefault, access)` が `modeRefusesMcpSend(mode, unattendedListed(access, s.project))` で断る。断りの文にモードの名前を出す）。ループ・待ちの `modeSkipsRules()` と `sai_start` の `modeRefusesStartDraft()` の線は変えていない。
  - モードは `unattendedModeOf()` が `sai_start`（#896）と同じ 3 か所で見る: いまのメタ（`replyModeOf()`。既定のモードは Claude にだけ当てる）・いま回っているターンを起こしたときのモード（`run.snapshot()[id].permission_mode`）・`SAI_CLAUDE_ARGS`（`skipModeInArgs()`。Claude だけ）。
  - 送れたら `AgentMessage.target_mode` に送った時点のモードを残し（許可を聞かないモードのときだけ）、`reply.log` の行と `sai_send` の返事にも出す。
  - `sai_sessions` の「送れない」と `mcpHoldingsOf()` の空きは、呼び出し元の `access` で `mcpSendRefusal()` を引く（呼び出し元ごとに変わる）。送れる相手が許可を聞かないモードなら「（許可を聞かないモード: …）」を付ける。
- 起こすターンには #311 の口と同じ費用の上限（`AGENT_TURN_MAX_BUDGET_USD`。#388）が付く（`origin` があるので）。
- `sai_wait` は最大 120 秒で返し、まだならもう一度呼ばせる。
- 返答を引く行は `rowsNow()`（#614。ターン完了の行が落ちた・本文が空だったターンは、transcript から補った行が返答になる。→ [progress.md](progress.md#落ちた返答を-transcript-から補う614)）。
- 送り元は `mcp:<ログイン名>` として記録し、本人だけが待てる。

### 案を置く（`sai_suggest`。#565）

- 範囲は `draft`。**`launch()` も預かりも通らない**（ターンを起こさない）。`server/mcp/suggestions.ts` の `SuggestionStore` が `<feed dir>/suggestions.json` に宛先ごとに 1 つ置き（上書き）、`reply.log` に 1 行残す。
- 断るのはアーカイブ済みと `replyBlockedReason()` が理由を返すもの（入力欄が出ない）だけ。**別のリポジトリ・素通しのセッションにも置ける**（`mcpSendRefusal()` は使わない。送るのは人）。本文は `AGENT_TEXT_MAX_CHARS` まで。
- 出すかどうかは `shared/managerDraft.ts` の `liveManagerDraft()`: 置いてから `MANAGER_DRAFT_TTL_MS`（24 時間）以内で、置いた時刻より後のそのセッションの行に、人の入力が無いもの（`inputSinceDraft()`: 入力の行＝`resume` で `user_text` のあるものが 1 本でも来たら、ターン完了の行は `user_text` のあるものだけ数え、1 本・置いたときにターンが回っていたら＝`busy` 2 本で「来た」。自分で起きたターン（`<task-notification>`）は `record.py` の `last_user_text()` が空にするので数えない）。行は `sessionsWithMeta()` の窓のものを使い、窓が 1 日なら 2 日ぶん読み直す（24 時間は日付を 2 つまたぐ）。`sessionsWithMeta()` が `manager_draft` に載せ、**いま出している案の (id, at) を rev に混ぜる**（ファイルの (mtime, size) だと 24 時間が過ぎて消えたときに rev が変わらない）。ファイルから物理的に消すのは、捨てる・入れた（`take()`）と、次に置いたとき（`put()` が 24 時間を過ぎたものと 500 件を超えたものを捨てる）。
- 捨てる・入れたは `POST /api/sessions/<id>/suggestion`（同一オリジンのみ）。`at` が今のものと同じときだけ取り除く（画面が古い案を見ている間に置き直された新しい案を消さない）。
- 画面は `web/src/replySuggest.ts` の `suggestionFor()` が出どころを決め（打ちかけ > `manager` > `next`）、`ReplyBox` が `ManagerDraftCard` を入力欄の上に出す。入れた・捨てたものは次のポーリングで消えるまで `ReplyBox` の中で伏せる。
- `sai_sessions` の 1 行には `（案を置いてある）` を付ける（Manager が置き直すかを人に聞けるように）。

### 中継（`feed/mcp/sai-mcp.mjs`）

- 呼ぶ側のマシンに置く stdio の中継。依存ゼロ・Node 18+。URL を 1 つ引数に取り、stdin の JSON-RPC を `/mcp` に POST して応答を stdout に書くだけ。
- `initialize` で決まった版と `Mcp-Session-Id` を以後に付け、SSE の応答も読める。ツールも認可も SAI 側が決める。
- 型は `feed/mcp/sai-mcp.d.mts`（`sai-mcp-tsnet.ts` とテストが TypeScript から `createBridge` を使う分だけ）

### 同じマシンのエージェント用の中継（`feed/mcp/sai-mcp-tsnet.ts`）

- tsnet-node の `TsnetServer`（`hostname` / `dir` / `advertiseTags` / 初回だけ `authKey` = `TS_AUTHKEY`）でノードを立て、`runRelay()` が `up()`（`--up-timeout` 秒で諦める）→ `status()` を `tagProblem()`（`BackendState` が `Running` で `Self.Tags` に `--require-tag`）で確かめてから stdin を読む。送るのは `createBridge()`（`sai-mcp.mjs` と同じ）に `guardedFetch()` で包んだ `ts.fetch` を渡したもの。**送るたびに `status()` を確かめ直し**、外れていればその要求はエラーで返す（remote-control の子として何日も動くので、途中で人のログインで入れ直されたノードに送らない）
- `tsnet-node` は `main()` の中で動的に読む（テストはこのファイルを読んでも libtailscale を読まない）。`disableLogUpload()` でログを Tailscale に上げず、`logger` の `user` の行だけを `userLogLine()` を通して stderr に出す（ログイン用の URL は出さない）。stdout は MCP の配線
- `--state-dir` は `0700` にし、`acquireLock()` が state dir の中の unix ソケット `relay.lock` を listen して 1 プロセスに限る（listen は 1 つしか成功しないので、同時に起動しても片方だけ。落ちて残ったソケットは繋がらないので取り直す。消すのは確かめる前後で同じ inode のときだけ）。`stopOnSignal()` が SIGTERM / SIGINT / SIGHUP でノードを閉じ（5 秒で諦める）、ロックを外して終わる
- **The lock socket also accepts one post per connection** (`handover()`). `parseHandover()` reads a single `{"post":{title,text,client_id}}` line and keeps only those three strings. They are sent as a `sai_room_post` `tools/call` through `guardedFetch()`, and SAI's response goes back as one line. A post that arrives before the node is up waits for `onReady` from `runRelay()`. A connection that closes without writing (the `lockHeld()` check) is ignored. Raw JSON-RPC is not accepted, so that reading the room is not opened up locally (the state dir is `0700`, so only the same user can connect). If another relay holds the lock at startup, `acquireLockSoon()` waits up to 20 seconds: a one-off relay started by `sai-room-post.ts` normally ends within seconds, so an agent that overlaps with it is not turned away. It still is if joining the tailnet takes longer than that
- **`feed/mcp/sai-room-post.ts`** hands a post to that socket. If nobody is listening, it starts the relay as a child on the same state dir first. If the relay closes midway (a one-off relay started for another post, or an agent restart), it tries up to two more times, which is safe because the `client_id` is the same. When SAI refuses a `client_id` that is already used, the result is `already`. `TS_*` environment variables are not passed to the child. It holds no content, schedule or source
- `--up-timeout` は 1〜86400 の整数の秒（`AbortSignal.timeout` は整数のミリ秒で、約 24.8 日を超えると 1ms に丸められるため）
- 外から叩ける口は作らないが、`status()` は tsnet-node の `localAPI()` 経由で tsnet の Loopback（`127.0.0.1` の空いたポートに LocalAPI と SOCKS5。プロセスの中だけにある資格情報が要る）を開く
- `koffi`（tsnet-node の FFI）の install のスクリプトは `pnpm-workspace.yaml` の `allowBuilds` で通す
- 雛形は `feed/mcp/duet/`（`settings.json` = Claude Code の `CLAUDE_CONFIG_DIR` に置く設定でルームの 4 つと `CronList` だけ許可し、`CronCreate`・`CronDelete` は毎回人に聞き（ルームの投稿に釣られて作った予定は、あとで直接の頼みに見えるため）、claude.ai のコネクタ・プラグイン・`claude-code-remote`・`claude-artifacts` と、外へ届く・仕事を始める組み込みの道具を外す、`room-CLAUDE.md` = 作業フォルダの `CLAUDE.md` にする文。リポジトリの中では `CLAUDE.md` の名前にしない）
- **見回り**（決めた間隔で duet が自分で未読を読む）は、そのセッションの `CronCreate` が「見回り」の 1 語を流すだけで、手順・返事をする線・「余程のもの」・返事を続けすぎない決まりは `room-CLAUDE.md` に置く（予定の文に決まりを入れると、直しても組み直すまで古いまま動くため）。同じ投稿に 2 回返さないよう、`client_id` を返す相手の投稿の id から作らせる（`RoomStore.post()` が重なりを断る）。`Skill` と `ScheduleWakeup` は断ったままなので `/loop` は使わない
- **Asking the go-between** is also only text in `room-CLAUDE.md` (「Requests for work」); SAI has no notion of a go-between. The `client_id` of a question is `ask:<id of the request>`, so `RoomStore.post()` refuses a second question about the same request. A hand-over (「依頼」) leaves no trace in the room, so not writing it twice depends on the ids in the session's earlier reports. `Rules version` at the top only shows whether the session loaded the file: raise it when the rules change

### テスト

- `server/mcp/mcp.test.ts`（whois を差し替えた本物の `createApp`）と `server/mcp/bridge.test.ts`（中継を子プロセスで立てる）。同じマシンのエージェント用の中継は `server/mcp/tsnetRelay.test.ts`（tsnet のノードは偽物の `TsnetLike`、`/mcp` は偽の HTTP。本物の tailnet に入るところは docs/tailnet.md の手順 3・5 で手で確かめる）。
- `server/mcp/roomPost.test.ts` covers `sai-room-post.ts` and the socket (the room is a real `RoomStore` in a temporary folder).
