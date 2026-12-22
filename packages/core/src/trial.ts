import type { Automation } from "./automation.ts";
import type { CampaignResult, CampaignSummary, CampaignTask } from "./campaign-types.ts";
import { FarcastError } from "./types.ts";

export function actionSettled(action: string, state: string) {
  if (action.startsWith("monitor/")) return state === "healthy";
  if (/^deliver\/[^/]+\/[a-f0-9]{40}\/pr\/\d+$/.test(action)) return /^[a-f0-9]{40}$/.test(state);
  return state === "complete";
}

function verificationUsage(tasks: CampaignTask[]) {
  const jobs = tasks.flatMap((task) => task.history ?? []);
  const durations = jobs.flatMap(({ started, finished }) => {
    const elapsed = finished ? Date.parse(finished) - Date.parse(started) : NaN;
    return elapsed >= 0 ? [elapsed] : [];
  });
  return {
    recentJobs: jobs.length,
    running: jobs.filter((job) => job.status === "running").length,
    passed: jobs.filter((job) => job.status === "passed").length,
    failed: jobs.filter((job) => job.status === "failed" || job.status === "error").length,
    timedJobs: durations.length,
    totalJobMs: durations.length ? durations.reduce((a, b) => a + b, 0) : null,
  };
}

function resultBlockers(c: CampaignSummary, t: CampaignTask, reviewers: string[]) {
  const blockers: string[] = [];
  if (t.status !== "done" || !t.runId || !t.headSha) blockers.push("Missing completed result");
  if (t.overlaps.length) blockers.push("Overlapping changes");
  if (t.error) blockers.push("Inspect task error");
  const e = t.evidence;
  if (
    !e?.eligible || e.status !== "passed" || e.headSha !== t.headSha ||
    e.baseSha !== c.baseSha || e.profile !== (c.profile ?? "default")
  ) blockers.push("Current passing verification required");
  const reviews = t.reviews.filter((r) => r.headSha === t.headSha && r.baseSha === c.baseSha);
  if (!reviews.length || reviewers.some((name) => !reviews.some((r) => r.reviewer === `auto/${name}`)) ||
    reviews.some((r) => !r.complete || r.risk !== "low" || r.recommendation !== "ship"))
    blockers.push("Complete low-risk ship reviews required");
  return blockers;
}

