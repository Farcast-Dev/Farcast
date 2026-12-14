import fs from "node:fs";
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
}

export interface ShipDraftPrParams {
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

export interface GitWorktreeManagerOptions {
  reposCacheDir: string;
}

export class GitWorktreeManager {
  private readonly runner: CommandRunner;
  private readonly reposCacheDir: string;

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
    const cachePath = await this.ensureBareCache(run.repo);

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
    const resultTargetRef = `refs/remotes/farcast-result/${attempt.id}`;
    const resultFetch = await this.runner.run([
      "git",
      "--git-dir",
      cachePath,
      "fetch",
      "--no-tags",
      "--force",
      "--",
      safeRemoteUrl,
      `refs/heads/${safeResultBranch}:${resultTargetRef}`,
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

    const revRes = await this.runner.run([
      "git",
      "--git-dir",
      cachePath,
      "rev-parse",
      "--verify",
      "--end-of-options",
      resultTargetRef,
    ]);
    if (revRes.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to resolve result commit SHA: ${revRes.stderr.trim()}`, secrets)
      );
    }
    const resultSha = revRes.stdout.trim();

    const dirName = multiAgent ? `${run.id}-${attempt.agent}` : run.id;
    const resolvedWorktreesRoot = path.resolve(worktreesDir);
    const worktreePath = path.resolve(resolvedWorktreesRoot, repoSlug, dirName);
    if (!worktreePath.startsWith(`${resolvedWorktreesRoot}${path.sep}`)) {
      throw new FarcastError(
        "GIT_ERROR",
        `Refusing to create worktree outside configured worktreesDir`
      );
    }
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    // Remove any pre-existing worktree at this path cleanly before creating detached checkout.
    if (fs.existsSync(worktreePath)) {
      await this.removeWorktree(worktreePath, repoSlug);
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

    return {
      worktreePath,
      resultSha,
      branch: safeResultBranch,
    };
  }

  async computeDiffStats(params: ComputeDiffStatsParams): Promise<DiffStatsResult> {
    const { worktreePath, baseRef, resultSha } = params;
    const target = resultSha ? assertSafeGitRef(resultSha, "result commit") : "HEAD";

    const resolvedBase = await this.resolveBaseRef(worktreePath, baseRef);
    const safeGitPrefix = [
      "git",
      "-C",
      worktreePath,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
    ];

    const numstatRes = await this.runner.run([
      ...safeGitPrefix,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--numstat",
      `${resolvedBase}..${target}`,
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
      `${resolvedBase}..${target}`,
      "--",
    ]);
    if (statRes.exitCode !== 0) {
      throw new FarcastError(
        "GIT_ERROR",
        redactSecrets(`Failed to compute git diff --stat: ${statRes.stderr.trim()}`)
      );
    }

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
    };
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
      `HEAD:refs/heads/${safeBranchName}`,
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

  async removeWorktree(worktreePath: string, repoSlug?: string): Promise<boolean> {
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
