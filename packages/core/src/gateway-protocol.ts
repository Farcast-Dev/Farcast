/**
 * Wire contract shared by the gateway Worker, the admin client and the CLI.
 * Keep this file free of Node, Bun and Workers imports.
 */

export const GATEWAY_MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
export const GATEWAY_MAX_LOG_BYTES = 4 * 1024 * 1024;

/** Unpacking may take this long outside the job's own limit, so every job reserves it as well. */
export const GATEWAY_SETUP_MINUTES = 5;

export interface GatewayProviderInfo {
  title: string;
  /** The name of the Worker secret that holds the key. */
  secret: string;
  keyPattern: RegExp;
  keyFormat: string;
  minMemoryGiB?: number;
  /** The provider builds images only through its SDK, so the CLI does it and hands the result to the Worker. */
  localImages?: boolean;
}

/** The only list of providers. */
export const GATEWAY_PROVIDERS = {
  daytona: {
    title: "Daytona",
    secret: "DAYTONA_API_KEY",
    keyPattern: /^[\x21-\x7e]{16,512}$/,
    keyFormat: "an API key of 16-512 characters without spaces",
  },
  modal: {
    title: "Modal",
    secret: "MODAL_TOKEN",
    keyPattern: /^ak-[A-Za-z0-9_-]{6,250}:as-[A-Za-z0-9_-]{6,250}$/,
    keyFormat: "the token ID and token secret joined by a colon, as in ak-...:as-...",
  },
  sail: {
    title: "Sail",
    secret: "SAIL_API_KEY",
    keyPattern: /^sk_[\x21-\x7e]{8,500}$/,
    keyFormat: "an API key, as in sk_...",
    minMemoryGiB: 2,
    localImages: true,
  },
} as const satisfies Record<string, GatewayProviderInfo>;

export type GatewayProviderName = keyof typeof GATEWAY_PROVIDERS;
export type GatewayProviderSecret = (typeof GATEWAY_PROVIDERS)[GatewayProviderName]["secret"];

export const GATEWAY_PROVIDER_NAMES = Object.keys(GATEWAY_PROVIDERS) as GatewayProviderName[];

export function isGatewayProvider(value: unknown): value is GatewayProviderName {
  return typeof value === "string" && Object.hasOwn(GATEWAY_PROVIDERS, value);
}

export function gatewayProvider(name: GatewayProviderName): GatewayProviderInfo {
  return GATEWAY_PROVIDERS[name];
}

/** Everything to mask for one stored key: the whole value and, for `id:secret` keys, each half. */
export function gatewayKeySecrets(key: string): string[] {
  return [key, ...key.split(":")];
}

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
  /** Whether a usable key is stored. A provider that this gateway version does not support is absent. */
  providers: Partial<Record<GatewayProviderName, boolean>>;
  /** For CLIs that know one provider: aliases that are ready on every provider that needs them, with one of the IDs. */
  images: Record<string, string>;
  /** Image alias to image ID, for each provider. */
  preparedImages: Partial<Record<GatewayProviderName, Record<string, string>>>;
  /** Includes finished jobs whose sandbox is not confirmed gone. */
  activeJobs: number;
  activeJobsByProvider: Partial<Record<GatewayProviderName, number>>;
  unconfirmedCleanups: { jobId: string; provider: GatewayProviderName; sandboxId: string | null }[];
}

export interface GatewayImageState {
  id: string | null;
  status: "ready" | "pending" | "failed";
  message?: string;
}

/** Image states by provider, then by alias. */
export type GatewayImageStates = Partial<Record<GatewayProviderName, Record<string, GatewayImageState>>>;

/** An image that the CLI built. `reference` is the job file's, and only the provider's adapter reads `id`. */
export interface GatewayBuiltImage {
  reference: string;
  id: string;
}

/** POST /admin/images/prepare. The body is optional, and gateways from before Sail ignore it. */
export interface GatewayPrepareRequest {
  /** By provider, then by alias. */
  built: Partial<Record<GatewayProviderName, Record<string, GatewayBuiltImage>>>;
}

/** POST /admin/images/prepare */
export interface GatewayPrepareResponse {
  /** For CLIs that know one provider: the least finished state of each alias. */
  images: Record<string, GatewayImageState>;
  providers: GatewayImageStates;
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
 *   POST   /admin/providers/check    -> { providers: Partial<Record<GatewayProviderName, GatewayProviderCheck>> }. Calls each provider.
 *                                       Leaves out a provider that has no key and no job. Daytona is always there, because older CLIs need it.
 *   GET    /admin/config             -> GatewayConfig | 404
 *   PUT    /admin/config             -> 204. Body GatewayConfig.
 *   POST   /admin/images/prepare     -> GatewayPrepareResponse. Prepares each image on the providers whose jobs use it.
 *                                       Idempotent. Callers repeat it until nothing is pending. The optional body is a
 *                                       GatewayPrepareRequest with the images that only the CLI can build. Without one of
 *                                       those, the state is failed unless an earlier request gave it for the same reference.
 *   GET    /admin/tokens             -> { tokens: GatewayTokenInfo[] }
 *   POST   /admin/tokens             -> 201 { token: string; info: GatewayTokenInfo }. Body { label, expiresAt?: number }.
 *                                       The token is shown once. Creating an existing label rotates it.
 *   DELETE /admin/tokens/<label>     -> 204
 *   GET    /admin/jobs               -> { jobs: GatewayJob[] }, newest first, at most 100
 *   POST   /admin/jobs/<id>/cancel   -> GatewayJob
 *   POST   /admin/jobs/<id>/resolve  -> GatewayJob. Operator confirms that an unconfirmed sandbox is gone.
 */
