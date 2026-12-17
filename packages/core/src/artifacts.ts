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

      if (response.status === 409 && options.retryOnConflict && attempt < maxAttempts - 1) {
        conflictDelayMs = parseRetryAfterMs(response, this.conflictRetryBaseDelayMs * 2 ** attempt);
        return undefined;
      }

      if (response.status === 204) {
        return { status: 204, data: null };
      }

      let envelope: CloudflareApiEnvelope<T> | null = null;
      const rawText = await response.text();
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
    const { data } = await this.requestJson<ArtifactsCreateRepoResult>("POST", "/repos", {
      body: req,
    });
    if (!data?.result) {
      throw new FarcastError("ARTIFACTS_ERROR", "Cloudflare Artifacts createRepo returned empty result");
    }
    return data.result;
  }

  async importRepo(
    name: string,
    req: ArtifactsImportRepoRequest
  ): Promise<ArtifactsCreateRepoResult> {
    const { data } = await this.requestJson<ArtifactsCreateRepoResult>(
      "POST",
      `/repos/${encodeURIComponent(name)}/import`,
      {
        body: req,
        retryOnConflict: true,
      }
    );
    if (!data?.result) {
      throw new FarcastError("ARTIFACTS_ERROR", "Cloudflare Artifacts importRepo returned empty result");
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

  async checkReachability(): Promise<{ ok: boolean; detail: string }> {
    try {
      const res = await this.listRepos({ limit: 1 });
      return {
        ok: true,
        detail: `Cloudflare Artifacts reachable (namespace "${this.namespace}", sampled ${res.repos.length} repo(s))`,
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

export interface PrepareHandoffParams {
  attemptId: string;
  runId: string;
  agent: AgentName;
  repo: string;
  baseBranch: string;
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
  prepare(params: PrepareHandoffParams): Promise<HandoffCredentials>;
  checkResultHead(params: CheckResultHeadParams): Promise<string | null>;
  mintReadAccess(attempt: AttemptRecord, repo: string, ttlSeconds?: number): Promise<ReadAccess>;
  /** Revokes a read token from mintReadAccess once it is no longer needed (best effort). */
  revokeReadAccess?(access: ReadAccess): Promise<void>;
  cleanup(params: CleanupHandoffParams): Promise<CleanupHandoffResult>;
  listStaleRepos?(maxAgeDays: number): Promise<StaleHandoffRepo[]>;
  deleteRepoByName?(name: string): Promise<boolean>;
}

export function sanitizeArtifactsRepoName(attemptId: string): string {
  const cleaned = attemptId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `run-${cleaned || "attempt"}`;
}

/**
 * GitHub handoff branch for an attempt. Claude cloud sessions push through a git proxy
 * that only accepts `claude/*` branches, so Claude attempts use that prefix.
 */
export function githubHandoffBranch(agent: AgentName, attemptId: string): string {
  return agent === "claude" ? `claude/farcast-${attemptId}` : `farcast/${attemptId}`;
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

function isPrivateImportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\[10106\]|requires authentication|Only public repositories can be imported/i.test(msg);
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

  async prepare(params: PrepareHandoffParams): Promise<HandoffCredentials> {
    const repoName = sanitizeArtifactsRepoName(params.attemptId);
    const sourceUrl = toGitHubHttpsUrl(params.repo);

    let imported: ArtifactsCreateRepoResult;
    try {
      imported = await this.client.importRepo(repoName, {
        url: sourceUrl,
        branch: params.baseBranch,
      });
    } catch (err) {
      // Artifacts can only import public repositories. For private ones, create an
      // empty repo and push the base branch from this machine with the user's own
      // git credentials (e.g. `gh auth git-credential`).
      if (!isPrivateImportError(err)) throw err;
      imported = await this.seedFromLocalGit(repoName, sourceUrl, params.baseBranch);
    }

    // Least privilege: import returns a write token Farcast never uses, so revoke it
    // before minting the attempt's own short-lived token. The repo is new, so every
    // active token at this point came from the import.
    try {
      for (const token of await this.client.listTokens(repoName, "active")) {
        await this.client.revokeToken(token.id);
      }
    } catch {
      // Best effort: cleanup revokes any leftovers.
    }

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

    let baseSha: string | null = null;
    try {
      const baseLog = await this.client.getCommitLog(repoName, params.baseBranch, 1);
      baseSha = baseLog?.[0]?.sha ?? null;
    } catch {
      baseSha = null;
    }

    const expiresAt = tokenResult.expires_at || parseTokenExpiry(tokenResult.plaintext) || undefined;

    return {
      mode: "artifacts",
      repoName,
      remoteUrl: imported.remote,
      writeToken: tokenResult.plaintext,
      tokenId: tokenResult.id,
      expiresAt,
      branch: "result",
      useNetworkSecret: params.useNetworkSecret ?? false,
      ...(params.useNetworkSecret
        ? { networkSecretEnvVar: params.networkSecretEnvVar ?? "ARTIFACTS_TOKEN" }
        : {}),
      baseSha,
    };
  }

  private async seedFromLocalGit(
    repoName: string,
    sourceUrl: string,
    baseBranch: string
  ): Promise<ArtifactsCreateRepoResult> {
    const created = await this.client.createRepo({ name: repoName, default_branch: baseBranch });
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
      res = await this.runner.run(
        ["git", "-C", tmpDir, "push", "--quiet", "--", created.remote, `refs/heads/${baseBranch}:refs/heads/${baseBranch}`],
        { env: { ...gitEnv, ...gitBearerAuthEnv(seedToken.plaintext) }, timeoutMs: 600_000 }
      );
      if (res.exitCode !== 0) throw fail("git push to Artifacts", res);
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
    } catch {
      // Fall through to git ls-remote fallback below.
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
        { env: gitBearerAuthEnv(token.plaintext) }
      );
      if (res.exitCode !== 0) return null;
      return parseLsRemoteSha(res.stdout, branch);
    } catch {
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
        if (!repo.name.startsWith("run-")) continue;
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
