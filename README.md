<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-wordmark.svg">
    <img src="assets/logo-wordmark.svg" alt="Farcast" width="340">
  </picture>
</p>

# Farcast

**Run coding agents in parallel and check their work before you ship.** Farcast gives you a local CLI (`farcast`), an MCP server (`farcast-mcp`) and a live monitor (`farcast ui`) for Claude Code, Codex Cloud and Antigravity Remote Agents.

Each agent returns its commits through a GitHub branch by default or a temporary Cloudflare Artifacts repository with `--handoff artifacts`. Pull the results into separate worktrees, compare diffs and open a pull request for your pick.

<img src="site/public/logos/modal.svg" width="20" height="20" alt="Modal" align="absmiddle"> **[Build checks with Modal](#remote-builds-with-modal)** · Run builds, tests, type checks and lint in a disposable sandbox with `farcast exec`. Start from your own working tree or an agent’s pulled changes. Your Modal login stays local.

### Agent support at a glance

| Agent | Status | What you need |
| --- | --- | --- |
| **Codex** (`codex`) | Works well | Sign in to `codex` and create the shared `farcast` cloud environment once ([setup](#2-cloud-agent--github-setup)). Starts, reports status and links its task page without any further step. |
| **Claude** (`claude`) | Works well, after one-time setup | The `claude` CLI won't create cloud sessions from a script, so Farcast starts Claude through a Claude Code **scheduled task with an API trigger**. Set it up once ([steps](#2-cloud-agent--github-setup)). Without it, every Claude attempt sits `queued` until you paste a `claude --cloud` command yourself. |
| **Antigravity** (`agy`) | Experimental, not recommended | Slow, and hard to control: there is no headless mode, no web link for the conversation, and `farcast stop` can't cancel the remote agent. In our test on a small read-only task, Claude and Codex each finished in about 2 minutes, while agy was still scanning after 9 and had to be stopped by hand. |

For the most reliable results, start one run with `--agent claude` and another with `--agent codex`, rather than using `--agent all`, which also starts agy.

### Your agent logins stay where you signed in

Many cloud-agent setups copy your Claude Pro/Max (or ChatGPT) sign-in token into a third-party sandbox so the agent can run there. Anthropic's terms forbid tools from collecting, storing or passing along Claude.ai credentials, so that pattern puts your subscription at risk.

Farcast keeps the split the other way round:

- **Each CLI keeps its own login.** The official `claude`, `codex` and `agy` CLIs run signed in with your own account. Farcast never reads, stores or forwards their credentials (`~/.claude`, `CLAUDE_CODE_OAUTH_TOKEN`, `~/.codex`, Antigravity's session).
- **Compute runs where you chose.** `codex exec --cloud` and `agy --remote-agent` run in OpenAI's and Google's own sandboxes. Claude runs in Anthropic's cloud, in a session you start from your own terminal with your own login. Farcast never copies your login anywhere.
- **Farcast hands agents nothing of yours.** By default (GitHub handoff) each agent pushes a handoff branch through its vendor's own GitHub connection. For stricter isolation, `--handoff artifacts` gives each agent only an expiring write token for its own throwaway Artifacts repo. Either way your GitHub login and Cloudflare API token stay on your machine.

See [docs/security-model.md](docs/security-model.md) and [docs/terms-of-service.md](docs/terms-of-service.md) for details.

---

## Architecture & Lifecycle

```
┌────────────────────────────────────────────────────────────────────────────┐
│                         Local Operator / IDE                               │
│     Terminal (`farcast`)   or   MCP Host (T3 Code, Claude Code, Codex, agy)│
└───────────────────────────────┬────────────────────────────────────────────┘
                                │ CLI / stdio JSON-RPC (`farcast-mcp`)
                                ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                     Farcast Core (`@farcast/core`)                         │
│   • SQLite state (`~/.farcast/farcast.db`) & redacted logs                 │
│   • OS Keyring (`CLOUDFLARE_API_TOKEN` never leaves your machine)          │
│   • Bare Git cache + isolated detached worktrees (`core.hooksPath=/dev/null`)│
└──────┬──────────────────────────────┬──────────────────────────────┬───────┘
       │ 1. Stage repo + mint         │ 2. Launch with immutable     │ 4. Pull via
       │    scoped write token        │    Handoff Contract          │    read token
       ▼                              ▼                              ▼
┌─────────────────────┐      ┌───────────────────────────────────────────────┐
│ Cloudflare Artifacts│◄─────│  Agents (run in parallel or solo)             │
│  ephemeral repo     │ 3.   │   • claude (cloud, started by you)            │
│  `run-<id>`         │ push │   • codex  (`codex exec --cloud --json`)      │
│  branch: `result`   │      │   • agy    (`agy --remote-agent` via tmux)    │
└─────────────────────┘      └───────────────────────────────────────────────┘
                                                                     │
       ┌─────────────────────────────────────────────────────────────┘
       ▼ 5–7. `compare` → `ship` (GitHub PR via `gh`) → `clean` (revoke & delete)
┌────────────────────────────────────────────────────────────────────────────┐
│                         GitHub Upstream Repository                         │
└────────────────────────────────────────────────────────────────────────────┘
```

### 7-Step Lifecycle

1. **Stage (`farcast start`)** — By default (GitHub handoff) assigns each attempt its own handoff branch on the GitHub repo: `farcast/<attempt-id>`, or `claude/farcast-<attempt-id>` for Claude, whose cloud git proxy only accepts `claude/*` branches. With `--handoff artifacts` it instead creates an ephemeral Cloudflare Artifacts Git repo (`run-<run>-<agent>`) per attempt in the `farcast` namespace, copies in the base branch, and mints a repo-scoped, expiring write token:
   - **Public repos** are imported by Cloudflare directly.
   - **Private repos** can't be imported by Artifacts, so Farcast creates an empty repo and pushes the base branch from your machine using your own git credentials (e.g. `gh auth git-credential`). The temporary push token is revoked immediately.
   - The unused token Artifacts returns on import is revoked right away, so each attempt has exactly one active token: the agent's write token.
2. **Launch** — Wraps your task inside `<TASK>...</TASK>` delimiters, appends the immutable **Farcast Handoff Contract**, and dispatches the session non-blocking to `claude`, `codex`, `agy`, or `all`. For `claude`, Farcast prints (and copies to your clipboard) the command for you to start the session yourself; the result is picked up from the handoff branch with no further step.
3. **Monitor (`status`, `wait`, `logs`, `followup`, `stop`)** — Polls remote agent state and checks the Artifacts `result` branch / `FARCAST_DONE <sha>` marker. Send follow-up prompts or stop attempts anytime.
4. **Pull (`farcast pull`)** — Mints a short-lived read token (revoked as soon as the fetch finishes), fetches the `result` branch into Farcast's bare repo cache (without saving credentials to `.git/config`), and checks out an isolated detached Git worktree with repository hooks disabled.
5. **Compare (`farcast compare`)** — Computes per-attempt diff statistics (files changed, insertions, deletions) against the base branch so you can inspect and evaluate competing implementations locally.
6. **Ship (`farcast ship`)** — Pushes the winning attempt's branch to GitHub and opens a pull request via `gh` (draft by default; pass `--no-draft` for ready-for-review).
7. **Clean (`farcast clean` / `farcast gc`)** — Revokes all active Artifacts tokens for the attempt, deletes the ephemeral Artifacts repository, removes local worktrees, removes any pending Claude prompt file, and cleans up any detached `tmux` sessions.

---

## Installation

### Quick Install

Install the prebuilt `farcast` and `farcast-mcp` binaries (no Bun needed):

```bash
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh
```

The installer detects your OS and CPU, downloads the matching release archive, verifies its SHA-256 checksum against the release's `checksums.txt`, and installs both binaries into `~/.local/bin` (no `sudo`). If that directory isn't on your `PATH`, it prints the line to add for bash, zsh or fish.

Options (flags after `sh -s --`, or environment variables):

```bash
# Pin a version (v0.1.0 or 0.1.0; default: latest)
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh -s -- --version v0.1.0

# Install somewhere else
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh -s -- --dir ~/bin

# Same via environment variables
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | FARCAST_VERSION=0.1.0 FARCAST_INSTALL_DIR=~/bin sh
```

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--version <tag>` | `FARCAST_VERSION` | `latest` |
| `--dir <path>` | `FARCAST_INSTALL_DIR` | `~/.local/bin` |
| `--repo <owner/name>` | `FARCAST_REPO` | `Farcast-Dev/Farcast` |

**Private repository:** while the repo is private, the public `releases/latest/download` URLs return 404. Fetch the script with your GitHub credentials instead:

```bash
gh api repos/Farcast-Dev/Farcast/contents/install.sh -H 'Accept: application/vnd.github.raw' | sh
```

The installer then downloads the release with your credentials, in this order: `GITHUB_TOKEN` / `GH_TOKEN` if set (via the GitHub API; the token is never printed), otherwise a logged-in `gh` CLI (`gh auth login`), otherwise the public URLs.

**Supported platforms:** Linux (glibc) and macOS, on x64 and arm64. On Apple Silicon the native arm64 build is installed even from a Rosetta shell. musl-based distros (e.g. Alpine) and native Windows aren't supported: use a glibc distro/container or WSL, or build [from source](#from-source).

**Uninstall:**

```bash
rm ~/.local/bin/farcast ~/.local/bin/farcast-mcp
```

**Releases** are cut by pushing a `v*` tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`); CI builds the binaries for every platform and attaches them, `checksums.txt` and `install.sh` to the GitHub Release.

### Prerequisites

- **Runtime (from source / build):** [Bun](https://bun.sh) 1.2+
- **Required locally:** `git` 2.31+
- **Optional (by workflow):**
  - `gh` (GitHub CLI) — required for `farcast ship`
  - `tmux` 3.0+ — required for the `agy` Remote Agents driver
  - Agent CLIs you want to orchestrate: `claude`, `codex`, and/or `agy`

### From Source

```bash
git clone https://github.com/Farcast-Dev/Farcast.git
cd Farcast
bun install

# Run CLI from source
bun run cli -- --help

# Run stdio MCP server from source
bun run mcp
```

### Standalone Single Binaries (`bun build --compile`)

Compile self-contained native executables with no runtime Bun dependency:

```bash
bun run build
```

This produces:

- `dist/farcast` — standalone CLI binary
- `dist/farcast-mcp` — standalone stdio MCP server binary

Optionally install them onto your `PATH`:

```bash
mkdir -p ~/.local/bin
cp dist/farcast dist/farcast-mcp ~/.local/bin/
```

---

## Remote builds with Modal

**Can remote Claude use Modal?** You can check Claude’s commits on Modal from your machine. Claude runs in Anthropic’s cloud and cannot invoke your local `farcast exec` or access your Modal login. Checks are manual. A local Claude Code session with shell access can run the CLI for you.

After Claude pushes a result, run these commands locally. Replace the example run ID and use the path from the **WORKTREE** column.

```sh
farcast pull abc123 --agent claude
worktree="/path/from/WORKTREE"
farcast exec --repo "$worktree" --dry-run
# After reviewing the file list, run the project's checks.
farcast exec --repo "$worktree" -- "bun install --frozen-lockfile" "bun run build" "bun test"
```

If a check fails, send Claude a sanitized summary with `farcast followup`. Pull the new commit and rerun the checks. The same workflow works for Codex and Antigravity.

### Setup and standalone checks

`farcast exec` runs commands in one disposable Linux VM using your own [Modal account](https://modal.com/pricing). It works independently of cloud agents, GitHub and Cloudflare. You need local Git and tar. Sign in once with the official `modal setup` command or configure the SDK locally with `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. The compiled CLI includes the JS SDK. `farcast doctor` checks local credential availability offline.

```sh
farcast exec --dry-run
farcast exec -- "bun install --frozen-lockfile" "bun test"
farcast exec --repo . --workdir apps/web -- "pnpm build"
farcast exec --cpu 8 --memory 32GiB --timeout 600 --json -- "uv sync --frozen" "uv run pytest"
```

**Review the dry run before uploading private code.** Farcast sends the current directory (or `--repo`) with tracked changes and non-ignored untracked files. It excludes symlinks, hard links and common sensitive paths including `.env*`, key files and credential directories. Filename filters cannot detect embedded secrets or customer data. Only use approved repositories. Never put credentials in commands. Farcast does not forward the host environment, Git metadata or Modal credentials.

Farcast detects Bun, Node (npm, pnpm or Yarn), and Python with uv. Bun uses Node slim with Bun installed during image preparation. Use `--image` for a trusted Debian-based image with your toolchain preinstalled. Image preparation uses the network. Sandbox outbound TLS is restricted to detected package registries plus any exact hosts supplied with repeated `--allow HOST` flags. Commands share files but run in separate shells. Files disappear when the sandbox terminates.

Defaults are 4–16 vCPUs, 16–32 GiB and 900 seconds. CPU and memory flags set fixed allocations. Larger reservations can increase charges. Optional defaults in `~/.farcast/config.json` look like this.

```json
{
  "compute": {
    "provider": "modal",
    "cpu": { "min": 4, "max": 16 },
    "memoryGiB": { "min": 16, "max": 32 },
    "network": "registry-only",
    "timeoutSeconds": 900,
    "keepGoing": false
  }
}
```

Execution stops at the first failure unless you pass `--keep-going`. Logs stream to stderr. With `--json`, stdout contains `plan`, `dryRun` and ordered `steps` with each remote `exitCode` and `durationMs`. CLI exit codes are 0 for success, 1 for failed steps, 2 for usage errors and 4 for Modal availability errors. No local fallback runs your commands. Override the default image builder with `MODAL_IMAGE_BUILDER_VERSION` if needed.

## One-Time Setup

### 1. Cloudflare Artifacts (Default Handoff Backend)

Farcast uses Cloudflare Artifacts to stage ephemeral per-attempt Git repositories and mint repo-scoped, expiring Git tokens.

Create a Cloudflare API token with **Artifacts** permissions and obtain your **Cloudflare Account ID**, then store them in your OS keyring (recommended) or environment variables.

#### Easiest: use your `cf` CLI login (no API token)

If the [Cloudflare CLI](https://developers.cloudflare.com/artifacts/api/cli-commands/) (`cf`) is installed and signed in, Farcast uses it automatically whenever no `CLOUDFLARE_API_TOKEN` is stored:

```bash
cf auth login
farcast doctor   # cloudflare=cf CLI login
```

Optional overrides: `FARCAST_CF_PROFILE` (a named `cf auth` profile), `FARCAST_CF_CLI_BIN` (path to `cf`), `FARCAST_CF_CLI=0` (turn the fallback off). A stored API token always takes precedence.

#### Storing Credentials in the OS Keyring

Farcast automatically reads secrets from your system keyring under service name `farcast` (accounts `cloudflare_api_token` and `cloudflare_account_id`), with environment variables taking precedence if set:

- **macOS Keychain:**
  ```bash
  security add-generic-password -U -s farcast -a cloudflare_account_id -w "<YOUR_ACCOUNT_ID>"
  security add-generic-password -U -s farcast -a cloudflare_api_token -w "<YOUR_API_TOKEN>"
  ```
- **Linux Secret Service (`libsecret-tools` / `secret-tool`):**
  ```bash
  printf '%s' "<YOUR_ACCOUNT_ID>" | secret-tool store --label="farcast:cloudflare_account_id" service farcast account cloudflare_account_id
  printf '%s' "<YOUR_API_TOKEN>" | secret-tool store --label="farcast:cloudflare_api_token" service farcast account cloudflare_api_token
  ```
- **Environment variables (fallback / CI / headless VMs):**
  ```bash
  export CLOUDFLARE_ACCOUNT_ID="<YOUR_ACCOUNT_ID>"   # or CF_ACCOUNT_ID
  export CLOUDFLARE_API_TOKEN="<YOUR_API_TOKEN>"     # or CF_API_TOKEN
  ```

#### Configuration (`~/.farcast/config.json`) & Environment Overrides

Farcast reads optional defaults from `~/.farcast/config.json` (or `$FARCAST_HOME/config.json`):

```json
{
  "cloudflareAccountId": "<optional-account-id>",
  "cloudflareNamespace": "farcast",
  "worktreesDir": "~/Hircentive/.farcast/worktrees",
  "defaultStaleTimeoutSeconds": 7200,
  "defaultWriteTokenTtlSeconds": 7200,
  "defaultReadTokenTtlSeconds": 3600,
  "agyTokenTtlSeconds": 86400,
  "gcMaxAgeDays": 7,
  "defaultCodexEnv": "<workspace-id>~asenvcfg_<hex>",
  "defaultAgyProject": "<optional-agy-project>",
  "defaultAgyModel": "<optional-agy-model>",
  "claudeRoutineId": "trig_<id>"
}
```

> **Note:** Never put `CLOUDFLARE_API_TOKEN` inside `config.json`. Farcast only reads the API token from the OS keyring or environment.

Supported environment overrides:

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `FARCAST_HOME` | `~/.farcast` | Root directory for `config.json`, `farcast.db`, `logs/`, and `repos/` |
| `FARCAST_WORKTREES_DIR` | `~/Hircentive/.farcast/worktrees` | Directory where pulled attempt worktrees are checked out |
| `CLOUDFLARE_ACCOUNT_ID` / `CF_ACCOUNT_ID` | — | Cloudflare account ID |
| `CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN` | — | Cloudflare API token (prefer OS keyring) |
| `CLOUDFLARE_ARTIFACTS_NAMESPACE` | `farcast` | Cloudflare Artifacts namespace |
| `CLOUDFLARE_API_BASE_URL` | `https://api.cloudflare.com/client/v4` | Custom Cloudflare API base URL |
| `FARCAST_CODEX_ENV` | — | Default Codex cloud environment ID (`--env`), e.g. `<workspace-id>~asenvcfg_<hex>`; use one shared environment that includes all your repos |
| `FARCAST_CF_PROFILE` | — | Named `cf auth` profile for the `cf` CLI login fallback |
| `FARCAST_CF_CLI_BIN` | `cf` | Path to the `cf` binary |
| `FARCAST_CF_CLI` | on | Set to `0` to disable the `cf` CLI login fallback |
| `FARCAST_AGY_PROJECT` | — | Default Antigravity project (`--project`) |
| `FARCAST_AGY_MODEL` | — | Default agy model (`--agy-model`), an ID from `agy models` such as `gemini-4-neon-low`. The effort level is part of the ID; agy has no separate effort setting. Unset uses agy's own default |
| `FARCAST_CLAUDE_ROUTINE` | — | Claude Code scheduled task (`trig_...`) with an API trigger; Farcast fires it to start Claude attempts automatically |
| `FARCAST_CLAUDE_ROUTINE_TOKEN` | — | That task's API trigger token (prefer the OS keyring account `claude_routine_token`) |

#### Handoff modes: `github` (default) vs `artifacts`

| | `--handoff github` (default) | `--handoff artifacts` |
| --- | --- | --- |
| Setup | None beyond your agents' GitHub connections | Cloudflare account + `cf auth login` or API token |
| Where the agent pushes | `farcast/<attempt-id>` (Claude: `claude/farcast-<attempt-id>`) on your GitHub repo | `result` on a throwaway Artifacts repo |
| What the agent can write to | Whatever its vendor's GitHub connection allows on your repo | Only its own Artifacts repo, with a token that expires |
| Repo size | No limit | History must fit Artifacts' size limit |

GitHub handoff is the easy default: no Cloudflare setup, no size limit, private repos work without a local push. The trade-off is isolation. The agent pushes with its vendor's GitHub access, so Farcast's handoff contract (push only to the handoff branch) is an instruction, not an enforced limit; protect your default branch on GitHub. Use `--handoff artifacts` when you want each agent locked to one throwaway repo. `farcast clean` deletes the handoff branch or the Artifacts repo.

---

### 2. Cloud Agent & GitHub Setup

1. **Pushing the result:**
   - **GitHub handoff (default):** each agent needs push access to the repo through its vendor's GitHub connection (Claude GitHub App, the Codex environment's GitHub connection, Antigravity's GitHub access).
   - **Artifacts handoff (`--handoff artifacts`):** the cloud sandbox's egress policy must allow `*.artifacts.cloudflare.net` and `artifacts.cloudflare.dev`.
2. **Claude Code (`claude`):**
   Install Claude Code CLI (`2.1.112+` tested for `--cloud` and `-p --output-format json --cloud <session>`; `farcast doctor` also uses `claude agents --json --all` as a sign-in check) and sign in with `claude login`.
   Claude runs only in Anthropic's cloud, in a session you start yourself:
   - **Automatic start (required for unattended runs):** the `claude` CLI refuses to create cloud sessions without an interactive terminal, so Farcast starts them through a Claude Code [scheduled task with an API trigger](https://code.claude.com/docs/en/routines#add-an-api-trigger), Anthropic's documented way to start cloud sessions from scripts. Set it up once:
     1. At [claude.ai/code/routines](https://claude.ai/code/routines), create a task named `farcast`: select **every repo** you run Farcast on, your `farcast` cloud environment and a model, remove connectors it doesn't need, and use these instructions: `Carry out the Farcast task in the routine-fire-payload block exactly as written, including its FARCAST HANDOFF CONTRACT. Work only in the repository it names.`
     2. Under **Trigger**, select **API**, create the task, and copy the token (shown once). The task ID is the `trig_...` part of its URL.
     3. Store the token in the keyring (`printf '%s' "<TOKEN>" | secret-tool store --label="farcast:claude_routine_token" service farcast account claude_routine_token`, or `FARCAST_CLAUDE_ROUTINE_TOKEN`) and the ID as `"claudeRoutineId"` in `~/.farcast/config.json` (or `FARCAST_CLAUDE_ROUTINE`).

     `farcast start` then POSTs the prompt to the task's `/fire` endpoint and records the returned session, so the attempt is `running` with its link and accepts `followup` right away. The token can only fire that one task; it is not a Claude login. API fires are limited to 30 per hour per task (100 per account), and the endpoint is a research preview. `farcast doctor` reports the setup as `claude-routine`.

     To check that it works, run `farcast start --agent claude ...`: the attempt should be `running` with a `https://claude.ai/code/...` link straight away. If it is `queued` with a `claude --cloud` command to paste instead, Farcast couldn't fire the scheduled task. Check the token in the keyring, `claudeRoutineId` and `farcast doctor`.
   - **Manual start (no scheduled task configured):** `farcast start` stages the handoff, writes the prompt to a `0600` file under `~/.farcast/pending/`, prints a command such as `cd <repo> && claude --cloud "$(cat <prompt-file>)"`, and copies it to your clipboard when `wl-copy`, `xclip`, `xsel` or `pbcopy` is available (not with `--json`). Paste it into a terminal; that is the only step. The `cd` is included only when you ran `farcast start` inside a clone whose `origin` is `--repo`; otherwise run the command from such a clone. The prompt holds a write token that expires (default 2 hours, `defaultWriteTokenTtlSeconds`), so start the session within that window.
   - **Completion:** Farcast never asks the Claude CLI about a cloud session (`claude agents` lists only local ones). It watches the handoff branch: the attempt becomes `done` when Claude pushes its result, which also deletes the prompt file. Until then the attempt stays `queued` (or `running` once attached), never goes stale, and `farcast wait` waits for it up to `--timeout`.
   - **Optional attach:** `farcast attach <run> <session-id-or-claude.ai/code-url>` records the session so the run shows its link and accepts `followup` (`claude -p --output-format json --cloud <session>`).
   - **Stop:** `farcast stop` only marks the attempt stopped; stop the session itself on claude.ai.
   - Cloud setup, once: at [claude.ai/code](https://claude.ai/code), create a cloud environment (e.g. `farcast`). GitHub handoff needs no extra network access; for `--handoff artifacts`, use **Network access: Full**, or **Limited** with **Allow package managers** and `*.artifacts.cloudflare.net` under **Allowed domains**. Make it the default for CLI sessions with `/remote-env` inside `claude` (this default applies to all your `claude --cloud` sessions). Install the Claude GitHub App on the target repos, otherwise `claude --cloud` uploads a bundle of your local checkout (and can't push a GitHub handoff branch).
3. **OpenAI Codex Cloud (`codex`):**
   - Install Codex CLI (`0.177.4+` verified for `codex exec --cloud --json`) and sign in.
   - Create **one shared environment named `farcast` for all your repos** (an environment can check out several repos, so you only do this once):
     1. Open [chatgpt.com/settings/codex-cloud](https://chatgpt.com/settings/codex-cloud#cloud-environments) → **Create environment** (or, in a new task, **Work in** → **Cloud** → **Select environment** → **Create environment**).
     2. Connect GitHub if prompted, then select **every repo** you want Farcast to run Codex on.
     3. Network: the agent must be able to push its result. For `--handoff artifacts`, either turn on **Enable all public internet access**, or keep it off, allow package managers, and add `*.artifacts.cloudflare.net` under **Additional allowed domains**. For GitHub handoff, the agent needs network access to `github.com` and git credentials that can push to the repo (allowing a domain alone doesn't supply credentials). Without these, Codex finishes but Farcast can't fetch the result; if you can't give Codex GitHub push access, run Codex with `--handoff artifacts`.
     4. Name it `farcast`, select **Publish**, and wait for **Environment published**. A draft (shown as *Unpublished*) is not usable.
     5. To add a repo later: `farcast` environment **…** menu → **Edit** → add the repo → **Republish**. The ID stays the same.
   - Copy the environment ID once. The settings page doesn't display it, so read it from DevTools:
     1. On [chatgpt.com/settings/codex-cloud](https://chatgpt.com/settings/codex-cloud#cloud-environments), open DevTools (**F12**) → **Network**, and filter for `environment-configs`.
     2. Reload the page and select the `environment-configs` request. Its **Response** lists each environment; find the one named `farcast` and copy its ID.
     3. Copy the full ID, `<workspace-id>~asenvcfg_<hex>`. Codex CLI 0.177.4 rejects the short `asenvcfg_<hex>` form with `RpcStatus { code: 3 }`, the same error as an unknown ID. The environment must also belong to the ChatGPT account and workspace that `codex login` uses.
   - Save it as the default so every run uses it: `export FARCAST_CODEX_ENV='<workspace-id>~asenvcfg_<hex>'` in your shell profile, or `"defaultCodexEnv": "<workspace-id>~asenvcfg_<hex>"` in `~/.farcast/config.json`. Pass `--env` only to override it for one run.
   - Codex task pages live at `https://chatgpt.com/local/<session-id>`; Farcast links there.
   - Known limitation: Codex CLI `0.177.4` has no `codex cloud` subcommand, so `farcast stop` cannot cancel Codex attempts (cancel on chatgpt.com instead). Status still works from the Codex log and the handoff branch.
4. **Antigravity Remote Agents (`agy`), experimental:**
   - **Not recommended for now.** agy is much slower than Claude and Codex, and Farcast can only partly control it (see the limits below). Use it only when you specifically want a third opinion. If you stop an attempt, also stop the conversation in the Antigravity app, because the remote agent keeps running.
   - Install `agy` and `tmux`.
   - Sign in once with `agy` (a personal Google account on Google AI Pro or Ultra; Remote Agents is not offered on Workspace accounts). Remote conversations run in Google's cloud, not in your local folder: attach the repo to the remote project (`/projects` in `agy`, or on antigravity.google.com) and pick it with `--project` / `FARCAST_AGY_PROJECT`.
   - agy has no headless mode for remote agents, so Farcast runs its interactive CLI in a detached `tmux` session and never types into it. If agy asks a question (for example folder trust), `farcast status` says so; answer it with `tmux attach -t farcast-agy-<attempt>`.
   - Limits: remote conversations have no web link of their own, so Farcast shows the conversation ID (resume it with `agy --remote-agent -r <id>`) instead of a link; `stop` ends only the local CLI, because agy has no command to cancel a remote conversation.
   - The work runs in Google's cloud; the local `tmux` session only hosts the agy CLI client for the conversation, so closing it does not stop the agent.
   - **Network secret (`ARTIFACTS_TOKEN`, `--handoff artifacts` only):** Configure `ARTIFACTS_TOKEN` as an HTTP network secret in your `agy` project scoped to `*.artifacts.cloudflare.net` / `artifacts.cloudflare.dev`. When enabled, Farcast omits raw write tokens from the prompt so credentials are injected solely by the network proxy.
5. **GitHub CLI (`gh`):**
   Authenticate `gh` so `farcast ship` can push branches and open pull requests:
   ```bash
   gh auth login
   ```

### 3. Verify Your Setup with `farcast doctor`

```bash
farcast doctor
# Or machine-readable JSON:
farcast doctor --json
```

`farcast doctor` checks `git`, `gh` auth, `tmux`, OS keyring backend, Cloudflare Artifacts API reachability, and installation/auth readiness for `claude`, `codex`, and `agy`.

---

## CLI Reference

### Global Flags

| Flag | Description |
| --- | --- |
| `--json` | Emit machine-readable JSON on stdout (also formats errors as JSON) |
| `-h`, `--help` | Show global or command-specific help |
| `-v`, `--version` | Print CLI version (`farcast 0.1.0`) |

### Commands (15)

| Command | Usage & Key Options | Description |
| --- | --- | --- |
| `start` | `farcast start --agent <claude\|codex\|agy\|all> --repo <repo> [--base <branch>] [--handoff <github\|artifacts>] [--env <codex-env>] [--project <agy-project>] [--agy-model <model>] [--timeout <sec>] [--task "<task>"] "<task>"` | Stage handoff repo(s) and launch one or all agents (non-blocking). Claude starts automatically through its scheduled task; without one, Farcast prints a `claude --cloud` command for you to run |
| `attach` | `farcast attach <run> <session-id-or-url>` | Optional: link a Claude cloud session you started yourself (`session_…`/`cse_…` ID or `https://claude.ai/code/…` URL) to its attempt, for its link and follow-ups |
| `list` | `farcast list [--agent <claude\|codex\|agy>] [--status <queued\|running\|done\|failed\|stale\|stopped>] [--limit <n>]` | List tracked runs and their attempts |
| `status` | `farcast status [<run>] [--changed] [--stale-timeout <sec>]` | Check one run or all active runs. The handoff branch is checked first; a pushed result marks the attempt `done` without asking the agent CLI (`--changed` filters to state transitions) |
| `followup` | `farcast followup <run> "<message>" [--agent <claude\|codex\|agy>]` | Send a follow-up prompt to an active attempt (or all attempts in a run). Messages may not start with `-`. The attempt is done again only when the agent pushes a newer commit. |
| `stop` | `farcast stop <run> [--agent <claude\|codex\|agy>]` | Stop a running attempt or all attempts in a run |
| `exec` | `farcast exec [--repo DIR] [--dry-run] -- "command" ...` | Run [build checks on Modal](#remote-builds-with-modal) from a local checkout (CLI only) |
| `pull` | `farcast pull <run> [--agent <claude\|codex\|agy>]` | Fetch completed commit(s) into isolated local detached Git worktree(s) |
| `wait` | `farcast wait <run> [--timeout <sec>] [--interval <sec>] [--agent <claude\|codex\|agy>]` | Block until the run's attempt(s) reach a terminal state. Watches only for the pushed result (one `git ls-remote`), every 15s backing off to every 2 min (`--interval` fixes the rate); asks agent CLIs at most every 10 min, and never once the result is pushed |
| `compare` | `farcast compare <run>` | Show a side-by-side diff summary (files changed, insertions, deletions) across attempts |
| `ship` | `farcast ship <run> [--agent <claude\|codex\|agy>] [--title <t>] [--body <b>] [--branch <name>] [--draft \| --no-draft]` | Push the selected attempt's branch to GitHub and open a PR (draft by default) |
| `clean` | `farcast clean <run> [--agent <claude\|codex\|agy>] [--rotate-agy-secret]` | Revoke scoped tokens, delete ephemeral Artifacts repo, and remove local worktrees |
| `logs` | `farcast logs <run> [--agent <claude\|codex\|agy>] [--limit <n>]` | Display recorded lifecycle events and redacted recent agent output |
| `doctor` | `farcast doctor` | Verify local tools, keyring, Cloudflare Artifacts connectivity, and agent CLIs |
| `gc` | `farcast gc [--max-age-days <n>] [--dry-run]` | Garbage-collect stale Artifacts repos, orphaned worktrees, and stale attempts |
| `ui` | `farcast ui [--port <port>] [--host <host>] [--open]` | Start the live local monitor GUI (`coss/ui`) for T3 Code preview pane (default `http://127.0.0.1:4319`) |

> **Tip:** All run-scoped commands accept unique `<run>` ID prefixes (e.g., `farcast status a1b2`).

### Examples

```bash
# Launch on a single agent with JSON output
farcast start --agent claude --repo acme/api --base main "Add rate limiting to /v1/login" --json

# Claude: with the scheduled task set up, the attempt starts `running` with its
# claude.ai/code link. Without it, paste the printed `claude --cloud ...` command
# (already on your clipboard) into a terminal. Either way, `wait` picks up the
# result from the handoff branch
farcast start --agent claude --repo acme/api "Add rate limiting to /v1/login"
farcast wait a1b2c3d4

# Optional: record the cloud session for its link and follow-ups
farcast attach a1b2c3d4 https://claude.ai/code/session_01AbCdEf

# Check only runs whose status changed since the last poll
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

> **Note:** `--agent all` includes agy, which is [experimental](#agent-support-at-a-glance) and usually finishes long after the others. If it holds up `wait`, stop it with `farcast stop <run-id> --agent agy`, then pull and compare the other two. To skip agy entirely, start Claude and Codex as two separate runs.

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

# 6. Delete ephemeral Artifacts repos, revoke tokens, and prune local worktrees
farcast clean <run-id>
```

---

## MCP Server Setup (`farcast-mcp`)

`farcast-mcp` exposes Farcast over **stdio JSON-RPC** with zero stray output on stdout (all fatal diagnostics go to stderr).

### T3 Code

Add `farcast` to your T3 Code MCP servers configuration:

```json
{
  "mcpServers": {
    "farcast": {
      "command": "/path/to/Farcast/dist/farcast-mcp",
      "args": [],
      "env": {
        "FARCAST_HOME": "~/.farcast"
      }
    }
  }
}
```

#### T3 Scheduled Task (Background Status Watcher)

Set up a recurring T3 scheduled task every **20 minutes** to monitor in-flight cloud agents and notify you only when attempts change state:

- **Schedule:** Every 20 minutes (`*/20 * * * *`)
- **Prompt / Command:** Run `farcast status --changed` (or call `farcast_status` with `{ "changed": true }`) and summarize any attempts that transitioned to `done`, `failed`, or `stale`, including run IDs and next suggested actions (`farcast pull` / `farcast compare`).

### Claude Code

```bash
# Using the compiled binary on PATH:
claude mcp add farcast -- farcast-mcp

# Or pointing directly to the built binary:
claude mcp add farcast -- /path/to/Farcast/dist/farcast-mcp
```

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.farcast]
command = "/path/to/Farcast/dist/farcast-mcp"
args = []
```

### Antigravity (`agy`)

Add to your Antigravity MCP server configuration:

```json
{
  "mcpServers": {
    "farcast": {
      "command": "/path/to/Farcast/dist/farcast-mcp",
      "args": []
    }
  }
}
```

### Agent Skill

[`skills/farcast/SKILL.md`](skills/farcast/SKILL.md) teaches any coding agent (Claude Code, Codex, Antigravity, …) the full Farcast workflow: check setup, start, wait, pull, compare, ship and clean. It covers both the CLI and the MCP tools, and has the agent ask before shipping or cleaning up. Install it with the [`skills`](https://github.com/vercel-labs/skills) CLI:

```bash
npx skills add Farcast-Dev/Farcast --skill farcast
```

Or copy `skills/farcast/` into your agent's skills folder (e.g. `~/.claude/skills/farcast/`).

### Exposed MCP Tools (13)

`farcast-mcp` exposes **13** tools corresponding to the CLI workflow. `farcast gc` is intentionally **excluded** from MCP so bulk garbage collection remains a deliberate local CLI action.

| MCP Tool | CLI Equivalent | Purpose |
| --- | --- | --- |
| `farcast_start` | `farcast start` | Launch one or all agents (non-blocking); `host` picks where Claude runs |
| `farcast_attach` | `farcast attach` | Optional: link a Claude cloud session the user started to a `host: "cloud"` attempt, for its link and follow-ups |
| `farcast_list` | `farcast list` | List tracked runs filtered by agent, status, or limit |
| `farcast_status` | `farcast status` | Check one or all active runs, handoff branch first (`changed`, `staleTimeoutSeconds`) |
| `farcast_followup` | `farcast followup` | Send a follow-up prompt to an active run/attempt |
| `farcast_stop` | `farcast stop` | Stop running attempt(s) |
| `farcast_pull` | `farcast pull` | Fetch completed results into local detached worktrees |
| `farcast_wait` | `farcast wait` | Block until attempt(s) reach a terminal state, checking for the pushed result every 15s backing off to 2 min |
| `farcast_compare` | `farcast compare` | Compare diff stats and changed files across attempts |
| `farcast_ship` | `farcast ship` | Push winning branch and open a GitHub PR |
| `farcast_clean` | `farcast clean` | Delete Artifacts repos, revoke tokens, and remove local worktrees |
| `farcast_logs` | `farcast logs` | Retrieve lifecycle events and redacted recent log output |
| `farcast_doctor` | `farcast doctor` | Check environment, Cloudflare Artifacts, and agent readiness |

Every tool returns structured JSON (`content` + `structuredContent`). On failure, tools return `isError: true` containing `{ error: { code, exitCode, message, cliCommand, details? } }`, where `cliCommand` is an exact, copy-pasteable `farcast ...` reproducer.

### Exposed MCP Resources (2)

| URI | Description |
| --- | --- |
| `farcast://runs` | JSON array of all tracked Farcast runs and their attempts |
| `farcast://runs/{id}` | Detailed JSON for a single run including attempts and event history (supports template listing and ID completion) |

---

## Live Monitor GUI (`farcast ui` — built with `coss/ui`)

Farcast ships a real-time local monitor built with React 19, Base UI, Tailwind CSS v4, and [`coss.com/ui`](https://coss.com/ui) components that streams live updates over Server-Sent Events (`/api/stream`) directly from SQLite (`~/.farcast/farcast.db`) — showing everything both **`farcast-mcp`** and the **`farcast` CLI** are doing in real time.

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

- **Network Stage**: T3 orchestrator hub connected by animated SVG routes to each cloud agent (`Claude`, `Codex`, `Antigravity`), with outbound flow pulses while `running`, inbound returning pulses when `ready` (waiting to pull), 7-bar activity waveforms, live elapsed timers, and a compact list toggle. Clicking any agent card opens its original remote session directly on the vendor's website when the attempt has one (`claude.ai/code` for Claude cloud sessions; local/SSH Claude runs have no web page, `chatgpt.com/local/<id>` for Codex; Antigravity remote conversations have no per-conversation page).
- **Run selector**: when several runs exist, a `coss/ui` Select in the header switches the active run.
- **Agent Inspector Dialog**: Click the inspect (`Eye`) button on any agent card to view session ID & link, Artifacts repo, result SHA, local worktree path, PR link, filtered session timeline, and redacted output log tail.
- **Orchestrator Activity & MCP/CLI Feed**: Unified chronological stream plus a dedicated **MCP & CLI** table logging every `farcast-mcp` tool/resource call and `farcast` CLI command (channel, action, redacted args, status, exit code, duration, run ID).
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

Agent logins stay with their own CLIs on the machine where you signed in, Claude runs in a cloud session you start, Cloudflare tokens are repo-scoped and short-lived, and pulled code runs in detached worktrees with hooks disabled. See [docs/security-model.md](docs/security-model.md) for the full model.

---

## Terms of Service

Farcast runs each provider's own, unmodified CLI with your own sign-in and never touches agent credentials. See [docs/terms-of-service.md](docs/terms-of-service.md) for how this fits the Anthropic, OpenAI, Google Antigravity, Cloudflare and GitHub terms, with links to each source.

---

## Development, Testing & Project Skills

### Workspace Layout

```text
packages/
├── core/   # @farcast/core — config, SQLite DB (+ telemetry), keyring, Artifacts clients (HTTP API + `cf` CLI), git worktrees, adapters, service
├── cli/    # @farcast/cli  — arg parser, formatters, 14 CLI commands (including `farcast ui`)
├── mcp/    # @farcast/mcp  — stdio MCP server (12 tools + 2 resources + invocation telemetry)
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

This repository includes curated agent skills under `.agents/skills/` (tracked in `skills-lock.json`) for contributors and coding agents working on Farcast:

- `artifacts` — Cloudflare Artifacts API and Git token conventions
- `bun` — Bun runtime, SQLite, and single-file binary compilation guidance
- `cli-creator` — CLI ergonomics, `--json` output, and exit-code conventions
- `mcp-builder` — MCP server tool/resource schema and stdio transport standards
- `security-review` — Secret handling, token scoping, and prompt/worktree isolation checks
- `tmux` — Headless `tmux` session automation patterns for the `agy` driver
- `using-git-worktrees` — Safe bare-cache and detached worktree management

---
