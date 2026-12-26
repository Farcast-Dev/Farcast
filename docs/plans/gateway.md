# Farcast Gateway plan

Status, 2026-12-24: step 1 is written and passes against a local Workers runtime and a fake Daytona. The live checks in step 0 and the live gate of step 1 have not run, so nothing is proven against real Cloudflare, Daytona, Claude or Codex. Keep this file out of commits, as AGENTS.md requires for plans.

## What we are building

One small service that you host. Your remote Claude and Codex sessions send it code and a job name. It runs the job in a sandbox at Daytona, Sail or Modal, then returns the logs and exit code. You store provider keys and build settings once, in the gateway.

```
Claude cloud ─┐                     ┌─ Daytona   (first)
              ├─ HTTPS ─► Gateway ──┼─ Sail      (HTTPS)
Codex cloud ──┘     Cloudflare      └─ Modal     (direct gRPC)
                    Worker + one Durable Object + R2
```

The gateway runs on a Cloudflare Worker, but builds never run on Cloudflare. We do not use Cloudflare Sandbox or Containers.

The first release is done when a real Claude cloud session and a real Codex cloud task can each run `test` on uncommitted changes, read a failure, fix it and get a pass. Neither may see a provider key, and no sandbox may be left running.

## Decisions

| Question | Decision | Reason |
|---|---|---|
| How does code reach the gateway? | The agent uploads a compressed snapshot of its working tree | It works without a push and without a GitHub token. `farcast exec` also uses snapshots. |
| Where does job state live? | One SQLite Durable Object for all jobs | Limits, idempotency keys and job state change in one transaction. |
| Which provider is first? | Daytona v2 | Its REST API has every operation we need. See the comparison below. |
| What about Sail? | Third, over its HTTPS API | It costs less. Its images need the SDK, so the CLI builds them on your machine. |
| What about Modal? | Second, called directly over gRPC from the Worker | Modal's SDK does not run in a Worker, but since December 2026 Cloudflare converts gRPC-Web requests from a Worker to gRPC. |
| How do agents call the gateway? | A small shell client that uses `git`, `tar` and `curl` | One client works for both agents. MCP would need OAuth for Codex and a different setup for Claude. |
| Can agents run any command? | Only in jobs that have no secrets | An agent can edit `package.json`, so a fixed `pnpm test` is no safer than a free command. Secrets, network and spending limits are the real controls. |

### Why Daytona before Sail

| Need | Daytona v2 | Sail |
|---|---|---|
| Create a sandbox safely after a lost response | Idempotency key replays the create | Needs an `external_id` and a new key, or a retry can create two |
| Start a command and leave | Detached processes, with a wait call that returns the exit code | Background mode does not return the build's exit code. We must hold and reopen a stream. |
| Avoid running a command twice | A repeated process name returns `NAME_CONFLICT` | The same exec key reconnects, but replay is best-effort |
| Read new log lines | Cursor, up to 8 MiB per process | Best-effort stream replay, or a tail without a cursor |
| Prepare an image | Pull or build it through the API | Build it first with the SDK on your machine |
| Limit the provider key | Per project and permission, with an expiry | Covers the whole organization |
| Cost of 10 minutes on 4 vCPU and 8 GiB | About $0.055 | About $0.021 |

This comparison is from before we wrote the Sail adapter. Step 2 says how it handles these points.

Use only `api.daytona.com`. The older v0 API at `daytona.io` does not enforce per-sandbox network rules on its two lowest tiers.

### What changed from the earlier discussion

- We dropped Cloudflare Sandbox, at your request.
- We dropped GitHub tokens from the first release, because snapshots remove the need for them. This also avoids a trap. GitHub serves commits from forks through the parent repository, so finding a commit in an approved repo does not prove it belongs there.
- Codex Cloud now has network secrets too. The agent sends a placeholder and Codex's proxy inserts the real token. The older "Legacy" environments do not have this.

## Setup, once

1. Activate R2 in the Cloudflare dashboard.
2. `farcast gateway deploy` creates the Worker, Durable Object and R2 bucket with your `wrangler` login.
3. `farcast gateway provider add daytona` prompts for a key and stores it as a Worker secret.
4. `farcast gateway config push` checks and uploads your job file.
5. `farcast gateway image prepare` pulls or builds each image in the job file and saves its ID.
6. `farcast gateway connect claude` and `connect codex` each create a token, show it once, and print a setup script that contains the client.
7. Paste both into each agent's environment:

