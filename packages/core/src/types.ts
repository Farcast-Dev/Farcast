export type AgentName = "claude" | "codex" | "agy";
export type AgentSelection = AgentName | "all";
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

export interface AttemptRecord {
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
}

export type EventKind =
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
  repo: string;
  base?: string;
  task: string;
  handoff?: HandoffMode;
  env?: string;
  project?: string;
  agyModel?: string;
  timeoutSeconds?: number;
  /** Candidate local checkout (the CLI passes its cwd); used only if its git origin is `repo`. */
  repoLocalPath?: string;
}

export interface ListOptions {
  agent?: AgentName;
  status?: AttemptStatus;
  limit?: number;
}

export interface StatusOptions {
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
  link: string | null;
  error?: string | null;
}

export interface CompareResult {
  run: RunRecord;
  entries: CompareEntry[];
}

export interface ShipOptions {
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
  rotateAgySecret?: boolean;
}

export interface CleanResult {
  runId: string;
  cleanedAttempts: Array<{
    attemptId: string;
    agent: AgentName;
    artifactsDeleted: boolean;
    tokensRevoked: number;
    worktreeRemoved: boolean;
    /** Set when Artifacts cleanup failed partway; the token ID is kept so `clean` can be re-run. */
    warning?: string;
  }>;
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
  id: string;
  runId: string;
  agent: "Claude" | "Codex" | "Antigravity";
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

export interface MonitorSnapshot {
  thread: string;
  activeRunId: string | null;
  runs: MonitorRunSummary[];
  agents: MonitorAgentItem[];
  events: MonitorEventItem[];
  invocations: InvocationRecord[];
  updatedAt: number;
  dbPath: string;
}

