import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isSafeTmuxVersion } from "./adapters/agy.ts";
import { createAdapterRegistry } from "./adapters/index.ts";
import {
  ArtifactsHandoffProvider,
  CloudflareArtifactsClient,
  type ArtifactsApi,
  GitHubHandoffProvider,
  githubHandoffBranch,
  type FetchLike,
  type HandoffProvider,
} from "./artifacts.ts";
import { CfCliArtifactsClient } from "./artifacts-cf-cli.ts";
import { executeCompute, type ComputeProvider, type ExecOptions } from "./compute.ts";
import { ensureFarcastDirs, loadConfig, type FarcastConfig } from "./config.ts";
import { FarcastDb } from "./db.ts";
import { BunCommandRunner, type CommandRunner } from "./exec.ts";
import {
  assertSafeGitRef,
  assertSafeGitRemote,
  GitWorktreeManager,
  remoteMatchesRepo,
  sameSha,
  toRepoSlug,
} from "./git.ts";
import { SECRET_KEYS, SystemKeyringStore, type SecretStore } from "./keyring.ts";
import { buildAgentPrompt } from "./prompt.ts";
import { redactSecrets } from "./redact.ts";
import { defaultSleep, poll } from "./retry.ts";
import type { FarcastServiceApi } from "./service-api.ts";
import {
  FarcastError,
  type AgentAdapter,
  type AgentName,
  type AttachOptions,
  type AttemptRecord,
  type AttemptStatus,
  type CleanOptions,
  type CleanResult,
  type CompareEntry,
  type CompareResult,
  type DoctorCheckItem,
  type DoctorResult,
  type FollowupOptions,
  type GcOptions,
  type GcResult,
  type HandoffMode,
  type ListOptions,
  type LogsOptions,
  type LogsResult,
  type MonitorAgentItem,
  type MonitorAgentStatus,
  type MonitorEventItem,
  type MonitorRunSummary,
  type MonitorSnapshot,
  type PullOptions,
  type PullResult,
  type PullResultItem,
  type RecordInvocationInput,
  type RunRecord,
  type RunWithAttempts,
  type RunWithDetails,
  type ShipOptions,
  type ShipResult,
  type StartOptions,
  type StatusAttemptReport,
  type StatusOptions,
  type StatusResult,
  type StopOptions,
  type WaitOptions,
} from "./types.ts";

const ALL_AGENTS: readonly AgentName[] = ["claude", "codex", "agy"];
const TERMINAL_STATUSES = new Set<AttemptStatus>(["done", "failed", "stopped", "stale"]);
const WAIT_BASE_INTERVAL_MS = 15_000;
const WAIT_MAX_INTERVAL_MS = 120_000;
const WAIT_AGENT_CHECK_INTERVAL_MS = 600_000;

export interface FarcastServiceDependencies {
  compute?: ComputeProvider;
  config?: Partial<FarcastConfig>;
  db?: FarcastDb;
  runner?: CommandRunner;
  secretStore?: SecretStore;
  adapters?: Partial<Record<AgentName, AgentAdapter>>;
  handoffProviders?: Partial<Record<HandoffMode, HandoffProvider>>;
  git?: GitWorktreeManager;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  idGenerator?: () => string;
}

/** A Claude attempt whose cloud session the user has not linked with `farcast attach` (it may already be running). */
function isAwaitingAttach(attempt: AttemptRecord): boolean {
  return attempt.agent === "claude" && attempt.status === "queued" && !attempt.sessionId;
}

function defaultIdGenerator(): string {
  return crypto.randomBytes(4).toString("hex");
}