| | Claude cloud | Codex Cloud (current) |
|---|---|---|
| Token | Network secret for the gateway host. The proxy adds the `Authorization` header. | Secret for the gateway domain. The client sends the placeholder in `Authorization`. |
| Network | The secret makes the host reachable | Saving the secret adds the domain |
| Visible to the model? | No | No, only the placeholder |
| Client | Paste into the setup script | Paste into the install script |
| To apply | Start a new session | Publish the environment, then start a new task |

The client is embedded in the script, so setup does not need to call the gateway. Legacy Codex environments remove secrets before the agent starts, so the first release does not support them.

A hidden token still grants access. Any code in that session can call the gateway, so each token has its own limits.

### Example job file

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

The agent picks a job. It cannot change the provider, machine size, network or secrets. To offer a choice of sandbox, define jobs such as `test-daytona` and `test-sail`.

## What the agent runs

```
fcg run test
fcg run adhoc -- "pnpm vitest run src/foo.test.ts"
fcg wait <job>
fcg logs <job>
fcg cancel <job>
```

`fcg run` uploads the snapshot, starts the job and polls with short requests. If the job is still running 90 seconds after the upload, it prints the job ID and the exact `fcg wait` command, then exits. It prints only the last 200 log lines, so a long log does not fill the agent's context.

The client saves its idempotency key to disk before it starts a job. If the shell kills it, running the same command on the same code reconnects to that job.

| Exit code | Meaning | What the agent should do |
|---|---|---|
| 0 | Passed | Continue |
| 1 | The build failed | Read the log and fix the code |
| 2 | Wrong usage | Fix the command |
| 3 | Still running | Run `fcg wait` |
| 4 | Gateway or provider fault, or unknown result | Report it. Do not change code because of it. |
| 5 | The build hit its time limit | Report it, or run a smaller job |
| 6 | Cancelled | Stop |

A short block in the repo's `AGENTS.md` gives agents this table. It also tells them to allow the command 10 minutes, because uploads count toward the shell's own time limit.

The snapshot contains tracked and untracked files that Git does not ignore. The client applies the same sensitive-filename exclusions as `farcast exec` and prints what it left out.

## API

| Route | Purpose |
|---|---|
| `PUT /v1/uploads/<sha256>` | Stream a snapshot of up to 95 MB to R2, which checks the hash. Snapshots expire after 24 hours. |
| `POST /v1/jobs` | Start a job. Requires `Idempotency-Key`. Returns 202 and a job ID. |
| `GET /v1/jobs/<id>` | State, steps and exit codes |
| `GET /v1/jobs/<id>/logs?after=<n>` | Log chunks after a position |
| `POST /v1/jobs/<id>/cancel` | Cancel |
| `/admin/*` | Config, tokens and all jobs. Uses a separate admin token kept in your OS keyring. |

An agent token can see only its own uploads and jobs. Every other lookup returns 404. The database stores token hashes, not tokens.

## How a job runs

1. **Admit.** In one transaction, check the token and limits, reserve the job's time limit plus 5 minutes for setup from the daily minutes, and save the job. The time the sandbox really existed replaces the reservation at the end. The same idempotency key with the same request returns the same job. A different request returns 409.
2. **Create.** Save `creating`, then call the provider with the job ID, which the adapter uses to avoid a second sandbox. The adapter refuses to send a request without a network policy and a maximum lifetime.
3. **Check the network.** Wait until the provider reports the policy as applied. If it does not match the job, delete the sandbox.
4. **Upload.** Stream the snapshot from R2 into the sandbox, check its hash and unpack it. The sandbox never needs access to the gateway.
5. **Run.** Start each command as a detached process named after the job and step. Take its exit code from the provider's process record.
6. **Watch.** Poll every 5 seconds for the first minute, then every 15. Redact and save new log lines, up to 4 MB per job.
7. **Clean up.** Delete the sandbox and confirm it is gone. The job keeps its concurrency slot until then.

Job states are `queued`, `creating`, `running`, `passed`, `failed`, `timed_out`, `cancelled`, `provider_error` and `unknown`. Cleanup is a separate field, so a passed build with a failed cleanup shows both.

