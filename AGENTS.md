# AGENTS.md

The entry point for agents that work in this repository (Codex, OpenCode and others). The rules and the map of the parts are in [`CLAUDE.md`](CLAUDE.md), and the details are in `docs/`; they are not repeated here.

## Language

**Write what goes into this repository in English**: code comments, test names, log and error messages, UI text, docs, commit messages, and the titles, bodies and comments of issues and PRs.

- **Most of the repository is still in Japanese. Translate only what you are changing.** When you rewrite a comment, a paragraph or a list item, write it in English and leave the rest alone, so that a PR doesn't fill up with translation. A small fix inside a longer Japanese passage can stay in Japanese. Translating existing text is a PR of its own
- **UI text**: write new and changed text in English. If only a few other strings share its menu or dialog, translate them too, so that it doesn't end up mixed
- **Don't translate Japanese that something matches on** as a side effect of another change: strings that code compares or parses, text already saved in `~/.agent-feed`, and the headings and phrases quoted in Japanese below. Change those together with everything that reads them
- **This rule is not about talking to people.** Reply in the language the person uses. The text that SAI asks a model to write for the person (the one-line digest, the suggested next message, the PR brief) stays in the language its prompt asks for

## SAI is only the connection

SAI shows sessions and connects agents: the room, its tools, who may use them, and the relays. **What goes on at either end of the connection stays out of this repository**, in every form: code, config, templates, tests, docs, `docs/history/`, issues and PRs. "Agent" here means one that connects from outside, through the room or `/mcp`. The CLIs whose sessions SAI runs (Claude Code, Codex, OpenCode) and the rules and skills for working on this repository aren't covered.

- **How one particular agent behaves**: its instructions, when it reads the room, whom it asks, what it answers, how it hands work over
- **How its owner works**: who brings their requests, what needs their yes, their schedule and tasks
- **Settings of the agent's own program**: which tools it may use, its permissions, its other connections
- **Outside services that agents use** (mail, calendars, issue trackers): what they hold, how to read them, what to report from them

**Would someone who clones SAI and connects a different agent need this line?** If not, it belongs with whoever runs that agent. Don't leave a summary, a reason or a pointer to it here either. If a task needs both, put only the connection part in the PR and say in your report what you left out.

These are fine: rules SAI enforces for every agent (limits, who counts as the author), how to connect an agent, and an agent's name as an example. A few agent names are still fixed in the code; don't add behavior that depends on which one it is.

## Showing an image in SAI (#704)