function readTailSafe(filePath: string | null, maxBytes = 16_384): string | null {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const stat = fs.statSync(filePath);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return redactSecrets(buf.toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function agentDisplayName(agent: AgentName): "Claude" | "Codex" | "Antigravity" {
  switch (agent) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "agy":
      return "Antigravity";
  }
}

function toMonitorStatus(attempt: AttemptRecord): MonitorAgentStatus {
  if (attempt.status === "done") {
    return attempt.worktreePath ? "pulled" : "ready";
  }
  return attempt.status;
}

function emptyMonitorCounts(): Record<MonitorAgentStatus, number> {
  return {
    running: 0,
    ready: 0,
    pulled: 0,
    failed: 0,
    queued: 0,
    stale: 0,
    stopped: 0,
  };
}

function defaultStepForAttempt(attempt: AttemptRecord, status: MonitorAgentStatus): string {
  if (attempt.error?.trim()) {
    return attempt.error.trim();
  }
  switch (status) {
    case "queued":
      return "Queued";
    case "running":
      return "Running remote task";
    case "ready":
      return "Waiting for T3 to pull";
    case "pulled":
      return "Pulled into worktree";
    case "failed":
      return "Attempt failed";
    case "stale":
      return "Stale (no recent activity)";
    case "stopped":
      return "Stopped";
  }
}

function parseTimestampMs(iso: string | null | undefined, fallback: number): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function staleWorktreeMessage(attempt: AttemptRecord): string {
  return `The checkout of ${attempt.agent} does not contain its latest result ${attempt.resultSha?.slice(0, 12)}; run \`farcast pull\` to replace it (local edits there are discarded)`;
}

export class FarcastService implements FarcastServiceApi {
  readonly config: FarcastConfig;
  readonly db: FarcastDb;
  private readonly compute?: ComputeProvider;
  private readonly runner: CommandRunner;
  private readonly secretStore: SecretStore;
  private readonly adapters: Record<AgentName, AgentAdapter>;
  private readonly customHandoffProviders: Partial<Record<HandoffMode, HandoffProvider>>;
  private readonly git: GitWorktreeManager;
  private readonly fetchImpl?: FetchLike;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly nowImpl: () => Date;
  private readonly idGenerator: () => string;
  private cachedArtifactsProvider: ArtifactsHandoffProvider | null = null;
  private cachedGitHubProvider: GitHubHandoffProvider | null = null;

  constructor(deps: FarcastServiceDependencies = {}) {
    this.config = loadConfig(deps.config);
    ensureFarcastDirs(this.config);
    this.compute = deps.compute;
    this.runner = deps.runner ?? new BunCommandRunner();
    this.secretStore = deps.secretStore ?? new SystemKeyringStore(this.runner);
    this.db = deps.db ?? new FarcastDb(this.config.dbPath);
    const defaultAdapters = createAdapterRegistry(this.runner, {
      claude: {
        pendingPromptDir: path.join(this.config.farcastHome, "pending"),
        fetch: deps.fetch,
      },
    });
    this.adapters = {
      claude: deps.adapters?.claude ?? defaultAdapters.claude,
      codex: deps.adapters?.codex ?? defaultAdapters.codex,
      agy: deps.adapters?.agy ?? defaultAdapters.agy,
    };
    this.customHandoffProviders = deps.handoffProviders ?? {};
    this.git =
      deps.git ??
      new GitWorktreeManager(
        { reposCacheDir: this.config.reposCacheDir },
        this.runner
      );
    this.fetchImpl = deps.fetch;
    this.sleepImpl = deps.sleep ?? defaultSleep;
    this.nowImpl = deps.now ?? (() => new Date());
    this.idGenerator = deps.idGenerator ?? defaultIdGenerator;
  }

  /** `cf` binary used for Artifacts when no API token is stored (`cf auth login` session). */
  private cfCliBinary(): string | null {
    if (process.env.FARCAST_CF_CLI === "0") return null;
    const binary = process.env.FARCAST_CF_CLI_BIN || "cf";
    return this.runner.which(binary) ? binary : null;
  }

  /** The configured Claude scheduled task to fire, or undefined to fall back to a user-pasted `claude --cloud`. */
  private async getClaudeRoutine(): Promise<{ id: string; token: string } | undefined> {
    const id = this.config.claudeRoutineId;
    if (!id) return undefined;
    const token = await this.secretStore.get(SECRET_KEYS.CLAUDE_ROUTINE_TOKEN);
    if (!token) {
      throw new FarcastError(
        "AUTH_ERROR",
        `Claude scheduled task ${id} is configured but its API token is missing: store it in the keyring as ${SECRET_KEYS.CLAUDE_ROUTINE_TOKEN} or set FARCAST_CLAUDE_ROUTINE_TOKEN`
      );
    }
    return { id, token };
  }

  private async getArtifactsClient(required = true): Promise<ArtifactsApi | null> {
    const accountId =
      this.config.cloudflareAccountId ??
      (await this.secretStore.get(SECRET_KEYS.CLOUDFLARE_ACCOUNT_ID));
    const apiToken = await this.secretStore.get(SECRET_KEYS.CLOUDFLARE_API_TOKEN);

    if (accountId && apiToken) {
      return new CloudflareArtifactsClient({
        accountId,
        apiToken,
        namespace: this.config.cloudflareNamespace,
        apiBaseUrl: this.config.cloudflareApiBaseUrl,
        fetch: this.fetchImpl,
        sleep: this.sleepImpl,
      });
    }

    const cfBinary = apiToken ? null : this.cfCliBinary();
    if (cfBinary) {
      return new CfCliArtifactsClient({
        binary: cfBinary,
        accountId,
        namespace: this.config.cloudflareNamespace,
        profile: process.env.FARCAST_CF_PROFILE,
        runner: this.runner,
        sleep: this.sleepImpl,
      });
    }

    if (!required) return null;
    const missing: string[] = [];
    if (!accountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
    if (!apiToken) missing.push("CLOUDFLARE_API_TOKEN");
    throw new FarcastError(
      "AUTH_ERROR",
      `Missing Cloudflare Artifacts credentials (${missing.join(", ")}). Store them in your system keyring or environment, or sign in with \`cf auth login\`. GitHub handoff (the default) needs none of these.`
    );
  }

  private async getHandoffProvider(mode: HandoffMode): Promise<HandoffProvider> {
    const custom = this.customHandoffProviders[mode];
    if (custom) return custom;

    if (mode === "github") {
      if (!this.cachedGitHubProvider) {
        this.cachedGitHubProvider = new GitHubHandoffProvider(this.runner);
      }
      return this.cachedGitHubProvider;
    }

    if (!this.cachedArtifactsProvider) {
      const client = await this.getArtifactsClient(true);
      this.cachedArtifactsProvider = new ArtifactsHandoffProvider({
        client: client!,
        config: this.config,
        runner: this.runner,
      });
    }
    return this.cachedArtifactsProvider;
  }

  private requireRunWithAttempts(runId: string): RunWithAttempts {
    const run = this.db.getRunWithAttempts(runId);
    if (!run) {
      throw new FarcastError("NOT_FOUND", `Run "${runId}" not found`);
    }
    return run;
  }

  private selectAttempts(
    run: RunWithAttempts,
    agent?: AgentName,
    requireSingle = false
  ): AttemptRecord[] {
    const filtered = agent
      ? run.attempts.filter((a) => a.agent === agent)
      : run.attempts;

    if (filtered.length === 0) {
      throw new FarcastError(
        "NOT_FOUND",
        agent
          ? `Run "${run.id}" has no attempt for agent "${agent}"`
          : `Run "${run.id}" has no attempts`
      );
    }

    if (requireSingle && filtered.length > 1) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Run "${run.id}" has multiple attempts (${filtered.map((a) => a.agent).join(", ")}); specify --agent <claude|codex|agy>`
      );
    }

    return filtered;
  }

  /** Returns `dir` only when it is a git checkout whose origin is `repo`; otherwise undefined. */
  private async checkoutOfRepo(dir: string | undefined, repo: string): Promise<string | undefined> {
    if (!dir) return undefined;
    try {
      const res = await this.runner.run(["git", "-C", dir, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
      return res.exitCode === 0 && remoteMatchesRepo(res.stdout, repo) ? dir : undefined;
    } catch {
      return undefined;
    }
  }

  async start(options: StartOptions): Promise<RunWithAttempts> {
    const task = options.task?.trim();
    if (!task) {
      throw new FarcastError("USAGE_ERROR", "Task description is required");
    }
    const repoInput = options.repo?.trim();
    if (!repoInput) {
      throw new FarcastError("USAGE_ERROR", "Repository (--repo) is required");
    }
    const repo = assertSafeGitRemote(repoInput);
    const baseBranch = assertSafeGitRef(options.base?.trim() || "main", "base branch");
    const handoffMode: HandoffMode = options.handoff ?? "github";
    const agents: AgentName[] =
      options.agent === "all" ? [...ALL_AGENTS] : [options.agent];

    // Ensure handoff provider is available before creating rows if possible.
    const handoffProvider = await this.getHandoffProvider(handoffMode);
    const repoLocalPath = await this.checkoutOfRepo(options.repoLocalPath, repo);

    const now = this.nowImpl().toISOString();
    const runId = this.idGenerator();
    const groupId = runId;

    const { run, createdAttempts } = this.db.transaction(() => {
      const run: RunRecord = this.db.createRun({
        id: runId,
        task,
        repo,
        baseBranch,
        handoffMode,
        groupId,
        createdAt: now,
        updatedAt: now,
      });

      const createdAttempts: AttemptRecord[] = agents.map((agent) => {
        const attemptId = `${runId}-${agent}`;
        const logPath = path.join(this.config.logsDir, `${attemptId}.log`);
        const attempt = this.db.createAttempt({
          id: attemptId,
          runId: run.id,
          agent,
          sessionId: null,
          link: null,
          status: "queued",
          lastReportedStatus: null,
          artifactsRepo: null,
          artifactsRemote: null,
          artifactsTokenId: null,
          handoffBranch: handoffMode === "artifacts" ? "result" : githubHandoffBranch(agent, attemptId),
          resultSha: null,
          baseSha: null,
          worktreePath: null,
          prUrl: null,
          tmuxSession: null,
          logPath,
          error: null,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          finishedAt: null,
        });
        this.db.addEvent(
          attempt.id,
          "created",
          `Queued ${agent} attempt for ${repo}@${baseBranch}`
        );
        return attempt;
      });
      return { run, createdAttempts };
    });

    const launchErrors: unknown[] = [];

    const results = await Promise.all(
      createdAttempts.map(async (attempt) => {
        const adapter = this.adapters[attempt.agent];
        let writeToken: string | undefined;
        try {
          const useNetworkSecret = attempt.agent === "agy" && handoffMode === "artifacts";
          const handoff = await handoffProvider.prepare({
            runId: run.id,
            attemptId: attempt.id,
            agent: attempt.agent,
            repo: run.repo,
            baseBranch: run.baseBranch,
            useNetworkSecret,
            networkSecretEnvVar: useNetworkSecret ? "ARTIFACTS_TOKEN" : undefined,
          });
          writeToken = handoff.writeToken;

          const preparedAttempt = this.db.updateAttempt(attempt.id, {
            artifactsRepo: handoff.repoName,
            artifactsRemote: handoff.remoteUrl,
            artifactsTokenId: handoff.tokenId ?? null,
            handoffBranch: handoff.branch,
            baseSha: handoff.baseSha ?? null,
          });
          this.db.addEvent(
            attempt.id,
            "artifacts_ready",
            handoffMode === "artifacts"
              ? `Prepared Artifacts repo ${handoff.repoName} (${handoff.remoteUrl})`
              : `Prepared GitHub handoff branch ${handoff.branch}`,
            [writeToken]
          );

          const prompt = buildAgentPrompt({
            task: run.task,
            repo: run.repo,
            baseBranch: run.baseBranch,
            handoff,
            agent: attempt.agent,
          });

          const launched = await adapter.launch({
            run,
            attempt: preparedAttempt,
            prompt,
            handoff,
            repoLocalPath,
            codexEnv: options.env ?? this.config.defaultCodexEnv,
            agyProject: options.project ?? this.config.defaultAgyProject,
            agyModel: options.agyModel ?? this.config.defaultAgyModel,
            claudeRoutine: attempt.agent === "claude" ? await this.getClaudeRoutine() : undefined,
            logPath: preparedAttempt.logPath ?? path.join(this.config.logsDir, `${attempt.id}.log`),
          });

          if (launched.pendingCommand) {
            const waitingAttempt = this.db.updateAttempt(attempt.id, {
              logPath: launched.logPath ?? preparedAttempt.logPath,
            });
            this.db.addEvent(
              attempt.id,
              "launched",
              `Awaiting attach. Start the session in a terminal: ${launched.pendingCommand} then run: farcast attach ${run.id} <session-id-or-url>`,
              [writeToken]
            );
            return { ...waitingAttempt, pendingCommand: launched.pendingCommand };
          }

          const startedAt = this.nowImpl().toISOString();
          const runningAttempt = this.db.updateAttempt(attempt.id, {
            status: "running",
            sessionId: launched.sessionId,
            link: launched.link ?? adapter.link({ ...preparedAttempt, sessionId: launched.sessionId }),
            tmuxSession: launched.tmuxSession ?? null,
            logPath: launched.logPath ?? preparedAttempt.logPath,
            startedAt,
          });

          this.db.addEvent(
            attempt.id,
            "launched",
            `Launched ${attempt.agent} session=${runningAttempt.sessionId ?? "pending"}${runningAttempt.link ? ` (${runningAttempt.link})` : ""}`,
            [writeToken]
          );
          if (launched.initialOutput?.trim()) {
            this.db.addEvent(attempt.id, "output", launched.initialOutput.trim(), [writeToken]);
          }
          return runningAttempt;
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err), [writeToken]);
          const failedAttempt = this.db.updateAttempt(attempt.id, {
            status: "failed",
            error: msg,
            finishedAt: this.nowImpl().toISOString(),
          });
          this.db.addEvent(attempt.id, "error", msg, [writeToken]);
          const sanitizedErr =
            err instanceof FarcastError
              ? new FarcastError(err.code, msg, {
                  exitCode: err.exitCode,
                  details: err.details,
                  cliReproducer: err.cliReproducer
                    ? redactSecrets(err.cliReproducer, [writeToken])
                    : undefined,
                })
              : new FarcastError("INTERNAL_ERROR", msg);
          launchErrors.push(sanitizedErr);
          return failedAttempt;
        }
      })
    );

    if (agents.length === 1 && launchErrors.length === 1) {
      throw launchErrors[0];
    }
    if (launchErrors.length === agents.length && launchErrors.length > 0) {
      throw launchErrors[0];
    }

    return {
      ...run,
      attempts: results,
    };
  }

  async list(options: ListOptions = {}): Promise<RunWithAttempts[]> {
    return this.db.listRuns(options);
  }

  async getRunDetails(runId: string): Promise<RunWithDetails> {
    const details = this.db.getRunWithDetails(runId);
    if (!details) {
      throw new FarcastError("NOT_FOUND", `Run "${runId}" not found`);
    }
    return details;
  }

  async status(options: StatusOptions = {}): Promise<StatusResult> {
    const staleTimeoutSeconds =
      options.staleTimeoutSeconds ?? this.config.defaultStaleTimeoutSeconds;
    const targetRuns: RunWithAttempts[] = options.runId
      ? [this.requireRunWithAttempts(options.runId)]
      : this.db.listRuns();

    const reportRuns: StatusResult["runs"] = [];

    for (const run of targetRuns) {
      const attemptReports: StatusAttemptReport[] = [];

      for (const attempt of run.attempts) {
        const previousStatus = attempt.status;
        const previousReported = attempt.lastReportedStatus;
        let updatedAttempt = attempt;
        let adapterState: StatusAttemptReport["adapterState"] =
          attempt.status === "done"
            ? "done"
            : attempt.status === "failed"
              ? "failed"
              : attempt.status === "stopped"
                ? "stopped"
                : "unknown";
        let message: string | undefined;

        const awaitingAttach = isAwaitingAttach(attempt);
        if (awaitingAttach) {
          message = `Waiting for the Claude cloud session you start with the printed \`claude --cloud\` command; its result is picked up automatically (\`farcast attach ${run.id} <session-url>\` is optional, for the link and follow-ups)`;
        }
        const shouldPoll =
          (attempt.status === "queued" ||
            attempt.status === "running" ||
            attempt.status === "stale");

        if (shouldPoll) {
          let handoffSha: string | null = null;
          try {
            const handoff = await this.getHandoffProvider(run.handoffMode);
            handoffSha = await handoff.checkResultHead({ attempt, repo: run.repo });
          } catch (err) {
            message = redactSecrets(err instanceof Error ? err.message : String(err));
          }

          const adapter = this.adapters[attempt.agent];
          let adapterResult: Awaited<ReturnType<AgentAdapter["status"]>> = {
            state: "unknown",
          };
          // A pushed result is authoritative: once it exists, the agent CLI is not asked again.
          // After a follow-up the previous result is still on the branch; only a newer head counts.
          const isNewResult = (sha: string | null | undefined): sha is string =>
            Boolean(sha) && !sameSha(sha, attempt.baseSha) && !sameSha(sha, attempt.resultSha);
          const resultArrived = isNewResult(handoffSha);
          if (resultArrived) {
            adapterState = "done";
            if (awaitingAttach) {
              message = undefined;
              try {
                await adapter.cleanup?.(attempt);
              } catch {
                // Best-effort removal of the pending prompt file; `farcast clean` retries it.
              }
            }
          } else if (!options.resultOnly && !awaitingAttach) {
            try {
              adapterResult = await adapter.status(attempt);
              adapterState = adapterResult.state;
              if (adapterResult.message) {
                message = redactSecrets(adapterResult.message);
              }
            } catch (err) {
              adapterState = "unknown";
              if (!message) {
                message = redactSecrets(err instanceof Error ? err.message : String(err));
              }
            }
          }

          // During a follow-up only a newer branch head completes it; an agent's printed marker may be from an earlier turn.
          const resolvedSha = isNewResult(handoffSha)
            ? handoffSha
            : !attempt.resultSha && isNewResult(adapterResult.doneSha)
              ? adapterResult.doneSha
              : null;

          const now = this.nowImpl();
          let nextStatus: AttemptStatus = attempt.status;
          let errorText = attempt.error;
          let finishedAt = attempt.finishedAt;

          if (resolvedSha) {
            nextStatus = "done";
            finishedAt = finishedAt ?? now.toISOString();
          } else if (adapterResult.state === "failed") {
            nextStatus = "failed";
            errorText = adapterResult.message ? redactSecrets(adapterResult.message) : errorText ?? "Agent failed";
            finishedAt = finishedAt ?? now.toISOString();
          } else if (adapterResult.state === "stopped") {
            nextStatus = "stopped";
            finishedAt = finishedAt ?? now.toISOString();
          } else if (!awaitingAttach) {
            const refTime = Date.parse(attempt.startedAt ?? attempt.createdAt);
            const elapsedSeconds = Number.isFinite(refTime)
              ? (now.getTime() - refTime) / 1000
              : 0;
            if (elapsedSeconds > staleTimeoutSeconds) {
              nextStatus = "stale";
            } else if (adapterResult.state === "running") {
              nextStatus = "running";
            }
          }

          const foundSessionId = attempt.sessionId ? null : adapterResult.sessionId?.trim() || null;
          const nextLink =
            adapterResult.link ??
            attempt.link ??
            (foundSessionId ? adapter.link({ ...attempt, sessionId: foundSessionId }) : null);
          if (foundSessionId) {
            this.db.addEvent(attempt.id, "status", `Found ${attempt.agent} session ${foundSessionId} after launch`);
          }
          if (
            nextStatus !== attempt.status ||
            (resolvedSha && resolvedSha !== attempt.resultSha) ||
            foundSessionId ||
            nextLink !== attempt.link ||
            errorText !== attempt.error
          ) {
            updatedAttempt = this.db.updateAttempt(attempt.id, {
              ...(foundSessionId ? { sessionId: foundSessionId } : {}),
              status: nextStatus,
              resultSha: resolvedSha ?? attempt.resultSha,
              link: nextLink,
              error: errorText,
              finishedAt,
            });
            if (nextStatus !== previousStatus) {
              this.db.addEvent(
                attempt.id,
                "status",
                `Status changed ${previousStatus} -> ${nextStatus}${resolvedSha ? ` (result ${resolvedSha.slice(0, 12)})` : ""}${message ? `: ${message}` : ""}`
              );
            }
          }
        }

        const changedSinceLastReport =
          options.changed
            ? previousReported !== updatedAttempt.status
            : previousStatus !== updatedAttempt.status;

        if (options.changed) {
          this.db.markReportedStatus(updatedAttempt.id, updatedAttempt.status);
          updatedAttempt = { ...updatedAttempt, lastReportedStatus: updatedAttempt.status };
        }

        if (!options.changed || changedSinceLastReport) {
          attemptReports.push({
            attempt: updatedAttempt,
            previousStatus,
            changed: changedSinceLastReport,
            adapterState,
            resultSha: updatedAttempt.resultSha,
            ...(message ? { message } : {}),
          });
        }
      }

      if (!options.changed || attemptReports.length > 0) {
        reportRuns.push({
          run,
          attempts: attemptReports,
        });
      }
    }

    return { runs: reportRuns };
  }

  async followup(options: FollowupOptions): Promise<{
    runId: string;
    attempts: Array<{ attemptId: string; agent: string; message: string; link: string | null }>;
  }> {
    const message = options.message?.trim();
    if (!message) {
      throw new FarcastError("USAGE_ERROR", "Follow-up message is required");
    }
    // Vendor CLIs take the message as a positional argument; a leading "-" would parse as a flag.
    if (message.startsWith("-")) {
      throw new FarcastError("USAGE_ERROR", "Follow-up message must not start with '-'");
    }

    const run = this.requireRunWithAttempts(options.runId);
    const targets = this.selectAttempts(run, options.agent);
    const results: Array<{ attemptId: string; agent: string; message: string; link: string | null }> =
      [];

    const handoff = await this.getHandoffProvider(run.handoffMode).catch(() => null);
    for (const attempt of targets) {
      const adapter = this.adapters[attempt.agent];
      // The follow-up's result must be newer than whatever the branch holds now, seen by status or not.
      // Best-effort: a follow-up must not need handoff credentials.
      const currentHead = handoff
        ? await handoff.checkResultHead({ attempt, repo: run.repo }).catch(() => null)
        : null;
      const res = await adapter.followup(attempt, message);
      const foundSessionId = attempt.sessionId ? null : res.sessionId?.trim() || null;
      const nextLink =
        res.link ?? attempt.link ?? (foundSessionId ? adapter.link({ ...attempt, sessionId: foundSessionId }) : null);
      this.db.updateAttempt(attempt.id, {
        ...(foundSessionId ? { sessionId: foundSessionId } : {}),
        ...(currentHead && !sameSha(currentHead, attempt.baseSha) ? { resultSha: currentHead } : {}),
        status: "running",
        link: nextLink,
        // Stale detection measures from startedAt; the follow-up starts a new stretch of work.
        startedAt: this.nowImpl().toISOString(),
        finishedAt: null,
        error: null,
      });
      this.db.addEvent(attempt.id, "followup", `Sent follow-up: ${message}`);
      results.push({
        attemptId: attempt.id,
        agent: attempt.agent,
        message: redactSecrets(res.message),
        link: nextLink,
      });
    }

    return { runId: run.id, attempts: results };
  }

  async attach(options: AttachOptions): Promise<RunWithAttempts> {
    const session = options.session?.trim();
    if (!session) {
      throw new FarcastError("USAGE_ERROR", "Session ID or claude.ai/code URL is required");
    }
    const agent = options.agent ?? "claude";
    const run = this.requireRunWithAttempts(options.runId);
    const adapter = this.adapters[agent];
    if (!adapter.attach) {
      throw new FarcastError("USAGE_ERROR", `Agent "${agent}" does not support attach; only claude does`);
    }
    const [attempt] = this.selectAttempts(run, agent, true);
    if (!attempt) {
      throw new FarcastError("NOT_FOUND", `Run "${run.id}" has no ${agent} attempt`);
    }
    if (!isAwaitingAttach(attempt)) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Attempt "${attempt.id}" is ${attempt.status}${attempt.sessionId ? ` with session ${attempt.sessionId}` : ""}; only queued attempts awaiting a session can be attached`
      );
    }

    const target = await adapter.attach(attempt, session);
    const attached = this.db.updateAttempt(attempt.id, {
      status: "running",
      sessionId: target.sessionId,
      link: target.link,
      startedAt: this.nowImpl().toISOString(),
      error: null,
    });
    this.db.addEvent(
      attempt.id,
      "attached",
      `Attached Claude cloud session ${target.sessionId}${target.link ? ` (${target.link})` : ""}`
    );
    return {
      ...run,
      attempts: run.attempts.map((a) => (a.id === attached.id ? attached : a)),
    };
  }

  async stop(options: StopOptions): Promise<{
    runId: string;
    attempts: Array<{ attemptId: string; agent: string; stopped: boolean; message: string }>;
  }> {
    const run = this.requireRunWithAttempts(options.runId);
    const targets = this.selectAttempts(run, options.agent);
    const results: Array<{ attemptId: string; agent: string; stopped: boolean; message: string }> =
      [];

    for (const attempt of targets) {
      // A finished attempt has nothing to stop and keeps its result.
      if (attempt.status === "done") {
        results.push({
          attemptId: attempt.id,
          agent: attempt.agent,
          stopped: false,
          message: `Already done; result ${attempt.resultSha?.slice(0, 12) ?? "kept"} left as is`,
        });
        continue;
      }
      const adapter = this.adapters[attempt.agent];
      const res = await adapter.stop(attempt);
      // Stopping a follow-up returns the attempt to its previous result instead of hiding it.
      const keptResult = attempt.resultSha;
      this.db.updateAttempt(attempt.id, {
        status: keptResult ? "done" : "stopped",
        ...(keptResult ? { error: null } : {}),
        finishedAt: this.nowImpl().toISOString(),
      });
      const message = keptResult
        ? `${res.message}; previous result ${keptResult.slice(0, 12)} kept`
        : res.message;
      this.db.addEvent(attempt.id, "stopped", message);
      results.push({
        attemptId: attempt.id,
        agent: attempt.agent,
        stopped: res.stopped,
        message: redactSecrets(message),
      });
    }

    return { runId: run.id, attempts: results };
  }

  async pull(options: PullOptions): Promise<PullResult> {
    let run = this.requireRunWithAttempts(options.runId);
    let targets = this.selectAttempts(run, options.agent);

    // Refresh status unless every target is already done.
    if (targets.some((a) => a.status !== "done")) {
      await this.status({ runId: run.id });
      run = this.requireRunWithAttempts(run.id);
      targets = this.selectAttempts(run, options.agent);
    }

    const handoff = await this.getHandoffProvider(run.handoffMode);
    const pulled: PullResultItem[] = [];
    const multiAgent = run.attempts.length > 1;

    for (const attempt of targets) {
      if (attempt.status !== "done") {
        // Still allow pull if remote branch actually exists; check head once more.
        // During a follow-up the previous result is still on the branch and is not this turn's result.
        const head = await handoff.checkResultHead({ attempt, repo: run.repo });
        const followupActive = attempt.status === "running" || attempt.status === "queued";
        if (!head || sameSha(head, attempt.baseSha) || (followupActive && sameSha(head, attempt.resultSha))) {
          if (targets.length === 1) {
            throw new FarcastError(
              "GIT_ERROR",
              followupActive && attempt.resultSha
                ? `Attempt "${attempt.id}" (${attempt.agent}) has no result commit to pull yet: waiting for a newer commit than ${attempt.resultSha.slice(0, 12)} after the follow-up (status: ${attempt.status})`
                : `Attempt "${attempt.id}" (${attempt.agent}) has no result commit to pull yet (status: ${attempt.status})`
            );
          }
          continue;
        }
      }

      const readAccess = await handoff.mintReadAccess(
        attempt,
        run.repo,
        this.config.defaultReadTokenTtlSeconds
      );
      let res: Awaited<ReturnType<GitWorktreeManager["pullResult"]>>;
      try {
        res = await this.git.pullResult({
          run,
          attempt,
          readAccess,
          worktreesDir: this.config.worktreesDir,
          multiAgent,
        });
      } finally {
        // Least privilege: the read token is only needed for this fetch.
        await handoff.revokeReadAccess?.(readAccess);
      }

      // Pulling a stale follow-up's unchanged previous result must not end the wait for its newer one.
      const keepsWaiting = attempt.status !== "done" && sameSha(res.resultSha, attempt.resultSha);
      this.db.updateAttempt(attempt.id, {
        status: keepsWaiting ? attempt.status : "done",
        ...(keepsWaiting ? {} : { error: null }),
        resultSha: res.resultSha,
        worktreePath: res.worktreePath,
        finishedAt: keepsWaiting ? attempt.finishedAt : attempt.finishedAt ?? this.nowImpl().toISOString(),
      });
      this.db.addEvent(
        attempt.id,
        "pulled",
        `Pulled ${res.resultSha.slice(0, 12)} into ${res.worktreePath}`
      );

      pulled.push({
        attemptId: attempt.id,
        agent: attempt.agent,
        worktreePath: res.worktreePath,
        branch: res.branch,
        resultSha: res.resultSha,
      });
    }

    if (pulled.length === 0) {
      throw new FarcastError(
        "GIT_ERROR",
        `No completed attempts with a result commit found to pull for run "${run.id}"`
      );
    }

    return { runId: run.id, pulled };
  }

  async wait(options: WaitOptions): Promise<StatusResult> {
    const run = this.requireRunWithAttempts(options.runId);
    this.selectAttempts(run, options.agent);

    const timeoutSeconds = options.timeoutSeconds ?? this.config.defaultStaleTimeoutSeconds;
    const fixedIntervalMs =
      options.intervalSeconds !== undefined ? Math.max(50, Math.round(options.intervalSeconds * 1000)) : undefined;
    const deadlineMs = this.nowImpl().getTime() + timeoutSeconds * 1000;
    // Back off (15s → 2min) unless the caller fixed an interval.
    const intervalMs = (attempt: number): number => {
      const delay = fixedIntervalMs ?? Math.min(WAIT_MAX_INTERVAL_MS, WAIT_BASE_INTERVAL_MS * 1.5 ** attempt);
      return Math.max(50, Math.round(Math.min(delay, deadlineMs - this.nowImpl().getTime())));
    };
    // Most polls only look for the pushed result; agent CLIs are asked at most every 10 minutes (to catch failures).
    let lastAgentCheckMs = Number.NEGATIVE_INFINITY;

    const result = await poll(async () => {
      const nowMs = this.nowImpl().getTime();
      const agentCheck = nowMs - lastAgentCheckMs >= WAIT_AGENT_CHECK_INTERVAL_MS;
      if (agentCheck) lastAgentCheckMs = nowMs;
      const current = await this.status({ runId: run.id, resultOnly: !agentCheck });
      const runReport = current.runs[0];
      const relevant = runReport
        ? options.agent
          ? runReport.attempts.filter((a) => a.attempt.agent === options.agent)
          : runReport.attempts
        : [];

      const allTerminal =
        relevant.length > 0 && relevant.every((r) => TERMINAL_STATUSES.has(r.attempt.status));

      if (allTerminal) {
        return {
          runs: runReport
            ? [{ run: runReport.run, attempts: relevant }]
            : [],
        };
      }

      if (this.nowImpl().getTime() >= deadlineMs) {
        throw new FarcastError(
          "TIMEOUT",
          `Timed out after ${timeoutSeconds}s waiting for run "${run.id}" to complete`
        );
      }
      return undefined;
    }, { attempts: Infinity, delayMs: intervalMs, sleep: this.sleepImpl });
    return result ?? { runs: [] };
  }

  async compare(runId: string): Promise<CompareResult> {
    let run = this.requireRunWithAttempts(runId);

    // Refresh any non-terminal attempts first.
    if (run.attempts.some((a) => !TERMINAL_STATUSES.has(a.status))) {
      await this.status({ runId: run.id });
      run = this.requireRunWithAttempts(run.id);
    }

    const entries: CompareEntry[] = [];

    for (const attempt of run.attempts) {
      let worktreePath = attempt.worktreePath;
      let resultSha = attempt.resultSha;
      let error = attempt.error;

      const active = attempt.status === "running" || attempt.status === "queued";
      const hasResult = attempt.status === "done" || (resultSha && !active);
      // A follow-up's newer result arrived after this checkout was pulled; never replace a checkout implicitly.
      // While a follow-up runs there is no result to compare yet.
      const followupActive = active && Boolean(resultSha);
      const staleCheckout =
        followupActive ||
        (Boolean(worktreePath && resultSha && fs.existsSync(worktreePath)) &&
          !sameSha(await this.git.pulledResultSha(run.repo, attempt.id), resultSha));
      if (followupActive) error = `A follow-up is in progress; compare after it finishes`;
      else if (staleCheckout) error = staleWorktreeMessage(attempt);
      if (hasResult && (!worktreePath || !fs.existsSync(worktreePath))) {
        try {
          const pullRes = await this.pull({ runId: run.id, agent: attempt.agent });
          const pulled = pullRes.pulled[0];
          if (pulled) {
            worktreePath = pulled.worktreePath;
            resultSha = pulled.resultSha;
          }
        } catch (err) {
          error = redactSecrets(err instanceof Error ? err.message : String(err));
        }
      }

      if (!staleCheckout && worktreePath && fs.existsSync(worktreePath)) {
        try {
          const diff = await this.git.computeDiffStats({
            worktreePath,
            baseRef: attempt.baseSha ?? run.baseBranch,
            resultSha: resultSha ?? undefined,
          });
          entries.push({
            attemptId: attempt.id,
            agent: attempt.agent,
            status: attempt.status,
            resultSha,
            worktreePath,
            filesChanged: diff.filesChanged,
            insertions: diff.insertions,
            deletions: diff.deletions,
            statSummary: diff.statSummary,
            files: diff.files,
            link: attempt.link,
            error,
          });
          continue;
        } catch (err) {
          error = redactSecrets(err instanceof Error ? err.message : String(err));
        }
      }

      entries.push({
        attemptId: attempt.id,
        agent: attempt.agent,
        status: attempt.status,
        resultSha,
        worktreePath,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        statSummary: "",
        files: [],
        link: attempt.link,
        error,
      });
    }

    return { run, entries };
  }

  async ship(options: ShipOptions): Promise<ShipResult> {
    let run = this.requireRunWithAttempts(options.runId);
    let [attempt] = this.selectAttempts(run, options.agent, true);
    if (!attempt) {
      throw new FarcastError("NOT_FOUND", `No attempt found for run "${run.id}"`);
    }

    if (attempt.status !== "done") {
      await this.status({ runId: run.id });
      run = this.requireRunWithAttempts(run.id);
      attempt = this.selectAttempts(run, attempt.agent, true)[0]!;
    }
    if (attempt.status === "running" || attempt.status === "queued") {
      throw new FarcastError(
        "USAGE_ERROR",
        `Attempt "${attempt.id}" (${attempt.agent}) is still ${attempt.status}; wait for it or stop it before shipping`
      );
    }

    if (!attempt.worktreePath || !fs.existsSync(attempt.worktreePath)) {
      await this.pull({ runId: run.id, agent: attempt.agent });
      run = this.requireRunWithAttempts(run.id);
      attempt = this.selectAttempts(run, attempt.agent, true)[0]!;
    }

    const worktreePath = attempt.worktreePath;
    if (!worktreePath) {
      throw new FarcastError("GIT_ERROR", `Worktree path unavailable for attempt "${attempt.id}"`);
    }
    if (attempt.resultSha && !sameSha(await this.git.pulledResultSha(run.repo, attempt.id), attempt.resultSha)) {
      throw new FarcastError("GIT_ERROR", staleWorktreeMessage(attempt));
    }

    const branchName = assertSafeGitRef(
      options.branch?.trim() || `farcast/${run.id}-${attempt.agent}`,
      "branch name"
    );
    const trimmedTask = run.task.replace(/\s+/g, " ").trim();
    const title =
      options.title?.trim() ||
      `[farcast/${attempt.agent}] ${trimmedTask.length > 64 ? `${trimmedTask.slice(0, 61)}...` : trimmedTask}`;
    const body =
      options.body?.trim() ||
      [
        "Created by Farcast.",
        "",
        `- **Run ID:** \`${run.id}\``,
        `- **Agent:** \`${attempt.agent}\``,
        `- **Base branch:** \`${run.baseBranch}\``,
        ...(attempt.resultSha ? [`- **Result commit:** \`${attempt.resultSha}\``] : []),
        ...(attempt.link ? [`- **Session:** ${attempt.link}`] : []),
        "",
        "### Task",
        run.task,
      ].join("\n");

    const draft = options.draft ?? true;
    const shipped = await this.git.shipDraftPr({
      worktreePath,
      repo: run.repo,
      baseBranch: run.baseBranch,
      branchName,
      title,
      body,
      draft,
    });

    this.db.updateAttempt(attempt.id, { prUrl: shipped.prUrl });
    this.db.addEvent(
      attempt.id,
      "shipped",
      `Pushed ${shipped.branch} and opened ${draft ? "draft " : ""}PR ${shipped.prUrl}`
    );

    return {
      runId: run.id,
      attemptId: attempt.id,
      agent: attempt.agent,
      branch: shipped.branch,
      prUrl: shipped.prUrl,
      draft,
    };
  }

  async clean(options: CleanOptions): Promise<CleanResult> {
    const run = this.requireRunWithAttempts(options.runId);
    const targets = this.selectAttempts(run, options.agent);
    const repoSlug = toRepoSlug(run.repo);

    let handoff: HandoffProvider | null = null;
    try {
      handoff = await this.getHandoffProvider(run.handoffMode);
    } catch {
      handoff = null;
    }

    const cleanedAttempts: CleanResult["cleanedAttempts"] = [];

    for (const attempt of targets) {
      let artifactsDeleted = false;
      let tokensRevoked = 0;
      let handoffCleaned = false;
      let warning: string | undefined;

      if (handoff) {
        try {
          const res = await handoff.cleanup({ attempt, repo: run.repo });
          artifactsDeleted = res.artifactsDeleted;
          tokensRevoked = res.tokensRevoked;
          handoffCleaned = true;
        } catch (err) {
          warning = redactSecrets(
            `Handoff cleanup failed; re-run \`farcast clean\`: ${err instanceof Error ? err.message : String(err)}`
          );
          this.db.addEvent(attempt.id, "error", warning);
        }
      } else if (attempt.artifactsRepo) {
        warning = "Artifacts handoff provider unavailable; tokens were not revoked and the repo was not deleted";
        this.db.addEvent(attempt.id, "error", warning);
      }

      let worktreeRemoved = false;
      if (attempt.worktreePath) {
        worktreeRemoved = await this.git.removeWorktree(attempt.worktreePath, repoSlug);
      }

      const adapter = this.adapters[attempt.agent];
      if (adapter.cleanup) {
        try {
          const res = await adapter.cleanup(attempt);
          this.db.addEvent(attempt.id, "cleaned", res.message);
        } catch (err) {
          const note = redactSecrets(
            `${attempt.agent} cleanup failed: ${err instanceof Error ? err.message : String(err)}`
          );
          warning = warning ? `${warning}; ${note}` : note;
          this.db.addEvent(attempt.id, "error", note);
        }
      }

      if (attempt.tmuxSession && this.runner.which("tmux")) {
        // `=` makes the target exact; a bare name also matches other sessions that start with it.
        await this.runner.run(["tmux", "kill-session", "-t", `=${attempt.tmuxSession}`]);
      }

      this.db.updateAttempt(attempt.id, {
        // Keep the token ID when cleanup failed so a later `clean` can still revoke it.
        ...(handoffCleaned ? { artifactsTokenId: null } : {}),
        worktreePath: null,
        tmuxSession: null,
      });

      const rotateNote =
        attempt.agent === "agy" && options.rotateAgySecret
          ? "; rotate agy project network secret ARTIFACTS_TOKEN"
          : "";
      this.db.addEvent(
        attempt.id,
        "cleaned",
        `Cleaned attempt (artifactsDeleted=${artifactsDeleted}, tokensRevoked=${tokensRevoked}, worktreeRemoved=${worktreeRemoved}${rotateNote})`
      );

      cleanedAttempts.push({
        attemptId: attempt.id,
        agent: attempt.agent,
        artifactsDeleted,
        tokensRevoked,
        worktreeRemoved,
        ...(warning ? { warning } : {}),
      });
    }

    return {
      runId: run.id,
      cleanedAttempts,
    };
  }

  async logs(options: LogsOptions): Promise<LogsResult> {
    const run = this.requireRunWithAttempts(options.runId);
    const targets = this.selectAttempts(run, options.agent);

    const attempts = targets.map((attempt) => ({
      attemptId: attempt.id,
      agent: attempt.agent,
      status: attempt.status,
      events: this.db.listEvents(attempt.id, options.limit),
      lastOutput: readTailSafe(attempt.logPath),
    }));

    return { run, attempts };
  }

  exec(options: ExecOptions, log?: (line: string) => void) {
    return executeCompute(options, this.config.compute ?? {}, this.runner, this.compute, log);
  }

  async doctor(): Promise<DoctorResult> {
    const checks: DoctorCheckItem[] = [];

    // 1. git
    const gitPath = this.runner.which("git");
    if (gitPath) {
      const ver = await this.runner.run(["git", "--version"]);
      // Artifacts auth goes through GIT_CONFIG_COUNT env vars, added in git 2.31.
      const [major = 0, minor = 0] = (/git version (\d+)\.(\d+)/.exec(ver.stdout) ?? [])
        .slice(1)
        .map(Number);
      const tooOld = ver.exitCode === 0 && /git version/.test(ver.stdout) && (major < 2 || (major === 2 && minor < 31));
      checks.push({
        name: "git",
        ok: ver.exitCode === 0 && !tooOld,
        detail: tooOld ? `${ver.stdout.trim()} is too old; Farcast requires git 2.31+` : ver.stdout.trim() || gitPath,
        required: true,
      });
    } else {
      checks.push({
        name: "git",
        ok: false,
        detail: "git not found in PATH",
        required: true,
      });
    }

    // 2. gh CLI
    const ghPath = this.runner.which("gh");
    if (ghPath) {
      const auth = await this.runner.run(["gh", "auth", "status"]);
      checks.push({
        name: "gh",
        ok: auth.exitCode === 0,
        detail:
          auth.exitCode === 0
            ? "gh authenticated (ready for GitHub handoff and `farcast ship`)"
            : "gh installed but not authenticated (`gh auth login` needed for GitHub handoff on private repos and `farcast ship`)",
        required: false,
      });
    } else {
      checks.push({
        name: "gh",
        ok: false,
        detail: "gh CLI not found (needed for `farcast ship`; GitHub handoff needs git access to the repo)",
        required: false,
      });
    }

    // 3. tmux
    const tmuxPath = this.runner.which("tmux");
    if (tmuxPath) {
      const ver = await this.runner.run(["tmux", "-V"]);
      const tooOld = ver.exitCode === 0 && !isSafeTmuxVersion(ver.stdout);
      checks.push({
        name: "tmux",
        ok: ver.exitCode === 0 && !tooOld,
        detail: tooOld
          ? `'${ver.stdout.trim()}': the agy driver requires tmux 3.0+`
          : ver.stdout.trim() || tmuxPath,
        required: false,
      });
    } else {
      checks.push({
        name: "tmux",
        ok: false,
        detail: "tmux not found (required for agy Remote Agents driver)",
        required: false,
      });
    }

    // 4. Keyring + Cloudflare Artifacts credentials
    const backend = this.secretStore.backendName();
    const cfAccountId =
      this.config.cloudflareAccountId ??
      (await this.secretStore.get(SECRET_KEYS.CLOUDFLARE_ACCOUNT_ID));
    const cfToken = await this.secretStore.get(SECRET_KEYS.CLOUDFLARE_API_TOKEN);
    const hasApiToken = Boolean(cfAccountId && cfToken);
    const cfCli = hasApiToken || cfToken ? null : this.cfCliBinary();
    const hasCfCreds = hasApiToken || Boolean(cfCli);
    const cfAuthDetail = hasApiToken
      ? "configured (API token)"
      : cfCli
        ? "cf CLI login (no API token stored)"
        : "not configured (only needed for --handoff artifacts: run `cf auth login` or set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN)";
    checks.push({
      name: "keyring",
      ok: true,
      detail: `backend=${backend}; cloudflare=${cfAuthDetail}`,
      required: false,
    });

    if (this.config.claudeRoutineId) {
      const hasRoutineToken = Boolean(await this.secretStore.get(SECRET_KEYS.CLAUDE_ROUTINE_TOKEN));
      checks.push({
        name: "claude-routine",
        ok: hasRoutineToken,
        detail: hasRoutineToken
          ? `Claude attempts start automatically via scheduled task ${this.config.claudeRoutineId}`
          : `scheduled task ${this.config.claudeRoutineId} configured but ${SECRET_KEYS.CLAUDE_ROUTINE_TOKEN} is missing from the keyring/env`,
        required: false,
      });
    }

    // 5. Cloudflare Artifacts API reachability
    if (hasCfCreds) {
      try {
        const client = await this.getArtifactsClient(false);
        const reach = client ? await client.checkReachability() : { ok: false, detail: "not configured" };
        checks.push({
          name: "cloudflare-artifacts",
          ok: reach.ok,
          detail: reach.detail,
          required: false,
        });
      } catch (err) {
        checks.push({
          name: "cloudflare-artifacts",
          ok: false,
          detail: redactSecrets(err instanceof Error ? err.message : String(err)),
          required: false,
        });
      }
    } else {
      checks.push({
        name: "cloudflare-artifacts",
        ok: false,
        detail: "skipped (not configured; only needed for --handoff artifacts)",
        required: false,
      });
    }

    if (this.compute) {
      const ok = this.compute.configured();
      checks.push({ name: "modal", required: false, ok,
        detail: ok ? "Local credentials configured (offline check)" : "Optional. Run modal setup to use farcast exec" });
    }

    // 6. Agent adapters
    const adapterChecks = await Promise.all([
      this.adapters.claude.doctor(),
      this.adapters.codex.doctor(),
      this.adapters.agy.doctor(),
    ]);

    const requiredOk = checks.filter((c) => c.required).every((c) => c.ok);
    const anyAdapterReady = adapterChecks.some((a) => a.installed);

    return {
      ok: requiredOk && anyAdapterReady,
      checkedAt: this.nowImpl().toISOString(),
      environment: {
        bunVersion: typeof Bun !== "undefined" ? Bun.version : process.versions.node ?? "unknown",
        platform: process.platform,
        farcastHome: this.config.farcastHome,
        worktreesDir: this.config.worktreesDir,
        dbPath: this.config.dbPath,
      },
      checks,
      adapters: adapterChecks,
    };
  }

  async gc(options: GcOptions = {}): Promise<GcResult> {
    const maxAgeDays = options.maxAgeDays ?? this.config.gcMaxAgeDays;
    const dryRun = options.dryRun ?? false;
    const cutoffIso = new Date(
      this.nowImpl().getTime() - maxAgeDays * 24 * 60 * 60 * 1000
    ).toISOString();

    const deletedArtifactsRepos = new Set<string>();
    const markedStaleAttempts: string[] = [];
    const errors: string[] = [];

    let artifactsProvider: HandoffProvider | null = null;
    try {
      artifactsProvider = await this.getHandoffProvider("artifacts");
    } catch {
      artifactsProvider = null;
    }

    // 1. Stale DB attempts older than maxAgeDays that never reached done
    const staleAttempts = this.db.listStaleAttempts(cutoffIso);
    for (const attempt of staleAttempts) {
      markedStaleAttempts.push(attempt.id);
      if (!dryRun) {
        this.db.updateAttempt(attempt.id, { status: "stale" });
        this.db.addEvent(attempt.id, "status", `Marked stale by farcast gc (> ${maxAgeDays}d)`);
      }

      if (attempt.artifactsRepo && artifactsProvider) {
        if (dryRun) {
          deletedArtifactsRepos.add(attempt.artifactsRepo);
        } else {
          try {
            const run = this.db.getRun(attempt.runId);
            const res = await artifactsProvider.cleanup({
              attempt,
              repo: run?.repo ?? "",
            });
            if (res.artifactsDeleted) {
              deletedArtifactsRepos.add(attempt.artifactsRepo);
            }
          } catch (err) {
            errors.push(
              redactSecrets(
                `Failed to delete Artifacts repo ${attempt.artifactsRepo}: ${err instanceof Error ? err.message : String(err)}`
              )
            );
          }
        }
      }
    }

    // 2. Remote stale Artifacts repos older than maxAgeDays
    if (artifactsProvider?.listStaleRepos && artifactsProvider.deleteRepoByName) {
      try {
        const remoteStale = await artifactsProvider.listStaleRepos(maxAgeDays);
        for (const repo of remoteStale) {
          if (deletedArtifactsRepos.has(repo.name)) continue;
          if (dryRun) {
            deletedArtifactsRepos.add(repo.name);
            continue;
          }
          try {
            const deleted = await artifactsProvider.deleteRepoByName(repo.name);
            if (deleted) deletedArtifactsRepos.add(repo.name);
          } catch (err) {
            errors.push(
              redactSecrets(
                `Failed to delete remote Artifacts repo ${repo.name}: ${err instanceof Error ? err.message : String(err)}`
              )
            );
          }
        }
      } catch (err) {
        errors.push(
          redactSecrets(
            `Failed to list stale Artifacts repos: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    }

    // 3. Orphan worktrees on disk not referenced by DB
    let removedWorktrees: string[] = [];
    if (dryRun) {
      const known = new Set(this.db.listAllWorktreePaths().map((p) => path.resolve(p)));
      if (fs.existsSync(this.config.worktreesDir)) {
        for (const repoEntry of fs.readdirSync(this.config.worktreesDir, { withFileTypes: true })) {
          if (!repoEntry.isDirectory()) continue;
          const repoDir = path.join(this.config.worktreesDir, repoEntry.name);
          for (const wtEntry of fs.readdirSync(repoDir, { withFileTypes: true })) {
            if (!wtEntry.isDirectory()) continue;
            const wtPath = path.resolve(path.join(repoDir, wtEntry.name));
            if (!known.has(wtPath)) {
              removedWorktrees.push(wtPath);
            }
          }
        }
      }
    } else {
      removedWorktrees = await this.git.pruneOrphanWorktrees(
        this.config.worktreesDir,
        this.db.listAllWorktreePaths()
      );
    }

    return {
      dryRun,
      maxAgeDays,
      deletedArtifactsRepos: Array.from(deletedArtifactsRepos),
      removedWorktrees,
      markedStaleAttempts,
      errors,
    };
  }

  recordInvocation(input: RecordInvocationInput): void {
    try {
      this.db.recordInvocation(input);
    } catch {
      // Telemetry recording must never interrupt CLI or MCP operations.
    }
  }

  async getMonitorSnapshot(runId?: string): Promise<MonitorSnapshot> {
    const nowMs = this.nowImpl().getTime();
    const recentRuns = this.db.listRuns({ limit: 50 });
    const trimmedRunId = runId?.trim();
    const explicitRun = trimmedRunId ? this.db.getRunWithAttempts(trimmedRunId) : null;
    const activeRun = explicitRun ?? recentRuns[0] ?? null;

    const summaryRunsSource =
      explicitRun && !recentRuns.some((r) => r.id === explicitRun.id)
        ? [explicitRun, ...recentRuns]
        : recentRuns;

    const runs: MonitorRunSummary[] = summaryRunsSource.map((run) => {
      const counts = emptyMonitorCounts();
      for (const attempt of run.attempts) {
        counts[toMonitorStatus(attempt)] += 1;
      }
      return {
        id: run.id,
        task: run.task,
        repo: run.repo,
        baseBranch: run.baseBranch,
        handoffMode: run.handoffMode,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        counts,
        agentCount: run.attempts.length,
      };
    });

    const agents: MonitorAgentItem[] = activeRun
      ? activeRun.attempts.map((attempt) => {
          const status = toMonitorStatus(attempt);
          const recentAttemptEvents = this.db.listEvents(attempt.id, 20);
          let latestStep: string | null = null;
          for (let i = recentAttemptEvents.length - 1; i >= 0; i--) {
            const msg = recentAttemptEvents[i]?.message.trim();
            if (msg) {
              latestStep = msg;
              break;
            }
          }

          const startedAt = parseTimestampMs(attempt.startedAt ?? attempt.createdAt, nowMs);
          const finishedAt = attempt.finishedAt
            ? parseTimestampMs(attempt.finishedAt, nowMs)
            : undefined;

          return {
            id: attempt.id,
            runId: activeRun.id,
            agent: agentDisplayName(attempt.agent),
            agentKey: attempt.agent,
            task: activeRun.task,
            repo: activeRun.repo,
            branch: attempt.handoffBranch,
            handoffMode: activeRun.handoffMode,
            status,
            rawStatus: attempt.status,
            awaitingAttach: isAwaitingAttach(attempt),
            step: latestStep ?? defaultStepForAttempt(attempt, status),
            startedAt,
            ...(finishedAt !== undefined ? { finishedAt } : {}),
            sessionId: attempt.sessionId,
            link: attempt.link,
            artifactsRepo: attempt.artifactsRepo,
            resultSha: attempt.resultSha,
            worktreePath: attempt.worktreePath,
            prUrl: attempt.prUrl,
            error: attempt.error,
          };
        })
      : [];

    const recentEvents = this.db.listRecentEvents(100);
    const invocations = this.db.listInvocations(60);

    const agentEvents: MonitorEventItem[] = recentEvents.map((ev) => ({
      id: ev.attemptId,
      runId: ev.runId,
      at: parseTimestampMs(ev.time, nowMs),
      source: "agent",
      actor: agentDisplayName(ev.agent),
      kind: ev.kind,
      text: ev.message,
    }));

    const invocationEvents: MonitorEventItem[] = invocations.map((inv) => {
      const baseText = inv.argsSummary.trim() || inv.action;
      const text = inv.message?.trim() ? `${baseText} — ${inv.message.trim()}` : baseText;
      return {
        id: inv.source,
        runId: inv.runId,
        at: parseTimestampMs(inv.time, nowMs),
        source: inv.source,
        actor: inv.source === "mcp" ? "MCP" : "CLI",
        kind: inv.action,
        text,
        status: inv.status,
        durationMs: inv.durationMs,
      };
    });

    const events = [...agentEvents, ...invocationEvents].sort((a, b) => b.at - a.at);

    return {
      thread: activeRun ? activeRun.task : "No active runs",
      activeRunId: activeRun ? activeRun.id : null,
      runs,
      agents,
      events,
      invocations,
      updatedAt: nowMs,
      dbPath: this.config.dbPath,
    };
  }

  close(): void {
    this.db.close();
  }
}

export function createFarcastService(deps?: FarcastServiceDependencies): FarcastService {
  return new FarcastService(deps);
}
