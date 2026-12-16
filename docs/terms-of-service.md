# Terms of Service Compliance

Farcast drives cloud coding agents for you, so people reasonably ask whether it breaks the providers' terms. This page explains why we believe Farcast, used as described here, stays within the terms of each service it touches. Every point links to the provider text it relies on.

> **Not legal advice.** This is our reading of public terms and docs, checked on **2026-12-13** (Anthropic’s on **2026-12-16**). Terms change, and where a provider's terms have no explicit carve-out we say that our position is an interpretation. Re-read the linked sources before relying on them, and ask the provider if your setup differs from the one described here.

## Summary

Farcast is a local, single-user tool. It runs each provider's **own, unmodified CLI**, signed in with **your own account**, on **your machine**. The one exception is the optional Claude routine, which Farcast starts through Anthropic's documented API trigger. It never logs in to Anthropic, OpenAI or Google itself. It does not look for, use, store or proxy their sign-in credentials; each CLI completes its own login and keeps its own session. Child processes inherit your shell environment as-is, as any command you type would; Farcast passes it through without reading credentials from it.

The provider commands Farcast runs (see `packages/core/src/adapters/`):

| Service | Commands | Provider docs |
| --- | --- | --- |
| Claude Code (Anthropic) | You run `claude --cloud` yourself, or, if you set one up, Farcast fires your own routine's API trigger (`POST /v1/claude_code/routines/<id>/fire`); Farcast also runs `claude -p --output-format json --cloud <session>` (message on stdin) for follow-ups after an optional `farcast attach`; completion is read from the handoff branch. `claude agents --json --all` is used by `doctor` as a sign-in check | [Use Claude Code in the cloud](https://code.claude.com/docs/en/claude-code-on-the-web), [CLI reference](https://code.claude.com/docs/en/cli-reference) |
| Codex (OpenAI) | `codex exec --cloud --json`, `codex exec --cloud --json resume <id>` | [Codex CLI 0.175.0 release](https://github.com/openai/codex/releases/tag/rust-v0.175.0) |
| Antigravity (Google) | `agy --remote-agent` inside a local `tmux` session | [Remote Agents](https://antigravity.google/docs/remote-agents/) |
| Cloudflare Artifacts | Artifacts REST API, or the `cf` CLI with your login | [Artifacts REST API](https://developers.cloudflare.com/artifacts/api/rest-api/) |
| GitHub | `git` and `gh pr create` with your own login | [GitHub Terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) |

Some adapter calls still need to be aligned with current provider docs; see [Known gaps](#known-gaps).

## Principles Farcast follows

1. **Unmodified official binaries.** Farcast spawns `claude`, `codex` and `agy` as you installed them. It does not patch them, intercept their network traffic or impersonate them.
2. **No credential handling for agent accounts.** Nothing in Farcast specifically reads `~/.claude`, `~/.codex`, Antigravity's credential files, or `ANTHROPIC_*`, `OPENAI_*` or `GEMINI_*` variables. Those names appear only in the log-redaction list (`packages/core/src/redact.ts`) and in the list of `CLAUDE_*`/`ANTHROPIC_*` variables Farcast removes from the `ssh` process for `--host ssh:`, so an `ssh_config` `SendEnv` rule cannot forward a local Claude login to the host.
3. **One user, one account.** Farcast has no hosted service. It does not resell, pool or share usage, and it does not rotate accounts. All usage is billed to whoever signed in to each CLI.
4. **No scraping or reverse engineering of provider services.** Farcast uses each provider's CLI and documented APIs. Results come back as Git commits the agent pushes. The one exception is the `agy` driver, which reads the local `tmux` pane to follow progress (see [Antigravity](#google-antigravity)).
5. **No bypassing limits.** Farcast does not retry around rate limits, hide traffic or switch accounts. Every session counts against your own plan.
6. **The agent stays itself.** Your task is wrapped in `<TASK>` delimiters, and a handoff contract (where to push the result) is appended after it. Farcast never strips or overrides the agent's own system instructions, and never uses an agent as a bare model proxy.

These hold whether you drive Farcast from the CLI or let another agent call it through `farcast-mcp`. How clearly each provider's terms cover that second case differs; see the notes on MCP under each provider below.

## Anthropic: Claude Code

**Relevant terms.** The [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (section 3) forbid access "through automated or non-human means, whether through a bot, script, or otherwise", **"except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it."** The [Claude Code legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance) says developers may not "collect, store, or intermediate Claude.ai credentials or session tokens" or "route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users". Anthropic's [sign-in help article](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account) prohibits third-party tools that "misrepresent their identity to Anthropic's servers" or "route third-party traffic against subscription limits". The [Usage Policy](https://www.anthropic.com/legal/aup) (effective 2026-12-08) bans providing access to Claude "through unauthorized means, including services that route requests through consumer subscriptions or misrepresent the product or client being used".

**How Farcast runs Claude.** Only as a Claude Code cloud session in Anthropic's cloud. There are two ways to start one:

- **Default: you run `claude --cloud`.** Newer Claude Code CLIs only create cloud sessions from an interactive terminal, so Farcast prints the command (and the CLI copies it to your clipboard) and you run it. This is the lowest-risk option.
- **Optional: Farcast fires your routine.** If you connect a [routine with an API trigger](https://code.claude.com/docs/en/routines#add-an-api-trigger) (Anthropic also calls these scheduled tasks) that you created on claude.ai, Farcast starts it for you.

Farcast learns the result from the handoff branch; `farcast attach` optionally records the session for its link and follow-ups.

**Why we believe Farcast complies.**

- The legal page states that its restrictions do not "prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code". That is the default path: the stock `claude` binary on your machine, signed in by you through Anthropic's own login, starts the cloud session.
- What the page forbids is a developer that "collect[s], store[s], or intermediate[s] Claude.ai credentials or session tokens"; "sign-in to a Claude account must complete through Anthropic's own flow" ([legal page](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)). Farcast never sees a Claude credential, so there is nothing for it to collect, store or pass on.
- Scheduled task API triggers are Anthropic's documented way to start cloud sessions from "alerting systems, deploy pipelines, internal tools, or anywhere you can make an authenticated HTTP request", with a token you store "somewhere secure such as your alerting tool's secret store" ([routines docs](https://code.claude.com/docs/en/routines#add-an-api-trigger)). That token is "scoped to triggering that task only": it is not a Claude.ai login or session token, and the task you configured (repos, environment, model, connectors) decides what the session can do. Farcast keeps it in your OS keyring and redacts it from every log and error.
- Anthropic's docs show `claude --cloud` sessions started from a shell and follow-ups sent "from a CI script" ([cloud docs](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli)).
- Farcast respects the CLI's interactive-terminal check for new cloud sessions instead of working around it: it does not run `claude` under a pseudo-terminal or `tmux`, and leaves starting the session to you.
- Sessions you start and follow-ups reach Anthropic from Claude Code itself, with its normal identity and telemetry. A routine is started by an HTTPS request Farcast sends directly to the documented endpoint, without claiming to be Claude Code. Either way, the session counts toward your plan's usage limits like any other.

**Hard rules.** Farcast follows these, and forks should too:

- Never read, copy, inject or store `~/.claude`, `CLAUDE_CODE_OAUTH_TOKEN`, a `claude setup-token` token or any other Claude credential, on any machine.
- Never fake a terminal (`tmux`, `script`, a pty library) to get past a Claude Code check that requires a person at an interactive terminal.
- Credentials stay where you signed in.
- One person, one account: use only your own routine and its token, and never share them. Routines "belong to your individual claude.ai account" and "are not shared with teammates" ([routines docs](https://code.claude.com/docs/en/routines)), and the Consumer Terms forbid making your account available to anyone else.
- Never claim to be Claude Code in requests Farcast sends itself.
- Never retry a rate-limited routine automatically or switch accounts to get around a limit.

**Why this differs from hosted sandbox platforms.** Some services ask you to paste a Claude setup-token or sign in through their page, then store that token or proxy your subscription into machines they run for you. That is the "collect, store, or intermediate" case the legal page rules out for third-party developers. With Farcast, the session starts from your own machine, through the unmodified CLI and your own login or through your own routine, and Farcast reads back the commits it pushes.

**Keep in mind.**

- **Routines are a gray area for distributed tools.** Anthropic documents the API trigger for "internal tools", but also tells developers building a "tool for others" to use API keys ([help article](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account)). We read each user firing their own routine with their own token as allowed. Anthropic has not confirmed that. If you want to avoid the question, use `claude --cloud`.
- Pro, Max and Ultra limits "assume ordinary, individual usage" ([legal page](https://code.claude.com/docs/en/legal-and-compliance#acceptable-use)). Running large parallel fan-outs all day is your responsibility.
- Anthropic says the "preferred" way to use third-party tools, "including open-source projects", is an API key or linked billing. It also reserves the right to charge third-party tool usage to usage credits rather than subscription limits ([help article](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account)).
- Anthropic "may [enforce these restrictions] without prior notice" ([legal page](https://code.claude.com/docs/en/legal-and-compliance)).
- **MCP use.** Anthropic's terms have no explicit carve-out for another AI agent driving Claude Code, unlike Antigravity's "tool or subagent from another harness". Launching Claude runs from an agent through `farcast-mcp` on a personal subscription is therefore less clearly covered than launching them from your own shell or CI script. Without a routine, you still start the session yourself in a terminal, whichever surface asked for it. With a routine, a run requested through MCP starts automatically, so leave the routine unset if you want to approve each Claude session.
- Cloud sessions require a Claude account, not an API key. If you want to build a product for other people on top of Farcast, talk to Anthropic about Team, Enterprise or a commercial agreement.

## OpenAI: Codex

**Relevant terms.** OpenAI's [Terms of Use](https://openai.com/policies/row-terms-of-use/) forbid sharing account credentials, "Automatically or programmatically extract[ing] data or Output", and circumventing "any rate limits or restrictions". Residents of the EEA, Switzerland and the UK are covered by the [Europe Terms](https://openai.com/policies/eu-terms-of-use/) instead, which contain the same restrictions.

**Why we believe Farcast complies.**

- OpenAI shipped `codex exec --cloud` for scripted use. The Codex CLI 0.175.0 release notes say: "Run Cloud tasks from scripts with `codex exec --cloud`, resume existing Cloud threads, and stream results as JSON" ([release](https://github.com/openai/codex/releases/tag/rust-v0.175.0)). The [implementing commit](https://github.com/openai/codex/commit/0fce23f169002c1a4c81b8b5ee21aba831f8e523) submits prompts "with saved ChatGPT credentials", and the [Codex CLI page](https://learn.chatgpt.com/docs/codex/cli) promotes calling `codex exec` "from repeatable workflows and pipelines".
- The Terms of Use have no explicit carve-out for this. Our position is an interpretation: using the official client's own scripting interface, as OpenAI designed it, is not the "programmatic extraction" the terms prohibit.
- Farcast never reads `~/.codex/auth.json` and never shares credentials. Each run uses the signed-in user's own plan and limits.

**Keep in mind.**

- OpenAI says to "Use API key authentication for programmatic Codex CLI workflows, such as CI/CD jobs". However, "Codex cloud requires signing in with ChatGPT" ([Codex auth docs](https://developers.openai.com/codex/auth)), so cloud runs can't use an API key. OpenAI's Codex access tokens are documented for local workflows only, so there is no non-ChatGPT sign-in for cloud runs.
- **MCP use.** OpenAI's terms say nothing specific about another AI agent driving Codex. As with Claude, launching runs from an agent through `farcast-mcp` is less clearly covered than launching them yourself.
- The Terms also say you must not "Represent that Output was human-generated when it was not." Review the generated changes before you ship them; `farcast ship` opens draft PRs by default.

## Google: Antigravity

**Relevant terms.** Section 6 of the [Antigravity Additional Terms](https://antigravity.google/terms/) forbids:

- using Antigravity "credentials (such as OAuth tokens) ... directly within third-party software ... outside the official Antigravity runtime";
- modifying or bypassing the runtime, or repurposing the harness "as a raw model proxy for an external agent loop";
- "sharing, pooling, or reselling individual entitlements across multiple users".

**Why we believe Farcast complies.**

- Section 6 explicitly permits "running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface ..., calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode ...". The [FAQ](https://antigravity.google/docs/faq/) says the same about headless mode: "running the unmodified Antigravity CLI in headless mode (`agy -p`)—including calling it as a tool or subagent from another harness—is permitted".
- In [antigravity-cli#2065](https://github.com/google-antigravity/antigravity-cli/issues/2065), an Antigravity maintainer applied the 2026-12-01 update to a single-user local tool. In that setup a coordinating agent runs parallel, unmodified `agy acp` workers, and "agy manages its own sign-in without reading, copying, proxying, rotating, or sharing credentials". The maintainer said this is permitted. That update supersedes stricter earlier guidance such as [#1493](https://github.com/google-antigravity/antigravity-cli/issues/1493). The same reply notes that Google "does not maintain a per-tool approval list". It also says parallel sessions remain "subject to standard plan rate limits and anti-abuse protections".
- Farcast's setup matches those conditions. It does not bundle, modify or proxy `agy`, does not rotate accounts, and keeps the agent's identity intact. For `agy`, the prompt contains no token. The agent pushes using an `ARTIFACTS_TOKEN` network secret that you configure in your Antigravity project.

**Interpretation and caveats.**

- **How Farcast drives `agy` differs from the cited examples.** Remote Agents has no headless (`--print`) mode yet ([Remote Agents limitations](https://antigravity.google/docs/remote-agents/#current-limitations)). Farcast therefore starts the documented interactive command `agy --remote-agent` in a local `tmux` session, passing the prompt as a command-line argument (`-i`). It follows progress through `agy`'s `--log-file` output and the `tmux` pane, and never sends keystrokes to it. The FAQ and #2065 address headless mode and `agy acp`. Section 6's examples of supported interfaces include wrapping the harness "with a third-party user interface" and calling it "as a tool or subagent from another harness". We read running the interactive harness from a script as within that list, but it is not named explicitly.
- **Farcast never answers `agy` prompts for you.** If `agy` asks a question such as folder trust, `farcast status` reports it and you answer it in the `tmux` session yourself. Under section 4 you remain responsible for "authorizing an AI Agent's access" to data and systems, so only run Farcast on repositories you intend to share with Antigravity.
- **Plans.** Remote Agents is available only to personal Google AI Pro and Ultra accounts ([Remote Agents](https://antigravity.google/docs/remote-agents/)).
- **Accounts.** Use one account per person. A support reply on Google's developer forum says automated account-switching launchers "are not supported, and we cannot guarantee they will not trigger automated abuse checks" ([forum](https://discuss.ai.google.dev/t/clarifying-the-terms-for-one-person-using-several-personal-plans-with-the-antigravity-cli/211347/1)).
- **Data.** On personal accounts, section 5 lets Google review interactions and use them to improve its products unless you opt out in settings. It also asks you not to submit confidential information. Some third-party models require telemetry to stay on, are not eligible for zero data retention, and are subject to a 30-day safety retention period. If you choose a non-Google model, section 8 binds you to that model's terms, which for Anthropic models are the [Commercial Terms](https://www.anthropic.com/legal/commercial-terms).

## Cloudflare Artifacts

Artifacts is a developer product built for this pattern. Cloudflare recommends "one repository per agent, session, user task" ([Repositories](https://developers.cloudflare.com/artifacts/concepts/repositories/)), and the [REST API](https://developers.cloudflare.com/artifacts/api/rest-api/) exists to mint repo-scoped tokens for Git clients. Farcast uses your own account through that API or the `cf` CLI, under Cloudflare's [Terms](https://www.cloudflare.com/terms/).

**Keep in mind.**

- Cloudflare says repo tokens are secrets. For `claude` and `codex`, Farcast puts a write token for that attempt's repo in the prompt so the agent can push. The prompt is then stored in the provider's session history.
- That token can reach only the attempt's ephemeral repo. It expires after 2 hours by default and is revoked on `farcast clean` or `farcast gc`.
- For `agy`, the push uses the `ARTIFACTS_TOKEN` network secret you set in your Antigravity project. Farcast does not create, scope or revoke that secret. Give it the narrowest scope and expiry you can, and rotate it yourself; `farcast clean --rotate-agy-secret` only records a reminder.
- Only send repositories you are allowed to share with the cloud agent's provider.

## GitHub

Farcast uses your own `git` and `gh` login. Its GitHub traffic is limited to:

- fetching the base branch;
- one branch push and one pull request per `farcast ship`;
- with GitHub handoff (the default), polling (`git ls-remote`) and deleting `farcast/<attempt-id>` and `claude/farcast-<attempt-id>` handoff branches, which the cloud agents push themselves.

GitHub's [API terms (section H)](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#h-api-terms) allow suspension for "excessively frequent requests" and forbid sharing tokens to exceed rate limits. Its [Acceptable Use Policies](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies) target "excessive automated bulk activity", spam and inauthentic activity. Farcast does none of these. Its requests count against your account's normal [rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) together with your other GitHub activity.

By default, the PR body includes your full task text and the agent's session link. On a public repository, pass `--body` to `farcast ship` if the task is confidential.

## Known gaps

A few adapter calls don't match the latest provider docs yet. None of them involves credentials or limits, but they should be fixed:

- Codex status and cancel still call the legacy `codex cloud status` and `codex cloud cancel`, which Codex 0.175.0 removed. The follow-up has a fallback to `codex resume --cloud`.
- The `agy` follow-up resumes with `-r <id>`. The documented flag is `--conversation=<id>`.

## What would break the terms

Farcast is designed to avoid all of these. Don't add them in a fork or in your setup:

- Extracting OAuth tokens from `claude`, `codex` or `agy` to call model APIs directly, or copying a Claude login (`~/.claude`, `CLAUDE_CODE_OAUTH_TOKEN`, setup-tokens) onto another machine instead of signing in there.
- Running a CLI under a fake terminal to get past a check that requires a person at the keyboard.
- Hosting Farcast as a service where other people's prompts run on your subscription, or reselling access.
- Sharing one subscription across several people, or rotating accounts to get around limits.
- Patching the agent binaries, stripping their system instructions, or using them as a bare model proxy.
- Retrying around rate limits or hiding traffic from the provider.

If you need any of these, use the provider's API, business or enterprise offering, under its own terms.
