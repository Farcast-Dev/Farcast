import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FarcastConfig } from "./config.ts";
import { BunCommandRunner, type CommandResult, type CommandRunner } from "./exec.ts";
import { gitBearerAuthEnv } from "./git.ts";
import { parseTokenExpiry, redactSecrets } from "./redact.ts";
import { defaultSleep, poll } from "./retry.ts";
import {
  FarcastError,
  type AgentName,
  type AttemptRecord,
  type HandoffCredentials,
  type HandoffMode,
  type ReadAccess,
} from "./types.ts";

export interface CloudflareApiError {
  code: number;
  message: string;
  documentation_url?: string;
  source?: { pointer?: string };
}

export interface CloudflareCursorResultInfo {
  cursor?: string;
  per_page?: number;
  count?: number;
}

export interface CloudflareOffsetResultInfo {
  page?: number;
  per_page?: number;
  total_pages?: number;
  count?: number;
  total_count?: number;
}

export interface CloudflareApiEnvelope<T> {
  result: T | null;
  success: boolean;
  errors: CloudflareApiError[];
  messages: CloudflareApiError[];
  result_info?: CloudflareCursorResultInfo & CloudflareOffsetResultInfo;
}

export type ArtifactsTokenScope = "read" | "write";
export type ArtifactsTokenState = "active" | "expired" | "revoked";

export interface ArtifactsRepoInfo {
  id: string;
  name: string;
  description: string | null;
  default_branch: string;
  created_at: string;
  updated_at: string;
  last_push_at: string | null;
  source: string | null;
  read_only: boolean;
  remote: string;
}

export interface ArtifactsCreateRepoRequest {
  name: string;
  description?: string;
  default_branch?: string;
  read_only?: boolean;
}

export interface ArtifactsCreateRepoResult {
  id: string;
  name: string;
  description: string | null;
  default_branch: string;
  remote: string;
  token: string;
}

export interface ArtifactsImportRepoRequest {
  url: string;
  branch?: string;
  depth?: number;
  read_only?: boolean;
}

export interface ArtifactsForkRepoRequest {
  name: string;
  description?: string;
  read_only?: boolean;
  default_branch_only?: boolean;
}

export interface ArtifactsForkRepoResult extends ArtifactsCreateRepoResult {
  objects?: number;
}

export interface ArtifactsListReposQuery {
  limit?: number;
  cursor?: string;
  search?: string;
  sort?: "created_at" | "updated_at" | "last_push_at" | "name";
  direction?: "asc" | "desc";
}

export interface ArtifactsListReposResult {
  repos: ArtifactsRepoInfo[];
  cursor?: string;
}

export interface ArtifactsTokenInfo {
  id: string;
  scope: ArtifactsTokenScope;
  state: ArtifactsTokenState;
  created_at: string;
  expires_at: string;
}

export interface ArtifactsCreateTokenRequest {
  repo: string;
  scope: ArtifactsTokenScope;
  ttl: number;
}

export interface ArtifactsCreateTokenResult {
  id: string;
  plaintext: string;
  scope: ArtifactsTokenScope;
  expires_at: string;
}

export interface ArtifactsCommitLogEntry {
  sha: string;
  message?: string;
  author?: string;
  date?: string;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CloudflareArtifactsClientOptions {
  accountId: string;
  apiToken: string;
  namespace?: string;
  apiBaseUrl?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxConflictRetries?: number;
  conflictRetryBaseDelayMs?: number;
}

function parseRetryAfterMs(response: Response, fallbackMs: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (!retryAfter) return fallbackMs;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30_000);
  }
  const parsedDate = Date.parse(retryAfter);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, Math.min(parsedDate - Date.now(), 30_000));
  }
  return fallbackMs;
}

export function normalizeCommitEntries(result: unknown): ArtifactsCommitLogEntry[] {
  const rawList = Array.isArray(result)
    ? result
    : result && typeof result === "object" && Array.isArray((result as Record<string, unknown>).commits)
      ? ((result as Record<string, unknown>).commits as unknown[])
      : [];

  const commits: ArtifactsCommitLogEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const shaCandidate = obj.sha ?? obj.oid ?? obj.hash ?? obj.id;
    if (typeof shaCandidate !== "string" || !/^[0-9a-fA-F]{7,40}$/.test(shaCandidate)) {
      continue;
    }
    const authorField = obj.author;
    const authorName =
      typeof authorField === "string"
        ? authorField
        : authorField && typeof authorField === "object" && typeof (authorField as Record<string, unknown>).name === "string"
          ? ((authorField as Record<string, unknown>).name as string)
          : undefined;
    const dateField =
      typeof obj.date === "string"
        ? obj.date
        : authorField && typeof authorField === "object" && typeof (authorField as Record<string, unknown>).timestamp === "string"
          ? ((authorField as Record<string, unknown>).timestamp as string)
          : undefined;

    commits.push({
      sha: shaCandidate.toLowerCase(),
      message: typeof obj.message === "string" ? obj.message : undefined,
      author: authorName,
      date: dateField,
    });
  }
  return commits;
}

