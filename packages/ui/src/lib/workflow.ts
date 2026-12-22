import type { CampaignSummary, CampaignTask, MonitorSnapshot } from "../types";

export type CampaignData = { campaign: CampaignSummary; tasks: CampaignTask[] };

interface Context {
  campaignId?: string;
  taskKey?: string;
  runId?: string | null;
  agent?: string;
}

export interface WorkflowRow extends Context {
  label: string;
  title: string;
  detail?: string;
  priority?: number;
  at?: number;
}

function step(label: string, detail: string, priority = 2) {
  return { label, detail, priority };
}

function nextStep(c: CampaignSummary, t: CampaignTask) {
  if (t.status === "abandoned" || t.prUrl) return;
  if (t.status === "uncertain") return step("Uncertain", "Check the provider session and handoff branch before any retry. The submission may already have succeeded.", 0);
  if (c.cancelled) return;
  if (t.status === "manual") return step("Manual start", "Check for an existing session before starting the prepared command in your terminal.", 1);
  if (t.status === "needs_input") return step("Needs input", "Open the agent session and answer the pending question.", 1);
  if (["failed", "stale", "stopped"].includes(t.status) || t.error)
    return step(t.error ? "Task error" : t.status, "Check the run logs and handoff branch before deciding whether to retry.", 1);
  if (c.baseChanged) return;
  if (t.overlaps.length) return step("Overlap", `Compare the patch with ${t.overlaps.join(", ")} before selecting a result.`);
  switch (t.decision) {
    case "fix": return step("Fix required", "Inspect the failing checks and review findings. Request a repair for this task.", 1);
    case "pull": return step("Ready to pull", "Pull this result into a worktree and inspect the diff.");
    case "verify": return step("Verify", `Run campaign verification with the ${c.profile ?? "default"} profile.`);
    case "review": return step("Review", "Review the patch and record findings for the current head and base.");
    case "drop": return step("Consider dropping", "Check the patch and review findings before discarding this candidate.", 3);
    case "hold": return step("On hold", "Inspect the campaign evidence and resolve outstanding review concerns.");
    case "ship": {
      const e = t.evidence;
      if (!e?.eligible || e.status !== "passed" || e.headSha !== t.headSha || e.baseSha !== c.baseSha ||
          e.profile !== (c.profile ?? "default"))
        return step("Check evidence", "Verify the current head and base with the campaign profile.");
      if (!t.reviews.length || t.reviews.some(r => !r.complete || r.headSha !== t.headSha ||
          r.baseSha !== c.baseSha || r.risk !== "low" || r.recommendation !== "ship"))
        return step("Review", "Check the outstanding reviews for this head and base.");
      return step("Review candidate", "Run a fresh campaign sweep and inspect the result before drafting a PR from the CLI.", 3);
    }
  }
}

export function workflow(snapshot: MonitorSnapshot, data: CampaignData[]) {
  const inbox: WorkflowRow[] = [];
  const timeline: WorkflowRow[] = [];
  const linked = new Map<string, Context>();
  let healthy = 0;
  for (const { campaign: c, tasks } of data) {
    const base = { campaignId: c.id, title: c.objective };
    if (!c.cancelled && c.baseChanged)
      inbox.push({ ...base, ...step("Base changed", "Start a new campaign against the current base before verifying results.", 1) });
    else if (!c.cancelled && c.paused && c.queued)
      inbox.push({ ...base, ...step("Paused", `Review ${c.queued} queued tasks before resuming the campaign.`) });
    for (const t of tasks) {
      const context = { campaignId: c.id, taskKey: t.key, runId: t.runId };
      if (t.runId) linked.set(t.runId, context);
      const action = nextStep(c, t);
      if (action) inbox.push({ ...context, agent: t.agent, title: t.task, ...action,
        detail: [action.detail, t.status === "manual" && t.instructions, t.error].filter(Boolean).join(" ") });
      for (const job of t.history ?? []) {
        const title = `${job.mode} · ${job.profile} · ${job.headSha.slice(0, 8)}`;
        timeline.push({ ...context, title, label: "Check started", at: Date.parse(job.started) });
        if (job.finished) timeline.push({ ...context, title, label: `Check ${job.status}`, at: Date.parse(job.finished) });
      }
    }
    for (const { action, state } of c.actions ?? []) {
      const [kind, runId, head, merge, extra] = action.split("/");
      if (kind !== "monitor" || !runId || !head || !merge || extra !== undefined) continue;
      const task = tasks.find(t => t.runId === runId);
      linked.set(runId, { campaignId: c.id, runId, taskKey: task?.key });
      const monitor = { campaignId: c.id, runId, taskKey: task?.key,
        title: `${task?.task ?? c.objective} · head ${head.slice(0, 8)} · merge ${merge.slice(0, 8)}` };
      switch (state) {
        case "regression":
          inbox.push({ ...monitor, ...step("Regression", "Inspect the failing post-merge checks. Get human approval before a repair or revert.", 0) });
          break;
        case "unknown":
          inbox.push({ ...monitor, ...step("Health unknown", "Check the merge commit and provider check results before relying on this change.", 1) });
          break;
        case "pending":
          inbox.push({ ...monitor, ...step("Health pending", "Wait for the merge checks to finish, then inspect their results.", 3) });
          break;
        case "healthy":
          healthy++;
          break;
      }
    }
  }
  for (const run of snapshot.runs) {
    if (linked.has(run.id)) continue;
    const base = { title: run.task, runId: run.id };
    for (const agent of snapshot.agents.filter(a => a.runId === run.id)) {
      const item = { ...base, agent: agent.agent };
      if (agent.sync?.phase === "sync_error")
        inbox.push({ ...item, ...step("Sync error", "Inspect the sync error and check the handoff branch.", 1) });
      else if (agent.awaitingAttach)
        inbox.push({ ...item, ...step("Unlinked session", "Check whether the prepared session has started. Attach its link if available.", 1) });
      else if (agent.sync?.phase === "needs_input")
        inbox.push({ ...item, ...step("Needs input", "Open the agent session and answer the pending question.", 1) });
      if (agent.status === "pulled" && agent.execVerdict?.passed === false)
        inbox.push({ ...item, ...step("Exec failed", `Inspect the last worktree check (exit ${agent.execVerdict.exitCode}) and compare its head with the result.`, 1) });
    }
    for (const status of ["failed", "stale", "ready"] as const) {
      const count = run.counts[status];
      if (!count) continue;
      const label = `${count} ${status}`;
      inbox.push({ ...base, ...(status === "ready"
        ? step(label, "Inspect the handoff and pull the result into a worktree.")
        : step(label, "Check the run logs and remote session before retrying.", 1)) });
    }
  }
  // The event feed already includes CLI and MCP calls.
  for (const event of snapshot.events) {
    timeline.push({ ...(event.runId ? linked.get(event.runId) : {}), runId: event.runId,
      at: event.at, agent: event.actor, label: event.kind, title: event.text, detail: event.status });
  }
  return {
    healthy,
    inbox: inbox.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)),
    timeline: timeline.filter(row => Number.isFinite(row.at)).sort((a, b) => b.at! - a.at!),
  };
}
