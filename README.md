<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-wordmark.svg">
    <img src="assets/logo-wordmark.svg" alt="Farcast" width="340">
  </picture>
</p>

# Farcast

**Run coding agents in parallel and check their work before you ship.** Farcast gives you a local CLI (`farcast`), an MCP server (`farcast-mcp`) and a live monitor (`farcast ui`) for Claude Code, Codex Cloud, Antigravity Remote Agents and Kiro cloud sessions.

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

**Antigravity is experimental.** It can be slow, and runs need `tmux` on your machine. `--agent all` now runs Claude and Codex only. To include Antigravity, use `--agent claude,codex,agy`.

**Kiro is opt-in.** Use a GitHub repository connected to Kiro. If Farcast cannot identify it from your remote, pass `--repo owner/name`. If the cloud checkout is missing, Farcast instructs Kiro to try cloning with its existing GitHub access. If that fails, check the Kiro GitHub app’s repository permissions. Add Kiro by name, for example `--agent kiro` or `--agent codex,kiro`. It needs `kiro-cli` and a Kiro Pro plan or higher; see [Connect Kiro](setup.md#kiro).

## Run a task

From a clone of your repository, replace `owner/repo` and use the run ID printed by `start` in place of `abc123`. Without `--repo`, `start` uses the clone's `origin` remote.

```sh
farcast start --agent codex --repo owner/repo "Add tests for the login form"
farcast wait abc123
farcast pull abc123
farcast compare abc123
```

Review the changes in the worktree printed by `pull`. Run `farcast ship abc123 --agent codex` to open a draft pull request.

<img src="site/public/logos/modal.svg" width="20" height="20" alt="Modal" align="absmiddle"> **[Build checks with Modal or Sail Research](#remote-builds)** · Run builds, tests, type checks and lint in a disposable sandbox with `farcast exec`. Start from your own working tree or an agent’s pulled changes. Your login stays local.

[CLI reference](#cli-reference) · [MCP clients](setup.md#mcp-clients) · [Agent skill](setup.md#agent-skill) · [Configuration](setup.md#configuration) · [Optional setup](setup.md#optional-setup)

## Campaigns

Use a [campaign](docs/campaigns.md) to send different tasks to the same agent or several providers. Start paused, inspect the queue, then let the worker dispatch up to two tasks at once by default.

```bash
farcast campaign create --repo owner/app "Reduce dashboard latency"
# Set campaign to the returned campaign ID
farcast campaign add "$campaign" --key queries --agent codex "Reduce duplicate event queries and add tests"
farcast campaign add "$campaign" --key rendering --agent codex "Measure and reduce dashboard re-renders"
farcast campaign resume "$campaign" --background
farcast campaign status "$campaign"
```

The host can supply tasks and reviews or use [local automation policies](docs/campaigns.md#optional-automation) to discover tasks, run independent review panels and verify on native runners. Configure [verification profiles](setup.md#verification-profiles) for reproducible Modal checks. Use `farcast sweep "$campaign"` to rank results and flag overlap before deciding which drafts to publish. Use `campaign cancel` to halt dispatch. Merging and staged rollouts require separate CLI authorization with `campaign deliver`.

<a id="remote-builds-with-modal"></a>

## Remote builds

Choose [Modal](setup.md#modal) (default) or [Sail Research](setup.md#sail-research). Review the dry run before uploading private code.

```sh
farcast exec --provider sail --fetch dist/app.js --dry-run
farcast exec --provider sail --fetch dist/app.js -- "npm ci" "npm run build"
```

On either provider, repeat `--fetch` for each regular file relative to `--workdir`. Each file must be at most 256 MiB. Farcast rejects symlinks. After all steps pass, Farcast saves the files in a new private temporary directory and prints their paths (`fetched` in JSON). Move files you want to keep. Downloads have no execute permission. Inspect them before running them.

If a file is missing or too large, Farcast discards that worktree's partial downloads and exits 1 (`fetchError` in JSON). With `--run`, Farcast records the command verdict, marks the download as an error and continues with the next worktree. It prints completed download paths to stderr as it goes in case a later outage stops the run.

The snapshot excludes sensitive filenames by default. For a reviewed, tracked JS or TS fixture such as `packages/fakes/seed/secrets.ts`, add `--include-source packages/fakes/seed/secrets.ts` to both the preview and execution. Inspect the working file first. This exception only accepts exact tracked source paths named `secret` or `secrets` outside sensitive directories. Never include credentials.

**Can remote Claude use Modal?** You can check Claude’s commits on Modal from your machine. Claude runs in Anthropic’s cloud, and Farcast does not give it access to your local `farcast exec` or Modal login. The local CLI can also run preauthorized campaign checks. A local Claude Code session with shell access can run the CLI for you. To let a remote session start builds itself, use the [build gateway](#build-gateway).

After Claude pushes a result, run these commands locally. Replace the example run ID.

```sh
farcast pull abc123 --agent claude
farcast exec --run abc123 --agent claude --dry-run
# After reviewing the file list, run the project's checks.
farcast exec --run abc123 --agent claude -- "bun install --frozen-lockfile" "bun run build" "bun test"
```

`--run <run>` runs the same commands on each pulled worktree of the run in turn (or only `--agent`'s) and records a pass/fail verdict per attempt: exit code, duration, the checked HEAD commit and whether the checkout had uncommitted changes, never the commands. Attempts that are not pulled are reported as skipped. `farcast compare` and the monitor show the latest verdict. Use `--repo DIR` instead to check any local checkout; `--run` and `--repo` are mutually exclusive.

If a check fails, send Claude a sanitized summary with `farcast followup`. Run `farcast wait`, pull the new commit and rerun the checks. Pulling replaces the worktree, so save any local edits first. The same workflow works for Codex, Antigravity and Kiro.

Execution stops at the first failure unless you pass `--keep-going`. Modal streams logs to stderr. Sail writes them to stderr after each command. With `--json`, stdout contains `plan`, `dryRun` and ordered `steps` with each remote `exitCode` and `durationMs`. With `--run` it contains `runId` and `attempts`, each with an `outcome` (`passed`, `failed`, `skipped`, `error` or `preview`), its `verdict` and that worktree's `result`.

CLI exit codes are 0 for success, 1 for failed steps, 2 for usage errors and 4 for provider availability errors. With `--run`, invalid options exit 2 before any sandbox starts. A worktree-specific problem (such as a malformed `package.json` or a missing `--workdir`) appears as that attempt's `error` and exits 1 after the others run. A provider error or Ctrl+C stops the run with exit 4. Farcast never retries commands locally. For Modal, override the default image builder with `MODAL_IMAGE_BUILDER_VERSION` if needed.

## Build gateway

`farcast exec` runs builds from your machine. The gateway lets a remote Claude or Codex session run them itself, on changes it has not committed. The session uploads its working tree, the gateway runs a job from your job file in a [Daytona](https://www.daytona.com), [Modal](https://modal.com) or [Sail](https://www.sailresearch.com) sandbox, and the session gets the log and exit code. The session never sees the provider key.

The gateway is a Cloudflare Worker in your own account. You need [wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/) 4 signed in, R2 activated, and a Daytona API key, a Modal token or a Sail API key. Each job in the job file picks its provider with `"provider": "daytona"`, `"modal"` or `"sail"`.

For Modal, the gateway talks to Modal's gRPC API. Modal does not treat that API as public, so Modal jobs can break without notice.

For Sail, `image prepare` builds images with the Sail login on your machine. Only Debian and Ubuntu images work. See [Sail jobs](setup.md#sail-jobs).

```bash
farcast gateway deploy
farcast gateway provider add daytona      # or: modal, sail. Asks for the key without showing it
farcast gateway config push jobs.jsonc
farcast gateway image prepare
farcast gateway connect claude            # or: connect codex
farcast gateway doctor
```

`connect` prints a token once, the steps for that agent, and a setup script that installs the `fcg` client. The agent then runs `fcg run test`. Copy the [agent instructions](packages/gateway/client/AGENTS-snippet.md) into your repo's `AGENTS.md` so that it knows the exit codes. See [setup](setup.md#build-gateway) for the job file and the limits.

| Command | What it does |
| --- | --- |
| `deploy [--name NAME]` | Creates or updates the Worker and its R2 bucket. Repeating it keeps the admin token, jobs and agent tokens. |
| `provider add daytona\|modal\|sail` | Stores the key as a Worker secret. Type it at the prompt or pipe it on stdin. For Modal, enter `<token ID>:<token secret>`. |
| `config push <file>` | Checks the job file on your machine, then uploads it. Comments are allowed. |
| `image prepare` | Prepares each image on the providers whose jobs use it, and waits until all are done. Images for Sail jobs need a local Sail login. |
| `connect claude\|codex [--label NAME]` | Creates an agent token. If the label exists, the new token replaces the old one, which stops working. |
| `token list`, `token revoke <label>` | Lists or revokes agent tokens. |
| `jobs`, `jobs cancel <id>` | Lists the latest 100 jobs, or cancels one. |
| `jobs resolve <id>` | Confirms that you deleted a sandbox the gateway could not. This frees its slot. |
| `doctor` | Checks the version, keys, job file, images, tokens and leftover sandboxes. Exits with 1 if a check fails. |
| `destroy [--yes]` | Lists what it deletes. With `--yes`, it deletes the Worker and bucket. It refuses while a job runs or a sandbox may still exist. |

A gateway result tells the agent whether its build passed. It is not proof, and campaigns do not accept it as evidence.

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
| `campaign` | `farcast campaign <action>` | [Create, add, list, inspect status, pause, resume, tick, seal, wait, ack, resolve, request a packet or ship a draft](docs/campaigns.md) |
| `campaign intake` | `farcast campaign intake ID --author LOGIN --agent AGENT [--apply]` | Preview open GitHub issues labeled `farcast` by a trusted author. `--apply` queues them |
| `campaign trial` | `farcast campaign trial ID` | Preview next steps, delivery blockers and remaining limits from local state |
| `campaign takeover` | `farcast campaign takeover ID --key KEY` | Pause dispatch and pull a completed result with its review and verification evidence |
| `verify` | `farcast verify <run> --agent <agent> [--profile NAME] (--dry-run \| --approval DIGEST) [--benchmark \| --integrate RUN,RUN]` | Preview and authorize a verification, benchmark or integration check |
| `review` | `farcast review <campaign> --key KEY --reviewer NAME --head-sha SHA --base-sha SHA --win LEVEL --risk LEVEL --recommendation ACTION --findings TEXT [--complete]` | Record an assessment of that revision |
| `sweep` | `farcast sweep <campaign>` | Rank recommendations and flag duplicate or overlapping changes |
| `watch` | `farcast watch <run> [--background] [--timeout <seconds>] [--notify desktop]` | Monitor an existing run without launching new agents |
| `start` | `farcast start [--background [--notify desktop]] --agent <claude\|codex\|agy\|kiro\|all\|codex,kiro> [--repo <repo>] [--base <branch>] [--handoff <github\|artifacts>] [--env <codex-env>] [--project <agy-project>] [--agy-model <model>] ("<task>" \| --task "<task>" \| --task - \| --task-file <path>)` | Stage handoff repo(s) and launch one or more agents (comma-separated). `all` runs Claude and Codex. `start --json` includes `attempts[].waitCommand` for active attempts. `--repo` defaults to the current clone's `origin`; `--task -` reads the task from stdin. With the GitHub handoff, `start` fails before launching if the repo or base branch can't be reached. Returns after launch (Codex can take up to 60 seconds); use `wait` for results. For Claude, Farcast prints a `claude --cloud` command for you to run, or starts it automatically if you connected your own routine |
| `attach` | `farcast attach <run> <session-id-or-url>` | Optional: link a Claude cloud session you started yourself (`session_…`/`cse_…` ID or `https://claude.ai/code/…` URL) to its attempt, for its link and follow-ups. Works on a `queued` attempt, or on a `done`/`stale` one that has no session yet (a `done` result is kept) |
| `list` | `farcast list [--agent <claude\|codex\|agy\|kiro>] [--status <queued\|running\|done\|failed\|stale\|stopped>] [--limit <n>]` | List tracked runs and their attempts |
| `status` | `farcast status [<run>] [--changed [--subscriber NAME]] [--stale-timeout <sec>]` | Check the handoff first. Named subscribers track changes independently, including new links and phase changes. The unnamed cursor preserves legacy status-only behavior. The all-runs view skips long-stale attempts. |
| `sync` | `farcast sync [<run>]` | Check unfinished attempts once, including long-stale attempts. Skip cleaned handoffs. |
| `notifications` | `farcast notifications <run> --subscriber NAME [--ack ID]` | Read up to 100 pending lifecycle events, optionally acknowledging one event first. |
| `links` | `farcast links <run>` | Show full session, GitHub handoff, commit, PR and worktree details from the latest check. |
| `open` | `farcast open <run> --agent NAME` | Open a trusted provider session URL or print fallback instructions. |
| `followup` | `farcast followup <run> "<message>" [--agent <claude\|codex\|agy\|kiro>]` | Send a follow-up prompt to an attempt, finished or not (or all attempts in a run). Messages may not start with `-`. The attempt is done again only when the agent pushes a newer commit. |
| `stop` | `farcast stop <run> [--agent <claude\|codex\|agy\|kiro>]` | Mark attempts stopped locally and end the local `agy` CLI. Remote sessions keep running; cancel them in the vendor’s app (for Kiro, stop or delete the session in Kiro web or the IDE). Finished attempts, and follow-ups to them, keep their previous result |
| `exec` | `farcast exec [--provider modal\|sail] [--repo DIR \| --run <run> [--agent <agent>]] [--env KEY=VALUE]... [--fetch PATH]... [--dry-run] -- "command" ...` | Run [build checks](#remote-builds) on a local checkout or on a run's pulled worktrees, recording a verdict per attempt (CLI only) |
| `gateway` | `farcast gateway <deploy\|provider\|config\|image\|connect\|token\|jobs\|doctor\|destroy>` | Host a [build gateway](#build-gateway) that remote Claude and Codex sessions can call |
| `pull` | `farcast pull <run> [--agent <claude\|codex\|agy\|kiro>] [--force]` | Fetch completed commit(s) into isolated local detached Git worktree(s). Refuses to replace a checkout with uncommitted changes or local commits unless `--force` |
| `wait` | `farcast wait <run> [--timeout <sec>] [--interval <sec>] [--agent <claude\|codex\|agy\|kiro>]` | Block until the run's attempt(s) reach a terminal state. Watches for the pushed result, every 15s backing off to every 2 min (`--interval` fixes the rate); asks agent CLIs at most every 10 min, and never once the result is pushed |
| `compare` | `farcast compare <run> [--file <path>]` | Show a side-by-side diff summary across attempts against the merge-base with the base: commits, files changed, insertions, deletions, files changed by every attempt or only one, and the latest `exec --run` verdict. `--file` adds each attempt's patch for one file (capped at 64 KiB per attempt) |
| `ship` | `farcast ship <run> [--agent <claude\|codex\|agy\|kiro>] [--title <t>] [--body <b>] [--branch <name>] [--draft \| --no-draft]` | Push the selected attempt's checkout `HEAD` to a new GitHub branch (`farcast-pr/<run>-<agent>` unless `--branch`) and open a PR (draft by default). Refuses while the checkout has uncommitted changes |
| `clean` | `farcast clean <run> [--agent <claude\|codex\|agy\|kiro>] [--rotate-agy-secret] [--dry-run] [--force] [--discard]` | Delete GitHub handoff branches or Artifacts repos (and the run's `base-<run>` Artifacts baseline once every attempt is cleaned), revoke scoped tokens, and remove local worktrees. `--dry-run` lists what would be deleted. Pull each new result first or explicitly use `--discard` to give it up. Refuses checkouts with local work (a HEAD that is the pulled result or the last shipped commit is not local work), and keeps a handoff branch that a shipped PR uses, unless `--force`. `--rotate-agy-secret` only records a reminder: rotate the agy `ARTIFACTS_TOKEN` network secret yourself |
| `logs` | `farcast logs <run> [--agent <claude\|codex\|agy\|kiro>] [--limit <n>]` | Display recorded lifecycle events and redacted recent agent output |
| `doctor` | `farcast doctor` | Check database schema compatibility, skill version, inherited or malformed Codex environment IDs, local tools, keyring, Cloudflare Artifacts connectivity, and agent CLIs |
| `gc` | `farcast gc [--max-age-days <n>] [--dry-run]` | Garbage-collect stale Artifacts repos (`run-*` attempt forks and `base-*` run baselines), GitHub handoff branches of unshipped tracked attempts past the cutoff (attempts with a PR from that branch keep theirs, and a branch holding a commit Farcast never pulled is kept and reported), orphaned pending Claude prompt files, orphaned worktrees, and stale attempts |
| `ui` | `farcast ui [--port <port>] [--host <host>] [--open]` | Start the live local monitor GUI (`coss/ui`) for T3 Code preview pane (default `http://127.0.0.1:4319`) |

> **Tip:** All run-scoped commands accept unique `<run>` ID prefixes (e.g., `farcast status a1b2`).

### Examples

```bash
# Launch on a single agent with JSON output
farcast start --agent claude --repo acme/api --base main "Add rate limiting to /v1/login" --json

# Only for Claude sessions started manually, before the result arrives
farcast attach a1b2c3d4 https://claude.ai/code/session_01AbCdEf

farcast wait a1b2c3d4

# Give each consumer a separate cursor
farcast status --changed --subscriber terminal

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

Run Claude and Codex in parallel, evaluate both implementations locally, ship the best one, and clean up. To include all four agents, use `--agent claude,codex,agy,kiro`.

Launch output includes `monitorUrl` ([View remote agents](http://127.0.0.1:4319/)) for the default local monitor. Run `farcast ui --open` to start it and authenticate the browser. Starting agents does not start a server.

For individual completion updates, run each returned `waitCommand` in a separate background shell. A single `wait` without `--agent` waits for the entire run.

```bash
# 1. Launch both cloud agents in parallel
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

# 6. Remove handoff branches and local worktrees (the shipped PR stays open)
farcast clean <run-id>
```

> `ship` opens the PR from its own `farcast-pr/<run>-<agent>` branch, so `clean` can delete the handoff branch without closing it. PRs shipped by older versions from the handoff branch keep that branch on `clean` unless you pass `--force`.

---

## MCP server

[Connect your MCP client](setup.md#mcp-clients) to `farcast-mcp` over stdio.

### Exposed MCP Tools (32)

`farcast-mcp` exposes **32** tools corresponding to the CLI workflow. `farcast gc` is intentionally **excluded** from MCP so bulk garbage collection remains a deliberate local CLI action.

| MCP Tool | CLI Equivalent | Purpose |
| --- | --- | --- |
| `farcast_campaign_create` | `farcast campaign create` | Create a paused campaign with limits. Choosing an automatic verification profile requires the CLI |
| `farcast_campaign_add` | `farcast campaign add` | Add one task with a stable key and one agent |
| `farcast_campaign_list` | `farcast campaign list` | List campaign summaries |
| `farcast_campaign_status` | `farcast campaign status` | Inspect tasks, reviews and evidence |
| `farcast_campaign_trial` | `farcast campaign trial` | Preview decisions and capacity without launching work |
| `farcast_campaign_cancel` | `farcast campaign cancel` | Permanently halt intake and request cancellation per session |
| `farcast_campaign_pause` | `farcast campaign pause` | Suspend new dispatch |
| `farcast_campaign_resume` | `farcast campaign resume` | Resume scheduling, optionally with `background: true` |
| `farcast_campaign_tick` | `farcast campaign tick` | Run a scheduling pass that can start billable work |
| `farcast_campaign_seal` | `farcast campaign seal` | Close intake and allow existing work to drain |
| `farcast_campaign_wait` | `farcast campaign wait` | Wait for pending events by subscriber |
| `farcast_campaign_ack` | `farcast campaign ack` | Acknowledge a single delivered event |
| `farcast_campaign_resolve` | `farcast campaign resolve` | Abandon local tracking after reconciliation |
| `farcast_campaign_packet` | `farcast campaign packet` | Read review material and check coverage |
| `farcast_review` | `farcast review` | Record a review of a specific head and base |
| `farcast_sweep` | `farcast sweep` | Rank results without publishing |
| `farcast_watch` | `farcast watch --background` | Resume monitoring with `runId`, optional `timeoutSeconds` and `notify` |
| `farcast_start` | `farcast start` | Set `background: true` for monitoring and optionally `notify: "desktop"`. Launch one agent, a list, or Claude and Codex (`all`). Each active attempt includes a `waitCommand` |
| `farcast_attach` | `farcast attach` | Optional: link a Claude cloud session the user started to its attempt (queued, or done/stale without a session), for its link and follow-ups |
| `farcast_list` | `farcast list` | List tracked runs filtered by agent, status, or limit |
| `farcast_status` | `farcast status` | Check one or all tracked runs, handoff branch first (`changed`, `subscriber`, `staleTimeoutSeconds`) |
| `farcast_sync` | `farcast sync` | Reconcile one run or all runs once, including stale attempts |
| `farcast_notifications` | `farcast notifications` | Read pending events for `runId` and `subscriber`; `ack` acknowledges one delivered event ID |
| `farcast_links` | `farcast links` | Read recorded links and fallback instructions for `runId` |
| `farcast_followup` | `farcast followup` | Send a follow-up prompt to a run or attempt |
| `farcast_stop` | `farcast stop` | Mark attempt(s) stopped locally (does not cancel remote sessions) |
| `farcast_pull` | `farcast pull` | Fetch completed results into local detached worktrees (`force` replaces a checkout with local work) |
| `farcast_wait` | `farcast wait` | Block until attempt(s) reach a terminal state, checking for the pushed result every 15s backing off to 2 min |
| `farcast_compare` | `farcast compare` | Compare diff stats, commit counts, shared/unique files and exec verdicts across attempts; optional `file` returns each attempt's patch for that file |
| `farcast_ship` | `farcast ship` | Push winning branch and open a GitHub PR |
| `farcast_clean` | `farcast clean` | Delete handoff branches or Artifacts repos, revoke tokens, and remove local worktrees (`dryRun` previews, `discard` allows losing unpulled results, `force` overrides the local-work and PR-branch guards) |
| `farcast_logs` | `farcast logs` | Retrieve lifecycle events and redacted recent log output |
| `farcast_doctor` | `farcast doctor` | Check environment, Cloudflare Artifacts, and agent readiness |

Successful calls return structured JSON (`content` + `structuredContent`). On failure, tools return `isError: true` with JSON text containing `{ error: { code, exitCode, message, cliCommand, details? } }`, where `cliCommand` is the matching `farcast ...` command or, for some vendor failures, the redacted vendor command. Invalid arguments are rejected by the MCP SDK with a plain-text error.

### Exposed MCP Resources (4)

| URI | Description |
| --- | --- |
| `farcast://campaigns` | Local campaign summaries |
| `farcast://campaigns/{id}` | Campaign details with tasks, reviews and verification evidence |
| `farcast://runs` | JSON array of all tracked Farcast runs and their attempts |
| `farcast://runs/{id}` | Detailed JSON for a single run including attempts and event history (supports template listing and ID completion) |

---

## Live Monitor GUI (`farcast ui` — built with `coss/ui`)

Open **Campaigns** to select an objective, check capacity, inspect the decision inbox and open individual runs. Evidence shows check outcomes and reviewer findings. Impact shows benchmark samples and reviewed benefits. Campaign controls stay in the CLI and MCP.

Farcast ships a real-time local monitor built with React 19, Base UI, Tailwind CSS v4, and [`coss.com/ui`](https://coss.com/ui) components that streams live updates over Server-Sent Events (`/api/stream`) directly from SQLite (`~/.farcast/farcast.db`) — showing recent **`farcast-mcp`** and **`farcast` CLI** activity in real time.

```bash
# Start the local monitor server (default http://127.0.0.1:4319)
farcast ui

# Custom port or open directly in browser
farcast ui --port 4319 --open
```

`farcast ui` prints a URL with a random per-session access token (`/?token=…`). Opening it swaps the token for an `HttpOnly`, `SameSite=Strict` cookie; every other request without the token gets `401` (only `/favicon.ico` and `/api/health` are public), so other local users cannot read your runs through the loopback port. Cookies are per host name, so for `bun run ui:dev` (Vite on `http://localhost:5173`) first open the printed URL with `localhost` in place of `127.0.0.1` so the Vite proxy sends the cookie. On a shared host, note that `--open` passes the tokenized URL to the browser launcher's command line.

The monitor only answers requests whose `Host` header is `localhost`, an IP address, or the `--host` value. Any other name gets `421`, which blocks DNS-rebinding and Host-header cache-poisoning attacks. All monitor responses except the favicon are sent with `Cache-Control: no-store`, so proxies and caches never store them.

### Dashboard sign-in

`farcast start` and `farcast links` (including their MCP equivalents) return `monitorUrl` and a private `monitorSignInUrl` for the default local monitor. The sign-in link works once for 10 minutes. Opening it sets an HTTP-only cookie and redirects to the clean dashboard address. Keep it private. Run `farcast ui --link` to issue another link. This command does not start the server. Start it separately with `farcast ui` if needed.

### Background checks in T3 Code

Run `farcast start --agent codex,kiro --background --repo acme/api "Add tests"` to start one detached Effect v4 worker. Each agent has its own polling schedule. SQLite stores progress and pending notifications for the dashboard and subscribers. The worker survives the launching client, then exits when attempts settle, need operator intervention (Antigravity), or reach the default two-hour deadline. Plain `start` launches without monitoring.

Check `worker.pid` in the launch response. If `workerError` appears, follow its `resumeCommand` without launching the agents again. Resume after an interruption with `farcast watch abc123 --background --timeout 7200`. Only one worker can own a run at a time. Add `--notify desktop` to request alerts via Linux `notify-send` or macOS `osascript`. Delivery is at least once. A crash between sending and acknowledging an alert can repeat it.

The [Farcast skill](skills/farcast/SKILL.md) uses a bounded wait per agent, for example `farcast wait abc123 --agent codex --timeout 3600 --json`. Waits read SQLite while the worker is active and resume remote checks if it exits. Automatic chat updates require the host to register those waits. A worker PID only confirms Farcast monitoring.

`attempt.sync` records the latest check, progress, provider state, failures and suggested next check. `needs_input` calls for operator action, `awaiting_handoff` means the provider finished without a verified push, and `sync_error` means a check failed. A printed completion marker alone cannot mark an attempt `done`. A `stale` attempt stays eligible for a late commit during a bounded wait. `ready` means the handoff arrived; `pulled` means the checkout is available.

Read `farcast notifications abc123 --subscriber t3-example --json` after a wakeup. After reporting an event, pass its ID with `--ack 42` using the same run and subscriber. Reads replay unacknowledged events; use the event ID to deduplicate retries. `status --changed` has a separate cursor. Upgrade CLI, MCP and monitor together before opening the upgraded database with another client. `farcast doctor` checks the installed skill version.

### Opening in T3 Code

Open the URL printed by `farcast ui` (`http://127.0.0.1:4319/?token=…`) in **T3 Code's Preview Pane** while running `farcast ui` in a terminal or background task:

- **Network Stage**: Farcast orchestrator hub connected by animated SVG routes to each cloud agent (`Claude`, `Codex`, `Antigravity`, `Kiro`), with outbound flow pulses while `running`, inbound returning pulses when `ready` (waiting to pull), 7-bar activity waveforms, live elapsed timers, and a compact list toggle. Use **Open remote session** on an agent card to open its original remote session directly on the vendor's website when the attempt has one (`claude.ai/code` for Claude cloud sessions, `chatgpt.com/local/<id>` for Codex, `app.kiro.dev/session/<uuid>` for Kiro. Antigravity uses a session ID when no explicit URL is supplied).
- **Runs sidebar**: select a run to inspect it. The trash button lets you hide a run in this browser or permanently delete a finished or stopped run. Confirming **Clean and delete** runs normal cleanup first, protecting local changes and unpulled commits. Log files and cloud sessions remain. Restore hidden runs from the sidebar or open them from Activity → Runs.
- **Agent Inspector Dialog**: Click **Details** on any agent card to view session ID & link, Artifacts repo, result SHA, local worktree path, PR link, filtered session timeline, and redacted output log tail. For `--handoff artifacts` attempts with a result it also shows **Changes**: the commits and per-file diff against the base branch, read through the [Cloudflare Artifacts SDK](https://developers.cloudflare.com/artifacts/guides/artifacts-sdk/). It works with either Artifacts login (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`, or `cf auth login`): the monitor mints a 15-minute read-only token for that one repo, reads through the repo's `/content` routes, keeps the token server-side, and revokes it when the monitor stops.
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
| `GET /api/artifacts-config` | Whether Artifacts browsing is available, and the namespace |
| `GET /api/artifacts/...` | Read-only [Artifacts SDK](https://developers.cloudflare.com/artifacts/guides/artifacts-sdk/) proxy: only repos that belong to a Farcast attempt, in the configured namespace. Each read goes to that repo's [`/content` routes](https://developers.cloudflare.com/artifacts/api/rest-api/#browser-and-cors-access) with a short-lived repo-scoped read token (re-minted when it expires or is refused). Listing, repo info, tokens and writes are refused, and no token reaches the browser |
| `POST /api/refresh?run=<id>` | **Sync now** checks the run once, including provider status when needed. Needs the access token (cookie or `Authorization: Bearer`), rejects cross-origin requests, and is limited to once per 10s per run. |
| `DELETE /api/history?run=<id>` | Permanently remove a finished, cleaned run and its linked local database records. Requires the exact ID in `X-Farcast-Delete` and the same authentication and origin checks as refresh. By default, leaves files and cloud sessions alone. Pass `&clean=1` to clean handoffs and worktrees first without force or discard. |

---

## Security Model

Your agent logins stay with their official CLIs. GitHub handoffs use each provider’s repository permissions. For stricter isolation, the experimental [Cloudflare Artifacts](setup.md#experimental-cloudflare-artifacts) handoff gives each attempt a temporary repo, forked from one read-only copy of the base branch per run, and an expiring write token. Farcast checks out results in detached worktrees with Git hooks disabled. See the [security model](docs/security-model.md) and [provider terms](docs/terms-of-service.md).

## Development, Testing & Project Skills

### Workspace Layout

```text
packages/
├── core/   # @farcast/core — config, SQLite DB (+ telemetry), keyring, Artifacts clients (HTTP API + `cf` CLI), git worktrees, adapters, service
├── cli/    # @farcast/cli  — arg parser, formatters and CLI commands (including `farcast ui`)
├── modal/  # @farcast/modal — Modal sandbox provider for `farcast exec` and verification
├── sail/   # @farcast/sail — Sail Research provider for `farcast exec`, and image builds for gateway jobs on Sail
├── gateway/ # @farcast/gateway — Cloudflare Worker, sandbox providers and the `fcg` client for `farcast gateway`
├── runtime/ # @farcast/runtime — Effect v4 run workers and desktop delivery
├── mcp/    # @farcast/mcp  — stdio MCP server (33 tools + 4 resources + invocation telemetry)
└── ui/     # @farcast/ui   — coss/ui + React 19 live monitor dashboard and Bun HTTP/SSE server
```

### Scripts

```bash
bun test            # Run all unit, contract, server, and integration tests
bun run typecheck   # TypeScript typechecking (`tsc --noEmit`)
bun run ui          # Launch live monitor GUI at http://127.0.0.1:4319
bun run ui:dev      # Vite HMR dev server for packages/ui
bun run build:ui    # Build single-file packages/ui/dist/index.html
bun run build:gateway # Bundle the gateway Worker into packages/gateway/dist/worker.js
bun run build       # Build UI and gateway + compile standalone `dist/farcast` and `dist/farcast-mcp` binaries
bun run cli -- ...  # Execute CLI directly via Bun
bun run mcp         # Execute MCP stdio server directly via Bun
```

### Project Skills (`.agents/skills/`)

This repository includes curated agent skills under `.agents/skills/` for contributors and coding agents working on Farcast:

- `artifacts` — Cloudflare Artifacts API and Git token conventions
- `bun` — Bun runtime, SQLite, and single-file binary compilation guidance
- `cli-creator` — CLI ergonomics, `--json` output, and exit-code conventions
- `emil-design-eng` — UI polish, interaction and animation guidance
- `mcp-builder` — MCP server tool/resource schema and stdio transport standards
- `security-review` — Secret handling, token scoping, and prompt/worktree isolation checks
- `tmux` — Headless `tmux` session automation patterns for the `agy` driver
- `using-git-worktrees` — Safe bare-cache and detached worktree management


### Codex compatibility

On Codex versions without `cloud status`, Farcast reports the provider state as unknown and continues checking the Git handoff. Follow-ups use noninteractive `codex exec resume --cloud --json` with the message on stdin. An inherited `FARCAST_CODEX_ENV` can override the saved environment. If it is obsolete, unset it in the parent session and restart the client.