/** Operations Farcast needs from Cloudflare Artifacts (HTTP API or `cf` CLI). */
export interface ArtifactsApi {
  readonly namespace: string;
  createRepo(req: ArtifactsCreateRepoRequest): Promise<ArtifactsCreateRepoResult>;
  importRepo(name: string, req: ArtifactsImportRepoRequest): Promise<ArtifactsCreateRepoResult>;
  forkRepo(source: string, req: ArtifactsForkRepoRequest): Promise<ArtifactsForkRepoResult>;
  getRepo(name: string): Promise<ArtifactsRepoInfo | null>;
  listRepos(query?: ArtifactsListReposQuery): Promise<ArtifactsListReposResult>;
  deleteRepo(name: string): Promise<{ deleted: boolean; id?: string }>;
  getCommitLog(name: string, ref: string, limit?: number): Promise<ArtifactsCommitLogEntry[] | null>;
  createToken(req: ArtifactsCreateTokenRequest): Promise<ArtifactsCreateTokenResult>;
  listTokens(repo: string, state?: ArtifactsTokenState | "all"): Promise<ArtifactsTokenInfo[]>;
  revokeToken(tokenId: string): Promise<boolean>;
  checkReachability(): Promise<{ ok: boolean; detail: string }>;
}

export class CloudflareArtifactsClient implements ArtifactsApi {
  readonly accountId: string;
  readonly namespace: string;
  readonly apiBaseUrl: string;
  private readonly apiToken: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly maxConflictRetries: number;
  private readonly conflictRetryBaseDelayMs: number;