One Durable Object alarm handles every job that is due. The handler sets its next alarm before it does any work, starts the due jobs without waiting for them, and limits each provider call to 60 seconds. A cron trigger checks every 5 minutes that an alarm exists.

## What happens when things break

| Failure | Behavior |
|---|---|
| The agent loses the response to `POST /v1/jobs` | It retries with the same key and gets the same job |
| The provider's create response is lost | The gateway retries with the same key and gets the same sandbox. If the result is still unclear, the job becomes `unknown`. |
| The response to "start command" is lost | The gateway looks for the process before it retries. The command also claims a marker in the sandbox, so a late duplicate exits without running it. |
| The snapshot upload breaks | The gateway uploads the whole file again before anything runs |
| The Worker or Durable Object restarts | The next alarm resumes from saved state |
| A provider is down for an hour | The handler keeps rescheduling. It does not rely on Cloudflare's 6 automatic retries. |
| The gateway dies completely | The provider's maximum lifetime ends the sandbox |
| The provider key changes during a job | The CLI refuses the change while jobs are active. If it happens anyway, the job becomes `unknown` and you confirm the cleanup. |
| Cleanup cannot be confirmed | The slot stays taken, and `farcast gateway doctor` shows the sandbox ID and the fix |
| The agent session ends | The job finishes. Results stay for 7 days. |
| A token leaks | You revoke it without a redeploy. Daily minutes and upload limits cap the cost. |
| A limit is reached | The gateway returns 429 with the reason. It does not queue the job. |

The gateway never switches provider automatically. That could run a job twice or change its network rules.

## Secrets

The first release accepts only non-secret `env` values for builds. Provider keys stay in Worker secrets.

The third step adds two kinds of build secret, both set once with `farcast gateway secret set`:

- **Host-bound.** The provider's proxy adds the value to requests for one host. Build code cannot read it, but can use it against that host. Use this for private registries, with a read-only token.
- **Exposed.** The value is a normal environment variable. The CLI requires `--expose` and warns that the agent can print it. Use this for test credentials only.

Jobs with either kind must use fixed commands. That limits accidents but does not stop a malicious agent, because the agent controls the code those commands run. Never store production or deploy keys here.

## Security limits to accept

- The network allowlist reduces leaks but does not stop them. Code could publish your source to an allowed registry with someone else's account.
- A result is feedback for the agent, not proof. Build code controls its own sandbox. Gateway results cannot count as campaign evidence or approve a delivery. `farcast exec` and campaign verification stay as they are.
- A Claude network secret applies to everyone who uses that environment. Use a private environment.

## Changes in this repo

| Where | Change |
|---|---|
| `packages/gateway/` (new) | Worker, Durable Object, provider adapters that use `fetch`, and the `fcg` client |
| `packages/core/src/compute.ts` | Move the environment checks and sensitive-name list into a file without Node imports, so both can use them |
| `packages/core` | An admin client for the gateway, exposed through `FarcastService`. The keyring gets an admin token. |
| `packages/cli` | `farcast gateway deploy`, `provider`, `config`, `image`, `connect`, `token`, `jobs`, `doctor` and `destroy`, with `--json` |
| MCP and monitor | Nothing in the first release. Add a read-only job list later. |
| Docs | README, security model and AGENTS.md |

The CLI embeds the built Worker as text, so the single-binary release still works. `destroy` lists what it will delete and refuses while a sandbox is active.

## Build order

Each step has a gate. Do not start the next step until it passes.

### 0. Prove the risky parts

Build a throwaway Worker and test these live. This uses a small amount of provider credit.

| Test | If it fails |
|---|---|
| Claude cloud: the network secret reaches the Worker, and a 90 MB upload works | Find the size limit, then add chunked upload |
| Codex Cloud: the proxy replaces the placeholder in `Authorization`, and a 90 MB upload works | Ship Claude first. Do not use a readable token without your approval. |
| `codex exec --cloud` uses a current environment, not Legacy | Same as above |
| Daytona from a Worker: create, upload 90 MB, run a detached 60-minute command, read logs and exit code, delete | Try Sail, then E2B |
| Daytona: drop the connection during create and during start, then retry. List by label and find one sandbox and one process. | Try Sail, then E2B |
| Daytona: a blocked host fails by name and by IP address, and an abandoned sandbox ends by itself | Try Sail, then E2B |

### 1. One provider, both agents

Build the gateway, `fcg` and the CLI commands with Daytona.

