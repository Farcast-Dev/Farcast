import { expect, test } from "bun:test";
import type { AgentName, AttemptRecord, RunWithDetails } from "@farcast/core";
import { watchRun } from "../src/watch.ts";

function fixture(agents: AgentName[], check: (agent: AgentName, resultOnly: boolean | undefined) => Promise<AttemptRecord["status"]>) {
  const run: RunWithDetails = {
    id: "abcdef12", task: "test", repo: "test/repo", baseBranch: "main", handoffMode: "github",
    groupId: "group", createdAt: "", updatedAt: "", events: [],
    attempts: agents.map(agent => ({
      id: "abcdef12-" + agent, runId: "abcdef12", agent, sessionId: null, link: null,
      status: "running", lastReportedStatus: null, artifactsRepo: null, artifactsRemote: null,
      artifactsTokenId: null, handoffBranch: "result", resultSha: null, baseSha: "1".repeat(40),
      worktreePath: null, prUrl: null, tmuxSession: null, logPath: null, error: null,
      createdAt: "", updatedAt: "", startedAt: null, finishedAt: null,
    })),
  };
  let claimed = false;
  const service: Parameters<typeof watchRun>[0] = {
    getRunDetails: async () => run,
    claimWatcher: () => {
      claimed = true;
      return () => { claimed = false; };
    },
    status: async opts => {
      const attempt = run.attempts.find(a => a.agent === opts?.agent)!;
      const status = await check(attempt.agent, opts?.resultOnly);
      return { runs: [{ run, attempts: [{ attempt: { ...attempt, status }, previousStatus: attempt.status,
        changed: status !== attempt.status, adapterState: "unknown", resultSha: null }] }] };
    },
  };
  return { service, run, claimed: () => claimed, runId: run.id };
}

test("a slow attempt does not delay a sibling's notification", async () => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(["codex", "kiro"], async agent => {
    if (agent === "codex") await gate.promise;
    return "done";
  });
  let deliveries = 0;
  const result = await watchRun(f.service, { runId: f.runId, notify: "desktop" }, {
    deliver: async () => {
      if (++deliveries === 2) gate.resolve();
    },
  });
  expect(result.outcomes).toEqual([{ agent: "codex", status: "done" }, { agent: "kiro", status: "done" }]);
  expect(f.claimed()).toBe(false);
});

test("a failed check leaves the sibling running and releases the lease", async () => {
  const f = fixture(["codex", "kiro"], async agent => {
    if (agent === "codex") throw new Error("private output");
    return "done";
  });
  await expect(watchRun(f.service, { runId: f.runId })).rejects.toThrow("codex watch_error, kiro done");
  expect(f.claimed()).toBe(false);
});

test("stale attempts stay eligible until the deadline and release their lease", async () => {
  const f = fixture(["kiro"], async () => "stale");
  await expect(watchRun(f.service, { runId: f.runId, timeoutSeconds: 0.05 })).rejects.toThrow("kiro timeout");
  expect(f.claimed()).toBe(false);
});

function prompt() {
  const now = new Date().toISOString();
  return { phase: "needs_input", providerState: "running", error: null, consecutiveFailures: 0,
    lastCheckedAt: now, lastProviderCheckAt: now, lastProgressAt: now, nextCheckAt: now };
}

test("resuming a recent Antigravity prompt checks the pane immediately", async () => {
  const f = fixture(["agy"], async (_, resultOnly) => {
    if (resultOnly) return "running";
    f.run.attempts[0]!.sync = undefined;
    return "done";
  });
  f.run.attempts[0]!.sync = prompt();
  expect((await watchRun(f.service, { runId: f.runId })).outcomes[0]?.status).toBe("done");
});

test("Antigravity can recover from input while a sibling owns the run lease", async () => {
  const gate = Promise.withResolvers<void>();
  const checks: boolean[] = [];
  const f = fixture(["agy", "codex"], async (agent, resultOnly) => {
    if (agent === "codex") {
      await gate.promise;
      return "done";
    }
    checks.push(!!resultOnly);
    if (checks.length === 1) {
      f.run.attempts[0]!.sync = prompt();
      return "running";
    }
    f.run.attempts[0]!.sync = undefined;
    gate.resolve();
    return "done";
  });
  const result = await watchRun(f.service, { runId: f.runId, timeoutSeconds: 1 });
  expect(checks).toEqual([false, false]);
  expect(result.outcomes.map(o => o.status)).toEqual(["done", "done"]);
});

test("campaign worker repeats until idle without launching its own agents", async () => {
  const { runCampaignWorker } = await import("../src/index.ts");
  const calls: unknown[] = [];
  await runCampaignWorker({
    campaign: async input => {
      calls.push(input);
      return { delayMs: 1, idle: calls.length >= 2 };
    },
  }, "abc");
  expect(calls).toEqual(Array(2).fill({ action: "tick", campaignId: "abc" }));
});
