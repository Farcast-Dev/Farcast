import type {
  ArtifactsBrowseAccess,
  AttachOptions,
  CleanOptions,
  CleanResult,
  CompareOptions,
  CompareResult,
  DoctorResult,
  EventRecord,
  FollowupOptions,
  GcOptions,
  GcResult,
  ListOptions,
  LogsOptions,
  LogsResult,
  MonitorSnapshot,
  PullOptions,
  PullResult,
  RecordInvocationInput,
  RunWithAttempts,
  RunWithDetails,
  ShipOptions,
  ShipResult,
  StartOptions,
  StatusOptions,
  StatusResult,
  StopOptions,
  WaitOptions,
} from "./types.ts";

/**
 * Shared service contract implemented by FarcastService and consumed identically
 * by both the `farcast` CLI and the `farcast-mcp` stdio MCP server.
 */
export interface FarcastServiceApi {
  campaign?(input: import("./campaign-types.ts").CampaignInput): Promise<import("./campaign-types.ts").CampaignResult>;
  dashboardLinks?(): { monitorUrl: string; monitorSignInUrl?: string };
  consumeDashboardTicket?(token: string): boolean;
  claimWatcher?(runId: string, timeoutSeconds: number): () => void;
  sync?(runId?: string): Promise<StatusResult>;
  notifications?(options: { subscriber: string; runId: string; ack?: number }): Promise<EventRecord[]>;
  exec?(
    options: import("./compute.ts").ExecOptions,
    log?: (line: string) => void
  ): Promise<import("./compute.ts").ExecResult | import("./compute.ts").ExecRunResult>;
  /** Operator commands for the hosted Farcast Gateway. CLI only. */
  readonly gateway?: import("./gateway.ts").GatewayApi;
  start(options: StartOptions): Promise<RunWithAttempts>;
  list(options?: ListOptions): Promise<RunWithAttempts[]>;
  getRunDetails(runId: string): Promise<RunWithDetails>;
  status(options?: StatusOptions): Promise<StatusResult>;
  followup(options: FollowupOptions): Promise<{
    runId: string;
    attempts: Array<{ attemptId: string; agent: string; message: string; link: string | null }>;
  }>;
  attach(options: AttachOptions): Promise<RunWithAttempts>;
  stop(options: StopOptions): Promise<{
    runId: string;
    attempts: Array<{ attemptId: string; agent: string; stopped: boolean; message: string }>;
  }>;
  pull(options: PullOptions): Promise<PullResult>;
  wait(options: WaitOptions): Promise<StatusResult>;
  compare(runId: string, options?: CompareOptions): Promise<CompareResult>;
  ship(options: ShipOptions): Promise<ShipResult>;
  clean(options: CleanOptions): Promise<CleanResult>;
  logs(options: LogsOptions): Promise<LogsResult>;
  doctor(): Promise<DoctorResult>;
  gc(options?: GcOptions): Promise<GcResult>;
  recordInvocation?(input: RecordInvocationInput): void;
  deleteRunHistory?(id: string, options?: { clean: boolean }): Promise<void>;
  getMonitorSnapshot?(runId?: string): Promise<MonitorSnapshot>;
  /** For the monitor's read-only Artifacts proxy; null when no Artifacts client (API token or `cf` login) is configured. */
  getArtifactsBrowseAccess?(): Promise<ArtifactsBrowseAccess | null>;
  close(): void;
}