  constructor(options: CloudflareArtifactsClientOptions) {
    if (!options.accountId?.trim()) {
      throw new FarcastError("AUTH_ERROR", "Cloudflare account ID is required");
    }
    if (!options.apiToken?.trim()) {
      throw new FarcastError("AUTH_ERROR", "Cloudflare API token is required");
    }
    this.accountId = options.accountId.trim();
    this.apiToken = options.apiToken.trim();
    this.namespace = (options.namespace ?? "default").trim() || "default";
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.cloudflare.com/client/v4").replace(
      /\/+$/,
      ""
    );
    this.fetchImpl = options.fetch ?? fetch;
    this.sleepImpl = options.sleep ?? defaultSleep;
    this.maxConflictRetries = options.maxConflictRetries ?? 5;
    this.conflictRetryBaseDelayMs = options.conflictRetryBaseDelayMs ?? 500;
  }

  get namespaceBaseUrl(): string {
    return `${this.apiBaseUrl}/accounts/${encodeURIComponent(this.accountId)}/artifacts/namespaces/${encodeURIComponent(this.namespace)}`;
  }

  private async requestJson<T>(
    method: string,
    pathSuffix: string,
    options: {
      body?: unknown;
      retryOnConflict?: boolean;
      allowNotFound?: boolean;
      /** The request creates a repo: a retry's "already exists" means an earlier try created it. */
      createsRepo?: boolean;
    } = {}
  ): Promise<{ status: number; data: CloudflareApiEnvelope<T> | null }> {
    const url = `${this.namespaceBaseUrl}${pathSuffix}`;
    const maxAttempts = options.retryOnConflict ? this.maxConflictRetries + 1 : 1;

    type Result = { status: number; data: CloudflareApiEnvelope<T> | null };
    let conflictDelayMs = 0;
    const result = await poll<Result>(async (attempt) => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.apiToken}`,
      };
      let bodyText: string | undefined;
      if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyText = JSON.stringify(options.body);
      }

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: bodyText,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FarcastError(
          "ARTIFACTS_ERROR",
          redactSecrets(`Cloudflare Artifacts request failed (${method} ${pathSuffix}): ${msg}`, [
            this.apiToken,
          ]),
          { cause: err }
        );
      }

      if (response.status === 204) {
        return { status: 204, data: null };
      }

      const rawText = await response.text();
      if (response.status === 409 && options.retryOnConflict) {
        // Cloudflare answers a create or import with 409 "busy" after it has already made
        // the repo, so the retry then gets [10201] "already exists" for our own repo.
        const alreadyExists = isAlreadyExists(rawText);
        if (alreadyExists && options.createsRepo && attempt > 0) {
          return { status: 409, data: null };
        }
        if (!alreadyExists && attempt < maxAttempts - 1) {
          conflictDelayMs = parseRetryAfterMs(response, this.conflictRetryBaseDelayMs * 2 ** attempt);
          return undefined;
        }
      }

      let envelope: CloudflareApiEnvelope<T> | null = null;
      if (rawText.trim().length > 0) {
        try {
          envelope = JSON.parse(rawText) as CloudflareApiEnvelope<T>;
        } catch {
          envelope = null;
        }
      }

      if (response.status === 404 && options.allowNotFound) {
        return { status: 404, data: envelope };
      }

      if (!response.ok || (envelope && envelope.success === false)) {
        const cfErrors =
          envelope?.errors?.map((e) => `[${e.code}] ${e.message}`).join("; ") ||
          rawText.trim() ||
          `HTTP ${response.status}`;

        const errorCode =
          response.status === 401 || response.status === 403
            ? "AUTH_ERROR"
            : response.status === 404
              ? "NOT_FOUND"
              : "ARTIFACTS_ERROR";

        throw new FarcastError(
          errorCode,
          redactSecrets(
            `Cloudflare Artifacts API error (${method} ${pathSuffix}, status ${response.status}): ${cfErrors}`,
            [this.apiToken]
          ),
          {
            details: {
              status: response.status,
              errors: envelope?.errors ?? [],
            },
          }
        );
      }

      return { status: response.status, data: envelope };
    }, { attempts: maxAttempts, delayMs: () => conflictDelayMs, sleep: this.sleepImpl });
    if (result) return result;

    throw new FarcastError(
      "ARTIFACTS_ERROR",
      redactSecrets(`Cloudflare Artifacts request exhausted retries (${method} ${pathSuffix})`, [
        this.apiToken,
      ])
    );
  }

  async createRepo(req: ArtifactsCreateRepoRequest): Promise<ArtifactsCreateRepoResult> {
    const { status, data } = await this.requestJson<ArtifactsCreateRepoResult>("POST", "/repos", {
      body: req,
      retryOnConflict: true,
      createsRepo: true,
    });
    if (status === 409) return createdRepo(this, req.name);
    if (!data?.result) {
      throw new FarcastError("ARTIFACTS_ERROR", "Cloudflare Artifacts createRepo returned empty result");
    }
    return data.result;
  }

  async importRepo(
    name: string,
    req: ArtifactsImportRepoRequest
  ): Promise<ArtifactsCreateRepoResult> {
    const { status, data } = await this.requestJson<ArtifactsCreateRepoResult>(
      "POST",
      `/repos/${encodeURIComponent(name)}/import`,
      {
        body: req,
        retryOnConflict: true,
        createsRepo: true,
      }
    );
    if (status === 409) return createdRepo(this, name);
    if (!data?.result) {
      throw new FarcastError("ARTIFACTS_ERROR", "Cloudflare Artifacts importRepo returned empty result");
    }
    return data.result;
  }

  async forkRepo(source: string, req: ArtifactsForkRepoRequest): Promise<ArtifactsForkRepoResult> {
    const { status, data } = await this.requestJson<ArtifactsForkRepoResult>(
      "POST",
      `/repos/${encodeURIComponent(source)}/fork`,
      { body: req, retryOnConflict: true, createsRepo: true }
    );
    if (status === 409) return createdRepo(this, req.name);
    if (!data?.result) {
      throw new FarcastError("ARTIFACTS_ERROR", "Cloudflare Artifacts forkRepo returned empty result");
    }
    return data.result;
  }

  async getRepo(name: string): Promise<ArtifactsRepoInfo | null> {
    const { status, data } = await this.requestJson<ArtifactsRepoInfo>(
      "GET",
      `/repos/${encodeURIComponent(name)}`,
      { allowNotFound: true, retryOnConflict: true }
    );
    if (status === 404) return null;
    return data?.result ?? null;
  }

  async listRepos(query: ArtifactsListReposQuery = {}): Promise<ArtifactsListReposResult> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.search) params.set("search", query.search);
    if (query.sort) params.set("sort", query.sort);
    if (query.direction) params.set("direction", query.direction);

    const qs = params.toString();
    const { data } = await this.requestJson<ArtifactsRepoInfo[]>(
      "GET",
      `/repos${qs ? `?${qs}` : ""}`
    );
    return {
      repos: Array.isArray(data?.result) ? data.result : [],
      cursor: data?.result_info?.cursor,
    };
  }

  async deleteRepo(name: string): Promise<{ deleted: boolean; id?: string }> {
    const { status, data } = await this.requestJson<{ id: string }>(
      "DELETE",
      `/repos/${encodeURIComponent(name)}`,
      { allowNotFound: true }
    );
    if (status === 404) {
      return { deleted: false };
    }
    return { deleted: true, id: data?.result?.id };
  }

  async getCommitLog(
    name: string,
    ref: string,
    limit: number = 10
  ): Promise<ArtifactsCommitLogEntry[] | null> {
    const params = new URLSearchParams({ ref, limit: String(limit) });
    const { status, data } = await this.requestJson<unknown>(
      "GET",
      `/repos/${encodeURIComponent(name)}/log?${params.toString()}`,
      { allowNotFound: true, retryOnConflict: true }
    );
    if (status === 404 || !data?.result) {
      return null;
    }
    const commits = normalizeCommitEntries(data.result);
    return commits.length > 0 ? commits : null;
  }

  async createToken(req: ArtifactsCreateTokenRequest): Promise<ArtifactsCreateTokenResult> {
    const { data } = await this.requestJson<ArtifactsCreateTokenResult>("POST", "/tokens", {
      body: req,
      retryOnConflict: true,
    });
    if (!data?.result) {
      throw new FarcastError("ARTIFACTS_ERROR", "Cloudflare Artifacts createToken returned empty result");
    }
    return data.result;
  }

  async listTokens(
    repo: string,
    state: ArtifactsTokenState | "all" = "active"
  ): Promise<ArtifactsTokenInfo[]> {
    const params = new URLSearchParams({ state });
    const { status, data } = await this.requestJson<ArtifactsTokenInfo[]>(
      "GET",
      `/repos/${encodeURIComponent(repo)}/tokens?${params.toString()}`,
      { allowNotFound: true }
    );
    if (status === 404) return [];
    return Array.isArray(data?.result) ? data.result : [];
  }

  async revokeToken(tokenId: string): Promise<boolean> {
    const { status } = await this.requestJson<{ id: string }>(
      "DELETE",
      `/tokens/${encodeURIComponent(tokenId)}`,
      { allowNotFound: true }
    );
    return status !== 404;
  }

  /** Token status from Cloudflare's verify endpoints (account-owned tokens first, then user tokens); null when neither answers. */
  async verifyApiToken(): Promise<{ status: string; expiresOn: string | null } | null> {
    const urls = [
      `${this.apiBaseUrl}/accounts/${encodeURIComponent(this.accountId)}/tokens/verify`,
      `${this.apiBaseUrl}/user/tokens/verify`,
    ];
    for (const url of urls) {
      try {
        const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.apiToken}` } });
        if (!res.ok) continue;
        const body = (await res.json()) as { success?: boolean; result?: { status?: unknown; expires_on?: unknown } };
        const status = body.result?.status;
        if (body.success && typeof status === "string") {
          const expiresOn = body.result?.expires_on;
          return { status, expiresOn: typeof expiresOn === "string" ? expiresOn : null };
        }
      } catch {
        // Try the next endpoint; reachability below still decides the check.
      }
    }
    return null;
  }

  async checkReachability(): Promise<{ ok: boolean; detail: string }> {
    try {
      const res = await this.listRepos({ limit: 1 });
      const reach = `Cloudflare Artifacts reachable with API token (namespace "${this.namespace}", sampled ${res.repos.length} repo(s))`;
      const token = await this.verifyApiToken();
      if (!token) return { ok: true, detail: `${reach}; token status unknown` };
      if (token.status !== "active") return { ok: false, detail: `${reach}; API token status is ${token.status}` };
      if (!token.expiresOn) return { ok: true, detail: `${reach}; token active, no expiry` };
      const daysLeft = Math.floor((Date.parse(token.expiresOn) - Date.now()) / 86_400_000);
      return {
        ok: true,
        detail: `${reach}; token active, expires ${token.expiresOn}${daysLeft < 14 ? ` (in ${daysLeft} days: rotate it soon)` : ""}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        detail: redactSecrets(msg, [this.apiToken]),
      };
    }
  }
}

export interface PrepareRunHandoffParams {
  runId: string;
  repo: string;
  baseBranch: string;
  task?: string;
}

/** What a provider's prepareRun made once for the whole run, handed to each attempt's prepare. */
export interface RunHandoffBaseline {
  repoName: string;
  baseSha: string | null;
}

export interface PrepareHandoffParams {
  attemptId: string;
  runId: string;
  agent: AgentName;
  repo: string;
  baseBranch: string;
  task?: string;
  baseline?: RunHandoffBaseline;
  useNetworkSecret?: boolean;
  networkSecretEnvVar?: string;
  ttlSeconds?: number;
}

export interface CheckResultHeadParams {
  attempt: AttemptRecord;
  repo: string;
  /** GitHub handoff only: throw when the lookup fails instead of reporting the branch as absent. */
  strict?: boolean;
}

export interface CleanupHandoffParams {
  attempt: AttemptRecord;
  repo: string;
  /** GitHub handoff only: delete the branch only while it still points at this commit. */
  expectedSha?: string;
}

export interface CleanupHandoffResult {
  artifactsDeleted: boolean;
  tokensRevoked: number;
}

export interface StaleHandoffRepo {
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface HandoffProvider {
  readonly mode: HandoffMode;
  /** Runs once per run before any attempt's prepare; its result is passed to each as `baseline`. */
  prepareRun?(params: PrepareRunHandoffParams): Promise<RunHandoffBaseline>;
  prepare(params: PrepareHandoffParams): Promise<HandoffCredentials>;
  checkResultHead(params: CheckResultHeadParams): Promise<string | null>;
  mintReadAccess(attempt: AttemptRecord, repo: string, ttlSeconds?: number): Promise<ReadAccess>;
  /** Revokes a read token from mintReadAccess once it is no longer needed (best effort). */
  revokeReadAccess?(access: ReadAccess): Promise<void>;
  cleanup(params: CleanupHandoffParams): Promise<CleanupHandoffResult>;
  /** Deletes what prepareRun made; called once every attempt of the run is cleaned. */
  cleanupRun?(runId: string): Promise<CleanupHandoffResult>;
  listStaleRepos?(maxAgeDays: number): Promise<StaleHandoffRepo[]>;
  deleteRepoByName?(name: string): Promise<boolean>;
}

function artifactsRepoName(prefix: string, id: string, fallback: string): string {
  const cleaned = id
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${prefix}${cleaned || fallback}`.slice(0, 63);
}

export function sanitizeArtifactsRepoName(attemptId: string): string {
  return artifactsRepoName("run-", attemptId, "attempt");
}

/** The run's read-only baseline repo that every attempt repo is forked from. */
export function artifactsBaselineRepoName(runId: string): string {
  return artifactsRepoName("base-", runId, "run");
}

function truncateText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** Repo description shown in Cloudflare. Redacted before truncating: a cut-off token may no longer match a pattern. */
export function artifactsRepoDescription(params: {
  runId: string;
  agent?: AgentName;
  repo: string;
  baseBranch: string;
  task?: string;
}): string {
  const task = redactSecrets(params.task ?? "").replace(/\s+/g, " ").trim();
  const parts = [
    `farcast run ${params.runId}`,
    ...(params.agent ? [params.agent] : []),
    redactSecrets(`${params.repo}@${params.baseBranch}`),
    ...(task ? [truncateText(task, 120)] : []),
  ];
  return truncateText(parts.join(" · "), 200);
}

/**
 * GitHub handoff branch for an attempt. Claude cloud sessions push through a git proxy
 * that only accepts `claude/*` branches, so Claude attempts use that prefix.
 */
export function githubHandoffBranch(agent: AgentName, attemptId: string): string {
  return agent === "claude" ? `claude/farcast-${attemptId}` : `farcast/${attemptId}`;
}

/** Artifacts refuses a push over its per-push size limit with this error. */
function isPushTooLarge(res: { stderr: string; stdout: string }): boolean {
  return /request_too_large|push is [\d.]+ \w+, limit is/i.test(res.stderr + res.stdout);
}

export function toGitHubHttpsUrl(repo: string): string {
  const trimmed = repo.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\x00-\x1f\x7f]/.test(trimmed) || /^(?:ext|fd)::/i.test(trimmed)) {
    throw new FarcastError("USAGE_ERROR", `Invalid repository specification: "${trimmed}"`);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.endsWith(".git") ? trimmed : `${trimmed}.git`;
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    const clean = trimmed.endsWith(".git") ? trimmed : `${trimmed}.git`;
    return `https://github.com/${clean}`;
  }
  return trimmed;
}

