/**
 * Wire contract shared by the gateway Worker, the admin client and the CLI.
 * Keep this file free of Node, Bun and Workers imports.
 */

export const GATEWAY_MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
export const GATEWAY_MAX_LOG_BYTES = 4 * 1024 * 1024;

/** Unpacking may take this long outside the job's own limit, so every job reserves it as well. */
export const GATEWAY_SETUP_MINUTES = 5;

export type GatewayProviderName = "daytona";

export type GatewayJobState =
  | "queued"
  | "creating"
  | "running"
  | "passed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "provider_error"
  | "unknown";

/** `none`: no sandbox was ever requested. `unconfirmed` keeps the concurrency slot. */
export type GatewayCleanupState = "none" | "pending" | "confirmed" | "unconfirmed";

export interface GatewayJobDefinition {
  provider: GatewayProviderName;
  /** Key of `GatewayConfig.images`. */
  image: string;
  /** vCPUs. */
  cpu: number;
  memoryGiB: number;
  timeoutMinutes: number;
  /** Exact hostnames. An empty list means no network. */
  network: string[];
  env?: Record<string, string>;
  /** `"any"` lets the agent supply commands. */
  commands: string[] | "any";
}

export interface GatewayTokenPolicy {
  jobs: string[];
  maxConcurrent: number;
  minutesPerDay: number;
  uploadMBPerDay: number;
}

export interface GatewayConfig {
  images: Record<string, string>;
  jobs: Record<string, GatewayJobDefinition>;
  /** Keyed by token label. A token whose label is absent can do nothing. */
  tokens: Record<string, GatewayTokenPolicy>;
}

export interface GatewayStep {
  command: string;
  exitCode: number | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface GatewayJob {
  id: string;
  job: string;
  tokenLabel: string;
  provider: GatewayProviderName;
  state: GatewayJobState;
  cleanup: GatewayCleanupState;
  /** Redacted, human-readable cause for any state other than passed. */
  reason: string | null;
  steps: GatewayStep[];
  createdAt: number;
  finishedAt: number | null;
  /** Only in admin responses. */
  sandboxId?: string | null;
}

export interface GatewayCreateJobRequest {
  job: string;
  /** Lowercase hex SHA-256 of a gzip tarball this token already uploaded. */
  source: string;
  /** Required when the job's commands are `"any"`, rejected otherwise. */
  commands?: string[];
}

export interface GatewayLogChunk {
  seq: number;
  text: string;
}

export interface GatewayLogsResponse {
  chunks: GatewayLogChunk[];
  /** Pass as `after` to continue. */
  next: number;
  truncated: boolean;
}

export interface GatewayErrorBody {
  error: { code: GatewayErrorCode; message: string };
}

export type GatewayErrorCode =
  | "unauthorized"
  | "not_found"
  | "invalid"
  | "conflict"
  | "limit"
  | "too_large"
  | "unavailable";

export interface GatewayTokenInfo {
  label: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

/** `keyId` is a truncated SHA-256 of the key in use, so a caller can tell a new key from the old one. */
export interface GatewayProviderCheck {
  keyId: string | null;
  ok: boolean;
  message: string | null;
}

/** GET /admin/status */
export interface GatewayStatus {
  version: string;
  configured: boolean;
  providers: Record<GatewayProviderName, boolean>;
  /** Image alias to provider image ID. */
  images: Record<string, string>;
  /** Includes finished jobs whose sandbox is not confirmed gone. */
  activeJobs: number;
  unconfirmedCleanups: { jobId: string; sandboxId: string | null }[];
}

/*
 * Agent routes: Authorization: Bearer <agent token>
 *   PUT  /v1/uploads/<sha256>        Content-Length required   -> 201 | 200 when already stored
 *   POST /v1/jobs                    Idempotency-Key required  -> 202 GatewayJob (same job on replay, 409 on mismatch)
 *   GET  /v1/jobs/<id>               -> GatewayJob
 *   GET  /v1/jobs/<id>/logs?after=n  -> GatewayLogsResponse. `after` defaults to 0.
 *   GET  /v1/jobs/<id>/logs?tail=n   -> GatewayLogsResponse with only the last n lines
 *   POST /v1/jobs/<id>/cancel        -> GatewayJob
 * With `Accept: text/plain`, job routes return `key=value` lines (id, state, cleanup, reason,
 * exit_code, step, steps) and logs return the raw text with an `X-Farcast-Next` header, so the
 * shell client needs no JSON parser. Errors return `code=` and `message=` lines.
 *
 * Admin routes: Authorization: Bearer <admin token>, never accepted on agent routes and vice versa
 *   GET    /admin/status             -> GatewayStatus
 *   POST   /admin/providers/check    -> { providers: Record<GatewayProviderName, GatewayProviderCheck> }. Calls the provider.
 *   GET    /admin/config             -> GatewayConfig | 404
 *   PUT    /admin/config             -> 204. Body GatewayConfig.
 *   POST   /admin/images/prepare     -> { images: Record<alias, { id: string | null; status: "ready" | "pending" | "failed"; message?: string }> }
 *                                       Idempotent. Callers repeat it until nothing is pending.
 *   GET    /admin/tokens             -> { tokens: GatewayTokenInfo[] }
 *   POST   /admin/tokens             -> 201 { token: string; info: GatewayTokenInfo }. Body { label, expiresAt?: number }.
 *                                       The token is shown once. Creating an existing label rotates it.
 *   DELETE /admin/tokens/<label>     -> 204
 *   GET    /admin/jobs               -> { jobs: GatewayJob[] }, newest first, at most 100
 *   POST   /admin/jobs/<id>/cancel   -> GatewayJob
 *   POST   /admin/jobs/<id>/resolve  -> GatewayJob. Operator confirms that an unconfirmed sandbox is gone.
 */
