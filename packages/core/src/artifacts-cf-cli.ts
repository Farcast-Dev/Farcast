import {
  createdRepo,
  isAlreadyExists,
  normalizeCommitEntries,
  type ArtifactsApi,
  type ArtifactsCommitLogEntry,
  type ArtifactsCreateRepoRequest,
  type ArtifactsCreateRepoResult,
  type ArtifactsCreateTokenRequest,
  type ArtifactsCreateTokenResult,
  type ArtifactsForkRepoRequest,
  type ArtifactsForkRepoResult,
  type ArtifactsImportRepoRequest,
  type ArtifactsListReposQuery,
  type ArtifactsListReposResult,
  type ArtifactsRepoInfo,
  type ArtifactsTokenInfo,
  type ArtifactsTokenState,
} from "./artifacts.ts";
import { BunCommandRunner, type CommandRunner } from "./exec.ts";
import { redactSecrets } from "./redact.ts";
import { defaultSleep, exponentialBackoff, poll } from "./retry.ts";
import { FarcastError } from "./types.ts";

export interface CfCliArtifactsClientOptions {
  namespace?: string;
  /** Passed to `cf` as CLOUDFLARE_ACCOUNT_ID when set; otherwise `cf` uses its own default account. */
  accountId?: string | null;
  /** Named `cf auth` profile (`--profile`). */
  profile?: string;
  binary?: string;
  runner?: CommandRunner;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  maxConflictRetries?: number;
  conflictRetryBaseDelayMs?: number;
}

interface CfResult<T> {
  status: number;
  data: T | null;
  resultInfo: Record<string, unknown> | null;
}

/** Extracts the HTTP status from `cf` error output such as `404 Not Found · HTTP /accounts/...`. */
export function parseCfErrorStatus(stderr: string): number | null {
  const match = stderr.match(/\b([1-5]\d{2})\b[^\n]*·\s*HTTP\b/);
  return match ? Number(match[1]) : null;
}

/** Extracts the `[code] message` lines from `cf` error output. */
export function parseCfErrorMessage(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.replace(/^[│┌└\s]+/, "").trim())
    .filter((line) => line.length > 0 && !/^(APIError|Error)$/.test(line));
  return lines.join("; ") || "unknown error";
}

