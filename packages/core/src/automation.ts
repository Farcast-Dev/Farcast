import path from "node:path";
import { createHash } from "node:crypto";
import type { CampaignContext, CampaignSummary, CampaignTask } from "./campaign-types.ts";
import { FarcastError, type AgentName } from "./types.ts";
import { redactSecrets } from "./redact.ts";
import { patch, sweep } from "./sweep.ts";

export interface Automation {
  repo: string;
  base: string;
  discovery?: { command: string[]; agent: AgentName; rounds: number };
  reviewers?: Record<string, string[]>;
  delivery?: { stages: { name: string; command: string[] }[]; monitor?: boolean };
}
export const automationSchema = `
ALTER TABLE campaigns ADD COLUMN automation TEXT;
ALTER TABLE campaigns ADD COLUMN policyHash TEXT;
ALTER TABLE campaigns ADD COLUMN maxCalls INTEGER;
ALTER TABLE campaigns ADD COLUMN calls INTEGER NOT NULL DEFAULT 0;
ALTER TABLE campaigns ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0;
CREATE TABLE campaign_actions (
 campaign TEXT NOT NULL REFERENCES campaigns(id), action TEXT NOT NULL, state TEXT NOT NULL,
 PRIMARY KEY(campaign,action)
);`;
function reject(reason: string): never {
  throw new FarcastError("USAGE_ERROR", reason);
}
export function commandOK(cmd: string[]) {
  return (
    Array.isArray(cmd) &&
    typeof cmd[0] === "string" &&
    path.isAbsolute(cmd[0]) &&
    cmd.every((v) => typeof v === "string" && v.length > 0 && redactSecrets(v) === v)
  );
}
export function policy(
  ctx: CampaignContext,
  c: { automation?: string | null; repo: string; base: string; policyHash?: string | null },
) {
  if (!c.automation) return;
  const p = ctx.config.automation?.[c.automation];
  const d = p?.discovery;
  const panel = Object.entries(p?.reviewers ?? {});
  const validName = (n: string) => /^[\w.-]{1,64}$/.test(n);
  if (
    !p ||
    p.repo !== c.repo ||
    p.base !== c.base ||
    !validName(c.automation) ||
    (d &&
      (!commandOK(d.command) ||
        !["codex", "claude", "kiro", "agy"].includes(d.agent) ||
        !Number.isSafeInteger(d.rounds) ||
        d.rounds < 1 ||
        d.rounds > 20)) ||
    (!d && panel.length === 0) ||
    panel.length > 8 ||
    panel.some(([n, v]) => !validName(n) || !commandOK(v)) ||
    (p.delivery &&
      (panel.length < 2 ||
        (p.delivery.monitor !== undefined && typeof p.delivery.monitor !== "boolean") ||
        !Array.isArray(p.delivery.stages) ||
        p.delivery.stages.some((s) => !s || !validName(s.name) || !commandOK(s.command)) ||
        new Set(p.delivery.stages.map((s) => s.name)).size !== p.delivery.stages.length))
  )
    reject("Invalid local automation policy or repository binding");
  const hash = createHash("sha256").update(JSON.stringify(p)).digest("hex");
  if (c.policyHash && c.policyHash !== hash) reject("Automation settings changed. Start a new campaign.");
  return { p, hash };
}
export async function invoke(ctx: CampaignContext, cmd: string[], input: object, timeoutMs = 120000) {
  if (!commandOK(cmd)) reject("A trusted absolute executable is required");
  const result = await ctx.runner.run(cmd, {
    cwd: ctx.config.farcastHome,
    env: Object.fromEntries(
      Object.keys(process.env)
        .filter((k) => /(TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|AUTHORIZATION|PRIVATE_KEY)/i.test(k))
        .map((k) => [k, undefined]),
    ),
    stdin: JSON.stringify(input),
    timeoutMs,
  });
  if (result.exitCode !== 0 || result.timedOut || result.stdout.length > 1048576)
    reject("Automation command failed or timed out. Inspect its outcome before retrying.");
  try {
    const data: unknown = JSON.parse(result.stdout);
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {}
  return reject("Invalid automation response");
}
export function spend(ctx: CampaignContext, id: string, n = 1) {
  if (
    !ctx.db
      .query(
        "UPDATE campaigns SET calls=calls+? WHERE id=? AND paused=0 AND cancelled=0 AND (maxCalls IS NULL OR calls+?<=maxCalls)",
      )
      .run(n, id, n).changes
  )
    reject("Campaign paused or submission budget exhausted");
}
function event(ctx: CampaignContext, id: string, kind: string, value: string) {
  ctx.db
    .query("INSERT INTO campaign_events(campaign,kind,message,time) VALUES(?,?,?,?)")
    .run(id, kind, redactSecrets(value), ctx.now());
}
function state(ctx: CampaignContext, id: string, key: string) {
  return ctx.db
    .query<{ state: string }, [string, string]>(
      "SELECT state FROM campaign_actions WHERE campaign=? AND action=?",
    )
    .get(id, key)?.state;
}
async function once(ctx: CampaignContext, id: string, key: string, cost: number, run: () => Promise<void>) {
  if (state(ctx, id, key)) reject("This operation was already submitted");
  ctx.db
    .transaction(() => {
      spend(ctx, id, cost);
      ctx.db.query("INSERT INTO campaign_actions VALUES(?,?,'pending')").run(id, key);
      event(ctx, id, "automation.pending", key);
    })
    .immediate();
  let outcome = "blocked";
  try {
    await run();
    outcome = "complete";
  } finally {
    ctx.db
      .transaction(() => {
        ctx.db
          .query("UPDATE campaign_actions SET state=? WHERE campaign=? AND action=?")
          .run(outcome, id, key);
        event(ctx, id, "automation." + outcome, key);
        if (outcome === "blocked") ctx.db.query("UPDATE campaigns SET paused=1 WHERE id=?").run(id);
      })
      .immediate();
  }
}
export async function discover(
  ctx: CampaignContext,
  c: CampaignSummary,
  p: Automation,
  briefs: { key: string; task: string }[],
  add: (key: string, task: string, agent: AgentName) => void,
) {
  const d = p.discovery;
  if (!d || c.sealed || c.total >= c.maxTasks || c.queued) return;
  for (let round = 1; round <= d.rounds; round++) {
    const key = "discover/" + round;
    if (state(ctx, c.id, key) === "complete") continue;
    if (state(ctx, c.id, key)) return;
    const capacity = c.maxTasks - c.total;
    await once(ctx, c.id, key, 1, async () => {
      const data = await invoke(ctx, d.command, {
        action: "discover",
        repo: c.repo,
        baseSha: c.baseSha,
        objective: c.objective,
        prior: briefs,
        capacity,
        round,
      });
      const tasks = data.tasks;
      if (!Array.isArray(tasks) || tasks.length > capacity || data.baseSha !== c.baseSha)
        reject("Invalid discovery result");
      ctx.db
        .transaction(() => {
          for (const item of tasks) {
            if (typeof item?.key !== "string" || typeof item.task !== "string" || item.task.length > 16000)
              reject("Invalid discovered task");
            add(item.key, item.task, d.agent);
          }
        })
        .immediate();
    });
    break;
  }
}
export async function panel(ctx: CampaignContext, c: CampaignSummary, p: Automation, t: CampaignTask) {
  const reviewers = Object.entries(p.reviewers ?? {});
  if (!t.runId || !t.headSha || !t.evidence?.eligible || !reviewers.length) return;
  const key = "panel/" + t.runId + "/" + t.headSha;
  if (state(ctx, c.id, key)) return;
  const packet = await patch(ctx, c, t);
  if (packet.incomplete) return;
  await once(ctx, c.id, key, reviewers.length, async () => {
    const responses = await Promise.allSettled(
      reviewers.map(async ([name, cmd]) => {
        const r = await invoke(ctx, cmd, {
          action: "review",
          repo: c.repo,
          task: t.task,
          packet,
          steps: t.evidence?.steps,
        });
        if (
          r.headSha !== packet.headSha ||
          r.baseSha !== packet.baseSha ||
          r.complete !== true ||
          typeof r.win !== "string" ||
          !["low", "medium", "high"].includes(r.win) ||
          typeof r.risk !== "string" ||
          !["low", "medium", "high"].includes(r.risk) ||
          typeof r.recommendation !== "string" ||
          !["ship", "hold", "drop", "fix"].includes(r.recommendation) ||
          typeof r.findings !== "string" ||
          !r.findings.trim() ||
          r.findings.length > 16000
        )
          reject("Invalid reviewer response");
        return {
          name,
          win: String(r.win),
          risk: String(r.risk),
          recommendation: String(r.recommendation),
          findings: redactSecrets(r.findings),
        };
      }),
    );
    ctx.db
      .transaction(() => {
        for (const response of responses) {
          if (response.status === "rejected") reject("Incomplete automated panel");
          const r = response.value;
          ctx.db
            .query("INSERT INTO campaign_reviews VALUES(?,?,?,?,?,?,?,?,1)")
            .run(
              t.runId!,
              packet.headSha,
              c.baseSha,
              "auto/" + r.name,
              r.win,
              r.risk,
              r.recommendation,
              r.findings,
            );
        }
      })
      .immediate();
  });
}

export async function deliver(
  ctx: CampaignContext,
  c: CampaignSummary,
  p: Automation,
  tasks: CampaignTask[],
  t: CampaignTask,
  dryRun: boolean,
) {
  if (
    !p.delivery ||
    !c.sealed ||
    c.active ||
    c.queued ||
    c.cancelled ||
    !t.prUrl ||
    !t.runId ||
    !t.headSha ||
    !/^[\w.-]+\/[\w.-]+$/.test(c.repo) ||
    !t.prUrl.startsWith("https://github.com/" + c.repo + "/pull/") ||
    !/^[1-9]\d*$/.test(t.prUrl.slice(("https://github.com/" + c.repo + "/pull/").length)) ||
    state(ctx, c.id, "panel/" + t.runId + "/" + t.headSha) !== "complete"
  )
    reject("Delivery requires a sealed, drained, enabled campaign with a reviewed GitHub PR");
  const prefix = "deliver/" + t.runId + "/" + t.headSha;
  const gh = async (...args: string[]) => {
    const out = await ctx.runner.run(["gh", ...args], { timeoutMs: 60000, cwd: ctx.config.farcastHome });
    if (out.exitCode || out.timedOut) reject("GitHub operation failed. Inspect PR state before continuing");
    return out.stdout;
  };
  const read = async () =>
    JSON.parse(
      await gh(
        "pr",
        "view",
        t.prUrl!,
        "--json",
        "state,headRefOid,baseRefName,baseRefOid,isDraft,reviewDecision,mergeStateStatus,mergeCommit,isCrossRepository",
      ),
    ) as Record<string, unknown>;
  const { db } = ctx;
  const { id } = c;
  const { stages, monitor } = p.delivery;
  const { prUrl, headSha } = t;
  const mergeKey = `${prefix}/pr/${prUrl.split("/").at(-1)}`;
  const previous = state(ctx, id, prefix);
  const checkpoint = state(ctx, id, mergeKey);
  const save = (key: string, value: string) =>
    db
      .query("INSERT OR REPLACE INTO campaign_actions(campaign,action,state) VALUES(?,?,?)")
      .run(id, key, value);
  let revision = c.revision;
  const current = () =>
    db
      .query<{ revision: number }, [string]>(
        "SELECT revision FROM campaigns WHERE id=? AND paused=0 AND cancelled=0",
      )
      .get(id)?.revision;
  const advance = (write: () => void) =>
    db
      .transaction(() => {
        if (revision == null || current() !== revision)
          reject("Campaign changed during delivery. Repeat preflight.");
        write();
        revision = current();
      })
      .immediate();

  if (previous === "complete") {
    if (!monitor || !checkpoint || !/^[a-f0-9]{40}$/.test(checkpoint)) reject("Delivery already completed");
    if (dryRun) return { dryRun, merged: checkpoint, stages: [], monitor };
    return { merged: checkpoint, stages: [], health: await monitorMerge(ctx, c, t, checkpoint) };
  }
  if (c.paused) reject("Campaign paused. Resume before delivery.");
  const ranked = await sweep(
    ctx,
    c,
    tasks.map((x) => ({ ...x, prUrl: undefined })),
  );
  if (ranked.find((x) => x.key === t.key)?.decision !== "ship") reject("Delivery blocked by the sweep");
  // Legacy attempts have no per-stage receipts. Replaying one could deploy twice.
  if (previous && !checkpoint) reject("Delivery lacks checkpoints. Reconcile manually.");
  for (const stage of stages) {
    const receipt = state(ctx, id, `${prefix}/stage/${stage.name}`);
    if (receipt && receipt !== "complete")
      reject(`Stage ${stage.name} was already submitted. Reconcile manually before continuing.`);
  }
  const pr = await read();
  if (!previous) {
    if (
      pr.headRefOid !== headSha ||
      pr.baseRefOid !== c.baseSha ||
      pr.baseRefName !== c.base ||
      pr.state !== "OPEN" ||
      pr.isDraft !== false ||
      pr.isCrossRepository !== false ||
      pr.reviewDecision !== "APPROVED" ||
      pr.mergeStateStatus !== "CLEAN"
    )
      reject("Expected an approved, clean, non-draft PR at the exact reviewed revisions");
    const checks: unknown = JSON.parse(await gh("pr", "checks", prUrl, "--required", "--json", "bucket"));
    if (!Array.isArray(checks) || !checks.length || checks.some((x) => x?.bucket !== "pass"))
      reject("Required checks must pass");
    if (c.maxCalls == null || (c.calls ?? 0) + 1 + stages.length > c.maxCalls)
      reject("Insufficient submission budget for delivery");
    if (dryRun) return { dryRun, stages: stages.map((s) => s.name), headSha, monitor };
    advance(() => {
      spend(ctx, id, 1 + stages.length);
      save(prefix, "pending");
      save(mergeKey, "pending");
      event(ctx, id, "automation.pending", prefix);
    });
  }
  let merged: string;
  const remaining: string[] = [];
  let activeStage: string | undefined;
  try {
    if (!previous) await gh("pr", "merge", prUrl, "--squash", "--match-head-commit", headSha);
    const result = previous ? pr : await read();
    const oid = (result.mergeCommit as { oid?: string } | null)?.oid;
    if (
      result.state !== "MERGED" ||
      result.headRefOid !== headSha ||
      result.baseRefName !== c.base ||
      result.isCrossRepository !== false ||
      typeof oid !== "string" ||
      !/^[a-f0-9]{40}$/.test(oid) ||
      (checkpoint && checkpoint !== "pending" && checkpoint !== oid)
    )
      reject("Merge unconfirmed. Inspect GitHub; the merge will not be retried.");
    const endpoint = `repos/${c.repo}/commits/`;
    const commit = JSON.parse(await gh("api", endpoint + oid));
    if (
      !Array.isArray(commit?.parents) ||
      commit.parents.length !== 1 ||
      commit.parents[0]?.sha !== c.baseSha
    )
      reject("Merge parent changed. No stages started.");
    merged = oid;
    if (previous && JSON.parse(await gh("api", endpoint + encodeURIComponent(c.base)))?.sha !== oid)
      reject("Base moved since merge. Reconcile release manually.");
    if (!dryRun)
      advance(() => {
        save(mergeKey, oid);
        save(prefix, "pending");
        event(ctx, id, previous ? "delivery.resumed" : "delivery.merged", `${prUrl} ${oid}`);
      });
    for (const stage of stages) {
      const key = `${prefix}/stage/${stage.name}`;
      if (state(ctx, id, key) === "complete") continue;
      remaining.push(stage.name);
      if (dryRun) continue;
      advance(() => {
        save(key, "pending");
        event(ctx, id, "stage.pending", `${stage.name} ${oid}`);
      });
      activeStage = key;
      const response = await invoke(
        ctx,
        stage.command,
        {
          action: "release",
          repo: c.repo,
          stage: stage.name,
          mergeSha: oid,
          headSha: t.headSha,
          pr: t.prUrl,
        },
        900000,
      );
      if (response.healthy !== true || response.mergeSha !== oid || response.stage !== stage.name)
        reject("Stage health not confirmed. Release stopped.");
      db.transaction(() => {
        const unchanged = current() === revision;
        save(key, "complete");
        event(ctx, id, "stage.healthy", stage.name + " " + oid);
        if (unchanged) revision = current();
      }).immediate();
      activeStage = undefined;
    }
    if (dryRun) return { dryRun, stages: remaining, headSha, merged, monitor };
    advance(() => {
      save(prefix, "complete");
      if (monitor) save(`monitor/${t.runId}/${headSha}/${merged}`, "pending");
      event(ctx, id, "automation.complete", prefix);
    });
  } catch (error) {
    if (!dryRun)
      db.transaction(() => {
        if (!activeStage && current() !== revision) return;
        if (activeStage) save(activeStage, "blocked");
        save(prefix, "blocked");
        db.query("UPDATE campaigns SET paused=1 WHERE id=?").run(id);
        event(ctx, id, "automation.blocked", activeStage ?? prefix);
      }).immediate();
    throw error;
  }
  return { merged, stages: remaining, health: monitor ? await monitorMerge(ctx, c, t, merged) : undefined };
}

async function monitorMerge(ctx: CampaignContext, c: CampaignSummary, t: CampaignTask, oid: string) {
  const key = `monitor/${t.runId}/${t.headSha}/${oid}`;
  const before = state(ctx, c.id, key);
  const [owner, name] = c.repo.split("/");
  let health = "unknown";
  try {
    const out = await ctx.runner.run(
      [
        "gh",
        "api",
        "graphql",
        "-f",
        "query=query($owner:String!,$name:String!,$oid:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$oid){... on Commit{oid statusCheckRollup{state}}}}}",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-f",
        `oid=${oid}`,
      ],
      { timeoutMs: 60000, cwd: ctx.config.farcastHome },
    );
    const response = JSON.parse(out.stdout);
    const commit = response?.data?.repository?.object;
    if (!out.exitCode && !out.timedOut && !response.errors && commit?.oid === oid) {
      switch (commit.statusCheckRollup?.state) {
        case "SUCCESS":
          health = "healthy";
          break;
        case "EXPECTED":
        case "PENDING":
          health = "pending";
          break;
        case "FAILURE":
        case "ERROR":
          health = "regression";
          break;
      }
    }
  } catch {
    // A failed observation is not evidence of a failed build.
  }
  const proposal = `${t.prUrl} ${oid}: inspect failing checks and seek human approval for a repair or revert.`;
  ctx.db
    .transaction(() => {
      const prior = state(ctx, c.id, key);
      if (prior === "regression" && (before !== prior || health !== "healthy")) health = "regression";
      if (health === "regression") ctx.db.query("UPDATE campaigns SET paused=1 WHERE id=?").run(c.id);
      if (prior === health) return;
      ctx.db
        .query("INSERT OR REPLACE INTO campaign_actions(campaign,action,state) VALUES(?,?,?)")
        .run(c.id, key, health);
      if (health === "regression") {
        event(ctx, c.id, "delivery.regression", proposal);
      } else event(ctx, c.id, `delivery.${health}`, `${t.prUrl} ${oid}`);
    })
    .immediate();
  if (health === "regression") reject(`Post-merge regression on ${proposal}`);
  return health;
}
