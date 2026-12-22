import type { Database } from "bun:sqlite";
import type { FarcastServiceApi } from "./service-api.ts";
import type { CommandRunner } from "./exec.ts";
import type { ComputeProvider } from "./compute.ts";
import type { FarcastConfig } from "./config.ts";
import type { AgentName, HandoffMode } from "./types.ts";

export interface CampaignContext {
  automatic?: boolean;
  beforeUpload?: () => void;
  service: FarcastServiceApi;
  db: Database;
  runner: CommandRunner;
  compute?: ComputeProvider;
  config: FarcastConfig;
  now: () => string;
}
export const campaignActions = [
  "create",
  "add",
  "list",
  "status",
  "trial",
  "pause",
  "resume",
  "seal",
  "tick",
  "wait",
  "ack",
  "verify",
  "packet",
  "review",
  "sweep",
  "resolve",
  "ship",
  "cancel",
  "deliver",
] as const;
export interface CampaignInput {
  action: (typeof campaignActions)[number];
  campaignId?: string;
  repo?: string;
  base?: string;
  handoff?: HandoffMode;
  objective?: string;
  automation?: string;
  maxCalls?: number;
  maxActive?: number;
  maxTasks?: number;
  maxRepairs?: number;
  timeoutSeconds?: number;
  key?: string;
  task?: string;
  agent?: AgentName;
  subscriber?: string;
  event?: number;
  runId?: string;
  profile?: string;
  dryRun?: boolean;
  approval?: string;
  benchmark?: boolean;
  integrate?: string[];
  reviewer?: string;
  headSha?: string;
  baseSha?: string;
  win?: "low" | "medium" | "high";
  risk?: "low" | "medium" | "high";
  recommendation?: "ship" | "fix" | "hold" | "drop";
  findings?: string;
  title?: string;
  complete?: boolean;
}
export interface CampaignSummary {
  actions?: { action: string; state: string }[];
  automation?: string | null;
  maxCalls?: number | null;
  calls?: number;
  cancelled?: boolean;
  requiredReviewers?: string[];
  policyError?: string;
  revision?: number;
  baseChanged?: boolean;
  maxRepairs?: number;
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
  repairs?: number;
  instructions?: string;
  prUrl?: string;
  history?: {
    mode: string;
    status: string;
    headSha: string;
    baseSha: string;
    profile: string;
    started: string;
    finished: string | null;
    members: string[];
  }[];
  key: string;
  task: string;
  agent: AgentName;
  runId: string | null;
  status: string;
  headSha: string | null;
  error: string | null;
  evidence: {
    status: string;
    eligible: boolean;
    headSha: string;
    profile: string;
    [key: string]: unknown;
  } | null;
  reviews: CampaignReview[];
  decision: string;
  overlaps: string[];
}
export interface CampaignResult {
  trial?: ReturnType<typeof import("./trial.ts").trialReport>;
  campaign?: CampaignSummary;
  campaigns?: CampaignSummary[];
  tasks?: CampaignTask[];
  idle?: boolean;
  delayMs?: number;
  events?: { id: number; kind: string; message: string; time: string }[];
  [key: string]: unknown;
}
