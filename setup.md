# Set up Farcast

Use GitHub to return commits, Codex Cloud for your first run and `claude --cloud` for Claude. If you only use one agent, skip the other agent’s step.

## 1. Install Farcast and connect GitHub

You need Git 2.31+ and Linux (glibc) or macOS on x64 or arm64. Farcast releases are public, so you can install without signing in to GitHub. Run the installer for both `farcast` and `farcast-mcp`.

```bash
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh
```

The installer detects your OS and CPU, downloads the matching release archive, verifies its SHA-256 checksum against the release's `checksums.txt` (it warns and skips this if no checksum tool is installed), and installs both binaries into `~/.local/bin` (no `sudo`). If that directory isn't on your `PATH`, it prints the line to add for bash, zsh or fish.

Prefer npm? With Node 18 or later, this installs the same two binaries:

```bash
npm install -g farcast
```

See [installation options](#installation-options) for pinned versions, custom paths and source builds.

From a local clone of your GitHub repository, check that `origin` points to the repo you want to use. Sign in with the [GitHub CLI](https://cli.github.com/) and let Git use it over HTTPS. Opening pull requests requires `gh`. Reading results from private repos and deleting handoff branches need Git access to GitHub over HTTPS, which `gh auth setup-git` provides. Without that access, `farcast wait` on a private repo never sees the result.

```sh
farcast --version
git remote get-url origin
gh auth login
gh auth setup-git
```

**GitHub is the default handoff.** Each agent pushes to a separate branch through its own GitHub connection. Give each provider access to the target repo and protect your default branch. Your local `gh` login only covers your own machine.

### Agent Skill

For best results, install the [Farcast skill](skills/farcast/SKILL.md) in your local coding agent. It explains how to launch and compare runs, check changes on Modal, and ask before opening a PR or cleaning up. If you only use the CLI yourself, skip this step.

```bash
npx skills add Farcast-Dev/Farcast --skill farcast
```

Or copy `skills/farcast/` into your agent's skills folder (e.g. `~/.agents/skills/farcast/`). If `farcast doctor` flags an older skill, merge the current instructions into your installed copy, preserving local edits. Version 5 includes `<!-- farcast-skill: 5 -->` below the front matter. For T3 Code, see [completion updates](#completion-updates-in-t3-code).

## 2. Connect Codex Cloud

Install the [Codex CLI](https://developers.openai.com/codex/cli/) and connect the repo to Codex on GitHub with push access. Farcast uses `codex exec --cloud` (verified with CLI 0.177.4).

```sh
codex login
codex exec --help
```

Check that the help lists `--cloud`. If it doesn’t, update Codex and check which `codex` your shell runs. **Leave `--env` unset.** If a Codex task finishes but its handoff branch never appears and the task reports `HTTP 403` on push, the GitHub account Codex uses can’t write to the repo. Grant it write access (for an organization repo, approve the Codex app for that organization), or use `--handoff artifacts`. You can go straight to [verification](#4-verify-your-setup) for a Codex-only setup.

## 3. Connect Claude

Install [Claude Code](https://code.claude.com/docs/en/overview), run `claude auth login` and install the Claude GitHub App on the target repo. At [Claude Code on the web](https://claude.ai/code), choose or create a cloud environment. Set it as the default with `/remote-env` in Claude Code. This setting applies to all CLI cloud sessions.

**By default, you start each Claude session yourself.** `farcast start` prints a `claude --cloud` command. Paste it into your own terminal from the matching clone. Farcast watches the handoff branch for completion. Claude Code starts new cloud sessions only from an interactive terminal, so Farcast can’t run this command for you. For automatic starts, use a routine.

For a session link and follow-ups, run `farcast attach <run> <session-id-or-url>`. It works while the attempt is `queued`, and also on a `done` or `stale` attempt that has no session yet. With Artifacts, start before the write token expires (two hours by default).

That’s all you need. Continue to [verification](#4-verify-your-setup), or set up automatic starts.

### Optional: start Claude automatically with a routine

With a routine, Farcast starts Claude for you, including from MCP. **Use your own routine, on your own Claude account, with your own token. Never share them.** Each teammate needs their own. Runs count toward your plan’s limits. See [how this fits Anthropic’s terms](docs/terms-of-service.md#anthropic-claude-code).

1. Create a [routine](https://claude.ai/code/routines) (Claude now also calls these cloud scheduled tasks) named `farcast`. Select the environment, a model and only the repos you want Claude to work on. Remove unused connectors. **The routine clones only the repos it lists:** before you use Farcast on another repo, add that repo to the routine.
2. Paste these instructions into the routine.

   > Carry out the Farcast task in the routine-fire-payload block exactly as written, including its FARCAST HANDOFF CONTRACT. Work only in the repository it names.

3. Select [API as the trigger](https://code.claude.com/docs/en/routines#add-an-api-trigger) and create the routine. Copy the token while it’s visible. The routine ID is the `trig_...` part of the URL.
4. Set the routine ID directly in your terminal. Replace `trig_REPLACE_ME` with the ID from the URL. Keep the trigger token separate.

   ```sh
   export FARCAST_CLAUDE_ROUTINE='trig_REPLACE_ME'
   ```

   This applies to Farcast commands launched from this shell. To keep it across sessions, add the line to `~/.bashrc` or `~/.zshrc`. In fish, run `set -Ux FARCAST_CLAUDE_ROUTINE trig_REPLACE_ME` once.

   For apps that start outside your shell, such as an MCP host, you can instead save the ID in `~/.farcast/config.json`. Create the directory if needed and merge this field into any existing configuration. The environment variable takes precedence.

   ```json
   { "claudeRoutineId": "trig_REPLACE_ME" }
   ```

Store the **routine trigger token** in your OS keyring. Run the command for your system and paste the token at the prompt.

```sh
# Linux with Secret Service and secret-tool
secret-tool store --label="Farcast Claude routine" service farcast account claude_routine_token
```

```sh
# macOS Keychain
security add-generic-password -U -s farcast -a claude_routine_token -w
```

The trigger token can start only this routine. Keep it out of the configuration file. If you use a secret manager, supply `FARCAST_CLAUDE_ROUTINE_TOKEN` to the Farcast process.

**`claude --cloud` stays available as a fallback.** To start one Claude run yourself, for example when the routine is rate limited or doesn’t list the repo, clear the routine ID for that command and paste the printed command into your terminal.

```sh
FARCAST_CLAUDE_ROUTINE= farcast start --agent claude --repo owner/repo "<task>"
```

This works only if `claudeRoutineId` isn’t also set in `~/.farcast/config.json`.

## 4. Verify your setup

```sh
farcast doctor
```

Check Git and the agents you configured. If you set up a Claude routine, look for `claude-routine`. If it’s missing, check the routine ID. If it reports a missing token, check the keyring or the environment of the process running Farcast. You can skip Cloudflare, Modal, Antigravity and Kiro checks for this workflow.

Try one small task from your clone. Replace `owner/repo` with the GitHub repository and add `--base <branch>` if your base differs from `main`. This starts a real cloud task and asks the agent to push a commit to a handoff branch.

```sh
farcast start --agent codex --repo owner/repo "Fix one typo in the README"
```

To test Claude, use `--agent claude` instead. The attempt stays queued and Farcast prints a command to paste into your terminal. If you set up a routine, you get a running attempt with a session link instead.

Use the run ID printed by `start` in place of `abc123` and replace `codex` with `claude` if you chose Claude. When the agent pushes, `wait` reports completion and `pull` prints the local worktree path.

```sh
farcast wait abc123 --agent codex --timeout 3600
farcast pull abc123
farcast compare abc123
```

[Back to the CLI reference](README.md#cli-reference)

## Optional setup

[Modal](#modal) · [Sail Research](#sail-research) · [Build gateway](#build-gateway) · [Verification profiles](#verification-profiles) · [Antigravity (experimental)](#experimental-antigravity) · [Kiro](#kiro) · [Installation options](#installation-options) · [Configuration](#configuration) · [MCP clients](#mcp-clients) · [Cloudflare Artifacts (experimental)](#experimental-cloudflare-artifacts)

### Modal

`farcast exec` runs commands in one disposable Linux VM using your own [Modal account](https://modal.com/pricing). It works independently of cloud agents, GitHub and Cloudflare. You need local Git and tar. Install the Modal CLI (`pip install modal`) and sign in once with `modal setup`, or configure the SDK locally with `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. The compiled CLI includes the JS SDK. `farcast doctor` checks local credential availability offline.

**`farcast exec` needs v0.2.0 or later.** If it reports an unknown command, update Farcast.

```sh
farcast exec --dry-run
farcast exec -- "bun install --frozen-lockfile" "bun test"
farcast exec --repo . --workdir apps/web -- "pnpm install --frozen-lockfile" "pnpm build"
farcast exec --cpu 8 --memory 32GiB --timeout 600 --json -- "uv sync --frozen" "uv run pytest"
```

**Review the dry run before uploading private code.** Farcast sends the current directory (or `--repo`) with tracked changes and non-ignored untracked files. It excludes symlinks, hard links and common sensitive paths including `.env*`, key files and credential directories. Filename filters cannot detect embedded secrets or customer data. Only use approved repositories. Never put credentials in commands. Farcast does not forward the host environment, Git metadata or Modal credentials; pass dummy or non-secret build-time variables with repeated `--env KEY=VALUE` flags.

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

See [remote builds](README.md#remote-builds) for checking a pulled worktree and downloading outputs.

### Sail Research

Sign in once with `sail auth login` or set a user-scoped `SAIL_API_KEY` in the local environment. Farcast uses the [Sail TypeScript SDK](https://docs.sailresearch.com/reference/typescript-sdk) and creates private Sailboxes. Organization keys cannot create them. Keep the key out of commands and `--env`.

```sh
farcast exec --provider sail --dry-run --fetch dist/app.js
farcast exec --provider sail --fetch dist/app.js -- "npm ci" "npm run build"
```

Review the same source exclusions as for Modal. Each run uses a fresh Sailbox. The allowlist includes detected registries and any exact hosts you add with `--allow`. [Sail also allows its own API](https://docs.sailresearch.com/sailboxes-egress-policy) whenever the box has network access. With no hosts, Farcast disables networking entirely. Image preparation uses the network before the source upload.

Sail uses the upper limits from the compute configuration (16 vCPUs and 32 GiB by default). Use powers of two for `--cpu` (1 to 64) and `--memory` (16 to 256 GiB). Sail returns logs after each command and flags truncated output.

Image preparation has its own timeout. Once Sail creates the box, capacity waits, source upload and commands share the `--timeout` budget. A command timeout returns exit code 124 in the step result. Farcast reserves 30 extra seconds of box lifetime for cleanup. During setup, Ctrl+C waits for the pending SDK call to return so Farcast can terminate a newly created box.

Set `compute.provider` to `"sail"` in `~/.farcast/config.json` to make Sail the default for manual checks. `--provider modal` overrides it for one run. Campaign verification still uses Modal.

### Build gateway

The gateway runs builds for remote Claude and Codex sessions. Jobs run in sandboxes in your Daytona, Modal or Sail account, and a Cloudflare Worker in your account controls them. Each job names its provider, and one job file can use all three.

1. Install wrangler 4 (`npm install -g wrangler`) and run `wrangler login`. If `CLOUDFLARE_API_TOKEN` is set, wrangler uses that token instead, and an Artifacts-only token cannot deploy a Worker.
2. Open R2 in the Cloudflare dashboard and activate it. If your login can use several accounts, set `CLOUDFLARE_ACCOUNT_ID`.
3. Run `farcast gateway deploy`. Farcast stores the admin token in your OS keyring and the gateway's name, address and bucket in `config.json`. If the deploy stops halfway, run it again.
4. Add a key for each provider that your jobs use. Paste it at the prompt or pipe it on stdin. The command checks that the key works.
   - **Daytona.** Create an [API key](https://www.daytona.com/docs/api-keys.md) that can manage sandboxes and images in one project, with an expiry date. Run `farcast gateway provider add daytona`.
   - **Modal.** Create an API token in your Modal settings. Run `farcast gateway provider add modal` and enter the token ID and token secret joined by a colon, as in `ak-...:as-...`. Farcast does not read `~/.modal.toml`. This token is separate from the login that `farcast exec` uses.
   - **Sail.** Create an API key in Sail's dashboard. Run `farcast gateway provider add sail` and enter the key, as in `sk_...`. The key covers your whole Sail organization, because Sail has no narrower one. Preparing images also needs a local Sail login. See [Sail jobs](#sail-jobs).
5. Write a job file and push it with `farcast gateway config push jobs.jsonc`.

```jsonc
{
  "images": { "node22": "node:22-bookworm" },
  "jobs": {
    "test": {
      "provider": "daytona", "image": "node22",
      "cpu": 4, "memoryGiB": 8, "timeoutMinutes": 20,
      "network": ["registry.npmjs.org"],
      "env": { "NODE_ENV": "test" },
      "commands": ["corepack enable", "pnpm install --frozen-lockfile", "pnpm test"]
    },
    // The agent supplies the commands for this one.
    "adhoc": {
      "provider": "daytona", "image": "node22",
      "cpu": 4, "memoryGiB": 8, "timeoutMinutes": 10,
      "network": ["registry.npmjs.org"],
      "commands": "any"
    }
  },
  "tokens": {
    "claude": { "jobs": ["test", "adhoc"], "maxConcurrent": 2, "minutesPerDay": 120, "uploadMBPerDay": 2000 }
  }
}
```

To run a job on Modal or Sail, set its `"provider"` to `"modal"` or `"sail"`. Jobs on different providers can use the same image name.

A job can use 1 to 64 vCPUs, 1 to 128 GiB of memory and 1 to 60 minutes. Sail needs at least 2 GiB. `network` takes exact hostnames, and an empty list means no network. `env` is for values that are not secret. Farcast also sets `CI=true`, the usual telemetry opt-outs and a Node heap limit for every job, as `farcast exec` does. Farcast rejects values that look like credentials. Each name under `tokens` is a token label. A token without an entry there cannot do anything.

6. Run `farcast gateway image prepare`. Each provider prepares only the images that its own jobs use. Run the command again after you change an image, move a job to another provider, or replace a key.
7. Run `farcast gateway connect claude` or `connect codex` and follow the printed steps. For Claude, the token becomes a network secret for the gateway host. For Codex, it becomes the HTTP secret `FARCAST_GATEWAY_TOKEN` for the gateway domain, and you must publish the environment. Codex Cloud (Legacy) environments do not work. The command prints the token once and does not save it. To get another, run it again, which replaces the old token.

Add the [agent instructions](packages/gateway/client/AGENTS-snippet.md) to your repo's `AGENTS.md`.

**Modal can break without notice.** The gateway talks to Modal's gRPC API directly, because a Cloudflare Worker cannot run Modal's SDK. Modal does not treat that API as public and can change it at any time. If Modal jobs start to fail with provider errors, update Farcast and deploy again, or set those jobs to `"daytona"`.

On Modal, `network` allows only HTTPS on port 443, so a plain `http://` package mirror fails even when you list it. The image needs a shell and basic Unix tools, so distroless images do not work. Use the Workers Paid plan. The Free plan allows 50 outgoing requests per run of the Worker, and one Modal job with a lot of output can use about 35.

<a id="sail-jobs"></a>

**Sail images are built from your machine.** Sail offers image builds only through its SDK, which does not run in a Worker. `farcast gateway image prepare` starts the build with your local Sail login (`sail auth login` or `SAIL_API_KEY`), then gives the gateway the name and digest of the image. It does not send your key. Farcast includes that SDK for macOS and for Linux with glibc, and loads it only when a job uses Sail. The local login and the gateway's key must belong to the same Sail organization. If they do not, the command says so.

Sail accepts Debian and Ubuntu images only, so an Alpine image fails. Sail also remembers which digest a tag had when your organization first built it. To use a newer version of a moving tag such as `node:22-bookworm`, put its digest in the job file, as in `node@sha256:...`.

With at least one host in `network`, a Sail job can also reach Sail's own API. An empty list blocks that too. Inside the sandbox, `nproc` reports more CPUs than the job has, so set the number of parallel workers in your build yourself.

Replacing a key affects only that provider's jobs. Farcast refuses the new key while that provider has active jobs, because it may not see their sandboxes. While the key changes, the gateway refuses new jobs for that provider. Then run `farcast gateway image prepare` again.

After you update Farcast, run `farcast gateway deploy` again. An older gateway keeps its keys, job file, tokens and jobs. It rejects keys and jobs for a provider that it does not know until you deploy. `farcast gateway doctor` reports a version difference and any sandbox that needs your attention.

`farcast gateway destroy --yes` deletes the Worker, then the bucket. If someone else has since created a Worker with that name, Farcast leaves it alone. R2 cannot delete a bucket that still holds snapshots. In that case the command exits with 1 and leaves the bucket. Snapshots expire about a day after upload, so run it again two days later, or empty the bucket in the dashboard first. Then remove the token and script from your agent environments.

### Verification profiles

After configuring Modal, merge a `verification` section into your local `~/.farcast/config.json`. Use the same repository name as the run. The image must include your toolchain. Prefer an immutable image digest. Registry access for a verification profile comes from its explicit `allow` list. The following example assumes a Node project with a lockfile, a test script and a separate benchmark script.

```json
{
  "verification": {
    "profiles": {
      "default": {
        "repo": "owner/app",
        "image": "node:22-slim",
        "allow": ["registry.npmjs.org"],
        "commands": ["npm ci", "npm test"],
        "benchmark": "npm run benchmark",
        "timeoutSeconds": 900
      }
    }
  }
}
```

The benchmark command is optional. Set `workdir` to a repository-relative subdirectory if needed. A profile executes commands on candidate code, which can change its own test scripts. Review scripts and upload plans before submitting private code. Keep commands free of credentials. Use `farcast verify RUN --agent codex --dry-run --json` to inspect `plans` and supply the returned `approval` with `--approval DIGEST` only after review.

**Optional automation.** To authorize future uploads in advance, set `"auto": true` and an `includePaths` array inside a trusted profile. Each entry is an exact filename or directory prefix ending in `/`. For example, `["package.json", "package-lock.json", "src/", "test/"]` permits those paths. Every included file must match. An unexpected file blocks automatic submission. New content under permitted directories can be uploaded without individual review. Omit automation on repositories where that would risk leaking sensitive data.

Choose the profile with `farcast campaign create --repo owner/app --profile default "Objective"` from the CLI. To authorize repair follow-ups after check failures, add `--max-repairs 1`. Each submission can consume quota. See the [campaign walkthrough](docs/campaigns.md) for review, recovery, integration and shipping.

### Experimental Antigravity

Antigravity Remote Agents (`agy`) support is **experimental**. Runs can be slow. To cancel a remote conversation, stop it in the Antigravity app.

- Install `agy` and `tmux` 3.0+. Grant the remote project GitHub push access for the default handoff.
- Sign in once with `agy` (a personal Google account on Google AI Pro or Ultra; Remote Agents is not offered on Workspace accounts). Remote conversations run in Google's cloud, not in your local folder: attach the repo to the remote project (`/projects` in `agy --remote-agent`, or on antigravity.google.com) and pick it with `--project` / `FARCAST_AGY_PROJECT`.
- agy has no headless mode for remote agents, so Farcast runs its interactive CLI in a detached `tmux` session and never types into it. `farcast status` reports folder-trust prompts. To answer those or check for any other question, run `tmux attach -t farcast-agy-<attempt>`.
- Limits: Farcast does not guess account or project IDs for Antigravity web links. When no URL is supplied it shows the conversation ID (resume it with `agy --remote-agent -r <id>`) instead of a link; `stop` ends only the local CLI, because agy has no command to cancel a remote conversation.
- **Use the default GitHub handoff.** With `--handoff artifacts`, Farcast never puts the write token in the `agy` prompt and expects an `ARTIFACTS_TOKEN` network secret in your `agy` project instead. Artifacts tokens cover a single repo and Farcast creates a new repo for each attempt, so a secret saved in advance cannot authorize the push.

### Kiro

Kiro cloud sessions (`kiro`) are opt-in: `--agent all` runs Claude and Codex only, so name Kiro yourself with `--agent kiro` or a list such as `--agent codex,kiro`.

- Install the Kiro CLI with `curl -fsSL https://cli.kiro.dev/install | bash` (Farcast is verified with `kiro-cli` 3.11.0), then sign in once with `kiro-cli login`. Cloud sessions need a Kiro Pro plan or higher.
- Connect the GitHub repository to Kiro (install Kiro's GitHub app on it from Kiro web or the IDE) so the cloud session can clone it and push the `farcast/<attempt-id>` handoff branch.
- Kiro works from the GitHub checkout. Local edits stay on your machine. If Farcast cannot identify the repository, pass `--repo owner/name`.
- If Git reports `not a git repository` under `/projects`, the shell may be above the checkout. Farcast asks Kiro to locate the matching repository and verify its root before editing. If the checkout is missing, open **Session setup → Cloning repository** in Kiro. For HTTP 403, verify that the exact repository is selected in the organization’s Kiro Agent installation before retrying. An idle session without a new handoff is marked stopped. Resume it with `farcast followup` or start a fresh run.
- Farcast starts the session headlessly with `kiro-cli chat --v3 --no-interactive --cloud --repo owner/name`, sends the prompt on stdin and detaches once the session ID appears. The session keeps running in Kiro's cloud and `wait` picks up the pushed branch. `farcast followup` resumes the same session.
- Limits: Farcast links UUID sessions at `https://app.kiro.dev/session/<id>` and shows the ID for other formats. `kiro-cli` cannot cancel a cloud session, so `stop` only marks the attempt stopped locally; stop or delete the session in Kiro web or the IDE.
- `--handoff artifacts` works as it does for Codex: the attempt's expiring write token goes in the prompt.

### Codex environment override

To use a saved environment for a single run, pass `--env <full-environment-id>`. For a persistent override, see [configuration](#configuration).

### Installation options

Options (flags after `sh -s --`, or environment variables):

```bash
# Pin a version (v0.2.0 or 0.2.0; default: latest)
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh -s -- --version v0.2.0

# Install somewhere else
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh -s -- --dir ~/bin

# Same via environment variables
curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | FARCAST_VERSION=0.2.0 FARCAST_INSTALL_DIR=~/bin sh
```

| Flag | Environment variable | Default |
| --- | --- | --- |
| `--version <tag>` | `FARCAST_VERSION` | `latest` |
| `--dir <path>` | `FARCAST_INSTALL_DIR` | `~/.local/bin` |
| `--repo <owner/name>` | `FARCAST_REPO` | `Farcast-Dev/Farcast` |

**Supported platforms:** Linux (glibc) and macOS, on x64 and arm64. On Apple Silicon the native arm64 build is installed even from a Rosetta shell. musl-based distros (e.g. Alpine) and native Windows aren't supported: use a glibc distro/container or WSL, or build [from source](#from-source).

**Uninstall:**

```bash
rm ~/.local/bin/farcast ~/.local/bin/farcast-mcp

# If you installed with npm
npm uninstall -g farcast
```

### From Source

Install [Bun](https://bun.sh) 1.3 (the version CI uses) first.

```bash
git clone https://github.com/Farcast-Dev/Farcast.git
cd Farcast
bun install --frozen-lockfile
bun run build:ui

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

### Configuration

Farcast reads optional defaults from `~/.farcast/config.json` (or `$FARCAST_HOME/config.json`):

```json
{
  "cloudflareAccountId": "<optional-account-id>",
  "cloudflareNamespace": "farcast",
  "worktreesDir": "~/.farcast/worktrees",
  "defaultStaleTimeoutSeconds": 7200,
  "defaultWriteTokenTtlSeconds": 7200,
  "defaultReadTokenTtlSeconds": 3600,
  "agyTokenTtlSeconds": 86400,
  "gcMaxAgeDays": 7,
  "defaultAgyProject": "<optional-agy-project>",
  "defaultAgyModel": "<optional-agy-model>",
  "claudeRoutineId": "trig_<id>"
}
```

> **Note:** Never put `CLOUDFLARE_API_TOKEN` inside `config.json`. Farcast only reads the API token from the OS keyring or environment.

Supported environment overrides:

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `FARCAST_HOME` | `~/.farcast` | Root directory for `config.json`, `farcast.db`, `logs/`, `repos/`, and `worktrees/` |
| `FARCAST_WORKTREES_DIR` | `$FARCAST_HOME/worktrees` (`~/.farcast/worktrees`) | Directory where pulled attempt worktrees are checked out |
| `CLOUDFLARE_ACCOUNT_ID` / `CF_ACCOUNT_ID` | — | Cloudflare account ID. `CF_ACCOUNT_ID` is used only when `config.json` has no account ID |
| `CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN` | — | Cloudflare API token (prefer OS keyring) |
| `CLOUDFLARE_ARTIFACTS_NAMESPACE` | `farcast` | Cloudflare Artifacts namespace |
| `CLOUDFLARE_API_BASE_URL` | `https://api.cloudflare.com/client/v4` | Custom Cloudflare API base URL |
| `FARCAST_CODEX_ENV` | — | Optional saved Codex Cloud environment ID (config key `defaultCodexEnv`). Override it for one run with `--env`. |
| `FARCAST_CF_PROFILE` | — | Named `cf auth` profile for the `cf` CLI login fallback |
| `FARCAST_CF_CLI_BIN` | `cf` | Path to the `cf` binary |
| `FARCAST_CF_CLI` | on | Set to `0` to disable the `cf` CLI login fallback |
| `FARCAST_AGY_PROJECT` | — | Default Antigravity project (`--project`) |
| `FARCAST_AGY_MODEL` | — | Default agy model (`--agy-model`), an ID from `agy models` such as `gemini-4-neon-low`. The effort level is part of the ID; Farcast does not pass agy’s separate `--effort` flag. Unset uses agy's own default |
| `FARCAST_CLAUDE_ROUTINE` | — | Claude Code scheduled task (`trig_...`) with an API trigger; Farcast fires it to start Claude attempts automatically |
| `FARCAST_CLAUDE_ROUTINE_TOKEN` | — | That task's API trigger token (prefer the OS keyring account `claude_routine_token`) |
| `FARCAST_GATEWAY_ADMIN_TOKEN` | — | Admin token of the build gateway (prefer the OS keyring account `gateway_admin_token`, which `farcast gateway deploy` fills in) |

### MCP clients

Use the absolute path printed by `command -v farcast-mcp` in place of the example binary path.

#### T3 Code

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

##### Completion updates in T3 Code

The [Farcast skill](skills/farcast/SKILL.md) uses `farcast start --background` to start one bounded worker per run. To resume an existing run, use `farcast watch abc123 --background --timeout 7200`. Add `--notify desktop` for optional alerts via Linux `notify-send` or macOS `osascript`. T3 uses separate shells to receive updates from the worker through SQLite. No recurring task or persistent service is needed. Make sure `farcast` is on the shell's `PATH`. After launch, the agent shares the run ID and available session links, then runs each returned `attempts[].waitCommand` in a separate background shell. For example, for Codex and Claude in the same run:

```sh
farcast wait abc123 --agent codex --timeout 3600 --json
farcast wait abc123 --agent claude --timeout 3600 --json
```

If the host lacks `t3_background_wait`, use an authorized T3 background delegate per attempt or keep the waits in the active turn. A plain shell ID alone cannot wake a closed turn. When supported, the agent registers each shell ID with `t3_background_wait` and verifies it appears in `matched` before promising updates. Each completion wakes the thread so the agent can report that result immediately. Once all attempts finish, it pulls and compares the successful results.

If the thread is interrupted, a wait expires, or registration fails, ask T3 to resume the same run. Use the same subscriber name for that thread each time. For example:

```sh
farcast sync abc123 --json
farcast status abc123 --json
farcast links abc123 --json
farcast notifications abc123 --subscriber t3-example --json
```

After reporting an event, acknowledge its ID individually, e.g. `farcast notifications abc123 --subscriber t3-example --ack 42 --json`. Restart only missing waits for unfinished attempts. `farcast sync` without a run ID checks unfinished attempts across runs once, including stale attempts. For a summary of changes use `farcast status --changed --subscriber t3-example --json`. To open an attempt, use `farcast open abc123 --agent codex`.

#### Claude Code

```bash
# Using the compiled binary on PATH:
claude mcp add farcast -- farcast-mcp

# Or through npm, without a global install:
claude mcp add farcast -- npx -y -p farcast farcast-mcp

# Or pointing directly to the built binary:
claude mcp add farcast -- /path/to/Farcast/dist/farcast-mcp
```

#### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.farcast]
command = "/path/to/Farcast/dist/farcast-mcp"
args = []
```

#### Antigravity (`agy`)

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

### Experimental Cloudflare Artifacts

The Cloudflare Artifacts handoff is **experimental**. Use the default GitHub handoff unless you need the stricter isolation below. Artifacts' limits and error behavior are still changing, so expect rough edges, especially with private repos.

Choose `--handoff artifacts` for a temporary repository per attempt. Farcast copies the base branch into Artifacts once per run, as a read-only baseline repo `base-<run>`, then forks it into one `run-<run>-<agent>` repo per agent, so `--agent all` imports the repo once. Allow `*.artifacts.cloudflare.net` in the cloud sandbox. For Claude, configure this domain in the routine’s cloud environment.

| | `--handoff github` (default) | `--handoff artifacts` |
| --- | --- | --- |
| Setup | Your agents' GitHub connections, plus local Git access for private repos | Cloudflare account + an Artifacts-only API token (or `cf auth login`) |
| Where the agent pushes | `farcast/<attempt-id>` (Claude: `claude/farcast-<attempt-id>`) on your GitHub repo | `result` on a throwaway Artifacts repo |
| What the agent can write to | Whatever its vendor's GitHub connection allows on your repo | Farcast’s expiring token covers only its own Artifacts repo. Any GitHub access you gave the vendor is unchanged |
| Repo size | GitHub’s limits | Artifacts’ [repo and push limits](https://developers.cloudflare.com/artifacts/platform/limits/) |

Farcast first checks whether the repo can be cloned without a login. Public repos are imported directly. For private repos, Farcast fetches the base branch from GitHub with your Git credentials and pushes it to the baseline once per run (this baseline stays writable, since Artifacts cannot make a repo read-only after a push, but no token for it is kept). A branch over Artifacts' per-push size limit is pushed in several pieces along its history, keeping GitHub's commit IDs. Push local commits first. `farcast clean` deletes the baseline once every attempt of the run is cleaned, and `farcast gc` removes stale ones.

#### Recommended: a dedicated Artifacts-only API token

Give Farcast its own Cloudflare API token that can do nothing except manage Artifacts repos. Unlike a `cf auth login` session, which can act on your whole account, a leaked or misused token stays limited to Artifacts in one account. You can revoke it without signing out anywhere, and it works on headless machines and in CI.

1. In the Cloudflare dashboard, create the token under **Manage Account › Account API Tokens**. That makes an account-owned token, which keeps working if your user leaves the account. **My Profile › API Tokens** works too. Choose **Create Custom Token**.
2. **Permissions:** add exactly one: **Account › Artifacts › Edit**. Edit covers the reads Farcast makes; if your dashboard lists Artifacts Read separately, add it as well. Add nothing else.
3. **Account Resources:** include only the account that holds your `farcast` namespace.
4. Optional but recommended: set a **TTL** (for example 90 days) and, on a fixed network, **Client IP Address Filtering**.
5. Store the token and your account ID in the keyring (below), then run `farcast doctor`. It confirms the token is active and warns when it expires within 14 days.

Farcast never gives this token to cloud agents or the monitor's browser page. From it, Farcast mints short-lived tokens scoped to one repo: write tokens for agents, and read tokens for `pull` and the monitor.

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

#### Alternative: your `cf` CLI login (no API token)

If the [Cloudflare CLI](https://developers.cloudflare.com/artifacts/api/cli-commands/) (`cf`) is installed and signed in, Farcast uses it automatically whenever no `CLOUDFLARE_API_TOKEN` is stored. It is quick to set up, but the session can act on your whole account, so prefer the dedicated token above for regular use:

```bash
cf auth login
farcast doctor   # cloudflare=cf CLI login
```

Optional overrides: `FARCAST_CF_PROFILE` (a named `cf auth` profile), `FARCAST_CF_CLI_BIN` (path to `cf`), `FARCAST_CF_CLI=0` (turn the fallback off). A stored API token always takes precedence.

