export type AgentName = "claude" | "codex" | "agy" | "kiro";
/** One agent, "all", or a subset (duplicates are ignored). */
export type AgentSelection = AgentName | "all" | readonly AgentName[];
export type HandoffMode = "artifacts" | "github";
export type AttemptStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "stale"
  | "stopped";

export const EXIT_CODE = {
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  UNAVAILABLE: 4,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

export type ErrorCode =
  | "USAGE_ERROR"
  | "NOT_FOUND"
  | "UNAVAILABLE"
  | "AUTH_ERROR"
  | "ARTIFACTS_ERROR"
  | "GIT_ERROR"
  | "ADAPTER_ERROR"
  | "TIMEOUT"
  | "INTERNAL_ERROR";

export class FarcastError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: ExitCode;
  readonly details?: Record<string, unknown>;
  readonly cliReproducer?: string;

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      exitCode?: ExitCode;
      details?: Record<string, unknown>;
      cliReproducer?: string;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = "FarcastError";
    this.code = code;
    this.exitCode = options?.exitCode ?? defaultExitCodeFor(code);
    this.details = options?.details;
    this.cliReproducer = options?.cliReproducer;
  }

  toJSON(): {
    error: {
      code: ErrorCode;
      exitCode: ExitCode;
      message: string;
      cliCommand?: string;
      details?: Record<string, unknown>;
    };
  } {
    return {
      error: {
        code: this.code,
        exitCode: this.exitCode,
        message: this.message,
        ...(this.cliReproducer ? { cliCommand: this.cliReproducer } : {}),
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function defaultExitCodeFor(code: ErrorCode): ExitCode {
  switch (code) {
    case "USAGE_ERROR":
      return EXIT_CODE.USAGE;
    case "NOT_FOUND":
      return EXIT_CODE.NOT_FOUND;
    case "UNAVAILABLE":
    case "AUTH_ERROR":
      return EXIT_CODE.UNAVAILABLE;
    default:
      return EXIT_CODE.FAILED;
  }
}

export interface RunRecord {
  id: string;
  task: string;
  repo: string;
  baseBranch: string;
  handoffMode: HandoffMode;
  groupId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SyncHealth {
  phase: string;
  lastCheckedAt: string;
  lastProgressAt: string;
  nextCheckAt: string | null;
  consecutiveFailures: number;
  error: string | null;
  providerState: string;
  lastProviderCheckAt: string | null;
}

export interface AttemptLinks {
  session: string | null;
  branch: string | null;
  commit: string | null;
  pr: string | null;
  worktree: string | null;
  sessionId: string | null;
  instructions: string | null;
}

export interface AttemptRecord {
  sync?: SyncHealth;
  links?: AttemptLinks;
  id: string;
  runId: string;
  agent: AgentName;
  sessionId: string | null;
  link: string | null;
  status: AttemptStatus;
  lastReportedStatus: AttemptStatus | null;
  artifactsRepo: string | null;
  artifactsRemote: string | null;
  artifactsTokenId: string | null;
  handoffBranch: string;
  resultSha: string | null;
  baseSha: string | null;
  worktreePath: string | null;
  prUrl: string | null;
  tmuxSession: string | null;
  logPath: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * Not persisted. Set only on attempts returned by `start` for Claude host=cloud: the command
   * the user runs in a real terminal before `farcast attach`.
   */
  pendingCommand?: string;
  /** Returned by start for active attempts only. */
  waitCommand?: string;
  /** Latest `farcast exec --run` result for this attempt's pulled worktree. */
  execVerdict?: ExecVerdict | null;
  /** Head branch of the attempt's PR. Once it is the handoff branch it stays so, keeping that branch protected. */
  prBranch?: string | null;
  /** Commit pushed by the latest `ship`. */
  shippedSha?: string | null;
  /** When clean or gc confirmed the handoff branch/repo deleted or already absent. */
  handoffCleanedAt?: string | null;
}

export interface ExecVerdict {
  passed: boolean;
  /** First non-zero step exit code, or 0. */
  exitCode: number;
  durationMs: number;
  /** HEAD of the worktree the commands ran against. */
  headSha: string | null;
  checkedAt: string;
  /** True when the uploaded checkout had uncommitted changes; absent on older verdicts. */
  dirty?: boolean;
}

export type EventKind =
  | "sync"
  | "created"
  | "artifacts_ready"
  | "launched"
  | "attached"
  | "status"
  | "followup"
  | "stopped"
  | "pulled"
  | "shipped"
  | "cleaned"
  | "verified"
  | "output"
  | "error";

export interface EventRecord {
  id: number;
  attemptId: string;
  time: string;
  kind: EventKind;
  message: string;
}

export interface RunWithAttempts extends RunRecord {
  monitorUrl?: string;
  monitorSignInUrl?: string;
  attempts: AttemptRecord[];
}

export interface RunWithDetails extends RunWithAttempts {
  events: EventRecord[];
}

export interface HandoffCredentials {
  mode: HandoffMode;
  repoName: string | null;
  remoteUrl: string;
  /** Token for git push; omitted when agy uses network secret proxy */
  writeToken?: string;
  tokenId?: string;
  expiresAt?: string;
  branch: string;
  /** True when the token is injected by a network proxy (e.g. agy network secret) */
  useNetworkSecret?: boolean;
  networkSecretEnvVar?: string;
  baseSha?: string | null;
}

export interface ReadAccess {
  remoteUrl: string;
  readToken?: string;
  tokenId?: string;
  branch: string;
}

export interface AdapterLaunchContext {
  run: RunRecord;
  attempt: AttemptRecord;
  prompt: string;
  handoff: HandoffCredentials;
  repoLocalPath?: string;
  codexEnv?: string;
  agyProject?: string;
  agyModel?: string;
  /** Claude only: a scheduled task with an API trigger to start the cloud session without a terminal. */
  claudeRoutine?: { id: string; token: string };
  logPath: string;
}

export interface AdapterLaunchResult {
  sessionId: string | null;
  link: string | null;
  tmuxSession?: string | null;
  logPath?: string | null;
  initialOutput?: string;
  /** Set when the user must start the session themselves; the attempt stays queued until attach. */
  pendingCommand?: string;
}

export interface AdapterStatusResult {
  checkError?: string;
  needsInput?: boolean;
  state: "running" | "done" | "failed" | "stopped" | "unknown";
  message?: string;
  doneSha?: string | null;
  link?: string | null;
  /** A session ID found after launch returned without one; the service saves it once. */
  sessionId?: string | null;
  rawOutput?: string;
}

export interface AdapterDoctorCheck {
  agent: AgentName;
  installed: boolean;
  version: string | null;
  authenticated: boolean | null;
  cloudSupported: boolean | null;
  quota?: string | null;
  notes: string[];
}

export interface AgentAdapter {
  readonly name: AgentName;
  launch(ctx: AdapterLaunchContext): Promise<AdapterLaunchResult>;
  status(attempt: AttemptRecord): Promise<AdapterStatusResult>;
  followup(
    attempt: AttemptRecord,
    message: string
  ): Promise<{ message: string; link?: string | null; sessionId?: string | null }>;
  stop(attempt: AttemptRecord): Promise<{ stopped: boolean; message: string }>;
  link(attempt: AttemptRecord): string | null;
  doctor(): Promise<AdapterDoctorCheck>;
  /** Records a session the user started themselves. Only Claude (host=cloud) implements it. */
  attach?(attempt: AttemptRecord, session: string): Promise<{ sessionId: string; link: string | null }>;
  /** Removes adapter-owned state (remote run dirs, pending prompt files). Best effort. */
  cleanup?(attempt: AttemptRecord): Promise<{ message: string }>;
}

export interface StartOptions {
  agent: AgentSelection;
  /** Required unless `repoLocalPath` is a git checkout; then it defaults to that checkout's origin. */
  repo?: string;
  base?: string;
  task: string;
  handoff?: HandoffMode;
  env?: string;
  project?: string;
  agyModel?: string;
  /** Candidate local checkout (the CLI passes its cwd); used only if its git origin is `repo`. */
  repoLocalPath?: string;
}

export interface ListOptions {
  agent?: AgentName;
  status?: AttemptStatus;
  limit?: number;
}

export const SUBSCRIBER_PATTERN = /^(?!-)[\w.:@/-]{1,160}$/;

export interface StatusOptions {
  waitDelayMs?: number;
  agent?: AgentName;
  includeStale?: boolean;
  subscriber?: string;
  runId?: string;
  changed?: boolean;
  staleTimeoutSeconds?: number;
  /** Check only the handoff branch for a result; skip the agent CLI status call. */
  resultOnly?: boolean;
}

export interface StatusAttemptReport {
  attempt: AttemptRecord;
  previousStatus: AttemptStatus;
  changed: boolean;
  adapterState: AdapterStatusResult["state"];
  resultSha: string | null;
  message?: string;
}

export interface StatusResult {
  runs: Array<{
    run: RunRecord;
    attempts: StatusAttemptReport[];
  }>;
}

export interface FollowupOptions {
  runId: string;
  message: string;
  agent?: AgentName;
}

export interface AttachOptions {
  runId: string;
  /** Defaults to claude, the only agent that supports attach. */
  agent?: AgentName;
  /** `session_...`/`cse_...` ID or `https://claude.ai/code/...` URL. */
  session: string;
}

export interface StopOptions {
  runId: string;
  agent?: AgentName;
}

export interface PullOptions {
  runId: string;
  agent?: AgentName;
  /** Replace an existing checkout even when it has uncommitted changes or local commits. */
  force?: boolean;
}

export interface PullResultItem {
  attemptId: string;
  agent: AgentName;
  worktreePath: string;
  branch: string;
  resultSha: string;
}

export interface PullResult {
  runId: string;
  pulled: PullResultItem[];
}

export interface WaitOptions {
  runId: string;
  timeoutSeconds?: number;
  intervalSeconds?: number;
  agent?: AgentName;
}

export interface CompareEntry {
  attemptId: string;
  agent: AgentName;
  status: AttemptStatus;
  resultSha: string | null;
  worktreePath: string | null;
  filesChanged: number;
  insertions: number;
  deletions: number;
  statSummary: string;
  files: Array<{ path: string; insertions: number; deletions: number }>;
  /** Commits on the result that are not on the base. */
  commitCount: number;
  /** Files only this attempt changed (empty unless at least two attempts have diffs). */
  uniqueFiles: string[];
  /** Latest recorded `farcast exec --run` verdict, if any. */
  execVerdict: ExecVerdict | null;
  /** Patch for `compare --file`, capped at COMPARE_FILE_PATCH_MAX_BYTES. */
  filePatch?: { patch: string; truncated: boolean } | null;
  link: string | null;
  error?: string | null;
}

export interface CompareOptions {
  /** Repo-relative path: also return each attempt's patch for this one file. */
  file?: string;
}

export interface CompareResult {
  run: RunRecord;
  entries: CompareEntry[];
  /** Files changed by every attempt that has a diff (empty unless at least two do). */
  sharedFiles: string[];
  file?: string;
}

export interface ShipOptions {
  expectedSha?: string;
  runId: string;
  agent?: AgentName;
  title?: string;
  body?: string;
  branch?: string;
  draft?: boolean;
}

export interface ShipResult {
  runId: string;
  attemptId: string;
  agent: AgentName;
  branch: string;
  prUrl: string;
  draft: boolean;
}

export interface CleanOptions {
  runId: string;
  agent?: AgentName;
  /** Allow deletion of handoff commits that have never been pulled. */
  discard?: boolean;
  rotateAgySecret?: boolean;
  /** Remove checkouts with local work and delete handoff branches that a shipped PR still uses. */
  force?: boolean;
  /** Report what would be deleted without deleting anything. */
  dryRun?: boolean;
}

export interface CleanResult {
  runId: string;
  dryRun?: boolean;
  handoffMode?: HandoffMode;
  cleanedAttempts: Array<{
    attemptId: string;
    agent: AgentName;
    artifactsDeleted: boolean;
    tokensRevoked: number;
    worktreeRemoved: boolean;
    /** Set when handoff cleanup failed partway; the token ID is kept so `clean` can be re-run. */
    warning?: string;
    /** Why the handoff branch was kept (a shipped PR uses it as its head). */
    handoffSkipped?: string;
    /** With dryRun: what a real clean would delete. */
    wouldDelete?: string[];
  }>;
  /** Set when `rotateAgySecret` was requested: Farcast only records a reminder; the user rotates the secret. */
  manualAction?: string;
}

export interface LogsOptions {
  runId: string;
  agent?: AgentName;
  limit?: number;
}

export interface LogsResult {
  run: RunRecord;
  attempts: Array<{
    attemptId: string;
    agent: AgentName;
    status: AttemptStatus;
    events: EventRecord[];
    lastOutput: string | null;
  }>;
}

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

export interface DoctorResult {
  ok: boolean;
  checkedAt: string;
  environment: {
    bunVersion: string;
    platform: string;
    farcastHome: string;
    worktreesDir: string;
    dbPath: string;
  };
  checks: DoctorCheckItem[];
  adapters: AdapterDoctorCheck[];
}

export interface GcOptions {
  maxAgeDays?: number;
  dryRun?: boolean;
}

export interface GcResult {
  dryRun: boolean;
  maxAgeDays: number;
  deletedArtifactsRepos: string[];
  removedWorktrees: string[];
  markedStaleAttempts: string[];
  /** GitHub handoff branches (`owner/repo:branch`) of tracked, unshipped attempts past the cutoff. */
  deletedHandoffBranches: string[];
  /** Handoff branches kept because they hold a commit Farcast never pulled, with the reason. */
  skippedHandoffBranches: string[];
  /** Pending Claude prompt files left for unknown, cleaned, or finished attempts. */
  removedPendingPrompts: string[];
  errors: string[];
}

export type InvocationSource = "cli" | "mcp";
export type InvocationStatus = "running" | "ok" | "error";

export interface InvocationRecord {
  id: number;
  time: string;
  source: InvocationSource;
  action: string;
  runId: string | null;
  argsSummary: string;
  status: InvocationStatus;
  exitCode: number | null;
  durationMs: number | null;
  message: string | null;
}

export interface RecordInvocationInput {
  source: InvocationSource;
  action: string;
  runId?: string | null;
  argsSummary: string;
  status: InvocationStatus;
  exitCode?: number | null;
  durationMs?: number | null;
  message?: string | null;
}

export type MonitorAgentStatus =
  | "running"
  | "ready"
  | "pulled"
  | "failed"
  | "queued"
  | "stale"
  | "stopped";

export interface MonitorAgentItem {
  sync?: SyncHealth;
  links?: AttemptLinks;
  id: string;
  runId: string;
  agent: "Claude" | "Codex" | "Antigravity" | "Kiro";
  agentKey: AgentName;
  task: string;
  repo: string;
  branch: string;
  handoffMode: HandoffMode;
  status: MonitorAgentStatus;
  rawStatus: AttemptStatus;
  /** Claude attempt whose cloud session is not linked yet; it completes from the handoff branch either way. */
  awaitingAttach: boolean;
  step: string;
  startedAt: number;
  finishedAt?: number;
  sessionId: string | null;
  link: string | null;
  artifactsRepo: string | null;
  resultSha: string | null;
  worktreePath: string | null;
  prUrl: string | null;
  error: string | null;
  execVerdict?: ExecVerdict | null;
}

export interface MonitorEventItem {
  id: string;
  runId: string | null;
  at: number;
  source: "agent" | "cli" | "mcp" | "t3";
  actor: string;
  kind: string;
  text: string;
  status?: InvocationStatus;
  durationMs?: number | null;
}

export interface MonitorRunSummary {
  canDeleteHistory?: boolean;
  id: string;
  task: string;
  repo: string;
  baseBranch: string;
  handoffMode: HandoffMode;
  createdAt: string;
  updatedAt: string;
  counts: Record<MonitorAgentStatus, number>;
  agentCount: number;
}

/** A short-lived, repo-scoped Artifacts read token. Server-side only: it never reaches a browser. */
export interface ArtifactsReadToken {
  token: string;
  tokenId: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** `https://<remote host>/content/<namespace>/<repo>`, where the token reads refs, log, commits, trees and blobs. */
  contentBaseUrl: string;
}

/** What the monitor's read-only Artifacts proxy needs: per-repo read tokens, never the account's credentials. */
export interface ArtifactsBrowseAccess {
  namespace: string;
  /** True when the repo belongs to an Artifacts-handoff attempt in this database. */
  hasRepo(repoName: string): boolean;
  /** Throws `NOT_FOUND` for a repo that no attempt owns. */
  mintReadToken(repoName: string): Promise<ArtifactsReadToken>;
  revokeReadToken(tokenId: string): Promise<void>;
}

export interface MonitorSnapshot {
  campaigns?: import("./campaign-types.ts").CampaignSummary[];
  thread: string;
  activeRunId: string | null;
  runs: MonitorRunSummary[];
  agents: MonitorAgentItem[];
  events: MonitorEventItem[];
  invocations: InvocationRecord[];
  updatedAt: number;
  dbPath: string;
}