function parseResultInfo(stderr: string): Record<string, unknown> | null {
  const match = stderr.match(/^result_info:\s*(\{.*\})\s*$/m);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Cloudflare Artifacts client that runs the official `cf` CLI, so Farcast can use
 * the `cf auth login` session instead of a stored API token.
 */
export class CfCliArtifactsClient implements ArtifactsApi {
  readonly namespace: string;
  private readonly accountId: string | null;
  private readonly profile: string | undefined;
  private readonly binary: string;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly maxConflictRetries: number;
  private readonly conflictRetryBaseDelayMs: number;

  constructor(options: CfCliArtifactsClientOptions = {}) {
    this.namespace = (options.namespace ?? "default").trim() || "default";
    this.accountId = options.accountId?.trim() || null;
    this.profile = options.profile?.trim() || undefined;
    this.binary = options.binary ?? "cf";
    this.runner = options.runner ?? new BunCommandRunner();
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.sleepImpl = options.sleep ?? defaultSleep;
    this.maxConflictRetries = options.maxConflictRetries ?? 5;
    this.conflictRetryBaseDelayMs = options.conflictRetryBaseDelayMs ?? 500;
  }

  private async run<T>(
    args: string[],
    options: { allowNotFound?: boolean; retryOnConflict?: boolean; createsRepo?: boolean; secrets?: string[] } = {}
  ): Promise<CfResult<T>> {
    const cmd = [this.binary, "artifacts", "namespaces", ...args];
    if (this.profile) cmd.push("--profile", this.profile);
    const label = `cf artifacts namespaces ${args[0]} ${args[1] ?? ""}`.trim();
    const maxAttempts = options.retryOnConflict ? this.maxConflictRetries + 1 : 1;

    const result = await poll<CfResult<T>>(async (attempt) => {
      const res = await this.runner.run(cmd, {
        timeoutMs: this.timeoutMs,
        env: this.accountId ? { CLOUDFLARE_ACCOUNT_ID: this.accountId } : undefined,
      });

      if (res.timedOut) {
        throw new FarcastError("ARTIFACTS_ERROR", `${label} timed out after ${this.timeoutMs}ms`);
      }

      if (res.exitCode === 0) {
        const text = res.stdout.trim();
        let data: T | null = null;
        if (text) {
          try {
            data = JSON.parse(text) as T;
          } catch {
            throw new FarcastError(
              "ARTIFACTS_ERROR",
              redactSecrets(`${label} returned non-JSON output: ${text.slice(0, 200)}`, options.secrets)
            );
          }
        }
        return { status: 200, data, resultInfo: parseResultInfo(res.stderr) };
      }

      const status = parseCfErrorStatus(res.stderr);
      const alreadyExists = status === 409 && isAlreadyExists(res.stderr);
      if (alreadyExists && options.createsRepo && attempt > 0) {
        return { status: 409, data: null, resultInfo: null };
      }
      if (status === 409 && !alreadyExists && attempt < maxAttempts - 1) return undefined;
      if (status === 404 && options.allowNotFound) {
        return { status: 404, data: null, resultInfo: null };
      }

      const message = parseCfErrorMessage(res.stderr || res.stdout);
      const notLoggedIn = /not (logged|signed) in|cf auth login|unauthenticated/i.test(message);
      const code =
        status === 401 || status === 403 || notLoggedIn
          ? "AUTH_ERROR"
          : status === 404
            ? "NOT_FOUND"
            : "ARTIFACTS_ERROR";
      throw new FarcastError(
        code,
        redactSecrets(
          `${label} failed (exit ${res.exitCode}${status ? `, status ${status}` : ""}): ${message}`,
          options.secrets
        ),
        { details: { status, exitCode: res.exitCode } }
      );
    }, {
      attempts: maxAttempts,
      delayMs: exponentialBackoff(this.conflictRetryBaseDelayMs),
      sleep: this.sleepImpl,
    });
    if (!result) throw new FarcastError("ARTIFACTS_ERROR", `${label} exhausted conflict retries`);
    return result;
  }

  async createRepo(req: ArtifactsCreateRepoRequest): Promise<ArtifactsCreateRepoResult> {
    const { status, data } = await this.run<ArtifactsCreateRepoResult>(
      ["repos", "create", this.namespace, "--body", JSON.stringify(req)],
      { retryOnConflict: true, createsRepo: true }
    );
    if (status === 409) return createdRepo(this, req.name);
    if (!data?.remote) {
      throw new FarcastError("ARTIFACTS_ERROR", "cf artifacts repos create returned empty result");
    }
    return data;
  }

  async importRepo(name: string, req: ArtifactsImportRepoRequest): Promise<ArtifactsCreateRepoResult> {
    const { status, data } = await this.run<ArtifactsCreateRepoResult>(
      ["repos", "import", name, "--namespace", this.namespace, "--body", JSON.stringify(req)],
      { retryOnConflict: true, createsRepo: true }
    );
    if (status === 409) return createdRepo(this, name);
    if (!data) {
      throw new FarcastError("ARTIFACTS_ERROR", "cf artifacts repos import returned empty result");
    }
    return data;
  }

  /** The positional argument is the source repo; the new repo's name goes in `--body`. */
  async forkRepo(source: string, req: ArtifactsForkRepoRequest): Promise<ArtifactsForkRepoResult> {
    const { status, data } = await this.run<ArtifactsForkRepoResult>(
      ["repos", "fork", source, "--namespace", this.namespace, "--body", JSON.stringify(req)],
      { retryOnConflict: true, createsRepo: true }
    );
    if (status === 409) return createdRepo(this, req.name);
    if (!data?.remote) {
      throw new FarcastError("ARTIFACTS_ERROR", "cf artifacts repos fork returned empty result");
    }
    return data;
  }

  async getRepo(name: string): Promise<ArtifactsRepoInfo | null> {
    const { status, data } = await this.run<ArtifactsRepoInfo>(
      ["repos", "get", name, "--namespace", this.namespace],
      { allowNotFound: true, retryOnConflict: true }
    );
    return status === 404 ? null : data;
  }

  async listRepos(query: ArtifactsListReposQuery = {}): Promise<ArtifactsListReposResult> {
    const args = ["repos", "list", "--namespace", this.namespace];
    if (query.limit !== undefined) args.push("--limit", String(query.limit));
    if (query.cursor) args.push("--cursor", query.cursor);
    if (query.search) args.push("--search", query.search);
    if (query.sort) args.push("--sort", query.sort);
    if (query.direction) args.push("--direction", query.direction);
    const { data, resultInfo } = await this.run<ArtifactsRepoInfo[]>(args);
    const cursor = typeof resultInfo?.cursor === "string" && resultInfo.cursor ? resultInfo.cursor : undefined;
    return { repos: Array.isArray(data) ? data : [], cursor };
  }

  async deleteRepo(name: string): Promise<{ deleted: boolean; id?: string }> {
    const { status, data } = await this.run<{ id?: string }>(
      ["repos", "delete", name, "--namespace", this.namespace, "--force"],
      { allowNotFound: true }
    );
    if (status === 404) return { deleted: false };
    return { deleted: true, id: data?.id };
  }

  async getCommitLog(name: string, ref: string, limit: number = 10): Promise<ArtifactsCommitLogEntry[] | null> {
    const { status, data } = await this.run<unknown>(
      ["repos", "logs", "get", name, "--namespace", this.namespace, "--ref", ref, "--limit", String(limit)],
      { allowNotFound: true, retryOnConflict: true }
    );
    if (status === 404 || !data) return null;
    const commits = normalizeCommitEntries(data);
    return commits.length > 0 ? commits : null;
  }

  async createToken(req: ArtifactsCreateTokenRequest): Promise<ArtifactsCreateTokenResult> {
    const { data } = await this.run<ArtifactsCreateTokenResult>(
      ["tokens", "create", this.namespace, "--body", JSON.stringify(req)],
      { retryOnConflict: true }
    );
    if (!data?.plaintext) {
      throw new FarcastError("ARTIFACTS_ERROR", "cf artifacts tokens create returned empty result");
    }
    return data;
  }

  async listTokens(repo: string, state: ArtifactsTokenState | "all" = "active"): Promise<ArtifactsTokenInfo[]> {
    const tokens: ArtifactsTokenInfo[] = [];
    for (let page = 1; page <= 20; page++) {
      const { status, data, resultInfo } = await this.run<ArtifactsTokenInfo[]>(
        [
          "repos", "tokens", "list",
          "--namespace", this.namespace,
          "--name", repo,
          "--state", state,
          "--page", String(page),
          "--per-page", "100",
        ],
        { allowNotFound: true }
      );
      if (status === 404 || !Array.isArray(data)) break;
      tokens.push(...data);
      const totalPages = Number(resultInfo?.total_pages ?? 1);
      if (data.length === 0 || !Number.isFinite(totalPages) || page >= totalPages) break;
    }
    return tokens;
  }

  async revokeToken(tokenId: string): Promise<boolean> {
    const { status } = await this.run<{ id: string }>(
      ["tokens", "revoke", tokenId, "--namespace", this.namespace, "--force"],
      { allowNotFound: true }
    );
    return status !== 404;
  }

  async checkReachability(): Promise<{ ok: boolean; detail: string }> {
    try {
      const res = await this.listRepos({ limit: 1 });
      return {
        ok: true,
        detail: `Cloudflare Artifacts reachable via cf CLI login (namespace "${this.namespace}", sampled ${res.repos.length} repo(s)); that login can act on your whole account, so a dedicated Artifacts-only API token is recommended (setup.md)`,
      };
    } catch (err) {
      return { ok: false, detail: redactSecrets(err instanceof Error ? err.message : String(err)) };
    }
  }
}