Gate:
- Both agents reach the end goal above.
- Every row in the failure table has an automated test against a fake provider.
- In a live test, we stop the Worker during create, upload, run and cleanup, then restart it. Daytona's own list shows no duplicate and nothing left running.

### 2. A second provider

Modal came second. See step 4. Sail came third, in `packages/gateway/src/sail.ts`.

- **Create.** Each job sets its own `external_id`, and Sail allows one live sandbox per ID. Each attempt has a new idempotency key, because Sail would replay a stored error for a repeated one. Sail frees an `external_id` when its sandbox ends, so the adapter first looks for an earlier sandbox, including ended ones. Sail cancels a create when the connection closes. A boot longer than the gateway's 60-second call limit therefore starts again, and fails after 5 minutes. Boots took 2 to 5 seconds in our checks.
- **Commands.** The adapter does not hold a stream open. It uses the same shell script as Modal, started with `setsid -f`, which keeps the output and exit code in files. Logs have no gaps.
- **Images.** `farcast gateway image prepare` builds them on your machine with the Sail SDK and hands the digest to the gateway.

Gate: `packages/gateway/live/sail-check.ts` passes. A job moves between providers by changing only `provider`, if its image is Debian or Ubuntu and it has at least 2 GiB of memory.

### 3. Build secrets and output files

Add host-bound and exposed secrets, and file downloads of up to 95 MB each.

Gate: a private package installs, and a build that prints its whole environment does not reveal the host-bound token.

### 4. Modal

The Worker calls Modal's gRPC API directly, with a small client in `packages/gateway/src/modal-rpc.ts`. Modal does not treat this API as public, so it can change without notice. `packages/gateway/live/modal-check.ts` runs the adapter in a throwaway Worker and finds such changes.

The Python launcher from the first version of this plan is the fallback if the API becomes unusable.

Gate: `modal-check.ts` passes, and repeated or concurrent creates give one sandbox.

### Later, only if needed

GitHub-triggered builds, dependency caches, long-lived interactive sandboxes, an MCP endpoint and a monitor view.

## Cost

The Worker, Durable Object and R2 should fit Cloudflare's free tier for one person. I recommend the $5 per month paid plan, because the free plan allows only 10 ms of CPU per request.

One token using its full 120 minutes a day on 4 vCPU and 8 GiB costs about $0.66 on Daytona or $0.25 on Sail. Daytona's pricing page lists $200 of free credit for personal organizations.

## Your decisions

1. **Approve three exceptions to AGENTS.md.** The gateway is a hosted service with its own state outside the local SQLite database. Cloud agents can spend sandbox credit within limits. Provider keys live in Worker secrets, while the current rule says to keep SDK authentication local.
2. **Confirm Daytona first.** I recommend it for reliability. It needs a new account. Choosing Sail first saves that and costs less, but makes step 1 harder and puts a key for your whole Sail organization in the Worker.
3. **Allow the step 0 live tests** on your Cloudflare, Daytona, Claude and Codex accounts.

## Main sources

- Claude: [cloud environments](https://code.claude.com/docs/en/cloud-environments)
- Codex: [cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments), [Legacy environments](https://learn.chatgpt.com/docs/environments/cloud-environment)
- Daytona: [sandboxes](https://www.daytona.com/docs/api/daytona/sandboxes.md), [processes](https://www.daytona.com/docs/api/toolbox/processes.md), [network](https://www.daytona.com/docs/network-limits.md), [files](https://www.daytona.com/docs/file-system-operations.md), [images](https://www.daytona.com/docs/images.md), [keys](https://www.daytona.com/docs/api-keys.md), [pricing](https://www.daytona.com/pricing)
- Sail: [HTTP API](https://docs.sailresearch.com/sailboxes-http-api.md), [pricing](https://docs.sailresearch.com/sailboxes-pricing.md)
- Modal: [Workers issue](https://github.com/modal-labs/modal-client/issues/4124), [gRPC from Workers](https://developers.cloudflare.com/workers/runtime-apis/grpc/), [proxy auth](https://modal.com/docs/guide/webhook-proxy-auth.md)
- Cloudflare: [Worker limits](https://developers.cloudflare.com/workers/platform/limits/), [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [R2 from Workers](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
- GitHub: [forks](https://docs.github.com/en/pull-requests/reference/forks)