function parseLsRemoteSha(stdout: string, branch: string): string | null {
  const targetRef = `refs/heads/${branch}`;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ref] = trimmed.split(/\s+/);
    if (sha && /^[0-9a-fA-F]{40}$/.test(sha) && (!ref || ref === targetRef)) {
      return sha.toLowerCase();
    }
  }
  return null;
}

/** Cloudflare's "repo already exists" error, in an API body or `cf` CLI output. */
export function isAlreadyExists(text: string): boolean {
  return /\b10201\b/.test(text);
}

/** Reads back a repo that an earlier try of a retried create, import or fork already made. */
export async function createdRepo(client: ArtifactsApi, name: string): Promise<ArtifactsCreateRepoResult> {
  const repo = await client.getRepo(name);
  if (!repo) {
    throw new FarcastError("ARTIFACTS_ERROR", `Artifacts repo ${name} was reported as existing but could not be read`);
  }
  // The create token is never used: callers revoke every active token on the repo.
  return { id: repo.id, name: repo.name, description: repo.description, default_branch: repo.default_branch, remote: repo.remote, token: "" };
}

export interface ArtifactsHandoffProviderOptions {
  client: ArtifactsApi;
  config: FarcastConfig;
  runner?: CommandRunner;
}

export class ArtifactsHandoffProvider implements HandoffProvider {
  readonly mode: HandoffMode = "artifacts";
  private readonly client: ArtifactsApi;
  private readonly config: FarcastConfig;
  private readonly runner: CommandRunner;

