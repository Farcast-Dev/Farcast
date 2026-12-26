# Provider terms and data access

Farcast runs on your machine. The agents you select run in their providers’ clouds. Before starting a task, check that you can share the repository, prompt and any follow-up messages with each selected provider. Running a build on Modal or choosing Cloudflare Artifacts sends code to an additional provider.

> **Reviewed December 18, 2026.** This guide describes Farcast’s behavior and our reading of the linked public terms. It is not legal advice or a statement of provider approval. Your plan, region and organization’s agreements may impose different requirements.

## Summary

- **Cloud tasks.** Claude Code, Codex, Antigravity and Kiro use your own accounts. With `--agent all`, Anthropic and OpenAI receive the task. Antigravity and Kiro require explicit selection. Each campaign task uses one named provider. Each applies its own usage limits.
- **Returning code.** By default, agents push commits to branches on GitHub. With `--handoff artifacts`, Farcast copies the base branch to Cloudflare and creates a separate repository for each attempt.
- **Build checks.** The CLI can start [Modal sandboxes](#modal) through `exec`, `verify` or an explicitly configured campaign verification profile. A build gateway that you deploy can also start [Daytona](#daytona), [Modal](#modal) and [Sail](#sail-research) sandboxes when a remote agent asks. Preview inputs before granting access.
- **Publishing.** `farcast ship` opens a GitHub pull request. Its default title and body can reveal your task. Review [what gets published](#github) before shipping.

## Principles Farcast follows

Farcast is a single-user tool. Sign in through each provider’s official CLI. Farcast runs the unmodified binaries and leaves agent sign-in to them. Local commands can inherit your shell environment, so keep unrelated secrets out of the shell used to launch Farcast.

Farcast handles separate credentials for specific operations, including a Claude scheduled-task trigger, Cloudflare repository access, Modal SDK authentication, and the Daytona key, Modal token or Sail key that you give a build gateway. Never put passwords, login tokens or private keys in a task. Prompts and command output can appear in provider histories or logs.

The CLI and `farcast-mcp` share the same agent workflows. An MCP client can request runs and follow-ups on your account. Review its tool permissions, especially if you enable automatic launches. `farcast exec` and Modal verification are CLI-only.

## Anthropic: Claude Code

By default, Farcast prepares the prompt and you run `claude --cloud` in your terminal. Farcast checks the handoff branch for a result. To link the session and send follow-ups through Claude Code, use `farcast attach`. Farcast does not emulate an interactive terminal for Claude or copy your Claude login to another machine.

**Optional automation.** You can configure an [API trigger for your own scheduled task](https://code.claude.com/docs/en/routines#add-an-api-trigger). Farcast reads the trigger token from the OS keyring or `FARCAST_CLAUDE_ROUTINE_TOKEN` and calls Anthropic’s API. The token can start that task, with its configured repositories and connectors. Keep it private and rotate or disable it in Claude if exposed.

**What the terms cover.** Anthropic’s [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) restrict automated access unless expressly permitted or made with an Anthropic API key. Its [Claude Code guidance](https://code.claude.com/docs/en/legal-and-compliance) distinguishes signing in to the official client from third parties collecting credentials or routing requests through users’ subscriptions. See also the [cloud session documentation](https://code.claude.com/docs/en/claude-code-on-the-web) and [Usage Policy](https://www.anthropic.com/legal/aup).

Anthropic documents scheduled-task triggers. We have no specific confirmation that every third-party MCP workflow using a personal subscription is covered. With a trigger configured, an MCP request can start a session automatically. Leave it unset to start each session yourself.

## OpenAI: Codex

Farcast uses `codex exec --cloud --json` and the CLI’s resume command for follow-ups. OpenAI’s [CLI release notes](https://github.com/openai/codex/releases/tag/rust-v0.175.0) describe scripted cloud tasks and JSON output. [Codex authentication](https://developers.openai.com/codex/auth) requires a ChatGPT sign-in for cloud tasks. Farcast leaves that login to Codex.

OpenAI’s [Terms of Use](https://openai.com/policies/terms-of-use/) and [Europe Terms](https://openai.com/policies/eu-terms-of-use/) restrict automated extraction, credential sharing and bypassing limits. We interpret the documented scripting interface as supporting individual coding tasks. That interpretation does not establish permission for bulk extraction or every agent-driven workflow. Review generated changes before publishing and describe their origin accurately.

## Google: Antigravity

Farcast starts `agy --remote-agent` in a local `tmux` session. It reads the CLI log and terminal output to follow progress. You answer interactive prompts, including folder trust requests. The remote conversation can continue after the local session exits.

Section 6 of the [Antigravity terms](https://antigravity.google/terms/) permits supported interfaces to the unmodified harness and restricts direct use of credentials outside it, account pooling and use as a raw model proxy. The examples do not specifically address Farcast’s interactive `tmux` workflow. Check [Remote Agents availability and limitations](https://antigravity.google/docs/remote-agents/) for your account.

**Before sharing code**, review Google’s data-use terms and your account settings. Google warns against submitting confidential material and describes circumstances in which people may review interactions. Third-party models may have additional terms. Use the default GitHub handoff for Antigravity unless you can supply the correct [repository token](#cloudflare-artifacts).

## AWS: Kiro

Farcast runs `kiro-cli chat --v3 --no-interactive --cloud --repo owner/name`, sends the prompt on stdin and stops the local CLI once it prints the cloud session ID. The [cloud session](https://kiro.dev/docs/cloud-sessions/) keeps running in Kiro's sandbox, which clones the repository through your connected GitHub account. Follow-ups resume the same session with `--resume-id`. Farcast leaves the `kiro-cli login` to Kiro and cannot cancel a cloud session; stop or delete it in Kiro web or the IDE.

Kiro is offered under the [AWS Customer Agreement](https://aws.amazon.com/agreement/), the [Service Terms](https://aws.amazon.com/service-terms/) and the [AWS Privacy Notice](https://aws.amazon.com/privacy/). The [Kiro CLI guide](https://kiro.dev/docs/cli/headless/) documents headless use in scripts and CI. **Before sharing code**, read Kiro's [data protection](https://kiro.dev/docs/privacy-and-security/data-protection/) page: for free and individual plans, content may be used for service improvement unless you opt out.

For certain models, AWS may retain inputs and outputs for abuse detection, and people may review them. This is separate from the service improvement opt-out. See [AWS Service Terms §50.14.2](https://aws.amazon.com/service-terms/).

## Modal

A [campaign profile](../setup.md#verification-profiles) can authorize uploads of future agent commits under allowed paths, including newly added content. A benchmark can submit six separate jobs. An integration check can include changes from several runs. Inspect every plan from `farcast verify RUN --dry-run --json` before manual approval. Treat these as additional data transfers and budget for separate charges. Review packets can contain source code and should go only to authorized reviewers.

Run `farcast exec` locally to send builds, tests or other commands to a disposable [Modal sandbox](https://modal.com/docs/guide/sandboxes). The local Modal SDK authenticates with your account. Farcast does not give cloud agents your Modal login or automatically run failed checks on your machine.

**Review the upload.** Run `farcast exec --dry-run` with the same `--repo` or `--run` selection you plan to use. With `--run`, Farcast checks each selected, pulled worktree separately. Under [Modal’s terms](https://modal.com/legal/terms), you are responsible for the data you upload and your rights to share it.

- The snapshot includes tracked changes and non-ignored untracked files. It skips Git metadata, symlinks, hard links and common sensitive paths such as `.env` files. Filename filters cannot detect secrets or customer data inside ordinary files.
- Modal receives your commands and explicit `--env` values. Use non-secret values only. Farcast does not forward your entire host environment. Review output before sharing it with an agent.
- Image preparation uses the network. Sandbox commands can connect over TLS to detected package registries and hosts you add with `--allow`. Review those destinations before running unfamiliar code.

**Billing and cleanup.** [Modal’s Starter plan](https://modal.com/pricing) includes $30 in compute credits each month. Additional compute and services outside that allowance can incur charges. These checks are billed separately from cloud agent usage. Farcast requests sandbox termination after the run. If it cannot confirm termination, check your Modal dashboard.

**Build gateway.** If you run `farcast gateway provider add modal`, Farcast sends the Modal token you enter to Cloudflare, which stores it as a secret of your Worker. Farcast does not read your local Modal login for this and does not save the token on your machine. Anyone who can change Workers in that Cloudflare account can use it. Remote agents do not receive the token, but they can start Modal jobs within the limits in your job file, and you pay for that compute. Each job sends the agent's working tree to your R2 bucket and to Modal.

The gateway calls Modal's gRPC API directly instead of using the Modal SDK. Modal does not treat that API as public, so it can change or stop working without notice. Check that this use fits your agreement with Modal. To avoid it, use another provider in the job file.

A gateway result never counts as campaign evidence. `farcast exec` and campaign verification still use the Modal SDK with your local login.

## Daytona

Farcast uses Daytona only for a build gateway. If you run `farcast gateway provider add daytona`, Farcast sends the key you enter to Cloudflare, which stores it as a secret of your Worker. Anyone who can change Workers in that Cloudflare account can use it. Remote agents do not receive the key, but they can start Daytona jobs within the limits in your job file, and you pay for that compute. Each job sends the agent's working tree to your R2 bucket and to Daytona. The gateway uses Daytona's documented [HTTP API](https://www.daytona.com/docs/api/daytona/sandboxes.md). Read [Daytona's terms](https://www.daytona.com/terms-of-service) before you send private code.

## Sail Research

`farcast exec --provider sail` uses the Sail SDK with your local login. The upload rules under [Modal](#modal) apply to it too.

**Build gateway.** If you run `farcast gateway provider add sail`, Farcast sends the Sail key you enter to Cloudflare, which stores it as a secret of your Worker. The key covers your whole Sail organization. Anyone who can change Workers in that Cloudflare account can use it. Remote agents do not receive the key, but they can start Sail jobs within the limits in your job file, and you pay for that compute. Each job sends the agent's working tree to your R2 bucket and to Sail. The gateway uses Sail's documented [HTTP API](https://docs.sailresearch.com/sailboxes-http-api.md).

`farcast gateway image prepare` also uses the Sail login on your machine to build images. It does not send that login to the gateway. The built images stay in your Sail organization. The gateway makes an app named `farcast-gateway` there, and `farcast gateway destroy` does not remove it, because Sail has no call to delete apps.

## Cloudflare Artifacts

With `--handoff artifacts`, Farcast uses your Cloudflare account through the [Artifacts API](https://developers.cloudflare.com/artifacts/api/rest-api/) or the `cf` CLI. It imports the base branch once per run and forks a temporary repository for each attempt. Review [Cloudflare’s agreement](https://www.cloudflare.com/terms/) before transferring private code.

- **Claude, Codex and Kiro.** Farcast includes a single-repository write token in the prompt. The provider may retain it in session history. The token expires after two hours by default. `farcast clean` and `farcast gc` request revocation when cleaning up the attempt.
- **Antigravity.** Farcast expects an `ARTIFACTS_TOKEN` network secret in your project and omits the write token from the prompt. A token for an earlier repository cannot authorize a new attempt. You manage the project secret. `farcast clean --rotate-agy-secret` only records a reminder.
- **Live monitor.** The local monitor proxies [read-only content requests](https://developers.cloudflare.com/artifacts/api/rest-api/#browser-and-cors-access) for Farcast attempt repositories in the configured namespace. It keeps short-lived read tokens on the server. The browser receives repository content. The proxy blocks repository listing, token management and writes. Protect the monitor URL and session cookie as access to that code.

## GitHub

With the default handoff, agents use their GitHub connections to push to `farcast/<attempt-id>` or `claude/farcast-<attempt-id>`. Farcast uses your local Git and GitHub CLI access to check branches, fetch commits, clean up handoff branches and open pull requests. Review repository permissions, [GitHub’s API terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#h-api-terms) and [acceptable use policies](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies).

**Before publishing**, review the diff and supply both `--title` and `--body` to `farcast ship` if the task is sensitive. The default title includes the start of the task. The default body includes the full task and a session link when available. Draft pull requests are visible to people who can access the repository.

## Known gaps

- **Codex.** Farcast still tries `codex cloud status` and `codex cloud cancel`. Support depends on your installed CLI. If remote cancellation is unavailable, a local stopped status does not confirm that cloud work ended.
- **Antigravity.** Follow-ups use `-r <id>`. Check your installed CLI’s resume options if this fails. Stopping the local terminal does not cancel the remote conversation.

Check the provider’s dashboard if you need to confirm that remote work and billing have stopped.

## What would break the terms

Do not share personal accounts, pool subscriptions, rotate accounts to evade limits, extract agent login tokens or bypass interactive sign-in checks. If you plan to offer a hosted service or run tasks for others, confirm the applicable commercial terms with each provider first.

Optional [campaign automation](campaigns.md#optional-automation) can send tasks and patches to configured model clients and filtered source archives to native workers. Explicit delivery can merge through GitHub and invoke release programs. Review each destination's permissions and billing before enabling it.
