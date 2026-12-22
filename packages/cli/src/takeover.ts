import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { actionSettled } from "../../core/src/trial.ts";
import { FarcastError } from "../../core/src/types.ts";

export async function takeover(service: FarcastServiceApi, id: string, key: string) {
  if (!service.campaign) throw new FarcastError("UNAVAILABLE", "Campaigns unavailable");
  const before = await service.campaign({ action: "status", campaignId: id });
  const selected = before.tasks?.find((task) => task.key === key);
  if (!selected) throw new FarcastError("NOT_FOUND", "Campaign task not found");
  if (selected.status !== "done" || !selected.runId || !selected.headSha)
    throw new FarcastError("USAGE_ERROR", "Takeover requires a completed task with a result commit");

  const { campaign: paused } = await service.campaign({ action: "pause", campaignId: id });
  if (!paused?.paused || paused.id !== id || paused.baseSha !== before.campaign?.baseSha)
    throw new FarcastError("USAGE_ERROR", "Could not confirm a paused campaign at the selected base");

  const { runId, agent } = selected;
  const result = await service.pull({ runId, agent });
  const checkout = result.pulled.find((item) => item.agent === agent);
  if (result.runId !== runId || !checkout?.worktreePath || checkout.resultSha !== selected.headSha)
    throw new FarcastError("GIT_ERROR", "Pull did not return the selected result. Check campaign status before retrying.");

  const { campaign, tasks = [], actions } = await service.campaign({ action: "status", campaignId: id });
  const task = tasks.find((item) => item.key === key);
  if (
    !campaign?.paused ||
    campaign.id !== id ||
    campaign.baseSha !== paused.baseSha ||
    task?.status !== "done" ||
    task.runId !== runId ||
    task.agent !== agent ||
    task.headSha !== checkout.resultSha
  )
    throw new FarcastError("USAGE_ERROR", "Campaign or task changed during takeover. Check campaign status.");

  const unresolved = ["uncertain", "submitting", "repairing", "stale", "stopped", "abandoned"];
  return {
    campaignId: id,
    paused: campaign.paused,
    objective: campaign.objective,
    repo: campaign.repo,
    base: campaign.base,
    baseSha: campaign.baseSha,
    key,
    task: task.task,
    runId,
    ...checkout,
    headSha: task.headSha,
    prUrl: task.prUrl,
    decision: task.decision,
    overlaps: task.overlaps,
    evidence: task.evidence,
    findings: task.reviews,
    uncertainty: {
      error: task.error,
      policyError: campaign.policyError,
      baseChanged: campaign.baseChanged,
      tasks: tasks
        .filter((item) => unresolved.includes(item.status))
        .map(({ key, runId, agent, status, error }) => ({ key, runId, agent, status, error })),
      actions: Array.isArray(actions) ? actions.filter(item =>
        typeof item?.action !== "string" || !actionSettled(item.action, item.state)) : [],
    },
    remoteLimits:
      "Pausing stops new dispatch. In-flight submissions and remote sessions may continue. Reconcile uncertain work before retrying or resuming.",
  };
}