  constructor(options: ArtifactsHandoffProviderOptions) {
    this.client = options.client;
    this.config = options.config;
    this.runner = options.runner ?? new BunCommandRunner();
  }

  /** Imports (or, for a private repo, seeds) the base branch once per run; attempts fork from it. */
  async prepareRun(params: PrepareRunHandoffParams): Promise<RunHandoffBaseline> {
    const repoName = artifactsBaselineRepoName(params.runId);
    const sourceUrl = toGitHubHttpsUrl(params.repo);
    try {
      if (await this.isPubliclyReadable(sourceUrl)) {
        await this.client.importRepo(repoName, {
          url: sourceUrl,
          branch: params.baseBranch,
          read_only: true,
        });
      } else {
        // Artifacts imports only public repos, and a refused import keeps the name taken with
        // no readable repo behind it. So for a private repo, create an empty repo and push the
        // base branch from this machine with the user's own git credentials (e.g. `gh auth
        // git-credential`). It stays writable: the API cannot make a repo read-only after a push.
        await this.seedFromLocalGit(repoName, sourceUrl, params.baseBranch, artifactsRepoDescription(params));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FarcastError(
        err instanceof FarcastError ? err.code : "ARTIFACTS_ERROR",
        redactSecrets(`Could not prepare the run's Artifacts baseline repo ${repoName}: ${msg}`),
        { cause: err, ...(err instanceof FarcastError && err.details ? { details: err.details } : {}) }
      );
    }
    await this.revokeActiveTokens(repoName);

    let baseSha: string | null = null;
    try {
      const baseLog = await this.client.getCommitLog(repoName, params.baseBranch, 1);
      baseSha = baseLog?.[0]?.sha ?? null;
    } catch {
      baseSha = null;
    }
    return { repoName, baseSha };
  }

  async prepare(params: PrepareHandoffParams): Promise<HandoffCredentials> {
    if (!params.baseline) {
      throw new FarcastError("INTERNAL_ERROR", "Artifacts handoff needs the run's baseline repo: call prepareRun first");
    }
    const repoName = sanitizeArtifactsRepoName(params.attemptId);
    const forked = await this.client.forkRepo(params.baseline.repoName, {
      name: repoName,
      description: artifactsRepoDescription(params),
      read_only: false,
      default_branch_only: true,
    });
    await this.revokeActiveTokens(repoName);

    const ttl =
      params.ttlSeconds ??
      (params.agent === "agy"
        ? this.config.agyTokenTtlSeconds
        : this.config.defaultWriteTokenTtlSeconds);

    const tokenResult = await this.client.createToken({
      repo: repoName,
      scope: "write",
      ttl,
    });

    const expiresAt = tokenResult.expires_at || parseTokenExpiry(tokenResult.plaintext) || undefined;

    return {
      mode: "artifacts",
      repoName,
      remoteUrl: forked.remote,
      writeToken: tokenResult.plaintext,
      tokenId: tokenResult.id,
      expiresAt,
      branch: "result",
      useNetworkSecret: params.useNetworkSecret ?? false,
      ...(params.useNetworkSecret
        ? { networkSecretEnvVar: params.networkSecretEnvVar ?? "ARTIFACTS_TOKEN" }
        : {}),
      baseSha: params.baseline.baseSha,
    };
  }

  /** Least privilege: create, import and fork each return a write token Farcast never uses. */
  private async revokeActiveTokens(repoName: string): Promise<void> {
    try {
      for (const token of await this.client.listTokens(repoName, "active")) {
        await this.client.revokeToken(token.id);
      }
    } catch {
      // Best effort: cleanup revokes any leftovers.
    }
  }

  /** What Cloudflare's importer sees: an anonymous clone check that ignores the user's git config. */
  private async isPubliclyReadable(sourceUrl: string): Promise<boolean> {
    const res = await this.runner.run(["git", "ls-remote", "--", sourceUrl, "HEAD"], {
      env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      timeoutMs: 30_000,
    });
    return res.exitCode === 0;
  }

  private async seedFromLocalGit(
    repoName: string,
    sourceUrl: string,
    baseBranch: string,
    description: string
  ): Promise<ArtifactsCreateRepoResult> {
    const created = await this.client.createRepo({ name: repoName, default_branch: baseBranch, description });
    const seedToken = await this.client.createToken({ repo: repoName, scope: "write", ttl: 900 });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-seed-"));
    const fail = (step: string, res: { stderr: string; stdout: string; exitCode: number }) =>
      new FarcastError(
        "ARTIFACTS_ERROR",
        redactSecrets(
          `Seeding private repo into Artifacts failed at ${step} (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
          [seedToken.plaintext]
        )
      );
    try {
      const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
      let res = await this.runner.run(["git", "init", "--bare", "--quiet", tmpDir], { env: gitEnv });
      if (res.exitCode !== 0) throw fail("git init", res);
      res = await this.runner.run(
        ["git", "-C", tmpDir, "fetch", "--quiet", "--", sourceUrl, `+refs/heads/${baseBranch}:refs/heads/${baseBranch}`],
        { env: gitEnv, timeoutMs: 600_000 }
      );
      if (res.exitCode !== 0) throw fail("git fetch from source", res);
      const push = (rev: string) =>
        this.runner.run(
          ["git", "-C", tmpDir, "push", "--quiet", "--", created.remote, `${rev}:refs/heads/${baseBranch}`],
          { env: { ...gitEnv, ...gitBearerAuthEnv(seedToken.plaintext) }, timeoutMs: 600_000 }
        );
      res = await push(`refs/heads/${baseBranch}`);
      if (res.exitCode === 0) return created;
      if (!isPushTooLarge(res)) throw fail("git push to Artifacts", res);

      // Artifacts caps each push (64 MiB), not the repo: walk the branch's first-parent line
      // oldest to newest in pieces, halving a piece that is still too large. Commit IDs stay
      // GitHub's, which pull and ship rely on.
      res = await this.runner.run(
        ["git", "-C", tmpDir, "rev-list", "--first-parent", "--reverse", `refs/heads/${baseBranch}`],
        { env: gitEnv }
      );
      if (res.exitCode !== 0) throw fail("git rev-list", res);
      const line = res.stdout.split("\n").filter(Boolean);
      let pushed = 0;
      let step = Math.ceil(line.length / 2);
      while (pushed < line.length) {
        const next = Math.min(pushed + step, line.length);
        res = await push(line[next - 1]!);
        if (res.exitCode === 0) {
          pushed = next;
        } else if (isPushTooLarge(res) && step > 1) {
          step = Math.ceil(step / 2);
        } else {
          throw fail(`git push to Artifacts (commit ${next} of ${line.length} on ${baseBranch})`, res);
        }
      }
      return created;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      try {
        await this.client.revokeToken(seedToken.id);
      } catch {
        // Best effort: the seed token expires on its own.
      }
    }
  }

  async checkResultHead(params: CheckResultHeadParams): Promise<string | null> {
    const { attempt } = params;
    const repoName = attempt.artifactsRepo;
    if (!repoName) return null;

    const branch = attempt.handoffBranch || "result";

    try {
      const commits = await this.client.getCommitLog(repoName, branch, 1);
      if (commits && commits[0]?.sha) {
        return commits[0].sha;
      }
    } catch (error) {
      // Fall through to git ls-remote fallback below.
      if (params.strict && !attempt.artifactsRemote) throw error;
    }

    if (!attempt.artifactsRemote) return null;

    // Fallback: mint a short-lived read token (60s) and run `git ls-remote`.
    let ephemeralTokenId: string | null = null;
    let ephemeralPlaintext: string | null = null;
    try {
      const token = await this.client.createToken({
        repo: repoName,
        scope: "read",
        ttl: 60,
      });
      ephemeralTokenId = token.id;
      ephemeralPlaintext = token.plaintext;

      const res = await this.runner.run(
        ["git", "ls-remote", "--", attempt.artifactsRemote, `refs/heads/${branch}`],
        { env: { ...gitBearerAuthEnv(token.plaintext), GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 60_000 }
      );
      if (params.strict && res.exitCode !== 0) throw new Error(res.stderr.trim() || `git ls-remote exited ${res.exitCode}`);
      if (res.exitCode !== 0) return null;
      return parseLsRemoteSha(res.stdout, branch);
    } catch (error) {
      if (params.strict) throw new FarcastError("UNAVAILABLE", redactSecrets(
        `Cannot check Artifacts handoff: ${error instanceof Error ? error.message : String(error)}`, [ephemeralPlaintext]
      ));
      return null;
    } finally {
      if (ephemeralTokenId) {
        try {
          await this.client.revokeToken(ephemeralTokenId);
        } catch {
          // Best-effort revocation for short-lived check token.
        }
      }
      ephemeralPlaintext = null;
      void ephemeralPlaintext;
    }
  }

  async mintReadAccess(
    attempt: AttemptRecord,
    _repo: string,
    ttlSeconds?: number
  ): Promise<ReadAccess> {
    if (!attempt.artifactsRepo || !attempt.artifactsRemote) {
      throw new FarcastError(
        "ARTIFACTS_ERROR",
        `Attempt "${attempt.id}" does not have an Artifacts repository configured`
      );
    }

    const token = await this.client.createToken({
      repo: attempt.artifactsRepo,
      scope: "read",
      ttl: ttlSeconds ?? this.config.defaultReadTokenTtlSeconds,
    });

    return {
      remoteUrl: attempt.artifactsRemote,
      readToken: token.plaintext,
      tokenId: token.id,
      branch: attempt.handoffBranch || "result",
    };
  }

  async revokeReadAccess(access: ReadAccess): Promise<void> {
    if (!access.tokenId) return;
    try {
      await this.client.revokeToken(access.tokenId);
    } catch {
      // Best effort: the token still expires on its own TTL.
    }
  }

  async cleanup(params: CleanupHandoffParams): Promise<CleanupHandoffResult> {
    const repoName = params.attempt.artifactsRepo;
    if (!repoName) {
      return { artifactsDeleted: false, tokensRevoked: 0 };
    }
    return this.revokeAndDeleteRepo(repoName, params.attempt.artifactsTokenId);
  }

  async cleanupRun(runId: string): Promise<CleanupHandoffResult> {
    return this.revokeAndDeleteRepo(artifactsBaselineRepoName(runId));
  }

  private async revokeAndDeleteRepo(
    repoName: string,
    knownTokenId?: string | null
  ): Promise<CleanupHandoffResult> {
    // Each step runs even if an earlier one fails, so one API error never leaves
    // the attempt's write token live or its repo behind.
    const errors: string[] = [];
    const attemptStep = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await fn();
      } catch (err) {
        errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    };

    const revokedIds = new Set<string>();
    const tokenIds = new Set(
      ((await attemptStep("list tokens", () => this.client.listTokens(repoName, "active"))) ?? []).map(
        (token) => token.id
      )
    );
    if (knownTokenId) tokenIds.add(knownTokenId);
    for (const id of tokenIds) {
      if (await attemptStep(`revoke token ${id}`, () => this.client.revokeToken(id))) revokedIds.add(id);
    }

    const del = await attemptStep("delete repo", () => this.client.deleteRepo(repoName));

    if (errors.length > 0) {
      throw new FarcastError(
        "ARTIFACTS_ERROR",
        `Artifacts cleanup for ${repoName} incomplete (${revokedIds.size} token(s) revoked, repo ${del?.deleted ? "deleted" : "not deleted"}): ${errors.join("; ")}`
      );
    }
    return {
      artifactsDeleted: del?.deleted ?? false,
      tokensRevoked: revokedIds.size,
    };
  }

  async listStaleRepos(maxAgeDays: number): Promise<StaleHandoffRepo[]> {
    const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const stale: StaleHandoffRepo[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 50; page++) {
      const res = await this.client.listRepos({
        limit: 100,
        cursor,
        sort: "updated_at",
        direction: "asc",
      });

      for (const repo of res.repos) {
        if (!/^(?:run|base)-/.test(repo.name)) continue;
        const ts = Date.parse(repo.updated_at || repo.created_at);
        if (Number.isFinite(ts) && ts < cutoffMs) {
          stale.push({
            name: repo.name,
            createdAt: repo.created_at,
            updatedAt: repo.updated_at,
          });
        }
      }

      if (!res.cursor || res.repos.length === 0) break;
      cursor = res.cursor;
    }

    return stale;
  }

  async deleteRepoByName(name: string): Promise<boolean> {
    return (await this.revokeAndDeleteRepo(name)).artifactsDeleted;
  }
}

export class GitHubHandoffProvider implements HandoffProvider {
  readonly mode: HandoffMode = "github";
  private readonly runner: CommandRunner;
  private emptyGitDir: string | null = null;

  constructor(runner: CommandRunner = new BunCommandRunner()) {
    this.runner = runner;
  }

  async prepare(params: PrepareHandoffParams): Promise<HandoffCredentials> {
    const remoteUrl = toGitHubHttpsUrl(params.repo);
    const branch = githubHandoffBranch(params.agent, params.attemptId);

    // Fail before launching: an agent given an unreachable repo or a missing base can never push.
    let res: CommandResult;
    try {
      res = await this.runner.run(
        ["git", "ls-remote", "--", remoteUrl, `refs/heads/${params.baseBranch}`],
        { env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, timeoutMs: 60_000 }
      );
    } catch (err) {
      throw new FarcastError(
        "UNAVAILABLE",
        redactSecrets(`Could not run git ls-remote for ${remoteUrl}: ${err instanceof Error ? err.message : String(err)}`)
      );
    }
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim() || (res.timedOut ? "timed out" : `exit ${res.exitCode}`);
      throw new FarcastError(
        /not found|does not exist/i.test(detail) ? "NOT_FOUND" : "UNAVAILABLE",
        redactSecrets(
          `Cannot reach GitHub repo ${remoteUrl} (check the repo name and your git/gh login): ${detail}`
        )
      );
    }
    const baseSha = parseLsRemoteSha(res.stdout, params.baseBranch);
    if (!baseSha) {
      throw new FarcastError(
        "NOT_FOUND",
        redactSecrets(`Base branch "${params.baseBranch}" does not exist in ${remoteUrl}`)
      );
    }

    return {
      mode: "github",
      repoName: null,
      remoteUrl,
      branch,
      baseSha,
    };
  }

  async checkResultHead(params: CheckResultHeadParams): Promise<string | null> {
    const remoteUrl = toGitHubHttpsUrl(params.repo);
    const branch = params.attempt.handoffBranch;
    let res: CommandResult;
    try {
      res = await this.runner.run(["git", "ls-remote", "--", remoteUrl, `refs/heads/${branch}`], {
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        timeoutMs: 60_000,
      });
    } catch (err) {
      if (!params.strict) throw err;
      throw new FarcastError(
        "UNAVAILABLE",
        redactSecrets(`Could not run git ls-remote for ${remoteUrl}: ${err instanceof Error ? err.message : String(err)}`)
      );
    }
    if (res.exitCode !== 0) {
      if (!params.strict) return null;
      const detail = (res.stderr || res.stdout).trim() || (res.timedOut ? "timed out" : `exit ${res.exitCode}`);
      throw new FarcastError(
        "UNAVAILABLE",
        redactSecrets(`Could not read handoff branch "${branch}" from ${remoteUrl}: ${detail}`)
      );
    }
    return parseLsRemoteSha(res.stdout, branch);
  }

  async mintReadAccess(attempt: AttemptRecord, repo: string): Promise<ReadAccess> {
    return {
      remoteUrl: toGitHubHttpsUrl(repo),
      branch: attempt.handoffBranch,
    };
  }

  /**
   * `git push --delete` needs a repository but uses nothing from it, so run it against a private
   * empty one: clean and gc may run outside any checkout.
   */
  private async ensureEmptyGitDir(): Promise<string> {
    if (this.emptyGitDir) return this.emptyGitDir;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-push-"));
    process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    const res = await this.runner.run(["git", "init", "--bare", "-q", dir], { env: { LC_ALL: "C" } });
    if (res.exitCode !== 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to initialize a scratch git directory: ${res.stderr.trim() || `exit ${res.exitCode}`}`)
      );
    }
    this.emptyGitDir = dir;
    return dir;
  }

  async cleanup(params: CleanupHandoffParams): Promise<CleanupHandoffResult> {
    const remoteUrl = toGitHubHttpsUrl(params.repo);
    const branch = params.attempt.handoffBranch;
    const ref = `refs/heads/${branch}`;
    const gitDir = await this.ensureEmptyGitDir();
    const res = await this.runner.run(
      [
        "git",
        `--git-dir=${gitDir}`,
        "-c",
        "core.hooksPath=/dev/null",
        "push",
        "--no-verify",
        ...(params.expectedSha ? [`--force-with-lease=${ref}:${params.expectedSha}`] : []),
        "--delete",
        "--",
        remoteUrl,
        ref,
      ],
      { env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, timeoutMs: 60_000 }
    );
    if (res.exitCode === 0) return { artifactsDeleted: true, tokensRevoked: 0 };
    // An already-deleted branch is fine; anything else (auth, network, a stale lease) must be retried.
    if (/remote ref does not exist/i.test(res.stderr)) return { artifactsDeleted: false, tokensRevoked: 0 };
    throw new FarcastError(
      "GIT_ERROR",
      redactSecrets(`Failed to delete GitHub handoff branch "${branch}": ${res.stderr.trim() || `exit ${res.exitCode}`}`)
    );
  }
}
