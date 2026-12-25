# Farcast

Farcast is a local CLI (`farcast`), stdio MCP server (`farcast-mcp`), and live monitor GUI (`farcast ui`) for orchestrating coding agents — **Claude Code** (`claude`, as a cloud session the user starts), **OpenAI Codex Cloud** (`codex`), **Antigravity Remote Agents** (`agy`), and opt-in **Kiro cloud sessions** (`kiro`) — through an isolated **Cloudflare Artifacts** Git handoff layer.

Launch a task on one cloud agent or fan out in parallel (`--agent all` = claude and codex, add `agy` and `kiro` explicitly, e.g. `--agent codex,kiro`), pull completed commits into isolated detached local worktrees, compare diffs side by side, ship the winner as a GitHub pull request, and revoke/delete every ephemeral Artifacts repo and token when done.

## What makes Farcast special?

### 1. Zero-trust handoff isolation

Cloud agents and untrusted repo code are treated as isolated execution boundaries. Agents never receive your GitHub credentials or `CLOUDFLARE_API_TOKEN`. By default each attempt pushes its own GitHub handoff branch through the agent vendor's GitHub connection; with `--handoff artifacts` it instead gets an ephemeral Artifacts repo (`run-<run>-<agent>`, forked from the run's `base-<run>` baseline that is imported once per run) in the dedicated `farcast` namespace and a single-repo expiring write token (or proxy-injected `ARTIFACTS_TOKEN` for `agy`). Every attempt gets an immutable Handoff Contract appended outside `<TASK>...</TASK>`, and local detached worktrees checked out with `core.hooksPath=/dev/null`.

### 2. Unmodified provider CLIs, bring-your-own-login

Farcast drives each vendor's official CLI (`claude`, `codex`, `agy`, `kiro-cli`, `cf`, `gh`) using the user's own authentication and never touches agent credentials or private APIs. See [docs/terms-of-service.md](docs/terms-of-service.md).

### 3. Single-binary, zero-runtime distribution

`bun build --compile` produces self-contained `dist/farcast` (with the single-file `packages/ui/dist/index.html` monitor embedded via static text import) and `dist/farcast-mcp` binaries for Linux and macOS (`x64`/`arm64`). Keep `@farcast/core` zero-dependency and avoid native addons or runtime filesystem assumptions that break compiled executables.

### 4. Three synchronized surfaces

**CLI** (`farcast`), **MCP server** (`farcast-mcp`), and **Live Monitor GUI** (`farcast ui`) all share `FarcastService` (`FarcastServiceApi`) and the same SQLite database (`~/.farcast/farcast.db`). Every CLI command and MCP tool call records redacted invocation telemetry so the monitor reflects both surfaces live over SSE.

## Guiding principles

Prefer simple systems, obvious behavior, and the smallest model that makes the right behavior unsurprising. Do not preserve complexity just because it exists, and do not add machinery because it looks impressive. Channel "measure twice, cut once" and YAGNI — fight scope creep and honor the developer's intent minimally and cleanly.

Treat this document as strong defaults, not rigid dogma; the developer's explicit instructions override anything here.

## Terminology

- **you** = the agent reading this file. **user / operator** = the person driving Farcast from a terminal, MCP host, or browser. **cloud agent** = a remote coding agent (`claude`, `codex`, `agy`, `kiro`) launched by Farcast.
- **Campaign**: One objective and base revision with a bounded queue of independent single-agent tasks. Campaign runs share `groupId`. Standalone runs keep `groupId = runId`. Reconcile an uncertain submission before releasing capacity. Never automatically repeat a launch after possible acceptance.
- **Run**: A task dispatched to one agent, a subset, or the default pair (`--agent all`, which leaves out opt-in `agy` and `kiro`), identified by a short hex ID (run-scoped commands accept unique prefixes).
- **Attempt**: One agent's execution inside a run (`queued` | `running` | `done` | `failed` | `stale` | `stopped`). Owns its ephemeral Artifacts repo, scoped token, remote session ID, redacted log file, and optional local worktree.
- **Handoff**: How commits return from a cloud agent — `github` (default, pushing to `farcast/<attempt-id>`, or `claude/farcast-<attempt-id>` for Claude since its cloud git proxy only accepts `claude/*`) or `artifacts` (`--handoff artifacts`, stricter isolation: ephemeral Cloudflare Artifacts repo pushing to `result`).
- **Monitor status**: UI-derived display state where `done` splits into `ready` (finished remotely, waiting to pull) and `pulled` (checked out to a local worktree).

## Five ways to hurt yourself

