import { campaign, listCampaigns, reserve, submitting, type Reservation } from "./campaign.ts";
import type { CampaignInput } from "./campaign-types.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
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
  type RunHandoffBaseline,
  artifactsBaselineRepoName,
} from "./artifacts.ts";
import { CfCliArtifactsClient } from "./artifacts-cf-cli.ts";
import {
  executeCompute,
  validateExecOptions,
  type ComputeProvider,
  type ComputeProviderName,
  type ExecAttemptResult,
  type ExecOptions,
  type ExecResult,
  type ExecRunResult,
} from "./compute.ts";
import { ensureFarcastDirs, loadConfig, type FarcastConfig } from "./config.ts";
import { canDeleteHistory, isSettledRun, FarcastDb, SCHEMA_VERSION } from "./db.ts";
import { BunCommandRunner, type CommandRunner } from "./exec.ts";
import {
  assertSafeGitRef,
  assertSafeGitRemote,
  assertSafeRepoPath,
  GitWorktreeManager,
  remoteMatchesRepo,
  repoFromOriginUrl,
  sameSha,
  toRepoSlug,
} from "./git.ts";
import { GatewayOperator, type GatewayDependencies } from "./gateway.ts";
import { SECRET_KEYS, SystemKeyringStore, type SecretStore } from "./keyring.ts";
import { buildAgentPrompt } from "./prompt.ts";
import { redactSecrets } from "./redact.ts";
import { defaultSleep, poll } from "./retry.ts";
import type { FarcastServiceApi } from "./service-api.ts";
import {
  FarcastError,
  type AgentAdapter,
  type AgentName,
  type AgentSelection,
  type AttachOptions,
  type AttemptRecord,
  type AttemptStatus,
  type CleanOptions,
  type CleanResult,
  type CompareEntry,
  type CompareOptions,
  type CompareResult,
  type DoctorCheckItem,
  type DoctorResult,
  type ExecVerdict,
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
  type ArtifactsBrowseAccess,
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

/** Every agent Farcast can launch, in canonical order. */
export const KNOWN_AGENTS: readonly AgentName[] = ["claude", "codex", "agy", "kiro"];
/** What `--agent all` expands to; agy and kiro are opt-in. */
export const ALL_AGENTS: readonly AgentName[] = ["claude", "codex"];

/** Expands "all" and deduplicates a subset, keeping the canonical claude, codex, agy, kiro order. */
export function resolveAgentSelection(selection: AgentSelection): AgentName[] {
  const requested: readonly string[] =
    selection === "all" ? ALL_AGENTS : typeof selection === "string" ? [selection] : selection;
  const unknown = requested.filter((a) => !(KNOWN_AGENTS as readonly string[]).includes(a));
  if (unknown.length > 0 || requested.length === 0) {
    throw new FarcastError(
      "USAGE_ERROR",
      unknown.length > 0
        ? `Unknown agent(s): ${unknown.join(", ")}. Expected claude, codex, agy, kiro, or all`
        : "Choose at least one agent"
    );
  }
  return KNOWN_AGENTS.filter((a) => requested.includes(a));
}
const TERMINAL_STATUSES = new Set<AttemptStatus>(["done", "failed", "stopped", "stale"]);
const WAIT_BASE_INTERVAL_MS = 15_000;
const WAIT_MAX_INTERVAL_MS = 120_000;
const WAIT_AGENT_CHECK_INTERVAL_MS = 600_000;
export const COMPARE_FILE_PATCH_MAX_BYTES = 64 * 1024;

export interface FarcastServiceDependencies {
  compute?: ComputeProvider;
  computeProviders?: Partial<Record<ComputeProviderName, ComputeProvider>>;
  gatewayImageBuilders?: GatewayDependencies["imageBuilders"];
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

function agentDisplayName(agent: AgentName): "Claude" | "Codex" | "Antigravity" | "Kiro" {
  switch (agent) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "agy":
      return "Antigravity";
    case "kiro":
      return "Kiro";
  }
}

function toMonitorStatus(attempt: AttemptRecord): MonitorAgentStatus {
  if (attempt.status === "done") {
    if (attempt.sync?.phase === "ready") return "ready";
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
      return "Ready to pull";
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
  return `The checkout of ${attempt.agent} does not contain its latest result ${attempt.resultSha?.slice(0, 12)}; run \`farcast pull\` to replace it (add \`--force\` to discard local edits there)`;
}

function watcherAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class FarcastService implements FarcastServiceApi {
  readonly config: FarcastConfig;
  readonly db: FarcastDb;
  readonly gateway: GatewayOperator;
  private readonly computeProviders: NonNullable<FarcastServiceDependencies["computeProviders"]>;
  private readonly runner: CommandRunner;
  private readonly secretStore: SecretStore;
  private readonly adapters: Record<AgentName, AgentAdapter>;
  private readonly customHandoffProviders: Partial<Record<HandoffMode, HandoffProvider>>;
  private readonly git: GitWorktreeManager;
  private readonly fetchImpl?: FetchLike;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly nowImpl: () => Date;
  private readonly idGenerator: () => string;
  // The in-flight init is cached so concurrent status polls share one client lookup.
  private cachedArtifactsProvider: Promise<ArtifactsHandoffProvider> | null = null;
  private cachedGitHubProvider: GitHubHandoffProvider | null = null;

  constructor(deps: FarcastServiceDependencies = {}) {
    this.config = loadConfig(deps.config);
    ensureFarcastDirs(this.config);
    this.computeProviders = { modal: deps.compute, ...deps.computeProviders };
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
      kiro: deps.adapters?.kiro ?? defaultAdapters.kiro,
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
    this.gateway = new GatewayOperator({
      config: this.config,
      runner: this.runner,
      secretStore: this.secretStore,
      fetch: this.fetchImpl,
      sleep: this.sleepImpl,
      now: this.nowImpl,
      imageBuilders: deps.gatewayImageBuilders,
    });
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
      const pending = this.getArtifactsClient(true).then(
        (client) => new ArtifactsHandoffProvider({ client: client!, config: this.config, runner: this.runner })
      );
      this.cachedArtifactsProvider = pending;
      pending.catch(() => {
        if (this.cachedArtifactsProvider === pending) this.cachedArtifactsProvider = null;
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
        `Run "${run.id}" has multiple attempts (${filtered.map((a) => a.agent).join(", ")}); specify --agent <claude|codex|agy|kiro>`
      );
    }

    return filtered;
  }

  /** The `origin` URL of the git checkout at `dir`, or undefined if it is not one. */
  private async originUrlOf(dir: string | undefined): Promise<string | undefined> {
    if (!dir) return undefined;
    try {
      const res = await this.runner.run(["git", "-C", dir, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
      return res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  /** Returns `dir` only when it is a git checkout whose origin is `repo`; otherwise undefined. */
  private async checkoutOfRepo(dir: string | undefined, repo: string): Promise<string | undefined> {
    const origin = await this.originUrlOf(dir);
    return origin && remoteMatchesRepo(origin, repo) ? dir : undefined;
  }

  private campaignContext() {
    return {
      service: this, db: this.db.db, runner: this.runner, compute: this.computeProviders.modal, config: this.config,
      sleep: this.sleepImpl, now: () => this.nowImpl().toISOString(),
    };
  }

  campaign(input: CampaignInput) {
    return campaign({
      ...this.campaignContext(),
      launch: (options, reservation) => this.launchRun(options, reservation),
      repair: (options, reserve) => this.sendFollowup(options, reserve),
    }, input);
  }

  start(options: StartOptions): Promise<RunWithAttempts> {
    return this.launchRun(options);
  }

  private async launchRun(options: StartOptions, reservation?: Reservation): Promise<RunWithAttempts> {
    const task = options.task?.trim();
    if (!task) {
      throw new FarcastError("USAGE_ERROR", "Task description is required");
    }
    let repoInput = options.repo?.trim();
    if (!repoInput) {
      const origin = await this.originUrlOf(options.repoLocalPath);
      if (!origin) {
        throw new FarcastError(
          "USAGE_ERROR",
          "Repository (--repo) is required: pass --repo <owner/repo>, or run from a git clone with an origin remote"
        );
      }
      repoInput = repoFromOriginUrl(origin);
    }
    const repo = assertSafeGitRemote(repoInput);
    const baseBranch = assertSafeGitRef(options.base?.trim() || "main", "base branch");
    const handoffMode: HandoffMode = options.handoff ?? "github";
    const agents = resolveAgentSelection(options.agent);

    // Ensure handoff provider is available before creating rows if possible.
    const handoffProvider = await this.getHandoffProvider(handoffMode);
    const repoLocalPath = await this.checkoutOfRepo(options.repoLocalPath, repo);

    const now = this.nowImpl().toISOString();
    const runId = this.idGenerator();
    const groupId = reservation?.id ?? runId;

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

      if (reservation) reserve(this.campaignContext(), reservation, runId);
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

    let baseline: RunHandoffBaseline | undefined;
    let baselineError: unknown;
    if (handoffProvider.prepareRun) {
      try {
        baseline = await handoffProvider.prepareRun({
          runId: run.id,
          repo: run.repo,
          baseBranch: run.baseBranch,
          task: run.task,
        });
      } catch (err) {
        baselineError = err;
      }
    }

    const results = await Promise.all(
      createdAttempts.map(async (attempt) => {
        const adapter = this.adapters[attempt.agent];
        let writeToken: string | undefined;
        let submitted = false;
        try {
          if (baselineError) throw baselineError;
          const useNetworkSecret = attempt.agent === "agy" && handoffMode === "artifacts";
          const handoff = await handoffProvider.prepare({
            runId: run.id,
            attemptId: attempt.id,
            agent: attempt.agent,
            repo: run.repo,
            baseBranch: run.baseBranch,
            task: run.task,
            baseline,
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

          const claudeRoutine = attempt.agent === "claude" ? await this.getClaudeRoutine() : undefined;
          if (reservation) submitting(this.campaignContext(), reservation, preparedAttempt.baseSha);
          submitted = true;
          const launched = await adapter.launch({
            run,
            attempt: preparedAttempt,
            prompt,
            handoff,
            repoLocalPath,
            codexEnv: options.env ?? this.config.defaultCodexEnv,
            agyProject: options.project ?? this.config.defaultAgyProject,
            agyModel: options.agyModel ?? this.config.defaultAgyModel,
            claudeRoutine,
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
            status: reservation && submitted ? "stale" : "failed",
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
      ...this.dashboardLinks(),
      attempts: results.map((attempt) =>
        attempt.status === "queued" || attempt.status === "running"
          ? { ...attempt, waitCommand: `farcast wait ${run.id} --agent ${attempt.agent} --timeout 3600 --json` }
          : attempt
      ),
    };
  }

  async list(options: ListOptions = {}): Promise<RunWithAttempts[]> {
    return this.db.listRuns(options);
  }

  dashboardLinks(): { monitorUrl: string; monitorSignInUrl?: string } {
    const monitorUrl = "http://127.0.0.1:4319/";
    try {
      const token = "fc_ui_" + crypto.randomBytes(24).toString("base64url");
      this.db.issueDashboardTicket(crypto.createHash("sha256").update(token).digest("hex"), this.nowImpl().getTime());
      return { monitorUrl, monitorSignInUrl: monitorUrl + "?token=" + token };
    } catch {
      // A completed cloud launch must still return its run ID if issuing a ticket fails.
      return { monitorUrl };
    }
  }

  consumeDashboardTicket(token: string): boolean {
    return /^fc_ui_[a-zA-Z0-9_-]{32}$/.test(token) &&
      this.db.consumeDashboardTicket(crypto.createHash("sha256").update(token).digest("hex"), this.nowImpl().getTime());
  }

  claimWatcher(runId: string, timeoutSeconds: number): () => void {
    const now = this.nowImpl().getTime();
    return this.db.claimWatcher(runId, process.pid, now, now + timeoutSeconds * 1000 + 60_000, watcherAlive);
  }

  async sync(runId?: string): Promise<StatusResult> {
    return this.status({ runId, includeStale: true });
  }

  async notifications({ runId, subscriber, ack }: { runId: string; subscriber: string; ack?: number }) {
    return this.db.notifications(this.requireRunWithAttempts(runId).id, subscriber, ack);
  }

  async getRunDetails(runId: string): Promise<RunWithDetails> {
    const details = this.db.getRunWithDetails(runId);
    if (!details) {
      throw new FarcastError("NOT_FOUND", `Run "${runId}" not found`);
    }
    return details;
  }

  async status(options: StatusOptions = {}, snapshotOnly = false): Promise<StatusResult> {
    if (options.subscriber !== undefined) this.db.validateSubscriber(options.subscriber);
    const staleTimeoutSeconds =
      options.staleTimeoutSeconds ?? this.config.defaultStaleTimeoutSeconds;
    const targetRuns: RunWithAttempts[] = options.runId
      ? [this.requireRunWithAttempts(options.runId)]
      : this.db.listRuns();

    const reportRuns: StatusResult["runs"] = [];

    for (const run of targetRuns) {
      // bun:sqlite writes are synchronous, so a run's attempts can be polled concurrently.
      const targets = options.agent ? this.selectAttempts(run, options.agent) : run.attempts;
      const polled = await Promise.all(targets.map(async (attempt) => {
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
        // The all-runs view stops asking about attempts that went stale a full stale window ago;
        // `status <run>` still checks them.
        const staleUpdatedMs = Date.parse(attempt.updatedAt);
        const longStale =
          !options.runId && !options.includeStale &&
          attempt.status === "stale" &&
          Number.isFinite(staleUpdatedMs) &&
          (this.nowImpl().getTime() - staleUpdatedMs) / 1000 > staleTimeoutSeconds;
        if (longStale) {
          message = `Stale; not re-checked in the all-runs view (run \`farcast status ${run.id}\` to check it)`;
        }
        const uncertainRepair = attempt.status === "done" && options.resultOnly &&
          this.db.db.query("SELECT 1 FROM campaign_tasks WHERE runId=? AND phase='uncertain' AND repairs>0").get(run.id);
        const shouldPoll =
          !snapshotOnly && !longStale && !attempt.handoffCleanedAt &&
          (attempt.status === "queued" ||
            attempt.status === "running" ||
            attempt.status === "stale" || uncertainRepair);

        if (shouldPoll) {
          let handoffSha: string | null = null;
          let syncError: string | null = null;
          let providerChecked = false;
          try {
            const handoff = await this.getHandoffProvider(run.handoffMode);
            handoffSha = await handoff.checkResultHead({ attempt, repo: run.repo, strict: true });
          } catch (err) {
            syncError = message = redactSecrets(err instanceof Error ? err.message : String(err));
          }

          const handoffFailed = syncError !== null;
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
          } else if (!syncError && !options.resultOnly && !awaitingAttach) {
            providerChecked = true;
            try {
              adapterResult = await adapter.status(attempt);
              adapterState = adapterResult.state;
              // A push can land while Kiro is listing sessions. Check again before ending the wait.
              if (attempt.agent === "kiro" && adapterState === "stopped" && !adapterResult.checkError) {
                const handoff = await this.getHandoffProvider(run.handoffMode);
                handoffSha = await handoff.checkResultHead({ attempt, repo: run.repo, strict: true });
                if (isNewResult(handoffSha)) adapterState = "done";
              }
              if (adapterResult.checkError) {
                syncError = message = redactSecrets(adapterResult.checkError);
                adapterState = "unknown";
              } else if (adapterResult.message && !isNewResult(handoffSha)) {
                message = redactSecrets(adapterResult.message);
              }
            } catch (err) {
              adapterState = "unknown";
              if (!message) {
                syncError = message = redactSecrets(err instanceof Error ? err.message : String(err));
              }
            }
          }

          const resolvedSha = isNewResult(handoffSha) ? handoffSha : null;

          const now = this.nowImpl();
          let nextStatus: AttemptStatus = attempt.status;
          let errorText = attempt.error;
          let finishedAt = attempt.finishedAt;

          if (resolvedSha) {
            nextStatus = "done";
            errorText = null;
            finishedAt = finishedAt ?? now.toISOString();
          } else if (!syncError && adapterResult.state === "failed") {
            nextStatus = "failed";
            errorText = adapterResult.message ? redactSecrets(adapterResult.message) : errorText ?? "Agent failed";
            finishedAt = finishedAt ?? now.toISOString();
          } else if (!syncError && adapterResult.state === "stopped") {
            nextStatus = "stopped";
            finishedAt = finishedAt ?? now.toISOString();
          } else if (!awaitingAttach && !uncertainRepair) {
            const refTime = Date.parse(attempt.startedAt ?? attempt.createdAt);
            const elapsedSeconds = Number.isFinite(refTime)
              ? (now.getTime() - refTime) / 1000
              : 0;
            if (elapsedSeconds > staleTimeoutSeconds) {
              nextStatus = "stale";
            } else if (!syncError && adapterResult.state === "running") {
              nextStatus = "running";
            }
          }

          const foundSessionId = attempt.sessionId ? null : adapterResult.sessionId?.trim() || null;
          const nextLink =
            adapterResult.link ??
            attempt.link ??
            (foundSessionId ? adapter.link({ ...attempt, sessionId: foundSessionId }) : null);
          const prior = attempt.sync;
          const providerState = providerChecked ? adapterState : prior?.providerState ?? "unknown";
          const needsInput = awaitingAttach || (providerChecked ? adapterResult.needsInput : prior?.phase === "needs_input");
          const phase = syncError ? "sync_error" : resolvedSha ? "ready" : needsInput ? "needs_input"
            : providerState === "done" ? "awaiting_handoff" : nextStatus;
          if (phase === "awaiting_handoff") message = "Provider finished; waiting for a new handoff commit.";
          const failures = syncError ? (prior?.consecutiveFailures ?? 0) + 1 : 0;
          const elapsed = now.getTime() - Date.parse(attempt.startedAt ?? attempt.createdAt);
          const delay = handoffFailed ? Math.min(600, 15 * 2 ** (failures - 1)) : phase === "awaiting_handoff" ? 10
            : options.waitDelayMs !== undefined ? options.waitDelayMs / 1000 : elapsed < 120_000 ? 15 : elapsed < 600_000 ? 45 : 120;
          const progress = foundSessionId || nextLink !== attempt.link || resolvedSha || nextStatus !== previousStatus ||
            (providerChecked && providerState !== prior?.providerState && providerState !== "unknown");
          const checkedAt = now.toISOString();
          updatedAttempt = this.db.transaction(() => {
            const latest = this.db.getAttempt(attempt.id)!;
            if (latest.status !== previousStatus || latest.startedAt !== attempt.startedAt ||
                latest.handoffCleanedAt !== attempt.handoffCleanedAt || latest.sessionId !== attempt.sessionId ||
                latest.sync?.lastCheckedAt !== prior?.lastCheckedAt) return latest;
            if (foundSessionId) {
              this.db.addEvent(attempt.id, "status", `Found ${attempt.agent} session ${foundSessionId} after launch`);
            }
            const saved = this.db.updateAttempt(attempt.id, {
              sync: {
                phase, providerState, error: syncError, consecutiveFailures: failures, lastCheckedAt: checkedAt,
                lastProviderCheckAt: providerChecked ? checkedAt : prior?.lastProviderCheckAt ?? null,
                lastProgressAt: progress ? checkedAt : prior?.lastProgressAt ?? attempt.startedAt ?? attempt.createdAt,
                nextCheckAt: ["done", "failed", "stopped"].includes(nextStatus) ? null : new Date(now.getTime() + delay * 1000).toISOString(),
              },
              updatedAt: progress || phase !== prior?.phase ? checkedAt : latest.updatedAt,
              ...(foundSessionId ? { sessionId: foundSessionId } : {}),
              status: nextStatus,
              resultSha: resolvedSha ?? attempt.resultSha,
              // A new result means the handoff branch is live again, so clean/gc must see it.
              ...(resolvedSha && resolvedSha !== attempt.resultSha && attempt.handoffCleanedAt
                ? { handoffCleanedAt: null }
                : {}),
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
            return saved;
          });
        }

        const changedSinceLastReport =
          options.changed
            ? options.subscriber !== undefined ? this.db.reportChanged(updatedAttempt, options.subscriber) : previousReported !== updatedAttempt.status
            : previousStatus !== updatedAttempt.status;

        if (options.changed && options.subscriber === undefined) {
          this.db.markReportedStatus(updatedAttempt.id, updatedAttempt.status);
          updatedAttempt = { ...updatedAttempt, lastReportedStatus: updatedAttempt.status };
        }

        if (options.changed && !changedSinceLastReport) return null;
        const report: StatusAttemptReport = {
          attempt: updatedAttempt,
          previousStatus,
          changed: changedSinceLastReport,
          adapterState,
          resultSha: updatedAttempt.resultSha,
          ...(message ? { message } : {}),
        };
        return report;
      }));
      const attemptReports = polled.filter((r): r is StatusAttemptReport => r !== null);

      if (!options.changed || attemptReports.length > 0) {
        const { attempts: _, ...metadata } = this.db.getRunWithAttempts(run.id)!;
        reportRuns.push({
          run: metadata,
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
    return this.sendFollowup(options);
  }

  private async sendFollowup(options: FollowupOptions, reserve?: (head: string | null) => void) {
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

    const handoff = await this.getHandoffProvider(run.handoffMode);
    for (const attempt of targets) {
      const adapter = this.adapters[attempt.agent];
      // The follow-up's result must be newer than whatever the branch holds now, seen by status or not.
      const currentHead = attempt.handoffCleanedAt ? null
        : await handoff.checkResultHead({ attempt, repo: run.repo, strict: true });
      reserve?.(currentHead);
      const res = await adapter.followup(attempt, message);
      const foundSessionId = attempt.sessionId ? null : res.sessionId?.trim() || null;
      const nextLink =
        res.link ?? attempt.link ?? (foundSessionId ? adapter.link({ ...attempt, sessionId: foundSessionId }) : null);
      this.db.updateAttempt(attempt.id, {
        ...(foundSessionId ? { sessionId: foundSessionId } : {}),
        ...(currentHead && !sameSha(currentHead, attempt.baseSha) ? { resultSha: currentHead } : {}),
        // The agent pushes to the handoff branch again, so clean/gc must see it.
        ...(attempt.handoffCleanedAt ? { handoffCleanedAt: null } : {}),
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
    if (attempt.sessionId) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Attempt "${attempt.id}" already has session ${attempt.sessionId}`
      );
    }
    // A late attach (after the result arrived or the attempt went stale) only records the session,
    // so follow-ups work; a done attempt keeps its status and result.
    const lateAttach = attempt.status === "done" || attempt.status === "stale";
    if (!isAwaitingAttach(attempt) && !lateAttach) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Attempt "${attempt.id}" is ${attempt.status}; only queued, stale, or done attempts without a session can be attached`
      );
    }

    const target = await adapter.attach(attempt, session);
    const attached = this.db.updateAttempt(
      attempt.id,
      attempt.status === "done"
        ? { sessionId: target.sessionId, link: target.link }
        : {
            status: "running",
            sessionId: target.sessionId,
            link: target.link,
            startedAt: this.nowImpl().toISOString(),
            error: null,
            ...(attempt.handoffCleanedAt ? { handoffCleanedAt: null } : {}),
          }
    );
    this.db.addEvent(
      attempt.id,
      "attached",
      `Attached Claude cloud session ${target.sessionId}${target.link ? ` (${target.link})` : ""}${lateAttach ? ` to ${attempt.status} attempt` : ""}`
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
          force: options.force,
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
        ...(attempt.handoffCleanedAt ? { handoffCleanedAt: null } : {}),
        // A verdict for another commit, or for uncommitted edits the pull reset, no longer describes this checkout.
        ...(attempt.execVerdict &&
        (attempt.execVerdict.dirty || !sameSha(attempt.execVerdict.headSha, res.resultSha))
          ? { execVerdict: null }
          : {}),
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
    let round = 0;
    let nextCheck = deadlineMs;
    const intervalMs = () => Math.max(50, Math.round(Math.min(nextCheck, deadlineMs) - this.nowImpl().getTime()));
    // Most polls only look for the pushed result; agent CLIs are asked at most every 10 minutes (to catch failures).
    let lastAgentCheckMs = Number.NEGATIVE_INFINITY;

    const result = await poll(async () => {
      const nowMs = this.nowImpl().getTime();
      const watching = this.db.watcherPid(run.id, nowMs, watcherAlive) !== undefined;
      const agentCheck = !watching && nowMs - lastAgentCheckMs >= WAIT_AGENT_CHECK_INTERVAL_MS;
      if (agentCheck) lastAgentCheckMs = nowMs;
      const waitDelayMs = watching ? 1000 : fixedIntervalMs ?? Math.min(WAIT_MAX_INTERVAL_MS, WAIT_BASE_INTERVAL_MS * 1.5 ** round++);
      const current = await this.status({ runId: run.id, agent: options.agent, resultOnly: !agentCheck, waitDelayMs }, watching);
      const runReport = current.runs[0];
      const relevant = runReport?.attempts ?? [];
      const upcoming = relevant.flatMap(({ attempt }) => attempt.sync?.nextCheckAt ? [Date.parse(attempt.sync.nextCheckAt)] : []);
      nextCheck = watching || fixedIntervalMs || !upcoming.length ? this.nowImpl().getTime() + waitDelayMs : Math.min(...upcoming);

      const allTerminal =
        relevant.length > 0 && relevant.every((r) => r.attempt.handoffCleanedAt || (r.attempt.status !== "stale" && TERMINAL_STATUSES.has(r.attempt.status)));

      if (allTerminal || relevant.some(r => r.attempt.agent === "agy" && r.attempt.sync?.phase === "needs_input")) {
        return {
          runs: runReport
            ? [{ run: runReport.run, attempts: relevant }]
            : [],
        };
      }

      if (this.nowImpl().getTime() >= deadlineMs) {
        throw new FarcastError(
          "TIMEOUT",
          `Timed out after ${timeoutSeconds}s waiting for run "${run.id}" to complete. ` +
          relevant.map(({ attempt }) => `${attempt.agent}: ${attempt.sync?.error ?? attempt.sync?.phase ?? attempt.status}`).join("; ")
        );
      }
      return undefined;
    }, { attempts: Infinity, delayMs: intervalMs, sleep: this.sleepImpl });
    return result ?? { runs: [] };
  }

  async compare(runId: string, options: CompareOptions = {}): Promise<CompareResult> {
    const file = options.file !== undefined ? assertSafeRepoPath(options.file) : undefined;
    let run = this.requireRunWithAttempts(runId);

    // Refresh any non-terminal attempts first.
    if (run.attempts.some((a) => !TERMINAL_STATUSES.has(a.status))) {
      await this.status({ runId: run.id });
      run = this.requireRunWithAttempts(run.id);
    }

    const entries: CompareEntry[] = [];
    const diffed: CompareEntry[] = [];

    for (const attempt of run.attempts) {
      const execVerdict = attempt.execVerdict ?? null;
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
          const diffParams = {
            worktreePath,
            baseRef: attempt.baseSha ?? run.baseBranch,
            resultSha: resultSha ?? undefined,
          };
          const diff = await this.git.computeDiffStats(diffParams);
          // computeFileDiff redacts the patch (CLI and MCP both return this text).
          const filePatch = file
            ? await this.git.computeFileDiff({
                ...diffParams,
                file,
                maxBytes: COMPARE_FILE_PATCH_MAX_BYTES,
              })
            : undefined;
          const entry: CompareEntry = {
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
            commitCount: diff.commitCount,
            uniqueFiles: [],
            execVerdict,
            ...(filePatch ? { filePatch } : {}),
            link: attempt.link,
            error,
          };
          entries.push(entry);
          diffed.push(entry);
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
        commitCount: 0,
        uniqueFiles: [],
        execVerdict,
        ...(file ? { filePatch: null } : {}),
        link: attempt.link,
        error,
      });
    }

    let sharedFiles: string[] = [];
    if (diffed.length >= 2) {
      const counts = new Map<string, number>();
      for (const entry of diffed) {
        for (const f of new Set(entry.files.map((x) => x.path))) counts.set(f, (counts.get(f) ?? 0) + 1);
      }
      sharedFiles = [...counts].filter(([, n]) => n === diffed.length).map(([f]) => f).sort();
      for (const entry of diffed) {
        entry.uniqueFiles = entry.files.map((x) => x.path).filter((f) => counts.get(f) === 1);
      }
    }

    return { run, entries, sharedFiles, ...(file ? { file } : {}) };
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
    // Only HEAD is pushed, so uncommitted edits would silently be left out of the PR.
    if (await this.git.hasUncommittedChanges(worktreePath)) {
      throw new FarcastError(
        "USAGE_ERROR",
        `The checkout at "${worktreePath}" has uncommitted changes; commit or discard them before shipping`
      );
    }

    // A separate prefix so the PR head never collides with or nests under the `farcast/<attempt>` handoff branch.
    const branchName = assertSafeGitRef(
      options.branch?.trim() || `farcast-pr/${run.id}-${attempt.agent}`,
      "branch name"
    );
    // Pushing over another attempt's handoff branch would replace that attempt's result.
    const shippingAttemptId = attempt.id;
    const repo = run.repo;
    const owner = this.db
      .listGitHubHandoffBranchOwners(branchName)
      .find((o) => o.attemptId !== shippingAttemptId && remoteMatchesRepo(o.repo, repo));
    if (owner) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Branch "${branchName}" is the handoff branch of attempt "${owner.attemptId}"; choose another --branch`
      );
    }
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
    const shippedSha = await this.git.headSha(worktreePath);
    if (options.expectedSha && (options.expectedSha !== shippedSha || shippedSha !== attempt.resultSha || attempt.status !== "done")) {
      throw new FarcastError("USAGE_ERROR", "Reviewed commit changed before shipping");
    }
    const shipped = await this.git.shipDraftPr({
      expectedSha: options.expectedSha,
      worktreePath,
      repo: run.repo,
      baseBranch: run.baseBranch,
      branchName,
      title,
      body,
      draft,
    });

    // A PR that may use the handoff branch keeps it protected even after shipping another PR elsewhere.
    const handoffMayBePrHead =
      Boolean(attempt.prUrl) && (!attempt.prBranch || attempt.prBranch === attempt.handoffBranch);
    this.db.updateAttempt(attempt.id, {
      prUrl: shipped.prUrl,
      shippedSha,
      ...(handoffMayBePrHead ? {} : { prBranch: shipped.branch }),
    });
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
    const force = options.force ?? false;

    // Check every checkout before deleting anything, so a refusal leaves the run untouched.
    const localWork = new Map<string, string>();
    if (!force) {
      for (const attempt of targets) {
        if (!attempt.worktreePath) continue;
        const reason = await this.git.describeLocalWork(
          attempt.worktreePath,
          await this.git.pulledResultSha(run.repo, attempt.id),
          attempt.shippedSha
        );
        if (reason) localWork.set(attempt.id, `checkout "${attempt.worktreePath}": ${reason}`);
      }
    }
    const keptBranch = (attempt: AttemptRecord): string | undefined =>
      !force && this.prUsesHandoffBranch(run, attempt)
        ? `Kept handoff branch ${attempt.handoffBranch}: PR ${attempt.prUrl} uses it (pass --force to delete it, which closes the PR)`
        : undefined;
    const handoff = await this.getHandoffProvider(run.handoffMode);
    const expectedHeads = new Map<string, string>();
    const unpulled = new Map<string, string>();
    if (!options.discard) {
      for (const attempt of targets) {
        if (attempt.handoffCleanedAt || keptBranch(attempt)) continue;
        const head = await handoff.checkResultHead({ attempt, repo: run.repo, strict: true });
        if (head) expectedHeads.set(attempt.id, head);
        const result = head ?? attempt.resultSha;
        if (!result || sameSha(result, attempt.baseSha) || sameSha(result, attempt.shippedSha)) continue;
        if (!sameSha(result, await this.git.pulledResultSha(run.repo, attempt.id))) {
          unpulled.set(attempt.id, `${attempt.agent} commit ${result.slice(0, 12)} was never pulled`);
        }
      }
    }

    const rotateRequested = Boolean(options.rotateAgySecret) && targets.some((a) => a.agent === "agy");
    const manualAction = rotateRequested
      ? {
          manualAction: `Farcast cannot rotate the agy network secret: rotate ARTIFACTS_TOKEN in your Antigravity project settings yourself${options.dryRun ? "" : " (only a reminder was recorded)"}`,
        }
      : {};

    if (options.dryRun) {
      const cleansWholeRun =
        run.handoffMode === "artifacts" &&
        run.attempts.every((a) => a.handoffCleanedAt || targets.some((t) => t.id === a.id));
      return {
        runId: run.id,
        handoffMode: run.handoffMode,
        dryRun: true,
        cleanedAttempts: targets.map((attempt, index) => {
          const wouldDelete: string[] = [];
          const handoffSkipped = keptBranch(attempt);
          if (run.handoffMode === "github") {
            if (!handoffSkipped && !attempt.handoffCleanedAt) wouldDelete.push(`GitHub branch ${attempt.handoffBranch}`);
          } else if (attempt.artifactsRepo && !attempt.handoffCleanedAt) {
            wouldDelete.push(`Artifacts repo ${attempt.artifactsRepo} and its tokens`);
          }
          if (attempt.worktreePath && fs.existsSync(attempt.worktreePath)) {
            wouldDelete.push(`worktree ${attempt.worktreePath}`);
          }
          const promptPath = path.join(this.config.farcastHome, "pending", `${attempt.id}.prompt.txt`);
          if (attempt.agent === "claude" && fs.existsSync(promptPath)) {
            wouldDelete.push(`pending Claude prompt file ${promptPath}`);
          }
          if (attempt.tmuxSession) wouldDelete.push(`tmux session ${attempt.tmuxSession}`);
          if (cleansWholeRun && index === targets.length - 1) {
            wouldDelete.push(`Artifacts baseline repo ${artifactsBaselineRepoName(run.id)} and its tokens (if present)`);
          }
          const blocked = localWork.get(attempt.id);
          const unseen = unpulled.get(attempt.id);
          const warning = [
            blocked && `clean will refuse without --force: ${blocked}`,
            unseen && `clean will refuse without --discard: ${unseen}`,
          ].filter(Boolean).join("; ");
          return {
            attemptId: attempt.id,
            agent: attempt.agent,
            artifactsDeleted: false,
            tokensRevoked: 0,
            worktreeRemoved: false,
            wouldDelete,
            ...(warning ? { warning } : {}),
            ...(handoffSkipped ? { handoffSkipped } : {}),
          };
        }),
        ...manualAction,
      };
    }

    if (localWork.size > 0) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Refusing to clean run "${run.id}" with local work: ${[...localWork.values()].join("; ")}. Pass --force to discard it.`
      );
    }

    if (unpulled.size) {
      throw new FarcastError("USAGE_ERROR", `Refusing to clean run "${run.id}": ${[...unpulled.values()].join("; ")}. Pull first or pass --discard to delete unpulled results.`);
    }

    const cleanedAttempts: CleanResult["cleanedAttempts"] = [];

    for (const attempt of targets) {
      let artifactsDeleted = false;
      let tokensRevoked = 0;
      let handoffCleaned = false;
      const warnings: string[] = [];
      const notes: string[] = [];
      const handoffSkipped = keptBranch(attempt);

      if (handoffSkipped) {
        notes.push(handoffSkipped);
      } else if (attempt.handoffCleanedAt) {
        // Already cleaned; a newer result clears this marker, so nothing here is unseen work.
      } else if (run.handoffMode === "github" && !options.discard && !expectedHeads.has(attempt.id)) {
        // Never delete a branch created after our preflight.
        handoffCleaned = true;
      } else {
        try {
          const res = await handoff.cleanup({ attempt, repo: run.repo, expectedSha: expectedHeads.get(attempt.id) });
          artifactsDeleted = res.artifactsDeleted;
          tokensRevoked = res.tokensRevoked;
          handoffCleaned = true;
        } catch (err) {
          const note = redactSecrets(
            `Handoff cleanup failed; re-run \`farcast clean\`: ${err instanceof Error ? err.message : String(err)}`
          );
          warnings.push(note);
          this.db.addEvent(attempt.id, "error", note);
        }
      }

      let worktreeRemoved = false;
      let worktreeKept = false;
      if (attempt.worktreePath) {
        try {
          worktreeRemoved = await this.git.removeWorktree(attempt.worktreePath, repoSlug, { force });
        } catch (err) {
          // Without --force git refuses a checkout that gained local work after the check above.
          worktreeKept = true;
          const note = redactSecrets(err instanceof Error ? err.message : String(err));
          warnings.push(note);
          this.db.addEvent(attempt.id, "error", note);
        }
      }

      const adapter = this.adapters[attempt.agent];
      if (adapter.cleanup) {
        try {
          notes.push((await adapter.cleanup(attempt)).message);
        } catch (err) {
          const note = redactSecrets(
            `${attempt.agent} cleanup failed: ${err instanceof Error ? err.message : String(err)}`
          );
          warnings.push(note);
          this.db.addEvent(attempt.id, "error", note);
        }
      }

      if (attempt.tmuxSession && this.runner.which("tmux")) {
        // `=` makes the target exact; a bare name also matches other sessions that start with it.
        await this.runner.run(["tmux", "kill-session", "-t", `=${attempt.tmuxSession}`]);
      }

      this.db.updateAttempt(attempt.id, {
        // Keep the token ID when cleanup failed so a later `clean` can still revoke it.
        ...(handoffCleaned ? { artifactsTokenId: null, handoffCleanedAt: this.nowImpl().toISOString() } : {}),
        ...(worktreeKept ? {} : { worktreePath: null }),
        tmuxSession: null,
      });

      if (attempt.agent === "agy" && options.rotateAgySecret) {
        notes.push("reminder: rotate agy project network secret ARTIFACTS_TOKEN manually");
      }
      this.db.addEvent(
        attempt.id,
        "cleaned",
        [
          `Cleaned attempt (artifactsDeleted=${artifactsDeleted}, tokensRevoked=${tokensRevoked}, worktreeRemoved=${worktreeRemoved})`,
          ...notes,
        ].join("; ")
      );

      const warning = warnings.join("; ");
      cleanedAttempts.push({
        attemptId: attempt.id,
        agent: attempt.agent,
        artifactsDeleted,
        tokensRevoked,
        worktreeRemoved,
        ...(warning ? { warning } : {}),
        ...(handoffSkipped ? { handoffSkipped } : {}),
      });
    }

    const lastCleaned = cleanedAttempts[cleanedAttempts.length - 1];
    if (handoff.cleanupRun && lastCleaned && this.requireRunWithAttempts(run.id).attempts.every((a) => a.handoffCleanedAt)) {
      try {
        const res = await handoff.cleanupRun(run.id);
        if (res.artifactsDeleted) {
          this.db.addEvent(lastCleaned.attemptId, "cleaned", `Deleted the run's Artifacts baseline repo ${artifactsBaselineRepoName(run.id)}`);
        }
      } catch (err) {
        const note = redactSecrets(
          `Run baseline cleanup failed; re-run \`farcast clean\`: ${err instanceof Error ? err.message : String(err)}`
        );
        lastCleaned.warning = lastCleaned.warning ? `${lastCleaned.warning}; ${note}` : note;
        this.db.addEvent(lastCleaned.attemptId, "error", note);
      }
    }

    return {
      runId: run.id,
      handoffMode: run.handoffMode,
      dryRun: false,
      cleanedAttempts,
      ...manualAction,
    };
  }

  /** True when the attempt's PR was opened from its own GitHub handoff branch (the pre-`farcast-pr/` default). */
  private prUsesHandoffBranch(run: RunWithAttempts, attempt: AttemptRecord): boolean {
    if (run.handoffMode !== "github" || !attempt.prUrl) return false;
    // Without a record of the PR head (shipped before pr_branch existed), keep the branch rather than risk closing the PR.
    return !attempt.prBranch || attempt.prBranch === attempt.handoffBranch;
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

  async exec(options: ExecOptions, log?: (line: string) => void): Promise<ExecResult | ExecRunResult> {
    const name = options.provider ?? this.config.compute?.provider ?? "modal";
    const provider = this.computeProviders[name];
    if (options.runId === undefined) {
      if (options.agent !== undefined) {
        throw new FarcastError("USAGE_ERROR", "--agent requires --run");
      }
      return executeCompute(options, this.config.compute ?? {}, this.runner, provider, log);
    }
    if (options.repo !== undefined) {
      throw new FarcastError("USAGE_ERROR", "--run and --repo are mutually exclusive");
    }
    const run = this.requireRunWithAttempts(options.runId);
    const targets = this.selectAttempts(run, options.agent);
    const base: ExecOptions = { ...options, runId: undefined, agent: undefined };
    // Bad options would fail the same way on every worktree: reject them before any sandbox runs.
    validateExecOptions(base, this.config.compute ?? {});
    if (!options.dryRun && !provider?.configured()) {
      throw new FarcastError("UNAVAILABLE", name === "modal"
        ? "Configure Modal first with modal setup"
        : "Configure Sail first with sail auth login or SAIL_API_KEY");
    }
    const results: ExecAttemptResult[] = [];
    for (const attempt of targets) {
      const worktreePath = attempt.worktreePath;
      const entry = { attemptId: attempt.id, agent: attempt.agent, worktreePath };
      if (!worktreePath || !fs.existsSync(worktreePath)) {
        results.push({ ...entry, outcome: "skipped", reason: "Not pulled; run farcast pull first" });
        continue;
      }
      const headSha = await this.git.headSha(worktreePath);
      // Uncommitted files are uploaded too, so the verdict notes when it covers more than HEAD.
      const dirty = await this.git.hasUncommittedChanges(worktreePath).catch(() => undefined);
      log?.(`==> ${attempt.agent} (${attempt.id}) at ${headSha?.slice(0, 12) ?? "unknown HEAD"}`);
      let result: ExecResult;
      try {
        result = await executeCompute(
          { ...base, repo: worktreePath },
          this.config.compute ?? {},
          this.runner,
          provider,
          log
        );
      } catch (err) {
        // Stop before paying for further sandboxes if the provider is unavailable.
        if (err instanceof FarcastError && err.code === "UNAVAILABLE") throw err;
        // Anything else (e.g. this worktree's malformed package.json or missing --workdir) is per attempt.
        results.push({
          ...entry,
          outcome: "error",
          reason: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
        continue;
      }
      if (result.dryRun) {
        results.push({ ...entry, outcome: "preview", result });
        continue;
      }
      // Preserve the locations even if a later provider outage prevents returning the batch.
      for (const file of result.fetched ?? []) log?.(redactSecrets(`Fetched: ${file}`));
      const failedStep = result.steps.find((step) => step.exitCode !== 0);
      // keepGoing: false stops at the first failure, so a short step list also means failure.
      const passed = !failedStep && result.steps.length === base.commands.length;
      const verdict: ExecVerdict = {
        passed,
        exitCode: failedStep?.exitCode ?? (passed ? 0 : 1),
        durationMs: result.steps.reduce((sum, step) => sum + step.durationMs, 0),
        headSha,
        checkedAt: this.nowImpl().toISOString(),
        ...(dirty === undefined ? {} : { dirty }),
      };
      this.db.transaction(() => {
        this.db.updateAttempt(attempt.id, { execVerdict: verdict });
        this.db.addEvent(
          attempt.id,
          "verified",
          `exec ${passed ? "passed" : "failed"} (exit ${verdict.exitCode}, ${(verdict.durationMs / 1000).toFixed(1)}s) at ${headSha?.slice(0, 12) ?? "unknown HEAD"}${dirty ? " with uncommitted changes" : ""}`
        );
      });
      results.push({
        ...entry, verdict, result,
        outcome: result.fetchError ? "error" : passed ? "passed" : "failed",
        ...(result.fetchError ? { reason: result.fetchError } : {}),
      });
    }

    if (!results.some((r) => r.outcome !== "skipped")) {
      throw new FarcastError(
        "NOT_FOUND",
        `Run "${run.id}" has no pulled worktree${options.agent ? ` for ${options.agent}` : ""}; run farcast pull ${run.id} first`
      );
    }
    return { runId: run.id, attempts: results };
  }

  async doctor(): Promise<DoctorResult> {
    const checks: DoctorCheckItem[] = [];
    const schema = this.db.schemaVersion();
    checks.push({
      name: "database-schema", required: true, ok: schema === SCHEMA_VERSION,
      detail: `Database v${schema}, running binary supports v${SCHEMA_VERSION}`,
    });
    const codexEnv = this.config.defaultCodexEnv;
    const inherited = !!codexEnv && process.env.FARCAST_CODEX_ENV?.trim() === codexEnv;
    const valid = !codexEnv || /^[^~\s]+~asenvcfg_[a-f0-9]+$/i.test(codexEnv);
    checks.push({
      name: "codex-environment", required: false, ok: valid && !inherited,
      detail: [
        inherited ? "FARCAST_CODEX_ENV is inherited. If stale, unset it and restart the parent session." : "",
        !valid ? "Expected <workspace-id>~asenvcfg_<hex>. Check the signed-in workspace or omit the environment." :
          codexEnv ? "ID format looks valid. Workspace access was not verified." : "Using the default Codex environment.",
      ].filter(Boolean).join(" "),
    });
    const skill = path.join(os.homedir(), ".agents/skills/farcast/SKILL.md");
    const current = readTailSafe(skill, 256 * 1024)?.includes("<!-- farcast-skill: 5 -->") ?? false;
    checks.push({ name: "farcast-skill", required: false, ok: current,
      detail: current ? "Background workflow v5" : `Missing or outdated: refresh ${skill} from skills/farcast/SKILL.md` });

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
        ? "cf CLI login (no API token stored; an Artifacts-only API token is recommended)"
        : "not configured (only needed for --handoff artifacts: store CLOUDFLARE_ACCOUNT_ID and an Artifacts-only CLOUDFLARE_API_TOKEN, see setup.md, or run `cf auth login`)";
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

    const name = this.config.compute?.provider ?? "modal";
    const provider = this.computeProviders[name];
    if (this.config.compute?.invalidReason) {
      checks.push({ name: "compute", required: false, ok: false, detail: this.config.compute.invalidReason });
    } else if (provider) {
      const ok = provider.configured();
      checks.push({ name, required: false, ok,
        detail: ok ? "Local credentials configured (offline check)"
          : name === "modal" ? "Optional. Run modal setup to use farcast exec"
          : "Optional. Run sail auth login or set SAIL_API_KEY to use farcast exec" });
    }

    // 6. Agent adapters
    const adapterChecks = await Promise.all([
      this.adapters.claude.doctor(),
      this.adapters.codex.doctor(),
      this.adapters.agy.doctor(),
      this.adapters.kiro.doctor(),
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

    // Read before step 1, which bumps updated_at on the attempts it marks stale.
    const branchAttempts = this.db
      .listGcHandoffBranchAttempts(cutoffIso)
      .filter((a) => /^(farcast\/|claude\/farcast-)/.test(a.handoffBranch));

    const staleAttempts = this.db.listStaleAttempts(cutoffIso);

    // Plan before changing anything, so a dry run reports what a real run does. Reading branch heads is
    // read-only. A branch is deleted only while it holds the base, the pulled result, or the shipped
    // commit; any other head is kept (it may be work that was never pulled), and a failed lookup is skipped.
    const branchPlan: Array<{ attempt: AttemptRecord; repo: string; label: string; expectedSha: string }> = [];
    const absentBranchAttempts: AttemptRecord[] = [];
    const skippedHandoffBranches: string[] = [];
    if (branchAttempts.length > 0) {
      const github = await this.getHandoffProvider("github");
      for (const attempt of branchAttempts) {
        const repo = this.db.getRun(attempt.runId)?.repo;
        if (!repo) continue;
        const label = `${toRepoSlug(repo)}:${attempt.handoffBranch}`;
        try {
          const head = await github.checkResultHead({ attempt, repo, strict: true });
          if (!head) {
            absentBranchAttempts.push(attempt);
            continue;
          }
          const known =
            sameSha(head, attempt.baseSha) ||
            sameSha(head, await this.git.pulledResultSha(repo, attempt.id)) ||
            sameSha(head, attempt.shippedSha);
          if (!known) {
            skippedHandoffBranches.push(
              `${label} (commit ${head.slice(0, 12)} was never pulled; pull it, or run farcast clean ${attempt.runId} --agent ${attempt.agent} --discard)`
            );
            continue;
          }
          branchPlan.push({ attempt, repo, label, expectedSha: head });
        } catch (err) {
          errors.push(
            redactSecrets(
              `Skipped handoff branch ${label}: could not read its head: ${err instanceof Error ? err.message : String(err)}`
            )
          );
        }
      }
    }
    // Attempts gc abandons: their pending Claude prompts can never be used.
    const abandonedAttemptIds = new Set([
      ...staleAttempts.map((a) => a.id),
      ...branchPlan.map((p) => p.attempt.id),
      ...absentBranchAttempts.map((a) => a.id),
    ]);

    // 1. Stale DB attempts older than maxAgeDays that never reached done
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

    // 2b. GitHub handoff branches of tracked attempts past the cutoff; shipped attempts keep theirs.
    const deletedHandoffBranches: string[] = [];
    if (!dryRun) {
      // Never pushed or already gone: nothing to delete, so record it and stop retrying.
      for (const attempt of absentBranchAttempts) {
        this.db.updateAttempt(attempt.id, { handoffCleanedAt: this.nowImpl().toISOString() });
        this.db.addEvent(attempt.id, "cleaned", `Handoff branch ${attempt.handoffBranch} already absent (farcast gc)`);
      }
    }
    if (branchPlan.length > 0) {
      const github = await this.getHandoffProvider("github");
      for (const { attempt, repo, label, expectedSha } of branchPlan) {
        if (dryRun) {
          deletedHandoffBranches.push(label);
          continue;
        }
        try {
          // The lease keeps a commit pushed since the head was read.
          const res = await github.cleanup({ attempt, repo, expectedSha });
          if (res.artifactsDeleted) deletedHandoffBranches.push(label);
          this.db.updateAttempt(attempt.id, { handoffCleanedAt: this.nowImpl().toISOString() });
          this.db.addEvent(
            attempt.id,
            "cleaned",
            res.artifactsDeleted
              ? `Deleted handoff branch ${attempt.handoffBranch} (farcast gc > ${maxAgeDays}d)`
              : `Handoff branch ${attempt.handoffBranch} already absent (farcast gc)`
          );
        } catch (err) {
          errors.push(
            redactSecrets(
              `Failed to delete handoff branch ${label}: ${err instanceof Error ? err.message : String(err)}`
            )
          );
        }
      }
    }

    // 2c. Pending Claude prompt files whose attempt is unknown, cleaned, or no longer awaiting a session.
    const removedPendingPrompts: string[] = [];
    const pendingDir = path.join(this.config.farcastHome, "pending");
    const pendingSuffix = ".prompt.txt";
    if (fs.existsSync(pendingDir)) {
      for (const entry of fs.readdirSync(pendingDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(pendingSuffix)) continue;
        const attemptId = entry.name.slice(0, -pendingSuffix.length);
        const attempt = this.db.getAttempt(attemptId);
        const keep =
          attempt &&
          !attempt.sessionId &&
          (attempt.status === "queued" || attempt.status === "stale") &&
          !abandonedAttemptIds.has(attempt.id) &&
          !this.db.hasEvent(attempt.id, "cleaned");
        if (keep) continue;
        const filePath = path.join(pendingDir, entry.name);
        if (!dryRun) {
          try {
            fs.rmSync(filePath, { force: true });
          } catch (err) {
            errors.push(
              redactSecrets(
                `Failed to remove pending prompt ${filePath}: ${err instanceof Error ? err.message : String(err)}`
              )
            );
            continue;
          }
        }
        removedPendingPrompts.push(filePath);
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
      deletedHandoffBranches,
      skippedHandoffBranches,
      removedPendingPrompts,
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

  async getArtifactsBrowseAccess(): Promise<ArtifactsBrowseAccess | null> {
    const client = await this.getArtifactsClient(false);
    if (!client) return null;
    const namespace = client.namespace;
    const ttlSeconds = 900;
    return {
      namespace,
      hasRepo: (repoName) => this.db.getArtifactsRepoRemote(repoName) !== null,
      mintReadToken: async (repoName) => {
        const remote = this.db.getArtifactsRepoRemote(repoName);
        if (!remote) {
          throw new FarcastError("NOT_FOUND", `No Farcast attempt owns Artifacts repo "${repoName}"`);
        }
        let remoteUrl: URL;
        try {
          remoteUrl = new URL(remote);
        } catch {
          throw new FarcastError("ARTIFACTS_ERROR", `Artifacts repo "${repoName}" has an unreadable remote`);
        }
        // A read token is a bearer credential: only ever send it over HTTPS to the repo's own git host.
        if (remoteUrl.protocol !== "https:") {
          throw new FarcastError("ARTIFACTS_ERROR", `Artifacts repo "${repoName}" has a non-HTTPS remote`);
        }
        const created = await client.createToken({ repo: repoName, scope: "read", ttl: ttlSeconds });
        const expiresAt = Date.parse(created.expires_at);
        return {
          token: created.plaintext,
          tokenId: created.id,
          expiresAt: Number.isNaN(expiresAt) ? this.nowImpl().getTime() + ttlSeconds * 1000 : expiresAt,
          contentBaseUrl: `${remoteUrl.origin}/content/${encodeURIComponent(namespace)}/${encodeURIComponent(repoName)}`,
        };
      },
      revokeReadToken: async (tokenId) => {
        await client.revokeToken(tokenId);
      },
    };
  }

  async deleteRunHistory(id: string, options?: { clean: boolean }): Promise<void> {
    if (options?.clean) {
      const run = this.db.getRunWithAttempts(id);
      if (!run || run.id !== id) throw new FarcastError("NOT_FOUND", "Run not found");
      if (!isSettledRun(run)) throw new FarcastError("USAGE_ERROR", "Finish or stop the run first.");
      const result = await this.clean({ runId: id });
      const issues = result.cleanedAttempts.flatMap(a => [a.warning, a.handoffSkipped]).filter(Boolean);
      if (issues.length) throw new FarcastError("USAGE_ERROR", issues.join(" "));
    }
    this.db.deleteRunHistory(id);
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
        canDeleteHistory: canDeleteHistory(run),
      };
    });

    const agents: MonitorAgentItem[] = activeRun
      ? activeRun.attempts.map((attempt) => {
          const status = toMonitorStatus(attempt);
          const recentAttemptEvents = this.db.listEvents(attempt.id, 20);
          let latestStep: string | null = null;
          for (let i = recentAttemptEvents.length - 1; i >= 0; i--) {
            const msg = recentAttemptEvents[i]?.message.trim();
            if (msg && (msg.startsWith("{") || msg.startsWith("[{"))) {
              if (attempt.agent === "kiro" && status === "running" && msg.includes('"interrupted"')) {
                latestStep = "Local CLI disconnected. Waiting for a cloud result.";
              }
              break;
            }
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
            sync: attempt.sync,
            links: attempt.links,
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
            execVerdict: attempt.execVerdict ?? null,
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
      campaigns: listCampaigns(this.db),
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
