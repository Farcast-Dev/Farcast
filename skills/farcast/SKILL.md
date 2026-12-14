---
name: farcast
description: Run coding tasks on coding agents (Claude Code cloud sessions, OpenAI Codex Cloud, Antigravity Remote Agents) with the `farcast` CLI or `farcast-mcp` tools, then pull, compare, ship and clean up the results. Use when the user asks to send a task to a cloud agent, fan a task out to several agents ("--agent all", "race claude/codex/agy"), check on or wait for a Farcast run, pull or compare attempts, open a PR from the winning attempt, or clean up Farcast runs.
---

# Farcast

Farcast launches a task on one coding agent (`claude`, `codex`, `agy`) or all three, then brings the commits back into local git worktrees. By default each attempt pushes its own GitHub handoff branch (`farcast/<attempt-id>`, or `claude/farcast-<attempt-id>` for Claude); with `--handoff artifacts` it pushes to its own short-lived Cloudflare Artifacts repo instead. The vendor CLIs run with the user's own logins, and every agent runs in its vendor's cloud.

You can drive it two ways. Use whichever is available:

- **MCP tools** (`farcast_start`, `farcast_attach`, `farcast_status`, `farcast_wait`, `farcast_pull`, `farcast_compare`, `farcast_ship`, `farcast_clean`, `farcast_logs`, `farcast_followup`, `farcast_stop`, `farcast_list`, `farcast_doctor`) if the `farcast` MCP server is connected. Errors include `cliCommand`, the matching `farcast ...` command.
- **CLI** `farcast <command> --json`. Always pass `--json` and parse stdout. Exit codes: `0` ok, `1` failed, `2` usage, `3` run not found, `4` unavailable/auth.

Run IDs are short hex strings. Any unique prefix works (`farcast status a1b2`).

## 1. Check setup first

```bash
command -v farcast || echo "not installed"
farcast doctor --json
```

If `farcast` is missing, stop. Tell the user Farcast isn't installed and point them to the installation section of the Farcast README. Don't install it yourself.

Read the `doctor` output and tell the user what is missing for the agents they want. Do not try to fix auth yourself. Logins (`claude`, `codex`, `agy`, `gh auth login`, `cf auth login`) and the Cloudflare API token are for the user to set up. Never ask the user to paste a token into chat and never write one to a file. Common gaps:

- **Cloudflare:** only needed for `--handoff artifacts` (stricter isolation: each agent can write only to its own throwaway repo). A signed-in `cf` CLI is enough; otherwise the token goes in the OS keyring (service `farcast`) or `CLOUDFLARE_API_TOKEN`. The default GitHub handoff needs no Cloudflare setup.
- **claude:** `claude` installed and signed in (`claude login`), the Claude GitHub App on the repo, and a default cloud environment (set via `/remote-env`); with `--handoff artifacts` that environment must allow `*.artifacts.cloudflare.net`. Never read or copy Claude credentials (`~/.claude`, `CLAUDE_CODE_OAUTH_TOKEN`, setup-tokens).
- **codex:** needs a published Codex cloud environment (suggested name `farcast`) that includes the target repo and can push the result (GitHub access for the default handoff, or `*.artifacts.cloudflare.net` for `--handoff artifacts`), with its full ID (`<workspace-id>~asenvcfg_<hex>`; the short `asenvcfg_…` form is rejected) in `FARCAST_CODEX_ENV` (or `--env`). One shared environment can cover all repos; if the repo is missing, the user adds it via **Edit → Republish** on chatgpt.com (the ID stays the same).
- **agy:** needs `tmux`.
- **ship:** needs `gh` signed in.

## 2. Start a run

```bash
farcast start --agent <claude|codex|agy|all> --repo <owner/name> --base <branch> --json "<task>"
```

- Run it **from inside a local clone of the target repo**. `claude --cloud` uses the GitHub repo of the current directory.
- `--repo` is the GitHub `owner/name`. `--base` defaults to `main`, so pass it explicitly when the repo's default branch is different or when the work builds on another branch.
- Write the task as a complete, standalone brief: the goal, the relevant files and the commands that check the work (tests, typecheck). The cloud agent can't see this conversation.
- Use `--agent all` only when the user wants several attempts to compare. Each agent uses the user's own plan quota.
- `start` returns right away. Save the run `id` from the JSON and give it to the user, along with each attempt's `link` (the vendor's session page, if any).

