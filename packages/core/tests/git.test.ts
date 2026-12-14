import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunCommandRunner } from "../src/exec.ts";
import { GitWorktreeManager, normalizeRepoRemote, remoteMatchesRepo, toRepoSlug } from "../src/git.ts";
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
});
