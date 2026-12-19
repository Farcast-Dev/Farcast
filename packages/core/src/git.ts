import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunCommandRunner, type CommandRunner } from "./exec.ts";
import { redactSecrets } from "./redact.ts";
import {
  FarcastError,
  type AttemptRecord,
  type ReadAccess,
  type RunRecord,
} from "./types.ts";

export interface PullResultParams {
  run: RunRecord;
  attempt: AttemptRecord;
  readAccess: ReadAccess;
  worktreesDir: string;
  multiAgent: boolean;
  /** Replace an existing checkout even when it holds uncommitted changes or local commits. */
  force?: boolean;
}

export interface PulledWorktreeResult {
  worktreePath: string;
  resultSha: string;
  branch: string;
}

export interface ComputeDiffStatsParams {
  worktreePath: string;
  baseRef: string;
  resultSha?: string;
}

export interface DiffStatsResult {
  filesChanged: number;
  insertions: number;
  deletions: number;
  statSummary: string;
  files: Array<{ path: string; insertions: number; deletions: number }>;
  commitCount: number;
}

export interface ComputeFileDiffParams extends ComputeDiffStatsParams {
  file: string;
  maxBytes: number;
}

export interface FileDiffResult {
  patch: string;
  truncated: boolean;
}

export interface ShipDraftPrParams {
  expectedSha?: string;
  worktreePath: string;
  repo: string;
  baseBranch: string;
  branchName: string;
  title: string;
  body: string;
  draft?: boolean;
}

export interface ShipDraftPrResult {
  branch: string;
  prUrl: string;
}

export function assertSafeGitRemote(repo: string): string {
  const trimmed = repo.trim();
  if (!trimmed) {
    throw new FarcastError("USAGE_ERROR", "Repository specification cannot be empty");
  }
  if (trimmed.startsWith("-")) {
    throw new FarcastError("USAGE_ERROR", `Invalid repository specification: "${trimmed}"`);
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new FarcastError("USAGE_ERROR", "Repository specification contains invalid control characters");
  }
  if (/^(?:ext|fd)::/i.test(trimmed)) {
    throw new FarcastError("USAGE_ERROR", "Unsupported git remote protocol");
  }
  return trimmed;
}

/** True when two commit IDs name the same commit; agents may print an abbreviated or upper-case SHA. */
export function sameSha(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x.length <= y.length ? y.startsWith(x) : x.startsWith(y);
}

export function assertSafeGitRef(ref: string, label = "git ref"): string {
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new FarcastError("USAGE_ERROR", `${label} cannot be empty`);
  }
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    /[\x00-\x1f\x7f\s~^:?*[\]\\]/.test(trimmed)
  ) {
    throw new FarcastError("USAGE_ERROR", `Invalid ${label}: "${trimmed}"`);
  }
  return trimmed;
}

/** Validates a repo-relative file path used as a git pathspec. */
export function assertSafeRepoPath(file: string): string {
  const normalized = path.posix.normalize(file);
  if (
    !file ||
    file.length > 4096 ||
    file.startsWith("-") ||
    file.startsWith(":") ||
    /[\0\r\n\\]/.test(file) ||
    path.posix.isAbsolute(file) ||
    file.split("/").includes("..") ||
    normalized === "." ||
    normalized.startsWith("../")
  ) {
    throw new FarcastError("USAGE_ERROR", "Use a repo-relative file path without '..' or a leading '-'");
  }
  return normalized;
}

export function normalizeRepoRemote(repo: string): string {
  const trimmed = assertSafeGitRemote(repo);

  // Local paths (for local testing or file:// URLs)
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("file://") ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return trimmed;
  }

  // Full remote URLs (https, http, ssh, git@...)
  if (/^(?:https?:\/\/|ssh:\/\/|git@)/i.test(trimmed)) {
    return trimmed;
  }

  // GitHub owner/repo shorthand
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(trimmed)) {
    return `https://github.com/${trimmed.endsWith(".git") ? trimmed : `${trimmed}.git`}`;
  }

  return trimmed;
}

export function toGitHubOwnerRepo(repo: string): string {
  const trimmed = repo.trim();
  const httpsMatch = trimmed.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  if (httpsMatch?.[1]) return httpsMatch[1];

  const sshMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (sshMatch?.[1]) return sshMatch[1];

  return trimmed.replace(/\.git$/, "");
}