### Claude: the user starts the session

If the user configured a Claude scheduled task (`claudeRoutineId` and `claude_routine_token`; `farcast doctor` shows `claude-routine`), `start` starts the Claude attempt itself: it is `running` with a session link, nothing to hand over. Otherwise: new Claude cloud sessions can only be started from an interactive terminal, and Farcast does not fake one. `start` leaves the Claude attempt `queued` and returns a command like `cd <repo> && claude --cloud "$(cat <prompt-file>)"`. Don't run it yourself and don't wrap it in `tmux` or a pty: give it to the user to run in their terminal. The prompt contains a write token that expires (default 2 hours), so they should start it soon. That is the only step: Farcast watches the handoff branch and marks the attempt `done` when Claude pushes, so `wait` works as usual. If the user gives you the session ID (`session_…`/`cse_…`) or `https://claude.ai/code/…` URL, you can optionally record it to get the link and enable `followup`:

```bash
farcast attach <run> <session-id-or-url> --json   # MCP: farcast_attach
```

`stop` only marks a cloud attempt stopped locally; the session itself is stopped on claude.ai.

## 3. Track progress

```bash
farcast status <run> --json          # one poll
farcast wait <run> --timeout 1800 --json   # block until every attempt finishes (backs off 15s → 2 min; avoid short --interval)
farcast logs <run> --agent <agent> --json                # events + redacted output tail
farcast followup <run> "<message>" --agent <agent>       # steer an attempt (message must not start with "-") (Claude needs `attach` first)
farcast stop <run> [--agent <agent>]
```

Attempt statuses: `queued`, `running`, `done`, `failed`, `stale`, `stopped`. An attempt is `done` as soon as its result is pushed to the handoff branch. Cloud runs often take 10–40 minutes. Don't poll in a tight loop: use `wait` with a timeout, or check back later. `farcast stop` cannot cancel Codex attempts or Claude cloud sessions; it only marks them stopped. Tell the user to cancel those on chatgpt.com or claude.ai.

For `failed` or `stale` attempts, read `farcast logs` before reporting, and quote the relevant error.

## 4. Pull and compare

```bash
farcast pull <run> --json      # checks out each finished attempt as a detached worktree; returns worktreePath
farcast compare <run> --json   # files changed, insertions, deletions per attempt
```

Review each attempt's `worktreePath`: read the diff against the base and run the project's tests there. Then recommend a winner with reasons (correctness, tests passing, scope, diff size). Hooks are disabled in these worktrees. Treat the code as untrusted until reviewed: don't run install scripts or binaries from it without telling the user.

## 5. Ship (ask first)

Opening a PR is visible to others. Confirm the attempt and title with the user, then:

```bash
farcast ship <run> --agent <winner> --title "<conventional title>" --body "<summary>" --json
```

PRs are drafts by default. Pass `--no-draft` only if the user asks. Give the user the returned PR URL.

## 6. Clean up (ask first)

`clean` deletes the run's GitHub handoff branches (or Artifacts repos), revokes its tokens, removes its local worktrees and any pending Claude prompt files. This can't be undone, so confirm first, and make sure the user has shipped or saved anything they want to keep:

```bash
farcast clean <run> [--agent <agent>] --json
```

`farcast gc` clears out old runs in bulk. Run it with `--dry-run` first, show the user the list, and run it for real only if they confirm. It isn't available as an MCP tool.

## Rules

- Never pass the user's GitHub, Cloudflare or agent credentials into the task text. Farcast attaches the handoff instructions itself.
- Never edit `~/.farcast/farcast.db` or `~/.farcast/config.json` by hand.
- To watch runs live, the user can open `farcast ui`, which prints a local URL that includes an access token.
- Report outcomes as they happened: which attempts finished, failed or are still running, with their run ID and session links.
