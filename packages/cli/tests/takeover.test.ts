import { expect, test } from "bun:test";
import type { CampaignSummary, CampaignTask } from "../../core/src/campaign-types.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { takeover } from "../src/takeover.ts";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);

function fixture() {
  const calls: string[] = [];
  const campaign: CampaignSummary = {
    id: "campaign", objective: "Fix retries", repo: "org/repo", base: "main", baseSha,
    paused: false, sealed: false, maxActive: 2, maxTasks: 3, total: 2, active: 1,
    blocked: 1, queued: 0, done: 1, updatedAt: "2026-01-01T00:00:00Z",
  };
  const task: CampaignTask = {
    key: "retry", task: "Bound retries", agent: "codex", runId: "run", status: "done", headSha,
    error: null, evidence: null, reviews: [], decision: "pull", overlaps: [],
  };
  const checkout = {
    agent: task.agent, resultSha: headSha, worktreePath: "/isolated/run", branch: "result", attemptId: "attempt",
  };
  const service = {
    async campaign({ action }) {
      calls.push(action);
      if (action === "pause") {
        campaign.paused = true;
        return { campaign: { ...campaign } };
      }
      return {
        campaign: { ...campaign },
        tasks: [{ ...task }, { ...task, key: "other", runId: "second", status: "uncertain" }],
        actions: [{ action: "discover", state: "pending" }, { action: "review", state: "complete" }],
      };
    },
    async pull(options) {
      calls.push("pull");
      expect(options).toEqual({ runId: "run", agent: "codex" });
      task.decision = "fix";
      task.reviews = [{
        reviewer: "peer", headSha, baseSha, win: "high", risk: "medium",
        recommendation: "fix", findings: "Missing retry cap", complete: true,
      }];
      return { runId: "run", pulled: [checkout] };
    },
  } satisfies Pick<FarcastServiceApi, "campaign" | "pull">;
  return { service: service as FarcastServiceApi, calls, campaign, task, checkout };
}

test("takeover pauses before pulling and hands off current findings and unresolved remote work", async () => {
  const { service, calls, task, checkout } = fixture();
  const result = await takeover(service, "campaign", "retry");
  expect(calls).toEqual(["status", "pause", "pull", "status"]);
  expect(result).toMatchObject({
    ...checkout, paused: true, baseSha, headSha, runId: "run", decision: "fix",
    findings: task.reviews,
    uncertainty: {
      tasks: [{ key: "other", status: "uncertain" }],
      actions: [{ action: "discover", state: "pending" }],
    },
  });
  expect(result.remoteLimits).toContain("remote sessions may continue");
});

test("invalid or incomplete selection leaves dispatch alone", async () => {
  const { service, calls } = fixture();
  await expect(takeover(service, "campaign", "missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(takeover(service, "campaign", "other")).rejects.toMatchObject({ code: "USAGE_ERROR" });
  expect(calls).toEqual(["status", "status"]);
});

test("a changed result cannot inherit findings for the selected commit", async () => {
  const { service, checkout, campaign } = fixture();
  checkout.resultSha = "c".repeat(40);
  await expect(takeover(service, "campaign", "retry")).rejects.toMatchObject({ code: "GIT_ERROR" });
  expect(campaign.paused).toBe(true);
});

test("a concurrent resume prevents a misleading paused handoff", async () => {
  const { service, campaign } = fixture();
  const pull = service.pull;
  service.pull = async (options) => {
    campaign.paused = false;
    return pull(options);
  };
  await expect(takeover(service, "campaign", "retry")).rejects.toThrow("changed during takeover");
});

test("a protected checkout fails without forcing a second pull or resuming dispatch", async () => {
  const { service, campaign, calls } = fixture();
  service.pull = async () => {
    calls.push("pull");
    throw new Error("local changes");
  };
  await expect(takeover(service, "campaign", "retry")).rejects.toThrow("local changes");
  expect(calls).toEqual(["status", "pause", "pull"]);
  expect(campaign.paused).toBe(true);
});