export function trialReport(status: CampaignResult, automation?: Automation) {
  const { campaign: c, actions } = status;
  if (!c || !status.tasks) throw new FarcastError("USAGE_ERROR", "Campaign status required");
  const tasks = status.tasks;
  const states = new Map((c.actions ?? []).map(({ action, state }) => [action, state]));
  if (Array.isArray(actions)) {
    for (const item of actions as unknown[]) {
      if (item && typeof item === "object" && "action" in item && "state" in item &&
        typeof item.action === "string" && typeof item.state === "string")
        states.set(item.action, item.state);
    }
  }
  const policy = c.automation && !c.policyError && automation?.repo === c.repo && automation.base === c.base
    ? automation : undefined;
  const reviewers = [...new Set([...(c.requiredReviewers ?? []), ...Object.keys(policy?.reviewers ?? {})])];
  const capacity = {
    activeSlots: Math.max(0, c.maxActive - c.active),
    taskSlots: c.sealed || c.cancelled ? 0 : Math.max(0, c.maxTasks - c.total),
    remainingCalls: c.maxCalls == null || c.calls == null ? null : Math.max(0, c.maxCalls - c.calls),
    remainingRounds: policy?.discovery
      ? Math.max(0, policy.discovery.rounds - [...states.keys()].filter((k) => k.startsWith("discover/")).length)
      : 0,
  };
  const blockers: string[] = [];
  const nextActions: string[] = [];
  if (c.cancelled) blockers.push("Campaign cancelled");
  if (c.baseChanged) blockers.push("Base changed");
  if (c.policyError || (c.automation && !policy)) blockers.push("Automation policy unavailable or changed");
  if (tasks.length !== c.total) blockers.push("Incomplete campaign status");
  if (tasks.some((t) => ["uncertain", "stopped"].includes(t.status)))
    blockers.push("Reconcile unconfirmed submissions");
  const unresolved = [...states].filter(([action, state]) => !actionSettled(action, state));
  if (unresolved.some(([action]) => action.startsWith("monitor/")))
    blockers.push("Inspect outstanding release monitors");
  if (unresolved.some(([action]) => !action.startsWith("monitor/")))
    blockers.push("Reconcile pending or blocked automation before continuing");
  const halted = blockers.length > 0;
  if (c.cancelled) nextActions.push("Confirm outstanding remote cancellations.");
  else if (c.baseChanged) nextActions.push("Start a fresh campaign on the new base.");
  else if (halted) nextActions.push(...blockers);

  const { remainingCalls } = capacity;
  const callsRequired = policy?.delivery ? 1 + policy.delivery.stages.length : null;
  if (c.paused) blockers.push("Campaign paused");
  if (!c.sealed) blockers.push("Campaign must be sealed");
  if (c.active || c.queued) blockers.push("Drain active and queued tasks");
  if (!callsRequired || reviewers.length < 2) blockers.push("Delivery policy with two reviewers required");
  else if (remainingCalls == null || remainingCalls < callsRequired) blockers.push("Insufficient delivery budget");
  if (!tasks.some((t) => t.prUrl)) blockers.push("No pull request");

  const exhausted = remainingCalls === 0 || (c.maxCalls != null && remainingCalls == null);
  if (!halted) {
    if (exhausted) nextActions.push("Check the submission budget before scheduling more work.");
    else if (c.paused) nextActions.push("Resume the campaign to enable automatic work.");
    else if (c.queued && capacity.activeSlots) nextActions.push("Run the worker to dispatch queued tasks.");
    else if (!c.queued && capacity.taskSlots && capacity.remainingRounds)
      nextActions.push("Run the worker for the next discovery round.");
    else if (!c.sealed && !c.queued)
      nextActions.push(capacity.taskSlots ? "Add tasks or seal the campaign." : "Seal the campaign.");
  }

  const reports = tasks.map((t) => {
    const max = c.maxRepairs ?? 0;
    const used = t.repairs ?? (max === 0 || !t.runId ? 0 : null);
    const repairs = { max, used, remaining: used == null ? null : Math.max(0, max - used) };
    const revision = `${t.runId}/${t.headSha}`;
    const deliveryBlockers = resultBlockers(c, t, reviewers);
    const reviewed = deliveryBlockers.length === 0;
    const prefix = `https://github.com/${c.repo}/pull/`;
    if (!/^[\w.-]+\/[\w.-]+$/.test(c.repo) || !t.prUrl?.startsWith(prefix) ||
      !/^\d+$/.test(t.prUrl.slice(prefix.length))) deliveryBlockers.push("Matching GitHub PR required");
    if (states.get(`panel/${revision}`) !== "complete") deliveryBlockers.push("Current panel incomplete");
    if (states.has(`deliver/${revision}`)) deliveryBlockers.push("Delivery already attempted");

    let action: string | undefined;
    if (["uncertain", "stopped", "stale", "needs_input", "manual", "failed"].includes(t.status))
      action = "Check the remote session before resolving the task.";
    else if (!halted && t.status === "done") {
      if (t.prUrl) {
        if (!blockers.length && !deliveryBlockers.length)
          action = "Run delivery with --dry-run to recheck the sweep, PR approval and required checks.";
      } else if (t.overlaps.length && t.decision !== "drop") action = "Inspect overlapping changes.";
      else if (t.decision === "ship" && reviewed) action = "Run a fresh sweep before opening a draft PR.";
      else if (t.decision === "pull") action = "Pull the result for inspection.";
      else if (t.decision === "verify") action = t.evidence?.status === "running"
        ? "Wait for verification." : "Preview verification for the current revision.";
      else if (t.decision === "review") action = reviewers.length && remainingCalls != null && remainingCalls < reviewers.length
        ? "Insufficient calls for the review panel." : "Collect the missing reviews.";
      else if (t.decision === "fix") action = repairs.remaining === 0
        ? "Inspect the failure manually; no automatic repairs remain." : "Inspect the failure and repair history.";
      else if (t.decision !== "drop") action = "Inspect the held result.";
    }
    if (action) nextActions.push(`${t.key}: ${action}`);
    return { key: t.key, status: t.status, decision: t.decision, repairs, deliveryBlockers };
  });
  if (tasks.some((t) => t.prUrl) && reports.every((t) => t.deliveryBlockers.length))
    blockers.push("No PR meets the local delivery requirements");
  if (!nextActions.length && c.active) nextActions.push("Wait for active tasks.");
  return {
    campaignId: c.id,
    actions: Array.from(states, ([action, state]) => ({ action, state })),
    capacity,
    verification: verificationUsage(tasks),
    delivery: { callsRequired, blockers },
    tasks: reports,
    nextActions,
  };
}
