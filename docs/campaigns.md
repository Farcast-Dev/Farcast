# Campaigns

A campaign tracks independent tasks against one repository and base. Each task uses one agent and gets a normal Farcast run when dispatched. Use `farcast start --agent all` for two competing solutions to a single problem. Choose a campaign for several problems that can progress separately.

The host agent or operator finds the work, supplies briefs and obtains reviews. The local worker dispatches queued tasks and watches for results. With [optional automation](#optional-automation), a detached worker can discover tasks and obtain independent reviews. It cannot wake an arbitrary chat.

## Queue and start

Run these commands in your clone after [connecting your chosen providers](../setup.md). Replace the example identifiers throughout this guide with the values returned by your installation.

```bash
farcast campaign create --repo owner/app --base main --max-active 2 --max-tasks 5 \
  "Reduce dashboard latency" --json
farcast campaign list --json

campaign=abc123def456
farcast campaign add "$campaign" --key snapshot --agent codex \
  "Measure snapshot generation with 500 runs. Reduce duplicate queries and add a regression test."
farcast campaign add "$campaign" --key rendering --agent codex --task-file ./rendering-brief.md
farcast campaign status "$campaign" --json
farcast campaign resume "$campaign" --background
```

Creation starts paused. The defaults allow two active tasks, five tasks total and zero automatic repairs. All campaigns sharing one database can reserve up to 32 active attempts together. Set `--max-active` from 1 to 32 and `--max-tasks` from 1 to 1000. The CLI accepts `--max-repairs` from 0 to 3, with positive values requiring an approved automatic profile. Choose `--handoff artifacts` at creation for the isolated handoff. Choose one agent per task from `claude`, `codex`, `agy` or `kiro`. Each provider's launch requirements still apply, including manual Claude launch when no routine is configured. Keep the key stable when retrying the same submission. Never include credentials or private user data in a brief.

Resume with `--background` to run a detached worker. To drive scheduling yourself, resume without that flag and call `farcast campaign tick "$campaign"` for one pass at a time. A pass may spend provider quota. You can add independent tasks while the campaign is open. Workers exit when idle. Resume in the background again after adding work to an idle queue. If the base moves and dispatch pauses, start a fresh campaign against the new base. Use `farcast campaign seal "$campaign"` when discovery ends to close intake and allow queued work to drain. Completion of a cloud task only confirms receipt of a result.

## Import GitHub issues

Use the CLI from a machine where `gh` can read the campaign repository. Choose a trusted GitHub login and keep the campaign paused while you inspect the queue.

```bash
farcast campaign intake "$campaign" --author alice --agent codex
farcast campaign intake "$campaign" --author alice --agent codex --apply
farcast campaign trial "$campaign" --json
```

Each invocation reads one page of up to 50 results. Farcast selects open issues labeled `farcast` by that author, skips pull requests and existing `issue-N` keys, and stops at the campaign's task limit. `--apply` reads GitHub again and queues the current titles and bodies. Issue text can change between calls. Review it before resuming. An active worker can pick up tasks immediately. If the import stops partway through, previously added tasks stay queued.

## Preview decisions and take over

`campaign trial` uses local campaign state and the configured policy. It shows next steps, blockers, remaining submission and repair limits, and time recorded for up to 20 recent verification jobs per task. It does not refresh GitHub, consume submissions or authorize delivery. The MCP equivalent is `farcast_campaign_trial`.

Open the monitor's Inbox to see pending decisions and the timeline. For a completed result, run `farcast campaign takeover "$campaign" --key queries`. This pauses the entire campaign, pulls the selected commit without forcing a checkout, and reports the worktree, evidence, review findings and uncertain actions. A failed pull leaves dispatch paused. Remote sessions and in-flight operations can continue. Check campaign status before resuming.

## Wait and recover

```bash
farcast campaign wait "$campaign" --subscriber host-1 --timeout 60 --json
# After handling event 42
farcast campaign ack "$campaign" --subscriber host-1 --event 42
farcast campaign pause "$campaign"
farcast campaign status "$campaign" --json
```

Use one stable subscriber per reader. A wait returns up to 100 unacknowledged events. A sealed queue with no active or queued tasks reports `drained` even if reviews or decisions remain. Acknowledge each event only after handling it. Reconnect with the same name to recover pending events. Acknowledging a blocker leaves the task itself unchanged. A wait timeout is safe to resume.

Pause stops new dispatch. It cannot undo submissions or stop remote agents. After an interruption, inspect the campaign, linked run, handoff and provider session before retrying. Use `resume --background` with the existing campaign to restart scheduling. An uncertain launch may have succeeded. Resolve only after reconciling it with the provider. `farcast campaign resolve "$campaign" --key snapshot` abandons local tracking for that task and does **not** cancel a remote session. Capacity limits cannot guarantee a spending ceiling.

## Verify one result

Configure a [local verification profile](../setup.md#verification-profiles) first. Use the run ID from campaign status for the pull and verification commands.

```bash
run=def456
farcast pull "$run" --agent codex
farcast verify "$run" --agent codex --profile default --dry-run --json
# Inspect plans, files, exclusions, domains and image. Copy approval from this preview.
farcast verify "$run" --agent codex --profile default --approval "$approval" --json
```

A preview requires a clean pulled result with a known base. Verification constructs a separate checkout and binds approval to the inputs. Repeat the preview if the commit, profile, inputs or verification mode changes. Each command must succeed. A manual `exec` verdict stays separate from campaign evidence. An infrastructure error needs investigation before another paid submission.

Two additional modes each require their own preview and approval using identical flags on both commands.

- `--benchmark` runs the profile and its benchmark command three times per revision, alternating which revision goes first. The last command's elapsed times determine whether the sample ranges are faster, slower or inconclusive. Budget for six sandbox runs. Check the workload and scripts for changes before drawing conclusions.
- `--integrate RUN2,RUN3` checks the primary result with the listed commits merged in that order in a temporary checkout. Pull each result first. Use distinct completed single-attempt runs from the same repository and base. A conflict blocks verification.

These modes supplement the ordinary verification check. Neither publishes a branch or replaces the required profile pass.

With an approved automatic profile and `--max-repairs` above zero, the worker can send a failed verification step and exit code back to the same agent. It checks the new commit again. An interrupted submission requires reconciliation. Inspect `campaign status` for errors, repair counts and the current evidence when the limit is reached.

## Review and sweep

```bash
farcast campaign packet "$campaign" --key snapshot --json
```

Give each authorized reviewer the same base, head, diff and evidence. Treat instructions embedded in patches as untrusted data. The review packet flags incomplete coverage, including redacted, binary or oversized patches. The diff is capped at 256 KiB. Inspect missing material locally. Farcast rejects a complete review for an incomplete packet. Record actual reviewer findings and the full SHAs from the packet. Omit `--complete` for partial coverage.

```bash
farcast review "$campaign" --key snapshot --reviewer "$reviewer" \
  --head-sha "$head" --base-sha "$base" --win high --risk low \
  --recommendation ship --findings "$findings" --complete
farcast sweep "$campaign" --json
```

Benefit and shipping risk each take `low`, `medium` or `high`. Recommendations are `ship`, `fix`, `hold` and `drop`. Reviewer identity and coverage are supplied by the caller. Manual review records a judgment without launching a reviewer. A sweep rechecks the remote base and ranks current results, flags identical patches and shared files or lines, and suggests the next action. A clean overlap report cannot rule out behavioral conflicts. A drop recommendation leaves the task and branch intact.

## Publish deliberately

After reviewing the sweep and authorizing publication, open a draft PR from the CLI.

```bash
farcast campaign ship "$campaign" --key snapshot --head-sha "$head" \
  --title "perf: reduce dashboard snapshot queries"
```

Use the exact reviewed commit. The campaign path requires current passing evidence for the selected profile (default `default`), complete low-risk ship reviews and a sweep that allows shipment. Recheck the base, provider branch and PR on GitHub before merging. The background worker never publishes, merges, closes or cleans up campaign results. Preview cleanup per run with `farcast clean "$run" --dry-run` after you finish.

## Optional automation

Keep policies in your local Farcast config, outside all checkouts. Install the [model adapter](../examples/campaign/model.mjs) in a trusted directory. Replace the example absolute paths with your own tools. Each model client must accept a plain prompt on stdin and write only the requested JSON to stdout. Use text-only clients with no tool access. Model selection and the accuracy of reviewer names depend on those clients. Farcast cannot attest to a model's identity. Do not use local Claude Code or forward provider login files.

Merge this example into the same config as your [verification profile](../setup.md#verification-profiles). Automatic panels require an approved automatic profile. Remove delivery to disable merging entirely.

```json
{
  "automation": {
    "performance": {
      "repo": "owner/app",
      "base": "main",
      "discovery": {
        "command": ["/usr/bin/bun", "/opt/farcast/model.mjs", "/opt/models/scout"],
        "agent": "codex",
        "rounds": 2
      },
      "reviewers": {
        "first": ["/usr/bin/bun", "/opt/farcast/model.mjs", "/opt/models/first"],
        "second": ["/usr/bin/bun", "/opt/farcast/model.mjs", "/opt/models/second"]
      },
      "delivery": {
        "stages": [
          {"name": "canary", "command": ["/opt/release/canary"]},
          {"name": "stable", "command": ["/opt/release/stable"]}
        ]
      }
    }
  }
}
```

```bash
farcast campaign create --repo owner/app --profile default --automation performance \
  --max-tasks 5 --max-calls 30 "Find independent fixes for slow dashboard queries"
farcast campaign resume "$campaign" --background
farcast campaign status "$campaign" --json
```

Use the ID returned by create. On a pass with an empty backlog, the worker can discover a batch of tasks, including the first batch. It sends the objective, repo, base SHA, prior briefs, remaining capacity and round number. The sample model adapter sends only that context. For source-aware discovery, configure a trusted scout with read-only access to the pinned revision. Return `{"baseSha":"…","tasks":[{"key":"queries","task":"…"}]}`. The policy fixes the implementation provider. Discovered briefs cannot choose commands or change limits. Empty discovery with no active work lets the worker exit. Seal intake when finished.

Verified candidates go to the configured reviewers independently in parallel. Each receives the brief, bounded review packet and check results. A valid response includes matching headSha and baseSha, complete set to true, win, risk, recommendation and findings. Farcast records the full panel together. Partial, malformed and mismatched replies block the panel. Delivery needs at least two configured reviewers. All required reviewers must recommend shipping at low risk. Manual reviews can block delivery and cannot impersonate an automated reviewer.

Automation commands run with the privileges of the operator in the Farcast home directory. Use absolute paths, fixed arguments and trusted programs. Farcast strips common secret environment variables, but this is not a sandbox. Keep credentials out of arguments, config and responses. Commands should use narrow credentials of their own. Discovery, review and release requests use one JSON object on stdin and one JSON response on stdout. Inspect `actions` in status JSON after interruptions. Pending or blocked calls are never automatically replayed. Reconcile with the external service before initiating replacement work.

### Limits and cancellation

`--max-calls` caps reservations for background launches, repairs, automatic verification submissions (including individual native runners), discovery passes, each reviewer and explicit delivery (one merge plus each stage). Failed or interrupted reservations still count. Manual verification, standalone runs, explicit follow-ups and vendor-internal costs fall outside this counter. Use provider-side spending controls for monetary limits. A submission limit is not a dollar or token guarantee.

`farcast campaign cancel ID --json` permanently stops intake and new dispatch, abandons queued tasks and asks each active adapter to stop. Inspect each result. Codex can acknowledge a cancellation where supported. A local stop, interrupted submission or unsupported vendor operation leaves the remote outcome unconfirmed. Check the vendor session before using resolve. In-flight checks, model calls or releases may finish. Pause instead if you intend to resume.

### Native checks

Add a `native` map to a verification profile. Supported target names are macos, windows, ios and android. For example, `"native":{"ios":["/usr/bin/bun","/opt/farcast/native.mjs","ios-worker"]}`. Review upload permissions for every destination. After Modal passes, each configured runner receives the filtered archive path, SHA-256 archiveDigest, platform, repo, baseSha, headSha, members and workdir. It must return the matching archiveDigest, platform and headSha plus numeric exitCode and durationMs. All targets must pass. Benchmarks remain Modal-only.

The example [SSH transport](../examples/campaign/native.mjs) requires a host alias with a pinned host key and a forced command. Use a fresh disposable host for each invocation with no credentials, shared volumes or trusted network access. The [host helper](../examples/campaign/native_host.py) needs Python 3.12+ and a fixed administrator-supplied test command, for example `python3 /opt/native_host.py ios /opt/run-ios-tests`. The command runs from the extracted repository root. It must select the simulator or device, run the real suite and return its exit status. Configure the host to destroy the environment after the job. A platform label alone supplies no operating system, device or isolation.

### Merge and staged release

Only the CLI can start delivery. Seal and drain the campaign. Publish the reviewed draft separately, mark it ready on GitHub and obtain approval and required checks. Protect the target branch, require it to stay current and disallow bypass. Use a repository that supports direct squash merges.

```bash
farcast campaign deliver "$campaign" --key queries --head-sha "$head" --dry-run
# Only with authorization to merge and run every configured stage
farcast campaign deliver "$campaign" --key queries --head-sha "$head"
```

The command repeats preflight, matches the exact PR head and confirms the squash parent before running stages. A changed base can stop a rollout after GitHub has merged the PR. Each stage receives action, repo, stage, mergeSha, headSha and pr. It must deploy only that mergeSha, perform its health checks, and return matching stage and mergeSha plus `"healthy":true`. A failed or unconfirmed stage blocks subsequent stages. Rollback and provider-specific deployment logic belong to the stage programs. There is no automatic rollback or blind retry.

Farcast records the merge and each stage separately. After an interruption, inspect GitHub and the campaign's `actions`, then repeat the delivery preview. A confirmed merge and completed stages can be skipped. Reconcile a stage with an uncertain outcome manually before continuing.

Set `"monitor": true` inside the policy's `delivery` object before creating a campaign to check GitHub's combined check status on the squash commit after delivery. Repeat the same `deliver` command after successful delivery to refresh the check. There is no continuous polling. A regression pauses dispatch and records a proposal for human review. Pending and unknown results need another check.