- **Write `![name](path)` in the body of your reply.** Saying that you attached it, or only opening it with `view_image`, may not show it on the SAI screen the person is looking at
- Put the file in **`.screenshots/`** (at the root of the repository; it is in `.gitignore`, so it won't be committed)
- **Don't use `/tmp` or `web/dist/`.** SAI only serves PNG, JPEG, GIF and WebP files inside the working directory, and `pnpm build` recreates `web/dist/` and deletes what was there

## Keep large output out of the context (#688)

Once output is in the context, every later call in that session sends it again.

- **Run the pre-commit checks with `bash scripts/suite.sh`** (`--build` also builds). Each step that passes prints one line, a failure prints only the tests that failed, and the full output stays under `log=`. Don't run plain `pnpm test`. Rerun a single failed test with `node --test --test-name-pattern="…" <file>`
- **When you go through several issues or PRs, list them without their bodies** (leave `body` out of `--json` for `gh issue list` and `gh pr list`). Read the body only of the one you decided to read (`gh issue view <number>`)
- Don't call `/api/sessions` or `/api/feed` on the local server with plain `curl` (each returns tens of thousands of characters). Select the fields you need, or use `pnpm feed`
- Don't read a long file from the top. Search first, then read only the range you need

## Asking another session (#761)

The session you write to rereads its conversation before it starts working. That rereading is most of the cost, so what matters is whom you ask and when.

- **Among the idle sessions, choose one that has little to reread and whose last turn was recent** (each row of `sai_sessions` shows both)
- **When you hand over a different issue from the last one, have the session compact first, or use a new session.** Make the first line exactly `#N に着手してください。` (SAI matches this Japanese phrase) and start the explanation on the second line; that compaction drops the details of the previous work. If the text doesn't start that way and you pass `compact: true` to `sai_send`, the compaction keeps the content of the recent work
- **Put everything you want from the same session into one message** (it rereads its context for every message)

## Writing down decisions (#762)

When something can't go on until a person decides, write it **as a list under a fixed heading**. `pnpm decisions` reads only these headings and lists what is still undecided. A different heading isn't picked up, and without a list only the first line is shown.

The issue headings, `決めること N` and `おすすめ` are matched as they are, so write them in Japanese exactly as below and the text around them in English.

- **Issue body**: a **numbered** list (`1.` `2.` …) under `## 決めること` (to decide). If you recommend something, put `(おすすめ: …)` in that item, in one short sentence
- **Once decided, comment on that issue** with `## 決めたこと（YYYY-MM-DD）` (decided), and **name the number that was decided** by starting the item with `決めること 2: …`. Writing `（決めること 2）` in the heading or at the end of the item also works. Without the number, or with the number only in the middle of a sentence, the item isn't read as decided and stays on the list
  - Don't put anything on hold among the decided items. List what is still open under `### まだ決めていないこと` (not decided yet) in the same comment, with its number (`決めること 3`) if it comes from the issue body, or as it is if it is new
  - Don't refer to another issue's `決めること` in the heading
  - Don't use words such as 未決, 未定, 保留 or まだ決めていない above `### まだ決めていないこと`: one of them makes the tool ignore every decision in that comment. It doesn't know the English equivalents, so an item that says "on hold" after its number is read as decided
- **PR body**: list what you want a person to decide under `## For the owner to decide` (write "None" if there is nothing). The older heading `## 人が決めること` is still read. List values you chose provisionally under a separate heading
- **When an issue is closed with something still undecided**, list it in the closing comment under `### 決めないまま閉じること` (closed without deciding), or write "None" there. For a closed issue only this heading and `### まだ決めていないこと` are read
- Make the first line of each item enough to tell what has to be decided (the list shows only that line and the recommendation, cut at 100 and 80 characters)
- The section "Leave names out" below applies here too: no session names, real worktree names or names of other repositories
- To see what is still undecided, use `pnpm -s decisions` instead of reading the issues one by one

## Reporting finished work (#782)

The one-line digest in the SAI list is made only from the text of your report. If the report has only numbers, SHAs and CI results, the digest stops at "merged" or "opened a PR", and the reader can't tell what changed.

- **Start a report of finished work with what changed for the person who uses it** (what they can do now, what was fixed, what no longer appears). Numbers, SHAs, CI and cleanup come after that
- **Don't report something as done before it is in.** If you have only opened a PR, say what will change once it is merged
- If nothing changes for the user (internal cleanup, tests, docs only), say so. Don't make up a change

## Wait for the person to say "merge" (#581)

- **Open the PR, then stop without merging.** You may go on without waiting only when 「マージまで」 (go as far as merging) is written in the person's request
- Even then, don't skip the steps in `/merge` (a review by another pair of eyes, the fixes, another review of the fixes, a comment on the PR; at most 2 re-reviews, and if something is still open at that limit, stop and hand it back to the person, #802). **Hold any PR that touches permissions, sending, or anything that reaches outside** (hold it if `bash scripts/merge-scope.sh <number>` prints `scope=hold`; if in doubt, hold it). `.claude/skills/merge/SKILL.md` is the authoritative list of conditions

## Leave names out

- **Don't write a session's name (its display name in SAI) in committed files, commit messages, issues or PRs.** Write "session A", "session B". The same goes for made-up names in tests
- **Don't write real worktree names either.** Write something like `dev-worktree-a` (many of them come from session names)
- **Don't write the names of other repositories either.** Write "repository A" (`repo-a` in identifiers and paths). This repository's own name is fine
- When you copy a real reply or input as an example, also leave out home directory paths, email addresses and work ticket numbers (rewrite the content)
