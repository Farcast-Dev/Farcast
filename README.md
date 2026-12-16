<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-wordmark.svg">
    <img src="assets/logo-wordmark.svg" alt="Farcast" width="340">
  </picture>
</p>

# Farcast

**Run coding agents in parallel and check their work before you ship.** Farcast gives you a local CLI (`farcast`), an MCP server (`farcast-mcp`) and a live monitor (`farcast ui`) for Claude Code, Codex Cloud and Antigravity Remote Agents.

## Quick Install

```bash
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh
```

Or with npm:

```bash
npm install -g farcast
```

**[Set up Farcast in four steps →](setup.md)**

1. [Install Farcast and connect GitHub](setup.md#1-install-farcast-and-connect-github). Agents return commits on separate GitHub branches by default.
2. [Connect Codex Cloud](setup.md#2-connect-codex-cloud). Sign in and skip `--env`.
3. [Connect Claude](setup.md#3-connect-claude). Farcast prints a `claude --cloud` command for you to run. For automatic starts, you can connect your own routine.
4. [Verify your setup](setup.md#4-verify-your-setup) with `farcast doctor` and a first run.

**For best results, [install the Farcast skill](setup.md#agent-skill) in your local coding agent.** It guides the agent through running tasks, reviewing changes and checking builds on Modal.

```sh
npx skills add Farcast-Dev/Farcast --skill farcast
```

**Antigravity is experimental.** It can be slow, and runs need `tmux` on your machine. To compare Codex and Claude, launch them separately. `--agent all` includes Antigravity.

## Run a task

From a clone of your repository, replace `owner/repo` and use the run ID printed by `start` in place of `abc123`.

```sh
farcast start --agent codex --repo owner/repo "Add tests for the login form"
farcast wait abc123
farcast pull abc123
farcast compare abc123
```

Review the changes in the worktree printed by `pull`. Run `farcast ship abc123 --agent codex` to open a draft pull request.

<img src="site/public/logos/modal.svg" width="20" height="20" alt="Modal" align="absmiddle"> **[Build checks with Modal](#remote-builds-with-modal)** · Run builds, tests, type checks and lint in a disposable sandbox with `farcast exec`. Start from your own working tree or an agent’s pulled changes. Your Modal login stays local.

[CLI reference](#cli-reference) · [MCP clients](setup.md#mcp-clients) · [Agent skill](setup.md#agent-skill) · [Configuration](setup.md#configuration) · [Optional setup](setup.md#optional-setup)

## Remote builds with Modal

[Set up Modal and review what gets uploaded](setup.md#modal) before running checks on private code.

**Can remote Claude use Modal?** You can check Claude’s commits on Modal from your machine. Claude runs in Anthropic’s cloud, and Farcast does not give it access to your local `farcast exec` or Modal login. Checks are manual. A local Claude Code session with shell access can run the CLI for you.

After Claude pushes a result, run these commands locally. Replace the example run ID and use the path from the **WORKTREE** column.

```sh
farcast pull abc123 --agent claude
worktree="/path/from/WORKTREE"
farcast exec --repo "$worktree" --dry-run
# After reviewing the file list, run the project's checks.
farcast exec --repo "$worktree" -- "bun install --frozen-lockfile" "bun run build" "bun test"
```

If a check fails, send Claude a sanitized summary with `farcast followup`. Run `farcast wait`, pull the new commit and rerun the checks. Pulling replaces the worktree, so save any local edits first. The same workflow works for Codex and Antigravity.

Execution stops at the first failure unless you pass `--keep-going`. Logs stream to stderr. With `--json`, stdout contains `plan`, `dryRun` and ordered `steps` with each remote `exitCode` and `durationMs`. CLI exit codes are 0 for success, 1 for failed steps, 2 for usage errors and 4 for Modal availability errors. No local fallback runs your commands. Override the default image builder with `MODAL_IMAGE_BUILDER_VERSION` if needed.

## CLI Reference

### Global Flags

| Flag | Description |
| --- | --- |
| `--json` | Emit machine-readable JSON on stdout (errors are JSON on stderr) |
| `-h`, `--help` | Show help (one page covering every command) |
| `-v`, `--version` | Print CLI version (`farcast 0.2.0`) |

### Commands

| Command | Usage & Key Options | Description |
| --- | --- | --- |
| `start` | `farcast start --agent <claude\|codex\|agy\|all> --repo <repo> [--base <branch>] [--handoff <github\|artifacts>] [--env <codex-env>] [--project <agy-project>] [--agy-model <model>] ("<task>" \| --task "<task>")` | Stage handoff repo(s) and launch one or all agents. Returns after launch (Codex can take up to 60 seconds); use `wait` for results. For Claude, Farcast prints a `claude --cloud` command for you to run, or starts it automatically if you connected your own routine |
| `attach` | `farcast attach <run> <session-id-or-url>` | Optional: link a Claude cloud session you started yourself (`session_…`/`cse_…` ID or `https://claude.ai/code/…` URL) to its attempt, for its link and follow-ups. Works only while the attempt is still `queued` |
| `list` | `farcast list [--agent <claude\|codex\|agy>] [--status <queued\|running\|done\|failed\|stale\|stopped>] [--limit <n>]` | List tracked runs and their attempts |
| `status` | `farcast status [<run>] [--changed] [--stale-timeout <sec>]` | Check one run or all tracked runs. The handoff branch is checked first; a pushed result marks the attempt `done` without asking the agent CLI (`--changed` filters to state transitions) |
| `followup` | `farcast followup <run> "<message>" [--agent <claude\|codex\|agy>]` | Send a follow-up prompt to an attempt, finished or not (or all attempts in a run). Messages may not start with `-`. The attempt is done again only when the agent pushes a newer commit. |
| `stop` | `farcast stop <run> [--agent <claude\|codex\|agy>]` | Mark attempts stopped locally and end the local `agy` CLI. Remote sessions keep running; cancel them in the vendor’s app. Finished attempts, and follow-ups to them, keep their previous result |
| `exec` | `farcast exec [--repo DIR] [--env KEY=VALUE]... [--dry-run] -- "command" ...` | Run [build checks on Modal](#remote-builds-with-modal) from a local checkout (CLI only) |
| `pull` | `farcast pull <run> [--agent <claude\|codex\|agy>]` | Fetch completed commit(s) into isolated local detached Git worktree(s) |
| `wait` | `farcast wait <run> [--timeout <sec>] [--interval <sec>] [--agent <claude\|codex\|agy>]` | Block until the run's attempt(s) reach a terminal state. Watches for the pushed result, every 15s backing off to every 2 min (`--interval` fixes the rate); asks agent CLIs at most every 10 min, and never once the result is pushed |
| `compare` | `farcast compare <run>` | Show a side-by-side diff summary (files changed, insertions, deletions) across attempts |
| `ship` | `farcast ship <run> [--agent <claude\|codex\|agy>] [--title <t>] [--body <b>] [--branch <name>] [--draft \| --no-draft]` | Push the selected attempt's branch to GitHub and open a PR (draft by default) |
| `clean` | `farcast clean <run> [--agent <claude\|codex\|agy>] [--rotate-agy-secret]` | Delete GitHub handoff branches or Artifacts repos, revoke scoped tokens, and remove local worktrees |
| `logs` | `farcast logs <run> [--agent <claude\|codex\|agy>] [--limit <n>]` | Display recorded lifecycle events and redacted recent agent output |
| `doctor` | `farcast doctor` | Verify local tools, keyring, Cloudflare Artifacts connectivity, and agent CLIs |
| `gc` | `farcast gc [--max-age-days <n>] [--dry-run]` | Garbage-collect stale Artifacts repos, orphaned worktrees, and stale attempts |
| `ui` | `farcast ui [--port <port>] [--host <host>] [--open]` | Start the live local monitor GUI (`coss/ui`) for T3 Code preview pane (default `http://127.0.0.1:4319`) |

> **Tip:** All run-scoped commands accept unique `<run>` ID prefixes (e.g., `farcast status a1b2`).

### Examples

```bash
# Launch on a single agent with JSON output
farcast start --agent claude --repo acme/api --base main "Add rate limiting to /v1/login" --json

# Only for Claude sessions started manually, before the result arrives
farcast attach a1b2c3d4 https://claude.ai/code/session_01AbCdEf

farcast wait a1b2c3d4

# Show only attempts whose status changed since the last --changed report
farcast status --changed

# Send a follow-up to a specific agent in a multi-agent run
farcast followup a1b2c3d4 "Also add unit tests for burst limit recovery" --agent codex

# Preview stale resources without deleting anything
farcast gc --max-age-days 7 --dry-run
```

### Stable Exit Codes

| Exit Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Command or runtime failure (`ADAPTER_ERROR`, `ARTIFACTS_ERROR`, `GIT_ERROR`, `TIMEOUT`, `INTERNAL_ERROR`) |
| `2` | Usage or argument validation error (`USAGE_ERROR`) |
| `3` | Run or attempt not found (`NOT_FOUND`) |
| `4` | Service, adapter binary, or authentication unavailable (`UNAVAILABLE`, `AUTH_ERROR`) |

---

## Multi-Cloud Workflow (`--agent all`)

Fan out a single task to Claude, Codex, and Antigravity simultaneously, evaluate all three implementations locally, ship the best one, and clean up:

If Antigravity holds up `wait`, run `farcast stop <run-id> --agent agy` to continue locally. Stop the remote conversation separately in Antigravity.

```bash
# 1. Launch all three cloud agents in parallel
farcast start --agent all --repo acme/webapp --base main \
  "Migrate session cookies to SameSite=Lax with full test coverage"

# 2. Poll progress or block until all attempts finish
farcast wait <run-id> --timeout 1800

# 3. Pull every completed attempt into isolated local detached worktrees
farcast pull <run-id>

# 4. Compare diff stats and changed files side by side
farcast compare <run-id>

# 5. Inspect worktrees locally, run tests, then ship the winning agent as a PR
farcast ship <run-id> --agent claude \
  --title "Migrate session cookies to SameSite=Lax" \
  --no-draft

# 6. After the PR is merged or closed, remove handoff branches and local worktrees
farcast clean <run-id>
```

> **Clean up after merging.** For Codex and Antigravity with the default GitHub handoff, `ship` opens the PR from the handoff branch that `clean` deletes. Cleaning early closes the PR. Pass `--branch <name>` to `ship` to use a separate branch.

---

## MCP server

[Connect your MCP client](setup.md#mcp-clients) to `farcast-mcp` over stdio.

### Exposed MCP Tools (13)

`farcast-mcp` exposes **13** tools corresponding to the CLI workflow. `farcast gc` is intentionally **excluded** from MCP so bulk garbage collection remains a deliberate local CLI action.

| MCP Tool | CLI Equivalent | Purpose |
| --- | --- | --- |
| `farcast_start` | `farcast start` | Launch one or all agents (non-blocking) |
| `farcast_attach` | `farcast attach` | Optional: link a Claude cloud session the user started to its queued attempt, for its link and follow-ups |
| `farcast_list` | `farcast list` | List tracked runs filtered by agent, status, or limit |
| `farcast_status` | `farcast status` | Check one or all tracked runs, handoff branch first (`changed`, `staleTimeoutSeconds`) |
| `farcast_followup` | `farcast followup` | Send a follow-up prompt to a run or attempt |
| `farcast_stop` | `farcast stop` | Mark attempt(s) stopped locally (does not cancel remote sessions) |
| `farcast_pull` | `farcast pull` | Fetch completed results into local detached worktrees |
| `farcast_wait` | `farcast wait` | Block until attempt(s) reach a terminal state, checking for the pushed result every 15s backing off to 2 min |
| `farcast_compare` | `farcast compare` | Compare diff stats and changed files across attempts |
| `farcast_ship` | `farcast ship` | Push winning branch and open a GitHub PR |
| `farcast_clean` | `farcast clean` | Delete handoff branches or Artifacts repos, revoke tokens, and remove local worktrees |
| `farcast_logs` | `farcast logs` | Retrieve lifecycle events and redacted recent log output |
| `farcast_doctor` | `farcast doctor` | Check environment, Cloudflare Artifacts, and agent readiness |

Successful calls return structured JSON (`content` + `structuredContent`). On failure, tools return `isError: true` with JSON text containing `{ error: { code, exitCode, message, cliCommand, details? } }`, where `cliCommand` is the matching `farcast ...` command or, for some vendor failures, the redacted vendor command. Invalid arguments are rejected by the MCP SDK with a plain-text error.

### Exposed MCP Resources (2)

| URI | Description |
| --- | --- |
| `farcast://runs` | JSON array of all tracked Farcast runs and their attempts |
| `farcast://runs/{id}` | Detailed JSON for a single run including attempts and event history (supports template listing and ID completion) |

---

## Live Monitor GUI (`farcast ui` — built with `coss/ui`)

Farcast ships a real-time local monitor built with React 19, Base UI, Tailwind CSS v4, and [`coss.com/ui`](https://coss.com/ui) components that streams live updates over Server-Sent Events (`/api/stream`) directly from SQLite (`~/.farcast/farcast.db`) — showing recent **`farcast-mcp`** and **`farcast` CLI** activity in real time.

```bash
# Start the local monitor server (default http://127.0.0.1:4319)
farcast ui

# Custom port or open directly in browser
farcast ui --port 4319 --open
```

`farcast ui` prints a URL with a random per-session access token (`/?token=…`). Opening it swaps the token for an `HttpOnly`, `SameSite=Strict` cookie; every other request without the token gets `401` (only `/favicon.ico` and `/api/health` are public), so other local users cannot read your runs through the loopback port. Cookies are per host name, so for `bun run ui:dev` (Vite on `http://localhost:5173`) first open the printed URL with `localhost` in place of `127.0.0.1` so the Vite proxy sends the cookie. On a shared host, note that `--open` passes the tokenized URL to the browser launcher's command line.

The monitor only answers requests whose `Host` header is `localhost`, an IP address, or the `--host` value. Any other name gets `421`, which blocks DNS-rebinding and Host-header cache-poisoning attacks. All monitor responses except the favicon are sent with `Cache-Control: no-store`, so proxies and caches never store them.

### Opening in T3 Code

Open the URL printed by `farcast ui` (`http://127.0.0.1:4319/?token=…`) in **T3 Code's Preview Pane** while running `farcast ui` in a terminal or background task:

- **Network Stage**: T3 orchestrator hub connected by animated SVG routes to each cloud agent (`Claude`, `Codex`, `Antigravity`), with outbound flow pulses while `running`, inbound returning pulses when `ready` (waiting to pull), 7-bar activity waveforms, live elapsed timers, and a compact list toggle. Clicking any agent card opens its original remote session directly on the vendor's website when the attempt has one (`claude.ai/code` for Claude cloud sessions, `chatgpt.com/local/<id>` for Codex; Antigravity remote conversations have no per-conversation page).
- **Run selector**: when several runs exist, a `coss/ui` Select in the header switches the active run.
- **Agent Inspector Dialog**: Click the inspect (`Eye`) button on any agent card to view session ID & link, Artifacts repo, result SHA, local worktree path, PR link, filtered session timeline, and redacted output log tail.
- **Orchestrator Activity & MCP/CLI Feed**: Unified chronological stream plus a dedicated **MCP & CLI** table of recent `farcast-mcp` tool/resource calls and `farcast` workflow commands (channel, action, redacted args, status, exit code, duration, run ID).
- **Standalone & Demo Replay**: `packages/ui/dist/index.html` is bundled as a single self-contained HTML file (embedded into the compiled `dist/farcast` binary!) and includes a 90-second interactive **Demo replay** mode plus Dark / Light `coss/ui` themes.

Endpoints served by `farcast ui`:

| Endpoint | Description |
| --- | --- |
| `GET /` | Single-file React + `coss/ui` live monitor |
| `GET /api/stream` | Server-Sent Events stream pushing live `MonitorSnapshot` updates |
| `GET /api/status`, `GET /status.json` | Current `MonitorSnapshot` JSON (supports `?runId=<id>`) |
| `GET /api/runs/:id` | Detailed run, attempts, events, and redacted log tails |
| `GET /api/health` | Health check (`{ ok, updatedAt }`) |

---

## Security Model

Your agent logins stay with their official CLIs. GitHub handoffs use each provider’s repository permissions. For stricter isolation, [Cloudflare Artifacts](setup.md#cloudflare-artifacts) gives each attempt a temporary repo and an expiring write token. Farcast checks out results in detached worktrees with Git hooks disabled. See the [security model](docs/security-model.md) and [provider terms](docs/terms-of-service.md).

## Development, Testing & Project Skills

### Workspace Layout

```text
packages/
├── core/   # @farcast/core — config, SQLite DB (+ telemetry), keyring, Artifacts clients (HTTP API + `cf` CLI), git worktrees, adapters, service
├── cli/    # @farcast/cli  — arg parser, formatters, 16 CLI commands (including `farcast ui`)
├── modal/  # @farcast/modal — Modal sandbox provider for `farcast exec`
├── mcp/    # @farcast/mcp  — stdio MCP server (13 tools + 2 resources + invocation telemetry)
└── ui/     # @farcast/ui   — coss/ui + React 19 live monitor dashboard and Bun HTTP/SSE server
```

### Scripts

```bash
bun test            # Run all unit, contract, server, and integration tests
bun run typecheck   # TypeScript typechecking (`tsc --noEmit`)
bun run ui          # Launch live monitor GUI at http://127.0.0.1:4319
bun run ui:dev      # Vite HMR dev server for packages/ui
bun run build:ui    # Build single-file packages/ui/dist/index.html
bun run build       # Build UI + compile standalone `dist/farcast` and `dist/farcast-mcp` binaries
bun run cli -- ...  # Execute CLI directly via Bun
bun run mcp         # Execute MCP stdio server directly via Bun
```

### Project Skills (`.agents/skills/`)

This repository includes curated agent skills under `.agents/skills/` for contributors and coding agents working on Farcast:

- `artifacts` — Cloudflare Artifacts API and Git token conventions
- `bun` — Bun runtime, SQLite, and single-file binary compilation guidance
- `cli-creator` — CLI ergonomics, `--json` output, and exit-code conventions
- `design-taste-frontend` — Landing page and site design guidance
- `emil-design-eng` — UI polish, interaction and animation guidance
- `mcp-builder` — MCP server tool/resource schema and stdio transport standards
- `security-review` — Secret handling, token scoping, and prompt/worktree isolation checks
- `tmux` — Headless `tmux` session automation patterns for the `agy` driver
- `using-git-worktrees` — Safe bare-cache and detached worktree management
