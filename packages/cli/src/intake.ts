import { BunCommandRunner, type CommandRunner } from "../../core/src/exec.ts";
import { repoFromOriginUrl } from "../../core/src/git.ts";
import { redactSecrets } from "../../core/src/redact.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { FarcastError, type AgentName } from "../../core/src/types.ts";

const limit = 50;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function candidate(issue: unknown, repo: string, author: string) {
  if (!record(issue) || "pull_request" in issue || issue.state !== "open") return;
  const { number, user, labels, title, body, html_url } = issue;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return;
  const url = `https://github.com/${repo}/issues/${number}`;
  if (
    typeof html_url !== "string" || html_url.toLowerCase() !== url.toLowerCase() ||
    !record(user) || typeof user.login !== "string" || user.login.toLowerCase() !== author.toLowerCase() ||
    !Array.isArray(labels) || !labels.some((label) => record(label) && label.name === "farcast") ||
    typeof title !== "string" || !title.trim() || title.length > 256 ||
    (body !== null && (typeof body !== "string" || body.length > 65536))
  ) return;
  const task = redactSecrets(`Address ${url}: ${title}\n\n${body ?? ""}`.trim());
  return { number, key: `issue-${number}`, url, task };
}

export async function intakeIssues(
  service: FarcastServiceApi,
  id: string,
  options: { author: string; agent: AgentName; apply: boolean },
  runner: Pick<CommandRunner, "run"> = new BunCommandRunner(),
) {
  if (!service.campaign) throw new FarcastError("UNAVAILABLE", "Campaigns unavailable");
  const { author, agent } = options;
  const apply = options.apply === true;
  if (!author || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(author))
    throw new FarcastError("USAGE_ERROR", "Specify one trusted GitHub author login");
  const { campaign, tasks } = await service.campaign({ action: "status", campaignId: id });
  if (!campaign || !tasks) throw new FarcastError("UNAVAILABLE", "Missing campaign status");
  const repo = campaign.repo.includes(":")
    ? repoFromOriginUrl(campaign.repo)
    : campaign.repo.replace(/\.git$/i, "");
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]+$/i.test(repo))
    throw new FarcastError("USAGE_ERROR", "Issue intake requires a GitHub repository");
  if (campaign.cancelled || campaign.sealed || campaign.total >= campaign.maxTasks)
    throw new FarcastError("USAGE_ERROR", "Campaign cancelled, sealed or at task limit");

  const query = new URLSearchParams({ state: "open", labels: "farcast", creator: author, per_page: String(limit) });
  const result = await runner.run(
    ["gh", "api", "--hostname", "github.com", `repos/${repo}/issues?${query}`],
    { timeoutMs: 30_000, env: { GH_PROMPT_DISABLED: "1" } },
  ).catch(() => {
    throw new FarcastError("UNAVAILABLE", "Could not run gh api");
  });
  if (result.timedOut) throw new FarcastError("TIMEOUT", "GitHub issue lookup timed out");
  if (result.exitCode !== 0) throw new FarcastError("UNAVAILABLE", "GitHub issue lookup failed");
  let issues: unknown;
  try {
    issues = JSON.parse(result.stdout);
  } catch {
    throw new FarcastError("UNAVAILABLE", "Invalid GitHub issue response");
  }
  if (!Array.isArray(issues)) throw new FarcastError("UNAVAILABLE", "Expected a GitHub issue list");

  const seen = new Set(tasks.map((task) => task.key));
  const candidates = [];
  for (const issue of issues.slice(0, limit)) {
    const item = candidate(issue, repo, author);
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    candidates.push(item);
    if (candidates.length >= campaign.maxTasks - campaign.total) break;
  }
  if (apply) {
    for (const { key, task } of candidates)
      await service.campaign({ action: "add", campaignId: id, key, task, agent });
  }
  return { campaignId: id, repo, author, agent, apply, candidates, queued: apply ? candidates.length : 0 };
}