/** Normalizes a repo spec or remote URL (GitHub https/ssh forms, or any other remote) for comparison. */
function normalizeRepoIdentity(value: string): string {
  const trimmed = value.trim();
  const gh = trimmed.match(
    /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|(?:[^@/\s:]+@)?github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i
  );
  const id = gh?.[1] ?? trimmed.replace(/\/+$/, "").replace(/\.git$/i, "");
  return id.toLowerCase();
}

/**
 * Turns a checkout's origin URL into a `--repo` value: `owner/repo` for GitHub remotes, otherwise
 * the URL without its password (and, for http(s), without its username), so a credential embedded
 * in origin is never stored. URLs with a query string or fragment are rejected.
 */
export function repoFromOriginUrl(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  const invalid = (reason: string) =>
    new FarcastError("USAGE_ERROR", `Cannot use origin remote as --repo (${reason}); pass --repo <owner/repo>`);

  if (/[?#]/.test(trimmed)) throw invalid("URL has a query string or fragment");
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw invalid("malformed URL");
    }
    if (url.hostname.toLowerCase() === "github.com") return gitHubOwnerRepoFromPath(url.pathname, invalid);
    url.password = "";
    if (url.protocol === "http:" || url.protocol === "https:") url.username = "";
    return url.toString();
  }

  // scp-style `[user@]host:path`: a `:` or a second `@` in the userinfo (before the last `@` ahead of
  // the first slash) means a password, e.g. `user:p@ss@host:o/r.git`.
  const head = trimmed.split("/")[0] ?? "";
  const at = head.lastIndexOf("@");
  if (at >= 0 && /[:@]/.test(head.slice(0, at))) throw invalid("remote embeds a password");
  // A local path (no colon before the first slash) is returned as is.
  const scp = trimmed.match(/^(?:([^@/\s]+)@)?([^@/\s:]+):(?!\/\/)(.*)$/);
  if (scp?.[2]?.toLowerCase() === "github.com") return gitHubOwnerRepoFromPath(scp[3] ?? "", invalid);
  return trimmed;
}

function gitHubOwnerRepoFromPath(pathname: string, invalid: (reason: string) => FarcastError): string {
  const parts = pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  const [owner, repo] = parts;
  if (
    parts.length !== 2 ||
    !owner ||
    !repo ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(repo) ||
    repo === "." ||
    repo === ".."
  ) {
    throw invalid("not a GitHub owner/repo path");
  }
  return `${owner}/${repo}`;
}

/** True when `remoteUrl` (e.g. a checkout's origin) points at the same repository as `repo`. */
export function remoteMatchesRepo(remoteUrl: string, repo: string): boolean {
  const remote = normalizeRepoIdentity(remoteUrl);
  return remote.length > 0 && remote === normalizeRepoIdentity(repo);
}

export function toRepoSlug(repo: string): string {
  const trimmed = repo.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const ghMatch = trimmed.match(/(?:github\.com[:/])([^/]+\/[^/]+)$/i);
  const raw = ghMatch?.[1]
    ? ghMatch[1]
    : trimmed.includes("/") || trimmed.includes("\\")
      ? trimmed.split(/[\\/]/).slice(-2).join("-")
      : trimmed;

  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");

  if (!slug || slug === "." || slug === "..") {
    return "repo";
  }
  return slug;
}

/**
 * Git auth passed through GIT_CONFIG_COUNT env vars (git 2.31+), never `-c` argv:
 * process arguments are world-readable via /proc/<pid>/cmdline, the environment is not.
 */
export function gitBearerAuthEnv(token?: string): Record<string, string> {
  if (!token) return {};
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.extraHeader",
    GIT_CONFIG_VALUE_1: `Authorization: Bearer ${token}`,
  };
}