1. **Touching live `~/.farcast` state, keyring, or real Cloudflare repos.** `~/.farcast/farcast.db`, `~/.farcast/config.json`, `~/.farcast/worktrees`, and the OS keyring (`service: farcast`) belong to the developer's live install. Tests and manual checks must isolate state with temp directories (or `:memory:` SQLite) and injected fake `SecretStore` / `CommandRunner` / `HandoffProvider` deps — never run `clean`, `gc`, or destructive tests against real `~/.farcast`.
2. **Leaking secrets into logs, SQLite, git config, or errors.** Every log write, SQLite event/invocation, `tmux` capture, CLI reproducer, and error message must pass through `redactSecrets()` (pass `extraSecrets` whenever a raw token is in scope). Never write `CLOUDFLARE_API_TOKEN` to `config.json`, and never persist tokens in `.git/config` or remotes — pass git auth ephemerally via `-c credential.helper= -c http.extraHeader="Authorization: Bearer ..."`.
3. **Writing anything non-JSON-RPC to stdout in `farcast-mcp`.** `farcast-mcp` speaks stdio JSON-RPC; any `console.log` or stray stdout write breaks every MCP host. Diagnostics go to `process.stderr.write` only.
4. **Skipping `build:ui` before `build:cli` or UI server tests.** `packages/ui/src/server.ts` statically imports `../dist/index.html` with `{ type: "text" }` so `dist/farcast` embeds the dashboard. On a clean checkout or after UI changes, run `bun run build:ui` before compiling `farcast` or testing `@farcast/ui`.
5. **Killing processes by pattern.** Never run `pkill -f`, `pgrep | kill`, or `tmux kill-server`. Kill only PIDs or test-scoped `tmux` sessions you spawned yourself.

## Hit every surface

The most common defect in this repo is a change that works on one surface and drifts on the others. Before calling a change done, walk this list and check every item that applies:

- **Campaigns.** Keep durable decisions and queue transitions in core, scheduling in runtime and discovery in the host or an explicitly approved local policy. Keep delivery CLI-only and fail closed on incomplete review or health evidence. Preserve subscriber-specific event replay. Keep local profile approval and Modal submission in the CLI. A manual exec verdict does not qualify as campaign evidence. Check the reviewed head and base, profile and sweep before campaign publication. Expose campaign status read-only in the monitor and include campaign changes in its SSE fingerprint.
- **Gateway (`packages/gateway`).** The hosted build gateway for remote agents has three approved exceptions: its state lives in its own Durable Object instead of the local SQLite database, cloud agents can spend sandbox credit within the job file's limits, and provider keys live in Worker secrets. These apply to the gateway only. `farcast exec` and campaign verification are unchanged, and a gateway verdict never counts as campaign evidence. Change `packages/core/src/gateway-protocol.ts` first, then the Worker, `gateway-client.ts` and the `fcg` client together. Keep `compute-policy.ts`, `gateway-config.ts` and `gateway-protocol.ts` free of Node and Bun imports, because the Worker bundles them. Pass tokens and keys to `wrangler` on stdin only, and never write an agent token to disk. The commands are CLI-only: MCP and the monitor deliberately have no gateway support yet.
- **Service contract.** Put orchestration logic in `FarcastService` (`packages/core/src/service.ts`) and expose it on `FarcastServiceApi` (`packages/core/src/service-api.ts`), not inline in CLI or MCP handlers.
- **CLI (`packages/cli`).** Update argument parsing & help (`args.ts`), dispatch & invocation telemetry (`commands.ts`), human + `--json` output (`format.ts`), and stable exit codes (`0` OK, `1` failed, `2` usage, `3` not found, `4` unavailable/auth).
- **MCP (`packages/mcp`).** Update Zod tool schemas, structured responses (`content` + `structuredContent`), `buildCliCommandForTool` reproducers, invocation telemetry, and `farcast://runs` / `farcast://runs/{id}` resources (`server.ts`). Keep `farcast gc` intentionally excluded from MCP.
- **Adapters (`packages/core/src/adapters/`).** Every cloud agent (`claude`, `codex`, `agy`, `kiro`) needs an explicit decision — even when a vendor CLI lacks a capability (e.g., Codex and Kiro CLIs have no remote cancel command) — plus `doctor()` coverage and contract tests.
- **Handoff backends (`packages/core/src/artifacts.ts`, `artifacts-cf-cli.ts`).** Changes to `ArtifactsApi` must stay aligned across both `CloudflareArtifactsClient` (HTTP API) and `CfCliArtifactsClient` (`cf` CLI login fallback), plus private-repo push staging and `--handoff github` where relevant.
- **Live Monitor UI (`packages/ui`).** Keep browser-safe types in `packages/ui/src/types.ts` in sync with `packages/core/src/types.ts` (browser code must not import Node/Bun modules from `@farcast/core`), along with `server.ts`, React views, and `demo.ts`.
- **Security invariants.** Preserve `<TASK>...</TASK>` delimiter sanitization and appended immutable Handoff Contract (`prompt.ts`), `assertSafeGitRemote` / `assertSafeGitRef` and `core.hooksPath=/dev/null` (`git.ts`), and `redactSecrets()` coverage (`redact.ts`). Never read, copy, inject or store a Claude credential (`~/.claude`, `CLAUDE_CODE_OAUTH_TOKEN`, setup-tokens) on any host: the user signs in on each machine through Anthropic's own flow. Never fake a TTY (`tmux`, `script`, pty) to get past a CLI's interactive-terminal check. Claude runs only as an Anthropic cloud session: started by firing the user's own Claude Code scheduled task through its documented API trigger (`claudeRoutineId` + keyring `claude_routine_token`, a token that can only fire that one task and is not a Claude login; always redact it), or else by the user from their own terminal; Farcast completes it from the handoff branch (`attach` is optional, for the link and follow-ups) and never runs Claude on a local or SSH host.
- **SQLite schema.** Append a new entry to `MIGRATIONS` in `db.ts`; never edit a shipped migration, since live databases track it via `PRAGMA user_version`. Multi-row writes go through `db.transaction()`.
- **Version sync.** Release bumps must match across `package.json`, `packages/cli/package.json` (enforced by `.github/workflows/release.yml`), and `MCP_SERVER_VERSION` in `packages/mcp/src/server.ts`.
- **Docs.** Update `README.md` when CLI commands/flags, MCP tools/resources, env vars, or cloud setup change. Update this file only when architectural boundaries or invariants change.

