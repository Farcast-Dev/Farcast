import { expect, test } from "bun:test";
import type { Automation } from "../src/automation.ts";
import type { CampaignSummary, CampaignTask } from "../src/campaign-types.ts";
import { trialReport } from "../src/trial.ts";

const policy: Automation = {
  repo: "org/repo",
  base: "main",
  discovery: { agent: "codex", command: ["/private/discover"], rounds: 3 },
  reviewers: { one: ["/private/one"], two: ["/private/two"] },
  delivery: { stages: [{ name: "health", command: ["/private/health"] }] },
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const campaign: CampaignSummary = {
  id: "trial", repo: policy.repo, base: policy.base, baseSha, objective: "test",
  updatedAt: "", automation: "local", profile: "ci", requiredReviewers: ["one", "two"],
  maxActive: 2, maxTasks: 4, maxCalls: 10, calls: 8, maxRepairs: 2,
  active: 0, queued: 0, blocked: 0, total: 1, done: 1, paused: false, sealed: true,
};
const task: CampaignTask = {
  key: "a", agent: "codex", task: "private prompt", runId: "run", headSha, status: "done",
  error: null, decision: "hold", overlaps: [], repairs: 1, prUrl: "https://github.com/org/repo/pull/1",
  evidence: { status: "passed", eligible: true, headSha, baseSha, profile: "ci" },
  reviews: ["one", "two"].map((name) => ({
    reviewer: `auto/${name}`, headSha, baseSha, complete: true, recommendation: "ship",
    risk: "low", win: "medium", findings: "private notes",
  })),
};
const actions = [{ action: `panel/run/${headSha}`, state: "complete" }];
const status = { campaign, tasks: [task], actions };

test("only suggests a delivery dry run and never exposes policy commands or review text", () => {
  const before = structuredClone(status);
  const result = trialReport(status, policy);
  expect(status).toEqual(before);
  expect(result.delivery).toEqual({ blockers: [], callsRequired: 2 });
  expect(result.nextActions.join()).toContain("--dry-run");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result.tasks[0]?.repairs).toEqual({ max: 2, used: 1, remaining: 1 });
  expect(result.actions).toEqual(actions);
});

test("requires current evidence, reviews, local policy, available calls and no previous delivery", () => {
  for (const change of [
    { tasks: [{ ...task, evidence: { ...task.evidence!, baseSha: "old" } }] },
    { tasks: [{ ...task, reviews: task.reviews.slice(1) }] },
    { tasks: [{ ...task, overlaps: ["other"] }] },
    { tasks: [{ ...task, prUrl: "https://github.com/wrong/repo/pull/1" }] },
    { actions: [] },
    { actions: [...actions, { action: `deliver/run/${headSha}`, state: "complete" }] },
    { campaign: { ...campaign, calls: 9 } },
    { campaign: { ...campaign, policyError: "changed" } },
    { campaign: { ...campaign, baseChanged: true } },
    { campaign: { ...campaign, paused: true } },
    { campaign: { ...campaign, cancelled: true } },
  ]) {
    const report = trialReport({ ...status, ...change }, policy);
    expect(report.delivery.blockers.length).toBeGreaterThan(0);
    expect(report.nextActions.join()).not.toContain("--dry-run");
  }
  expect(trialReport(status).nextActions.join()).not.toContain("--dry-run");
});

test("counts reserved slots, submitted rounds and exhausted repairs without suggesting a retry", () => {
  const result = trialReport({
    campaign: { ...campaign, sealed: false, active: 1, total: 2, calls: 10 },
    tasks: [
      { ...task, status: "uncertain", prUrl: undefined, repairs: undefined },
      { ...task, key: "b", decision: "fix", prUrl: undefined, repairs: 2 },
    ],
    actions: [{ action: "discover/1", state: "blocked" }],
  }, policy);
  expect(result.capacity).toEqual({ taskSlots: 2, activeSlots: 1, remainingCalls: 0, remainingRounds: 2 });
  expect(result.tasks.map((t) => t.repairs.remaining)).toEqual([null, 0]);
  expect(result.nextActions.join()).toContain("remote session");
  expect(result.nextActions.join()).not.toMatch(/dispatch|Run the worker|Resume/);
});

test("surfaces blocked monitors and avoids repeating delivery", () => {
  const monitor = { action: `monitor/run/${headSha}/health`, state: "blocked" };
  const result = trialReport({ ...status, actions: [...actions, monitor] }, policy);
  expect(result.actions).toContainEqual(monitor);
  expect(result.nextActions.join()).toContain("release monitors");
  expect(result.nextActions.join()).not.toContain("--dry-run");
  const settled = trialReport({ ...status, actions: [...actions, { ...monitor, state: "healthy" },
    { action: `deliver/run/${"a".repeat(40)}/pr/42`, state: "b".repeat(40) }] }, policy);
  expect(settled.delivery.blockers.join()).not.toMatch(/monitor|pending/);
});

test("reports observed job time only, excluding unfinished and invalid intervals", () => {
  const job = {
    mode: "verify", status: "passed", headSha, baseSha, profile: "ci", members: [],
    started: "2026-01-01T00:00:00Z", finished: "2026-01-01T00:00:02Z",
  };
  const history = [job, { ...job, status: "running", finished: null }, { ...job, status: "error", started: "invalid" }];
  expect(trialReport({ ...status, tasks: [{ ...task, history }] }, policy).verification).toEqual({
    recentJobs: 3, running: 1, failed: 1, passed: 1, timedJobs: 1, totalJobMs: 2000,
  });
  expect(trialReport(status, policy).verification.totalJobMs).toBeNull();
});

test("recommends the next discovery round only when policy and capacity permit", () => {
  const empty = { campaign: { ...campaign, sealed: false, total: 0, done: 0 }, tasks: [], actions: [] };
  expect(trialReport(empty, policy).nextActions.join()).toContain("discovery");
  expect(trialReport({ ...empty, campaign: { ...empty.campaign, calls: 10 } }, policy).nextActions.join())
    .not.toContain("discovery");
  expect(() => trialReport({})).toThrow("Campaign status required");
});