/** Git commands run inside an agent's checkout never execute its hooks or fsmonitor. */
function safeWorktreeGit(worktreePath: string): string[] {
  return ["git", "-C", worktreePath, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
}

/** Ignore global/system config so the result's .gitattributes cannot select a user filter driver. */
const ISOLATED_GIT_CONFIG_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

export interface GitWorktreeManagerOptions {
  reposCacheDir: string;
}

export class GitWorktreeManager {
  private readonly runner: CommandRunner;
  private readonly reposCacheDir: string;
  private excludesFileArgs: Promise<string[]> | null = null;

  constructor(
    options: GitWorktreeManagerOptions,
    runner: CommandRunner = new BunCommandRunner()
  ) {
    this.reposCacheDir = options.reposCacheDir;
    this.runner = runner;
  }

  getBareCachePath(repo: string): string {
    return path.join(this.reposCacheDir, `${toRepoSlug(repo)}.git`);
  }

  async ensureBareCache(repo: string): Promise<string> {
    const cachePath = this.getBareCachePath(repo);
    fs.mkdirSync(this.reposCacheDir, { recursive: true });

    if (!fs.existsSync(path.join(cachePath, "HEAD"))) {
      fs.mkdirSync(cachePath, { recursive: true });
      const initRes = await this.runner.run(["git", "init", "--bare", cachePath]);
      if (initRes.exitCode !== 0) {
        throw new FarcastError(
          "GIT_ERROR",
          redactSecrets(`Failed to initialize bare git cache at ${cachePath}: ${initRes.stderr.trim()}`)
        );
      }
    }

    return cachePath;
  }

  async pullResult(params: PullResultParams): Promise<PulledWorktreeResult> {
    const { run, attempt, readAccess, worktreesDir, multiAgent } = params;
    const safeRemoteUrl = assertSafeGitRemote(readAccess.remoteUrl);
    const safeBaseBranch = assertSafeGitRef(run.baseBranch, "base branch");
    const safeResultBranch = assertSafeGitRef(readAccess.branch, "result branch");
    const repoSlug = toRepoSlug(run.repo);

    const dirName = multiAgent ? `${run.id}-${attempt.agent}` : run.id;
    const resolvedWorktreesRoot = path.resolve(worktreesDir);
    const worktreePath = path.resolve(resolvedWorktreesRoot, repoSlug, dirName);
    if (!worktreePath.startsWith(`${resolvedWorktreesRoot}${path.sep}`)) {
      throw new FarcastError(
        "GIT_ERROR",
        `Refusing to create worktree outside configured worktreesDir`
      );
    }

    const cachePath = await this.ensureBareCache(run.repo);
    // A checkout recorded elsewhere (e.g. under an older default worktreesDir) is replaced too.
    const oldWorktreePath =
      attempt.worktreePath && path.resolve(attempt.worktreePath) !== worktreePath && fs.existsSync(attempt.worktreePath)
        ? attempt.worktreePath
        : null;
    const existing = [worktreePath, oldWorktreePath].filter((p): p is string => p !== null && fs.existsSync(p));
    // Check before fetching: the fetch below moves the pulled-result ref this compares HEAD with.
    if (!params.force && existing.length > 0) {
      const pulledSha = await this.pulledResultSha(run.repo, attempt.id);
      for (const checkout of existing) {
        const localWork = await this.describeLocalWork(checkout, pulledSha, attempt.shippedSha);
        if (localWork) {
          throw new FarcastError(
            "USAGE_ERROR",
            `Refusing to replace the checkout at "${checkout}": ${localWork}. Pass --force to discard it.`
          );
        }
      }
    }

    const authEnv = { env: gitBearerAuthEnv(readAccess.readToken) };
    const secrets = readAccess.readToken ? [readAccess.readToken] : [];

    // Fetch base branch ref (best-effort from handoff remote first, falling back to origin repo).
    const baseTargetRef = `refs/remotes/farcast-base/${safeBaseBranch}`;
    const baseFetch = await this.runner.run([
      "git",
      "--git-dir",
      cachePath,
      "fetch",
      "--no-tags",
      "--force",
      "--",
      safeRemoteUrl,
      `refs/heads/${safeBaseBranch}:${baseTargetRef}`,
    ], authEnv);
    if (baseFetch.exitCode !== 0) {
      const originUrl = normalizeRepoRemote(run.repo);
      if (originUrl !== safeRemoteUrl) {
        await this.runner.run([
          "git",
          "--git-dir",
          cachePath,
          "fetch",
          "--no-tags",
          "--force",
          "--",
          originUrl,
          `refs/heads/${safeBaseBranch}:${baseTargetRef}`,
        ]);
      }
    }

    // Fetch result ref from handoff remote (NEVER persisted to .git/config).
    // The result ref records what the checkout holds, so fetch into a private ref and move the
    // result ref only once the checkout exists: a failed or overlapping pull never rewinds it.
    const resultTargetRef = `refs/remotes/farcast-result/${attempt.id}`;
    const fetchRef = `refs/farcast-fetch/${attempt.id}-${randomUUID()}`;
    // Compare-and-swap below: a concurrent pull that published first makes this one fail, not rewind it.
    const expectedResultSha = (await this.pulledResultSha(run.repo, attempt.id)) ?? "";
    const resultFetch = await this.runner.run([
      "git",
      "--git-dir",
      cachePath,
      "fetch",
      "--no-tags",
      "--force",
      "--",
      safeRemoteUrl,
      `refs/heads/${safeResultBranch}:${fetchRef}`,
    ], authEnv);
    if (resultFetch.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(
          `Failed to fetch result branch "${safeResultBranch}" from handoff remote: ${resultFetch.stderr.trim()}`,
          secrets
        )
      );
    }

    let resultSha: string;
    try {
      const revRes = await this.runner.run([
        "git",
        "--git-dir",
        cachePath,
        "rev-parse",
        "--verify",
        "--end-of-options",
        fetchRef,
      ]);
      if (revRes.exitCode !== 0) {
        throw new FarcastError(
          "GIT_ERROR",
          redactSecrets(`Failed to resolve result commit SHA: ${revRes.stderr.trim()}`, secrets)
        );
      }
      resultSha = revRes.stdout.trim();

      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

      // Remove any pre-existing worktree cleanly before creating detached checkout.
      for (const checkout of existing) {
        await this.removeWorktree(checkout, repoSlug, { force: params.force ?? false });
      }
      await this.runner.run(["git", "--git-dir", cachePath, "worktree", "prune"]);

      // Never execute repository hooks, fsmonitor helpers, or untrusted code from the worktree.
      // The result commit's .gitattributes can select filter drivers from the user's global or
      // system config (git-lfs honours an agent-written .lfsconfig), so ignore both for checkout.
      const addRes = await this.runner.run([
        "git",
        "--git-dir",
        cachePath,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.lfs.process=",
        "-c",
        "filter.lfs.smudge=",
        "-c",
        "filter.lfs.required=false",
        "worktree",
        "add",
        "--detach",
        "--force",
        worktreePath,
        resultSha,
      ], { env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_LFS_SKIP_SMUDGE: "1" } });
      if (addRes.exitCode !== 0) {
        throw new FarcastError(
          "GIT_ERROR",
          redactSecrets(
            `Failed to create worktree at "${worktreePath}": ${addRes.stderr.trim()}`,
            secrets
          )
        );
      }
      const refRes = await this.runner.run([
        "git",
        "--git-dir",
        cachePath,
        "update-ref",
        resultTargetRef,
        resultSha,
        expectedResultSha,
      ]);
      if (refRes.exitCode !== 0) {
        throw new FarcastError("GIT_ERROR", redactSecrets(`Failed to record pulled result: ${refRes.stderr.trim()}`, secrets));
      }
    } finally {
      await this.runner
        .run(["git", "--git-dir", cachePath, "update-ref", "-d", fetchRef])
        .catch(() => undefined);
    }

    return {
      worktreePath,
      resultSha,
      branch: safeResultBranch,
    };
  }

  async computeDiffStats(params: ComputeDiffStatsParams): Promise<DiffStatsResult> {
    const { worktreePath, range } = await this.diffRange(params);
    const safeGitPrefix = safeWorktreeGit(worktreePath);

    const numstatRes = await this.runner.run([
      ...safeGitPrefix,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--numstat",
      range,
      "--",
    ]);
    if (numstatRes.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to compute git diff --numstat: ${numstatRes.stderr.trim()}`)
      );
    }

    const statRes = await this.runner.run([
      ...safeGitPrefix,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--stat",
      range,
      "--",
    ]);
    if (statRes.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to compute git diff --stat: ${statRes.stderr.trim()}`)
      );
    }

    // For rev-list, "base..target" (two dots) means commits on target that are not on base.
    const countRes = await this.runner.run([
      ...safeGitPrefix,
      "rev-list",
      "--count",
      range.replace("...", ".."),
      "--",
    ]);
    const commitCount =
      countRes.exitCode === 0 ? Number.parseInt(countRes.stdout.trim(), 10) || 0 : 0;

    const files: Array<{ path: string; insertions: number; deletions: number }> = [];
    let totalInsertions = 0;
    let totalDeletions = 0;

    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const ins = parts[0] === "-" ? 0 : Number.parseInt(parts[0] ?? "0", 10) || 0;
      const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1] ?? "0", 10) || 0;
      const filePath = parts.slice(2).join("\t");
      files.push({ path: filePath, insertions: ins, deletions: del });
      totalInsertions += ins;
      totalDeletions += del;
    }

    return {
      filesChanged: files.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
      statSummary: statRes.stdout.trim(),
      files,
      commitCount,
    };
  }

  /** Patch for one file between the merge-base with the base and the result, capped at maxBytes. */
  async computeFileDiff(params: ComputeFileDiffParams): Promise<FileDiffResult> {
    const file = assertSafeRepoPath(params.file);
    const { worktreePath, range } = await this.diffRange(params);
    const res = await this.runner.run([
      ...safeWorktreeGit(worktreePath),
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      range,
      "--",
      `:(literal)${file}`,
    ]);
    if (res.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to compute git diff for "${file}": ${res.stderr.trim()}`)
      );
    }
    // Agent-written patches can carry credentials; redact the whole patch first so a cut cannot split one.
    const patch = redactSecrets(res.stdout);
    const bytes = Buffer.from(patch, "utf8");
    if (bytes.length <= params.maxBytes) return { patch, truncated: false };
    // Drop a partial trailing UTF-8 sequence rather than emit a replacement character.
    return {
      patch: bytes.subarray(0, params.maxBytes).toString("utf8").replace(/\uFFFD$/, ""),
      truncated: true,
    };
  }

  /** Checked-out HEAD of a worktree, or null when it cannot be read. */
  async headSha(worktreePath: string): Promise<string | null> {
    const res = await this.runner.run([
      ...safeWorktreeGit(worktreePath),
      "rev-parse",
      "--verify",
      "--quiet",
      "HEAD",
    ]);
    const sha = res.stdout.trim();
    return res.exitCode === 0 && /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
  }

  // "base...target" diffs against the merge-base, so commits that landed on the base after the
  // attempt started do not show up as reverted changes.
  private async diffRange(params: ComputeDiffStatsParams): Promise<{ worktreePath: string; range: string }> {
    const { worktreePath, baseRef, resultSha } = params;
    const target = resultSha ? assertSafeGitRef(resultSha, "result commit") : "HEAD";
    const resolvedBase = await this.resolveBaseRef(worktreePath, baseRef);
    return { worktreePath, range: `${resolvedBase}...${target}` };
  }

  private async resolveBaseRef(worktreePath: string, baseRef: string): Promise<string> {
    const safeBaseRef = assertSafeGitRef(baseRef, "base ref");
    const candidates = [
      safeBaseRef,
      `refs/remotes/farcast-base/${safeBaseRef}`,
      `refs/heads/${safeBaseRef}`,
      `refs/remotes/origin/${safeBaseRef}`,
    ];

    for (const candidate of candidates) {
      const check = await this.runner.run([
        "git",
        "-C",
        worktreePath,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${candidate}^{commit}`,
      ]);
      if (check.exitCode === 0 && check.stdout.trim()) {
        return check.stdout.trim();
      }
    }

    throw new FarcastError(
      "GIT_ERROR",
      `Could not resolve base ref "${safeBaseRef}" in worktree "${worktreePath}"`
    );
  }

  async shipDraftPr(params: ShipDraftPrParams): Promise<ShipDraftPrResult> {
    const { worktreePath, repo, baseBranch, branchName, title, body, draft = true } = params;
    const safeBaseBranch = assertSafeGitRef(baseBranch, "base branch");
    const safeBranchName = assertSafeGitRef(branchName, "branch name");

    if (!this.runner.which("gh")) {
      throw new FarcastError(
        "UNAVAILABLE",
        "GitHub CLI (`gh`) is required to create pull requests. Install and authenticate `gh` first."
      );
    }

    const originRemote = normalizeRepoRemote(repo);
    const pushRes = await this.runner.run([
      "git",
      "-C",
      worktreePath,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "push",
      "--no-verify",
      "--",
      originRemote,
      `${params.expectedSha ?? "HEAD"}:refs/heads/${safeBranchName}`,
    ]);
    if (pushRes.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(
          `Failed to push branch "${safeBranchName}" to "${originRemote}": ${pushRes.stderr.trim()}`
        )
      );
    }

    const ghArgs = [
      "gh",
      "pr",
      "create",
      "--repo",
      toGitHubOwnerRepo(repo),
      "--base",
      safeBaseBranch,
      "--head",
      safeBranchName,
      "--title",
      title,
      "--body",
      body,
    ];
    if (draft) {
      ghArgs.push("--draft");
    }

    const prRes = await this.runner.run(ghArgs, { cwd: worktreePath });
    if (prRes.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to create GitHub PR via gh: ${prRes.stderr.trim()}`)
      );
    }

    const output = `${prRes.stdout}\n${prRes.stderr}`;
    const urlMatch = output.match(/https?:\/\/\S+\/pull\/\d+/);
    const prUrl = urlMatch?.[0] ?? prRes.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";

    return {
      branch: branchName,
      prUrl,
    };
  }

  /**
   * The isolated config used to inspect checkouts drops the user's global ignore file, so files it
   * ignores (.DS_Store, .idea) would count as local work. Read just that path, outside any checkout.
   */
  private userExcludesFileArgs(): Promise<string[]> {
    this.excludesFileArgs ??= this.runner
      .run(["git", "config", "--global", "--type=path", "--get", "core.excludesFile"], { cwd: os.tmpdir() })
      .then((res) => {
        const file = res.exitCode === 0 ? res.stdout.trim() : "";
        return file ? ["-c", `core.excludesFile=${file}`] : [];
      })
      .catch(() => []);
    return this.excludesFileArgs;
  }

  /** True when the checkout has uncommitted (staged, unstaged or untracked) changes. */
  async hasUncommittedChanges(worktreePath: string): Promise<boolean> {
    const res = await this.runner.run(
      [
        ...safeWorktreeGit(worktreePath),
        ...(await this.userExcludesFileArgs()),
        "status",
        "--porcelain",
        "--untracked-files=normal",
      ],
      { env: ISOLATED_GIT_CONFIG_ENV }
    );
    if (res.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to inspect "${worktreePath}" with git status: ${res.stderr.trim()}`)
      );
    }
    return res.stdout.trim().length > 0;
  }

  /**
   * Describes local work that removing this checkout would lose (uncommitted changes, or a HEAD
   * that is neither the pulled result nor the commit last shipped as a PR), or null when it is safe to remove.
   */
  async describeLocalWork(
    worktreePath: string,
    pulledSha: string | null,
    shippedSha?: string | null
  ): Promise<string | null> {
    if (!fs.existsSync(worktreePath)) return null;
    let dirty: boolean;
    try {
      dirty = await this.hasUncommittedChanges(worktreePath);
    } catch {
      return "it could not be inspected with git status";
    }
    if (dirty) return "it has uncommitted changes";
    const head = await this.runner.run(
      [...safeWorktreeGit(worktreePath), "rev-parse", "--verify", "--quiet", "HEAD"],
      { env: ISOLATED_GIT_CONFIG_ENV }
    );
    const headSha = head.exitCode === 0 ? head.stdout.trim() : "";
    if (!sameSha(headSha, pulledSha) && !(shippedSha && sameSha(headSha, shippedSha))) {
      return `its HEAD ${headSha.slice(0, 12) || "(unknown)"} is not the pulled result ${pulledSha?.slice(0, 12) ?? "(unknown)"}`;
    }
    return null;
  }

  /** The commit the attempt's checkout was last pulled from (local commits on top do not change it). */
  async pulledResultSha(repo: string, attemptId: string): Promise<string | null> {
    const res = await this.runner.run([
      "git",
      "--git-dir",
      this.getBareCachePath(repo),
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `refs/remotes/farcast-result/${attemptId}`,
    ]);
    return res.exitCode === 0 ? res.stdout.trim() || null : null;
  }

  /**
   * Removes a checkout. With `force: false` git itself refuses a checkout that gained local changes
   * since it was inspected, and nothing is deleted then (throws USAGE_ERROR).
   */
  async removeWorktree(
    worktreePath: string,
    repoSlug?: string,
    options: { force?: boolean } = {}
  ): Promise<boolean> {
    const force = options.force ?? true;
    const existed = fs.existsSync(worktreePath);

    let cachePath: string | null = null;
    if (repoSlug) {
      const candidate = path.join(this.reposCacheDir, `${repoSlug}.git`);
      if (fs.existsSync(path.join(candidate, "HEAD"))) {
        cachePath = candidate;
      }
    }

    if (!cachePath && existed) {
      const dotGit = path.join(worktreePath, ".git");
      try {
        if (fs.statSync(dotGit).isFile()) {
          const content = fs.readFileSync(dotGit, "utf8");
          const match = content.match(/^gitdir:\s*(.+)$/m);
          if (match?.[1]) {
            const gitdir = path.resolve(worktreePath, match[1].trim());
            const worktreesParent = path.dirname(gitdir);
            if (path.basename(worktreesParent) === "worktrees") {
              cachePath = path.dirname(worktreesParent);
            }
          }
        }
      } catch {
        // Fall back to direct directory removal.
      }
    }

    if (!force && existed) {
      // git runs `status` in the checkout, so keep the same isolation as hasUncommittedChanges.
      const res = cachePath
        ? await this.runner.run(
            [
              "git",
              "--git-dir",
              cachePath,
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "core.fsmonitor=false",
              ...(await this.userExcludesFileArgs()),
              "worktree",
              "remove",
              worktreePath,
            ],
            { env: ISOLATED_GIT_CONFIG_ENV }
          )
        : null;
      if (!cachePath || !res || res.exitCode !== 0) {
        const detail = res ? res.stderr.trim() || `exit ${res.exitCode}` : "it is not a registered git worktree";
        throw new FarcastError(
          "USAGE_ERROR",
          redactSecrets(
            `git refused to remove the checkout at "${worktreePath}", so it was kept (pass --force to discard it): ${detail}`
          )
        );
      }
      await this.runner.run(["git", "--git-dir", cachePath, "worktree", "prune"]);
      return true;
    }

    if (cachePath) {
      await this.runner.run([
        "git",
        "--git-dir",
        cachePath,
        "worktree",
        "remove",
        "--force",
        worktreePath,
      ]);
      await this.runner.run(["git", "--git-dir", cachePath, "worktree", "prune"]);
    }

    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }

    return existed;
  }

  async pruneOrphanWorktrees(
    worktreesDir: string,
    knownPaths: ReadonlySet<string> | readonly string[]
  ): Promise<string[]> {
    const knownSet = new Set(
      Array.from(knownPaths).map((p) => path.resolve(p))
    );
    const removed: string[] = [];

    if (fs.existsSync(worktreesDir)) {
      for (const repoEntry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
        if (!repoEntry.isDirectory()) continue;
        const repoSlug = repoEntry.name;
        const repoDir = path.join(worktreesDir, repoSlug);

        for (const wtEntry of fs.readdirSync(repoDir, { withFileTypes: true })) {
          if (!wtEntry.isDirectory()) continue;
          const wtPath = path.resolve(path.join(repoDir, wtEntry.name));
          if (!knownSet.has(wtPath)) {
            const didRemove = await this.removeWorktree(wtPath, repoSlug);
            if (didRemove) {
              removed.push(wtPath);
            }
          }
        }

        // Remove empty repoSlug parent directory if no worktrees remain.
        try {
          if (fs.readdirSync(repoDir).length === 0) {
            fs.rmdirSync(repoDir);
          }
        } catch {
          // Ignore races or non-empty dirs.
        }
      }
    }

    // Prune worktree metadata on all cached bare repos.
    if (fs.existsSync(this.reposCacheDir)) {
      for (const entry of fs.readdirSync(this.reposCacheDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.endsWith(".git")) continue;
        const barePath = path.join(this.reposCacheDir, entry.name);
        if (fs.existsSync(path.join(barePath, "HEAD"))) {
          await this.runner.run(["git", "--git-dir", barePath, "worktree", "prune"]);
        }
      }
    }

    return removed;
  }
}