## Dev servers, builds, and test data

- **Local UI:** `bun run ui` serves the built single-file monitor at `http://127.0.0.1:4319`. `bun run ui:dev` runs Vite HMR on `:5173` proxying `/api` and `/status.json` to `127.0.0.1:4319` — keep client requests relative (`/api/...`) so both modes work without baked-in origins.
- **Full build:** `bun run build` runs `build:ui && build:gateway && build:cli && build:mcp`, producing `dist/farcast` and `dist/farcast-mcp`.
- **Process lifecycle:** Run dev servers and builds in your own session so they exit cleanly. In tests, always stop servers (`handle.stop()`), close SQLite/services (`service.close()`), and remove temp dirs in `afterEach` / `finally`.
- **Test isolation:** Never rely on live network access, real Cloudflare credentials, or locally installed cloud CLIs in `bun test`. Inject mock `CommandRunner`, `SecretStore`, `FetchLike`, `HandoffProvider`, `AgentAdapter`, `sleep`, and `now` via `FarcastServiceDependencies`.

## Verifying

- Iterate fast on targeted files: `bun test packages/core/tests/<file>.test.ts` (add `-t "<name>"` to filter).
- Before finishing or pushing, match CI (`.github/workflows/ci.yml`):
  - `bun run typecheck` (`tsc --noEmit` with `strict` and `noUncheckedIndexedAccess`)
  - `bun test` (full unit, adapter contract, CLI, MCP, UI server, and integration suite)
  - When UI, CLI/MCP entrypoints, or bundling change: `bun run build` and smoke-test `./dist/farcast --help`, `./dist/farcast --version`, and `test -x ./dist/farcast-mcp`.
- Keep tests deterministic: inject `sleep`/`now` or short poll intervals instead of arbitrary waits. Add or update tests whenever changing adapter parsing, security/redaction rules, service lifecycle, CLI/MCP contracts, or UI server endpoints.

## Pull requests & releases

- Never commit, push, tag, or create a PR unless the developer explicitly asks.
- Use plain-language conventional commit titles: `feat(artifacts): support handoffs from private repositories`, `fix(cli): preserve exit code on json error`.
- One request is one PR. Never commit plans, scratch files, `.env*`, tokens, or temporary artifacts.
- Releases are cut only when asked by pushing a `v*` tag; `.github/workflows/release.yml` validates versions, cross-compiles `linux-{x64,arm64}` and `darwin-{x64,arm64}`, and attaches archives, `checksums.txt`, and `install.sh`. When the `NPM_PUBLISH` repository variable is `true`, it also publishes the npm packages through trusted publishing.

## Where code lives

