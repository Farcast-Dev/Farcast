import { createHash } from "node:crypto";
import type { CampaignContext, CampaignSummary, CampaignTask } from "./campaign-types.ts";
import { redactSecrets } from "./redact.ts";
import { FarcastError } from "./types.ts";

const packetLimit = 256 * 1024;

function reject(message: string): never {
  throw new FarcastError("USAGE_ERROR", message);
}

export async function patch(ctx: CampaignContext, campaign: CampaignSummary, task: CampaignTask) {
  if (!task.runId || !task.headSha) reject("A completed result is required");
  const run = await ctx.service.getRunDetails(task.runId);
  const attempt = run.attempts.find((a) => a.agent === task.agent);
  const { headSha } = task;
  const { baseSha } = campaign;
  if (
    run.repo !== campaign.repo ||
    run.groupId !== campaign.id ||
    run.baseBranch !== campaign.base ||
    !attempt ||
    attempt.status !== "done" ||
    attempt.resultSha !== headSha ||
    attempt.baseSha !== baseSha ||
    ![baseSha, headSha].every((value) => /^[0-9a-f]{40}$/.test(value))
  )
    reject("Result or base changed. Refresh the campaign and review this revision again");
  const cwd = attempt.worktreePath;
  if (!cwd) reject("Pull the completed result before reviewing");
  const git = async (...args: string[]) => {
    const result = await ctx.runner.run(
      ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        env: {
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_COUNT: "0",
          GIT_NO_REPLACE_OBJECTS: "1",
        },
      },
    );
    if (result.exitCode !== 0) reject("Cannot read the result and campaign base from the checkout");
    return result.stdout;
  };
  if ((await git("rev-parse", "HEAD")).trim() !== headSha || (await git("status", "--porcelain")))
    reject("Review requires a clean checkout at the result commit");
  await git("merge-base", "--is-ancestor", baseSha, headSha);
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--full-index"];
  const paths = (await git(...diffArgs, "--name-only", "-z", baseSha, headSha, "--"))
    .split("\0")
    .filter(Boolean);
  const files = paths.map((file) => redactSecrets(file));
  const raw = await git(...diffArgs, baseSha, headSha, "--");
  const safe = redactSecrets(raw);
  const incomplete =
    raw !== safe ||
    Buffer.byteLength(safe) > packetLimit ||
    /^(Binary files |[+-]Subproject commit )/m.test(raw) ||
    raw.includes("\uFFFD") ||
    paths.some((file, i) => file !== files[i]);
  const digest = createHash("sha256").update(raw).digest("hex");
  return {
    headSha,
    baseSha,
    files,
    incomplete,
    diff: Buffer.from(safe).subarray(0, packetLimit).toString(),
    digest,
  };
}

type Packet = Awaited<ReturnType<typeof patch>>;

function hunks(packet: Packet) {
  const ranges = new Map<string, [number, number][]>();
  let index = -1;
  let left = 0;
  let active = false;
  for (const line of packet.diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      index++;
      active = false;
      continue;
    }
    const start = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
    if (start) {
      left = Number(start[1]) + (start[2] === "0" ? 1 : 0);
      active = true;
      continue;
    }
    const file = packet.files[index];
    if (!active || file === undefined) continue;
    if (line.startsWith(" ")) left++;
    if (!line.startsWith("+") && !line.startsWith("-")) continue;
    const list = ranges.get(file) ?? [];
    const previous = list.at(-1);
    if (previous && previous[1] >= left - 1) previous[1] = left;
    else list.push([left, left]);
    ranges.set(file, list);
    if (line.startsWith("-")) left++;
  }
  return ranges;
}

function choose(task: CampaignTask, campaign: CampaignSummary, packet: Packet) {
  if (campaign.policyError || campaign.cancelled || campaign.baseChanged || task.prUrl) return "hold";
  if (!packet.files.length) return "drop";
  if (packet.incomplete) return "hold";
  const reviews = task.reviews.filter((r) => r.headSha === packet.headSha && r.baseSha === packet.baseSha);
  if (reviews.length && reviews.every((r) => r.complete && r.recommendation === "drop")) return "drop";
  if (reviews.some((r) => r.recommendation === "fix" && r.complete)) return "fix";
  const e = task.evidence;
  if (
    !e ||
    e.headSha !== packet.headSha ||
    e.baseSha !== packet.baseSha ||
    e.profile !== (campaign.profile ?? "default")
  )
    return "verify";
  if (e.status === "failed") return "fix";
  if (!e.eligible || e.status !== "passed") return "verify";
  if (!reviews.length || campaign.requiredReviewers?.some(name=>!reviews.some(r=>r.reviewer==="auto/"+name))) return "review";
  return reviews.every((r) => r.complete && r.risk === "low" && r.recommendation === "ship")
    ? "ship"
    : "hold";
}

const priorities = ["ship", "review", "verify", "pull", "fix", "hold", "pending", "drop"];
function rank(task: CampaignTask, campaign: CampaignSummary) {
  const wins = task.reviews
    .filter((r) => r.headSha === task.headSha && r.baseSha === campaign.baseSha && r.complete)
    .map((r) => ["high", "medium", "low"].indexOf(r.win));
  return priorities.indexOf(task.decision) * 4 + (wins.length ? Math.max(...wins) : 3);
}

export async function sweep(ctx: CampaignContext, campaign: CampaignSummary, tasks: CampaignTask[]) {
  const result: CampaignTask[] = [];
  const patches = new Map<string, Packet>();
  for (const original of tasks) {
    const task: CampaignTask = { ...original, overlaps: [] };
    result.push(task);
    if (!task.runId || !task.headSha || task.status !== "done") continue;
    try {
      const packet = await patch(ctx, campaign, task);
      task.decision = choose(task, campaign, packet);
      if (packet.incomplete) task.error = "Incomplete patch. Inspect the complete change locally";
      if (packet.files.length && !packet.incomplete) patches.set(task.key, packet);
    } catch (error) {
      task.error = error instanceof FarcastError ? error.message : "Unable to inspect this checkout";
      task.decision = task.error.startsWith("Pull ") ? "pull" : "hold";
      if (task.decision === "pull") task.error = null;
    }
  }
  const compare = (a: CampaignTask, b: CampaignTask) =>
    rank(a, campaign) - rank(b, campaign) || a.key.localeCompare(b.key);
  const seen = new Map<string, CampaignTask>();
  const byFile = new Map<string, { task: CampaignTask; ranges: [number, number][] }[]>();
  for (const task of result.sort(compare)) {
    const packet = patches.get(task.key);
    if (!packet || task.decision === "drop") continue;
    const duplicate = seen.get(packet.digest);
    if (duplicate) {
      task.decision = "drop";
      task.overlaps.push(duplicate.key + " (identical patch)");
      continue;
    }
    seen.set(packet.digest, task);
    const changes = hunks(packet);
    for (const file of packet.files) {
      const ranges = changes.get(file) ?? [];
      const entries = byFile.get(file) ?? [];
      for (const previous of entries) {
        const hunk = ranges.some(([a, b]) => previous.ranges.some(([c, d]) => a <= d && c <= b));
        const detail = " (" + file + (hunk ? ", same lines" : "") + ")";
        previous.task.overlaps.push(task.key + detail);
        task.overlaps.push(previous.task.key + detail);
        if (task.decision === "ship") task.decision = "hold";
        if (previous.task.decision === "ship") previous.task.decision = "hold";
      }
      entries.push({ task, ranges });
      byFile.set(file, entries);
    }
  }
  return result.sort(compare);
}
