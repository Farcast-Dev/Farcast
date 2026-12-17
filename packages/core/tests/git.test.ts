import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunCommandRunner } from "../src/exec.ts";
import {
  assertSafeRepoPath,
  GitWorktreeManager,
  normalizeRepoRemote,
  remoteMatchesRepo,
  repoFromOriginUrl,
  toRepoSlug,
} from "../src/git.ts";
import type { AttemptRecord, RunRecord } from "../src/types.ts";

const runner = new BunCommandRunner();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runner.run(["git", ...args], {
    cwd,
    env: {
      GIT_AUTHOR_NAME: "Farcast Test",
      GIT_AUTHOR_EMAIL: "test@farcast.local",
      GIT_COMMITTER_NAME: "Farcast Test",
      GIT_COMMITTER_EMAIL: "test@farcast.local",
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.length = 0;
});

describe("GitWorktreeManager", () => {
  test("normalizes GitHub specs and local paths", () => {
    expect(normalizeRepoRemote("acme/widget")).toBe("https://github.com/acme/widget.git");
    expect(normalizeRepoRemote("https://github.com/acme/widget.git")).toBe(
      "https://github.com/acme/widget.git"
    );
    expect(normalizeRepoRemote("/tmp/local-repo")).toBe("/tmp/local-repo");
    expect(toRepoSlug("acme/widget")).toBe("acme-widget");
    expect(toRepoSlug("https://github.com/acme/widget.git")).toBe("acme-widget");
  });

  test("repoFromOriginUrl turns origin into a credential-free --repo value", () => {
    for (const origin of [
      "https://github.com/Acme/Widget.git",
      "https://x-access-token:ghp_secret@github.com/Acme/Widget.git\n",
      "git@github.com:Acme/Widget.git",
      "ssh://git@github.com/Acme/Widget",
    ]) {
      expect(repoFromOriginUrl(origin)).toBe("Acme/Widget");
    }
    expect(repoFromOriginUrl("https://user:pw@gitlab.com/a/b.git")).toBe("https://gitlab.com/a/b.git");
    expect(repoFromOriginUrl("/srv/git/origin.git")).toBe("/srv/git/origin.git");
  });

  test("repoFromOriginUrl strips or rejects every embedded credential", () => {
    expect(repoFromOriginUrl("ssh://git:SECRET@host/o/r.git")).toBe("ssh://git@host/o/r.git");
    expect(repoFromOriginUrl("ssh://git@host:2222/o/r.git")).toBe("ssh://git@host:2222/o/r.git");
    expect(repoFromOriginUrl("https://user:p@ss@host/o/r.git")).toBe("https://host/o/r.git");
    expect(repoFromOriginUrl("http://token@host/o/r.git")).toBe("http://host/o/r.git");
    expect(repoFromOriginUrl("ssh://git:SECRET@github.com/acme/demo.git")).toBe("acme/demo");
    expect(repoFromOriginUrl("git@github.com:o/r.git")).toBe("o/r");
    expect(repoFromOriginUrl("git@gitlab.com:o/r.git")).toBe("git@gitlab.com:o/r.git");
    for (const bad of [
      "https://github.com/acme/demo.git?token=X",
      "https://host/o/r.git?token=X",
      "https://host/o/r.git#frag",
      "https://github.com/acme/demo/extra",
      "https://github.com/-acme/demo",
      "https://github.com/acme/de%20mo",
      "git@github.com:acme/demo.git?token=X",
      "user:SECRET@host:o/r.git",
      "user:p@ss@host:o/r.git",
      "git:p@ss@github.com:owner/repo.git",
      "git@host:o/r.git?token=X",
      "git@host:o/r.git#frag",
    ]) {
      expect(() => repoFromOriginUrl(bad)).toThrow(/Cannot use origin remote/);
    }
    for (const value of ["ssh://git:SECRET@host/o/r.git", "https://user:p@ss@host/o/r.git", "user:SECRET@host:o/r.git"]) {
      let output = "";
      try {
        output = repoFromOriginUrl(value);
      } catch (error) {
        output = (error as Error).message;
      }
      expect(output).not.toContain("SECRET");
      expect(output).not.toContain("ss@");
    }
  });

  test("remoteMatchesRepo compares origin URLs with --repo across GitHub forms, case-insensitively", () => {
    for (const remote of [
      "https://github.com/acme/widget.git",
      "https://github.com/Acme/Widget\n",
      "https://user@github.com/acme/widget/",
      "git@github.com:ACME/widget.git",
      "ssh://git@github.com/acme/widget.git",
      "ssh://git@github.com:22/acme/widget",
    ]) {
      expect(remoteMatchesRepo(remote, "acme/widget")).toBe(true);
      expect(remoteMatchesRepo(remote, "https://github.com/acme/widget.git")).toBe(true);
    }
    expect(remoteMatchesRepo("git@github.com:acme/widget-fork.git", "acme/widget")).toBe(false);
    expect(remoteMatchesRepo("https://gitlab.com/acme/widget.git", "acme/widget")).toBe(false);
    expect(remoteMatchesRepo("git@github.com:other/widget.git", "acme/widget")).toBe(false);
    expect(remoteMatchesRepo("", "acme/widget")).toBe(false);
    expect(remoteMatchesRepo("/srv/git/origin.git", "/srv/git/origin.git")).toBe(true);
  });

  test("pulls result into detached worktree, computes diff stats, removes worktree, and prunes orphans", async () => {
    const root = makeTempDir("farcast-git-test-");
    const remoteRepo = path.join(root, "remote.git");
    const seedWork = path.join(root, "seed");
    const cacheDir = path.join(root, "cache");
    const worktreesDir = path.join(root, "worktrees");

    fs.mkdirSync(remoteRepo, { recursive: true });
    fs.mkdirSync(seedWork, { recursive: true });

    await git(remoteRepo, "init", "--bare", "--initial-branch=main");
    await git(seedWork, "init", "--initial-branch=main");
    fs.writeFileSync(path.join(seedWork, "README.md"), "# Hello\nline 2\n");
    await git(seedWork, "add", ".");
    await git(seedWork, "commit", "-m", "Initial commit");
    const baseSha = await git(seedWork, "rev-parse", "HEAD");
    await git(seedWork, "push", remoteRepo, "HEAD:refs/heads/main");

    // Simulate agent committing changes and pushing to `result` branch
    await git(seedWork, "checkout", "-b", "agent-work");
    fs.writeFileSync(path.join(seedWork, "README.md"), "# Hello Updated\nline 2\nline 3\n");
    fs.writeFileSync(path.join(seedWork, "feature.ts"), "export const x = 42;\nexport const y = 99;\n");
    await git(seedWork, "add", ".");
    await git(seedWork, "commit", "-m", "Add feature");
    const expectedResultSha = await git(seedWork, "rev-parse", "HEAD");
    await git(seedWork, "push", remoteRepo, "HEAD:refs/heads/result");

    const manager = new GitWorktreeManager({ reposCacheDir: cacheDir }, runner);

    const run: RunRecord = {
      id: "run_1234",
      task: "Add feature",
      repo: remoteRepo,
      baseBranch: "main",
      handoffMode: "artifacts",
      groupId: "grp_1",
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    };

    const attempt: AttemptRecord = {
      id: "att_1",
      runId: run.id,
      agent: "claude",
      sessionId: null,
      link: null,
      status: "done",
      lastReportedStatus: null,
      artifactsRepo: "run-att-1",
      artifactsRemote: remoteRepo,
      artifactsTokenId: null,
      handoffBranch: "result",
      resultSha: expectedResultSha,
      baseSha,
      worktreePath: null,
      prUrl: null,
      tmuxSession: null,
      logPath: null,
      error: null,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
      startedAt: null,
      finishedAt: null,
    };

    // Single-agent pull -> <worktreesDir>/<repoSlug>/<runId>
    const pulled = await manager.pullResult({
      run,
      attempt,
      readAccess: { remoteUrl: remoteRepo, branch: "result" },
      worktreesDir,
      multiAgent: false,
    });

    expect(pulled.resultSha).toBe(expectedResultSha);
    expect(pulled.branch).toBe("result");
    expect(pulled.worktreePath).toBe(path.join(worktreesDir, toRepoSlug(remoteRepo), "run_1234"));
    expect(fs.readFileSync(path.join(pulled.worktreePath, "feature.ts"), "utf8")).toContain(
      "export const x = 42;"
    );

    // Ensure no credentials or remote URLs were persisted into bare cache config
    const bareConfig = fs.readFileSync(
      path.join(manager.getBareCachePath(remoteRepo), "config"),
      "utf8"
    );
    expect(bareConfig).not.toContain("Authorization");

    // Compute diff stats against base branch
    const stats = await manager.computeDiffStats({
      worktreePath: pulled.worktreePath,
      baseRef: "main",
      resultSha: pulled.resultSha,
    });
    expect(stats.filesChanged).toBe(2);
    expect(stats.insertions).toBe(4);
    expect(stats.deletions).toBe(1);
    expect(stats.files.map((f) => f.path).sort()).toEqual(["README.md", "feature.ts"]);
    expect(stats.statSummary).toContain("feature.ts");

    // Multi-agent pull -> <worktreesDir>/<repoSlug>/<runId>-<agent>
    const multiPulled = await manager.pullResult({
      run,
      attempt: { ...attempt, id: "att_2", agent: "codex" },
      readAccess: { remoteUrl: remoteRepo, branch: "result" },
      worktreesDir,
      multiAgent: true,
    });
    expect(multiPulled.worktreePath).toBe(
      path.join(worktreesDir, toRepoSlug(remoteRepo), "run_1234-codex")
    );

    // Prune orphans keeping only the single-agent worktree
    const pruned = await manager.pruneOrphanWorktrees(worktreesDir, [pulled.worktreePath]);
    expect(pruned).toEqual([path.resolve(multiPulled.worktreePath)]);
    expect(fs.existsSync(multiPulled.worktreePath)).toBe(false);
    expect(fs.existsSync(pulled.worktreePath)).toBe(true);

    // Cleanly remove remaining worktree
    const removed = await manager.removeWorktree(pulled.worktreePath, toRepoSlug(remoteRepo));
    expect(removed).toBe(true);
    expect(fs.existsSync(pulled.worktreePath)).toBe(false);
  });

  test("local-work guard: user ignore file, shipped HEAD, non-forced removal, and a checkout at an old path", async () => {
    const root = makeTempDir("farcast-guard-");
    const remoteRepo = path.join(root, "remote.git");
    const seed = path.join(root, "seed");
    await git(root, "init", "-q", "--bare", "--initial-branch=main", remoteRepo);
    await git(root, "init", "-q", "--initial-branch=main", seed);
    fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
    await git(seed, "add", ".");
    await git(seed, "commit", "-qm", "base");
    await git(seed, "push", "-q", remoteRepo, "HEAD:refs/heads/main", "HEAD:refs/heads/result");
    const resultSha = await git(seed, "rev-parse", "HEAD");

    // The user's global ignore file, as `git config --global --get core.excludesFile` reports it.
    const ignoreFile = path.join(root, "global-ignore");
    fs.writeFileSync(ignoreFile, ".DS_Store\n");
    const guardRunner = {
      which: (bin: string) => runner.which(bin),
      run: async (cmd: string[], options?: Parameters<typeof runner.run>[1]) =>
        cmd[1] === "config" && cmd.includes("--global")
          ? { exitCode: 0, stdout: `${ignoreFile}\n`, stderr: "", timedOut: false }
          : runner.run(cmd, options),
    };
    const manager = new GitWorktreeManager({ reposCacheDir: path.join(root, "cache") }, guardRunner);
    const run: RunRecord = {
      id: "run_g",
      task: "t",
      repo: remoteRepo,
      baseBranch: "main",
      handoffMode: "artifacts",
      groupId: "g",
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    };
    const attempt = {
      id: "att_g",
      runId: run.id,
      agent: "codex",
      handoffBranch: "result",
      worktreePath: null,
    } as unknown as AttemptRecord;
    const pull = (worktreesDir: string, a: AttemptRecord, force = false) =>
      manager.pullResult({ run, attempt: a, readAccess: { remoteUrl: remoteRepo, branch: "result" }, worktreesDir, multiAgent: false, force });

    const oldDir = path.join(root, "old-worktrees");
    const oldPath = (await pull(oldDir, attempt)).worktreePath;
    fs.writeFileSync(path.join(oldPath, ".DS_Store"), "x");
    expect(await manager.hasUncommittedChanges(oldPath)).toBe(false);
    expect(await manager.describeLocalWork(oldPath, resultSha)).toBeNull();

    // A commit made after pulling is local work, unless it is the commit that was shipped.
    fs.writeFileSync(path.join(oldPath, "fix.txt"), "fix\n");
    await git(oldPath, "add", "fix.txt");
    await git(oldPath, "commit", "-qm", "fix");
    const shippedSha = await git(oldPath, "rev-parse", "HEAD");
    expect(await manager.describeLocalWork(oldPath, resultSha)).toContain("is not the pulled result");
    expect(await manager.describeLocalWork(oldPath, resultSha, shippedSha)).toBeNull();

    // A checkout recorded under an older worktreesDir is guarded, then replaced.
    const newDir = path.join(root, "new-worktrees");
    const recorded = { ...attempt, worktreePath: oldPath };
    expect(await pull(newDir, recorded).catch((e: Error) => e.message)).toContain(`checkout at "${oldPath}"`);
    expect(fs.existsSync(oldPath)).toBe(true);
    const moved = await pull(newDir, { ...recorded, shippedSha });
    expect(moved.worktreePath.startsWith(newDir)).toBe(true);
    expect(fs.existsSync(oldPath)).toBe(false);

    // A pull that fetches a newer result but cannot create the checkout leaves the result ref as it was.
    fs.writeFileSync(path.join(seed, "b.txt"), "b\n");
    await git(seed, "add", ".");
    await git(seed, "commit", "-qm", "newer");
    await git(seed, "push", "-q", remoteRepo, "HEAD:refs/heads/result");
    const blocked = path.join(root, "blocked");
    fs.writeFileSync(blocked, "not a directory");
    await expect(pull(path.join(blocked, "wt"), { ...attempt, worktreePath: moved.worktreePath })).rejects.toThrow();
    expect(await manager.pulledResultSha(run.repo, attempt.id)).toBe(resultSha);
    const cachePath = path.join(root, "cache", `${toRepoSlug(remoteRepo)}.git`);
    expect(fs.existsSync(cachePath)).toBe(true);
    expect(await git(root, "--git-dir", cachePath, "for-each-ref", "refs/farcast-fetch")).toBe("");

    // Without force, git refuses a checkout that gained changes after it was checked, and nothing is deleted.
    fs.writeFileSync(path.join(moved.worktreePath, "late.txt"), "late\n");
    const refused = await manager
      .removeWorktree(moved.worktreePath, toRepoSlug(remoteRepo), { force: false })
      .catch((e: Error) => e.message);
    expect(refused).toContain("git refused to remove");
    expect(fs.existsSync(path.join(moved.worktreePath, "late.txt"))).toBe(true);
    expect(await manager.removeWorktree(moved.worktreePath, toRepoSlug(remoteRepo))).toBe(true);
    expect(fs.existsSync(moved.worktreePath)).toBe(false);

    // A concurrent pull that publishes first wins: this pull fails instead of rewinding its ref.
    const resultRef = `refs/remotes/farcast-result/${attempt.id}`;
    const racingRunner = {
      which: (bin: string) => guardRunner.which(bin),
      run: async (cmd: string[], options?: Parameters<typeof runner.run>[1]) => {
        if (cmd.includes("worktree") && cmd.includes("add")) {
          await runner.run(["git", "--git-dir", cachePath, "update-ref", resultRef, newerSha]);
        }
        return guardRunner.run(cmd, options);
      },
    };
    const newerSha = await git(seed, "rev-parse", "HEAD");
    const racing = new GitWorktreeManager({ reposCacheDir: path.join(root, "cache") }, racingRunner);
    const racedDir = path.join(root, "raced-worktrees");
    await expect(
      racing.pullResult({
        run,
        attempt,
        readAccess: { remoteUrl: remoteRepo, branch: "result" },
        worktreesDir: racedDir,
        multiAgent: false,
        force: true,
      })
    ).rejects.toThrow("Failed to record pulled result");
    expect(await manager.pulledResultSha(run.repo, attempt.id)).toBe(newerSha);
  });

  test("diffs against the merge-base, counts commits, and caps one file's patch", async () => {
    const repo = makeTempDir("farcast-mergebase-");
    await git(repo, "init", "-q", "--initial-branch=main");
    fs.writeFileSync(path.join(repo, "a.txt"), "base\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "base");
    await git(repo, "checkout", "-qb", "feature");
    fs.writeFileSync(path.join(repo, "big.txt"), "x".repeat(5000) + "\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "feature 1");
    fs.writeFileSync(path.join(repo, "a.txt"), "feature\n");
    await git(repo, "commit", "-qam", "feature 2");
    const result = await git(repo, "rev-parse", "HEAD");
    // The base moves on after the attempt branched; that must not show up as a reverted change.
    await git(repo, "checkout", "-q", "main");
    fs.writeFileSync(path.join(repo, "upstream.txt"), "later\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "upstream");

    const manager = new GitWorktreeManager({ reposCacheDir: makeTempDir("farcast-cache-") }, runner);
    const stats = await manager.computeDiffStats({ worktreePath: repo, baseRef: "main", resultSha: result });
    expect(stats.files.map((f) => f.path).sort()).toEqual(["a.txt", "big.txt"]);
    expect(stats.commitCount).toBe(2);

    const patch = await manager.computeFileDiff({
      worktreePath: repo,
      baseRef: "main",
      resultSha: result,
      file: "a.txt",
      maxBytes: 64 * 1024,
    });
    expect(patch.truncated).toBe(false);
    expect(patch.patch).toContain("-base");
    expect(patch.patch).toContain("+feature");

    const capped = await manager.computeFileDiff({
      worktreePath: repo,
      baseRef: "main",
      resultSha: result,
      file: "big.txt",
      maxBytes: 1000,
    });
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.patch)).toBeLessThanOrEqual(1000);

    const untouched = await manager.computeFileDiff({
      worktreePath: repo,
      baseRef: "main",
      resultSha: result,
      file: "upstream.txt",
      maxBytes: 1000,
    });
    expect(untouched).toEqual({ patch: "", truncated: false });

    // A token straddling the cut is redacted before truncation, so no prefix of it leaks.
    await git(repo, "checkout", "-q", "feature");
    const token = "ghp_" + "A".repeat(36);
    fs.writeFileSync(path.join(repo, "secret.txt"), "y".repeat(900) + token + "\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "secret");
    const withSecret = await git(repo, "rev-parse", "HEAD");
    const full = await manager.computeFileDiff({
      worktreePath: repo,
      baseRef: "main",
      resultSha: withSecret,
      file: "secret.txt",
      maxBytes: 64 * 1024,
    });
    const cut = full.patch.indexOf("[REDACTED_GH_TOKEN]") + 10;
    const straddled = await manager.computeFileDiff({
      worktreePath: repo,
      baseRef: "main",
      resultSha: withSecret,
      file: "secret.txt",
      maxBytes: cut,
    });
    expect(straddled.truncated).toBe(true);
    expect(straddled.patch).not.toContain("ghp_");
    expect(straddled.patch).not.toContain("AAAA");
  });

  test("assertSafeRepoPath rejects option-like, absolute, and escaping paths", () => {
    expect(assertSafeRepoPath("src/a.ts")).toBe("src/a.ts");
    expect(assertSafeRepoPath("./src//a.ts")).toBe("src/a.ts");
    for (const bad of ["", "-p", "--output=x", "/etc/passwd", "../x", "a/../../x", "a/..", ".", "a\\b", "a\nb", ":(glob)*"]) {
      expect(() => assertSafeRepoPath(bad)).toThrow();
    }
  });
});
