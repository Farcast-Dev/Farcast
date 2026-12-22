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

export interface ExecVerdict {
  passed: boolean;
  exitCode: number;
  durationMs: number;
  headSha: string | null;
  checkedAt: string;
  /** True when the uploaded checkout had uncommitted changes; absent on older verdicts. */
  dirty?: boolean;
}

export type MonitorAgentStatus =
  | "running"
  | "ready"
  | "pulled"
  | "failed"
  | "queued"
  | "stale"
  | "stopped";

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

export interface MonitorAgentItem {
  sync?: SyncHealth;
  links?: AttemptLinks;
  id: string;
  runId: string;
  agent: "Claude" | "Codex" | "Antigravity" | "Kiro";
  agentKey: "claude" | "codex" | "agy" | "kiro";
  task: string;
  repo: string;
  branch: string;
  handoffMode: "artifacts" | "github";
  status: MonitorAgentStatus;
  rawStatus: string;
  /** Claude attempt whose session is not linked yet; it completes from the handoff branch either way. */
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
  /** Latest `farcast exec --run` verdict for the pulled worktree. */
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
  handoffMode: "artifacts" | "github";
  createdAt: string;
  updatedAt: string;
  counts: Record<MonitorAgentStatus, number>;
  agentCount: number;
}

export interface CampaignSummary {
  actions?: { action: string; state: string }[];
  automation?:string|null; maxCalls?:number|null; calls?:number; cancelled?:boolean;
  revision?: number;
  maxRepairs?: number;
  baseChanged?: boolean;
  profile?: string | null;
  id: string;
  objective: string;
  repo: string;
  base: string;
  baseSha: string;
  paused: boolean;
  sealed: boolean;
  maxActive: number;
  maxTasks: number;
  total: number;
  active: number;
  blocked: number;
  queued: number;
  done: number;
  updatedAt: string;
}
export interface CampaignReview {
  reviewer: string;
  headSha: string;
  baseSha: string;
  win: string;
  risk: string;
  recommendation: string;
  findings: string;
  complete: boolean;
}
export interface CampaignTask {
  instructions?: string;
  prUrl?: string;
  history?: { mode: string; status: string; headSha: string; baseSha: string; profile: string; started: string; finished: string|null; members: string[] }[];
  key: string;
  task: string;
  agent: "codex" | "claude" | "agy" | "kiro";
  runId: string | null;
  status: string;
  headSha: string | null;
  error: string | null;
  evidence: {
    status: string;
    eligible: boolean;
    headSha: string;
    profile: string;
    baseSha?: string;
    steps?: { platform?:string; exitCode: number; durationMs: number }[];
    benchmark?: { before: number[]; after: number[]; direction: string };
  } | null;
  reviews: CampaignReview[];
  decision: string;
  overlaps: string[];
}
export interface MonitorSnapshot {
  campaigns?: CampaignSummary[];
  thread: string;
  activeRunId: string | null;
  runs: MonitorRunSummary[];
  agents: MonitorAgentItem[];
  events: MonitorEventItem[];
  invocations: InvocationRecord[];
  updatedAt: number;
  dbPath: string;
}

export interface RunDetailsApiResponse {
  run: {
    id: string;
    task: string;
    repo: string;
    baseBranch: string;
    handoffMode: "artifacts" | "github";
    createdAt: string;
    updatedAt: string;
    attempts: Array<{
      sync?: SyncHealth;
      links?: AttemptLinks;
      id: string;
      agent: string;
      status: string;
      sessionId: string | null;
      link: string | null;
      artifactsRepo: string | null;
      resultSha: string | null;
      worktreePath: string | null;
      prUrl: string | null;
      error: string | null;
      execVerdict?: ExecVerdict | null;
    }>;
    events: Array<{
      id: number;
      attemptId: string;
      time: string;
      kind: string;
      message: string;
    }>;
  };
  logs: {
    attempts: Array<{
      attemptId: string;
      agent: string;
      status: string;
      events: Array<{
        id: number;
        attemptId: string;
        time: string;
        kind: string;
        message: string;
      }>;
      lastOutput: string | null;
    }>;
  };
}
