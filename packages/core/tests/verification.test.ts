import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunCommandRunner } from "../src/exec.ts";
import { FarcastService } from "../src/service.ts";
import { patch, sweep } from "../src/sweep.ts";
import type { CampaignContext, CampaignTask, CampaignSummary } from "../src/campaign-types.ts";
import { evidence, verify, type VerificationProfile } from "../src/verification.ts";

test("verification binds approved source, profile, paired benchmarks and integrated checks to commits", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-verify-"));
  const cwd = path.join(home, "source");
  fs.mkdirSync(cwd);
  const profile: VerificationProfile = {
    repo: "example/demo",
    image: "node:22-slim",
    commands: ["npm test"],
    benchmark: "npm run benchmark",
  };
  const service = new FarcastService({
    config: {
      farcastHome: home,
      dbPath: ":memory:",
      compute: { provider: "sail" },
      verification: { profiles: { default: profile } },
    },
  });
  try {
    const runner = new BunCommandRunner();
    const git = async (...args: string[]) => {
      const result = await runner.run(
        [
          "git",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@localhost",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd },
      );
      if (result.exitCode) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    await git("init");
    fs.writeFileSync(path.join(cwd, "package.json"), "{}");
    await git("add", ".");
    await git("commit", "-m", "base");
    const baseSha = await git("rev-parse", "HEAD");
    const time = new Date(0).toISOString();
    for (const id of ["bbbb", "aaaa"]) {
      await git("checkout", "--detach", baseSha);
      fs.writeFileSync(path.join(cwd, id), "test");
      fs.writeFileSync(path.join(cwd, ".env"), "excluded");
      fs.writeFileSync(path.join(cwd, "yarn.lock"), "locked");
      await git("add", ".");
      await git("commit", "-m", id);
      service.db.createRun({
        id,
        groupId: "campaign",
        repo: profile.repo,
        handoffMode: "github",
        task: "demo",
        createdAt: time,
        updatedAt: time,
        baseBranch: "main",
      });
      service.db.createAttempt({
        id: id + "-codex",
        runId: id,
        agent: "codex",
        status: "done",
        resultSha: await git("rev-parse", "HEAD"),
        baseSha,
        worktreePath: cwd,
        sessionId: null,
        link: null,
        artifactsRepo: null,
        artifactsRemote: null,
        artifactsTokenId: null,
        lastReportedStatus: null,
        handoffBranch: "out",
        prUrl: null,
        tmuxSession: null,
        logPath: "",
        error: null,
        createdAt: time,
        updatedAt: time,
        startedAt: time,
        finishedAt: time,
      });
    }
    const detached = path.join(home, "detached");
    await git("worktree", "add", "--detach", detached, "HEAD");
    service.db.updateAttempt("aaaa-codex", { worktreePath: detached });
    let calls = 0;
    let fail = false;
    let missing = false;
    const ctx: CampaignContext = {
      service,
      db: service.db.db,
      config: service.config,
      runner,
      now: () => time,
      compute: {
        configured: () => true,
        async run(plan, archive, commands) {
          calls++;
          expect(plan.provider).toBe("modal");
          expect(plan.domains).toEqual([]);
          const files = await runner.run(["tar", "-tzf", archive]);
          expect(files.stdout).not.toContain(".env");
          if (missing) return [];
          return commands.map(() => ({ exitCode: fail ? 1 : 0, durationMs: plan.files.includes("aaaa") ? 2 : 8 }));
        },
      },
    };
    const input = { action: "verify", runId: "aaaa" } as const;
    const snapshot = await verify(ctx, { ...input, dryRun: true });
    expect(snapshot.plans[0]?.provider).toBe("modal");
    expect(snapshot.plans[0]?.excluded).toContain(".env");
    const approved = { ...input, approval: snapshot.approval };
    profile.commands = ["true"];
    await expect(verify(ctx, approved)).rejects.toThrow("approval");
    profile.commands = ["npm test"];
    await expect(verify({ ...ctx, automatic: true }, input)).rejects.toThrow("Automatic");
    fs.writeFileSync(path.join(detached, "unapproved"), "extra file");
    await expect(verify(ctx, approved)).rejects.toThrow("clean checkout");
    fs.rmSync(path.join(detached, "unapproved"));
    expect(calls).toBe(0);
    expect((await verify(ctx, approved)).status).toBe("passed");
    expect(evidence(ctx, "aaaa-codex")?.eligible).toBe(true);
    const bench = await verify(ctx, { ...input, dryRun: true, benchmark: true });
    await verify(ctx, { ...input, approval: bench.approval, benchmark: true });
    expect(evidence(ctx, "aaaa-codex")?.benchmark?.direction).toBe("faster");
    const integration = await verify(ctx, { ...input, dryRun: true, integrate: ["bbbb"] });
    expect(integration.plans[0]?.files).toContain("bbbb");
    await verify(ctx, { ...input, approval: integration.approval, integrate: ["bbbb"] });
    profile.auto = true;
    profile.includePaths = ["aaaa", "package.json", "yarn.lock"];
    expect(evidence(ctx, "aaaa-codex")?.eligible).toBe(false);
    fail = true;
    expect((await verify({ ...ctx, automatic: true }, input)).status).toBe("failed");
    await expect(verify({ ...ctx, automatic: true }, input)).rejects.toThrow("already submitted");
    expect(evidence(ctx, "aaaa-codex")?.eligible).toBe(false);
    expect(calls).toBe(9);
    missing = true;
    const retry = await verify(ctx, { ...input, dryRun: true });
    await expect(verify(ctx, { ...input, approval: retry.approval })).rejects.toThrow(
      "Missing verification steps",
    );
    expect(evidence(ctx, "aaaa-codex")?.status).toBe("error");
    missing = false;
    fail = false;
    await verify(ctx, { ...input, approval: retry.approval });
    expect(evidence(ctx, "aaaa-codex")?.eligible).toBe(true);
    const headSha = await git("rev-parse", "HEAD");
    const campaign: CampaignSummary = {
      id: "campaign",
      repo: profile.repo,
      base: "main",
      baseSha,
      objective: "demo",
      maxActive: 2,
      maxTasks: 5,
      updatedAt: time,
      paused: false,
      sealed: true,
      total: 2,
      active: 0,
      queued: 0,
      done: 2,
      blocked: 0,
    };
    const task: CampaignTask = {
      runId: "aaaa",
      key: "a",
      agent: "codex",
      headSha,
      status: "done",
      task: "demo",
      error: null,
      decision: "pending",
      overlaps: [],
      evidence: evidence(ctx, "aaaa-codex"),
      reviews: [
        {
          reviewer: "outside",
          headSha,
          baseSha,
          win: "high",
          risk: "low",
          recommendation: "ship",
          complete: true,
          findings: "Tests passed",
        },
      ],
    };
    const packet = await patch(ctx, campaign, task);
    expect(packet.files).toContain("aaaa");
    expect(packet.incomplete).toBe(false);
    const duplicate = { ...task, key: "duplicate" };
    const ranked = await sweep(ctx, campaign, [duplicate, task]);
    expect(ranked.map((r) => r.decision)).toEqual(["ship", "drop"]);
    expect(ranked[1]?.overlaps).toContain("a (identical patch)");
    const other = service.db.db
      .query<{ result_sha: string }, []>("SELECT result_sha FROM attempts WHERE id='bbbb-codex'")
      .get()!.result_sha;
    const second = path.join(home, "second");
    await git("worktree", "add", "--detach", second, other);
    service.db.updateAttempt("bbbb-codex", { worktreePath: second });
    const conflict = await sweep(ctx, campaign, [
      task,
      { ...task, key: "b", runId: "bbbb", headSha: other, evidence: null },
    ]);
    expect(conflict.find((t) => t.key === "a")?.decision).toBe("hold");
    expect(conflict[0]?.overlaps.join()).toContain("yarn.lock, same lines");
    expect((await sweep(ctx, campaign, [{ ...task, reviews: [] }]))[0]?.decision).toBe("review");
    await expect(patch(ctx, campaign, { ...task, headSha: baseSha })).rejects.toThrow("changed");
    service.db.updateAttempt("aaaa-codex", { status: "running" });
    expect(evidence(ctx, "aaaa-codex")?.eligible).toBe(false);
    service.db.updateAttempt("aaaa-codex", { status: "done", resultSha: baseSha });
    expect(evidence(ctx, "aaaa-codex")?.eligible).toBe(false);
  } finally {
    service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