- `packages/core/` (`@farcast/core`) — zero-dependency core: `campaign.ts`, `verification.ts`, `sweep.ts`, `config.ts`, `db.ts` (`bun:sqlite` + invocation telemetry), `keyring.ts`, `redact.ts`, `prompt.ts`, `exec.ts`, `git.ts` (bare cache + detached worktrees + `gh` ship), `artifacts.ts` (HTTP API + GitHub handoff), `artifacts-cf-cli.ts` (`cf` CLI fallback), `adapters/{claude,codex,agy,kiro}.ts`, `gateway.ts` (deploy and operator commands), `gateway-client.ts`, `gateway-config.ts`, `gateway-protocol.ts`, `compute-policy.ts`, `service.ts`, `service-api.ts`, `types.ts`.
- `packages/modal/` and `packages/sail/` implement `ComputeProvider` for CLI-only `farcast exec`. `packages/sail/src/gateway-image.ts` also builds Sail images for `farcast gateway image prepare`, because Sail builds images only through its SDK. Campaign verification uses Modal only. Keep SDK authentication local, snapshot filtering and download destinations in `packages/core/src/compute.ts`, and command bodies out of telemetry. Never run a remote command locally on failure.
- `packages/gateway/` (`@farcast/gateway`) — Cloudflare Worker, `Gateway` Durable Object, `SandboxProvider` adapters that use only `fetch`, and `client/fcg` (POSIX shell). `build.ts` bundles `dist/worker.js` (not committed), which the CLI embeds as text with `client/fcg`. Without that build only `farcast gateway deploy` fails.
- `packages/runtime/` (`@farcast/runtime`) — Effect v4 scheduling, detached worker startup and desktop delivery shared by CLI and MCP. Keep Effect out of core.
- `packages/cli/` (`@farcast/cli`) — `args.ts`, `commands.ts`, `format.ts`, `index.ts` (26 CLI commands + `--json` + exit codes) and `gateway.ts` (gateway subcommands, setup script).
- `packages/mcp/` (`@farcast/mcp`) — `server.ts`, `index.ts` (stdio JSON-RPC server exposing 32 tools + 4 resources + exact CLI reproducers).
- `packages/ui/` (`@farcast/ui`) — `server.ts` (Bun HTTP + SSE `/api/stream`), `types.ts`, `demo.ts`, React 19 + Base UI + Tailwind v4 + `coss/ui` components under `src/components/`.
- `npm/` — `build.ts` generates the npm packages from release binaries (`farcast` plus one `@farcast/<os>-<arch>` per platform), and `launcher.cjs` is the dependency-free Node shim that runs the matching binary.
- `.github/workflows/` — `ci.yml` (typecheck, test, build, binary smoke test) and `release.yml` (tag check, cross-compile, GitHub Release).
- `install.sh` — POSIX release installer (SHA-256 verification, private-repo `gh`/token fallback).
- `.agents/skills/` — curated project skills (`artifacts`, `bun`, `cli-creator`, `mcp-builder`, `security-review`, `tmux`, `using-git-worktrees`). Read the matching `SKILL.md` before deep work in that area.

## Taste

- Complexity belongs at the adapter and handoff-provider boundaries (`adapters/*.ts`, `artifacts.ts`, `artifacts-cf-cli.ts`). Keep `FarcastService` linear, and keep CLI commands, MCP tool wrappers, and UI components thin.
- Throw `FarcastError` with an explicit `ErrorCode` so CLI exit codes and MCP error envelopes (`{ error: { code, exitCode, message, cliCommand } }`) stay uniform.
- Inject external boundaries (`CommandRunner`, `SecretStore`, `FetchLike`, `HandoffProvider`, `AgentAdapter`, `sleep`, `now`, `idGenerator`) rather than monkey-patching globals.
- Keep `@farcast/core` dependency-free (Bun builtins + `node:*` stdlib only) and use explicit `.ts` extensions on relative imports (`allowImportingTsExtensions` + Bun bundler). Use `@/` aliases inside `packages/ui/src`.
- Inferred types over redundant annotations. `any` is the enemy; satisfy `strict` and `noUncheckedIndexedAccess` cleanly.
- In `packages/ui`, compose from the existing `coss/ui` primitives in `packages/ui/src/components/ui/` and Tailwind v4 tokens in `packages/ui/src/index.css`. Avoid heavy dependencies or continuously repainting animations that peg GPU usage in T3 Code's preview pane.
- Telemetry (`recordInvocation`) is best-effort and must never break CLI or MCP commands.
- The handoff branch is the source of truth for completion: `status`/`wait` check it first (a cheap `git ls-remote`) and never ask an agent CLI once a result is pushed. Keep agent-CLI polling rare (`wait` backs off 15s → 2 min and asks CLIs at most every 10 min).
- Default to no comments. Add one only for a security invariant, external CLI quirk, or non-obvious constraint the code cannot show.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.

## Learning more about Effect

This repository uses the Effect TypeScript library in `packages/runtime` for run-scoped workers. Keep `@farcast/core` dependency-free. Before writing any Effect code, first read `node_modules/effect/AGENTS.md` completely and follow the links in the file when required. For APIs or concepts the guide does not cover, search the installed source in `node_modules/effect/src`.
