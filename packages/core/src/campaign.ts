import { deliver, discover, panel, policy, spend } from "./automation.ts";
import { randomUUID } from "node:crypto";
import { assertSafeGitRef, assertSafeGitRemote, normalizeRepoRemote } from "./git.ts";
import { redactSecrets } from "./redact.ts";
import {
  FarcastError,
  SUBSCRIBER_PATTERN,
  type StartOptions,
  type FollowupOptions,
  type HandoffMode,
  type RunWithAttempts,
} from "./types.ts";
import type {
  CampaignContext,
  CampaignInput,
  CampaignResult,
  CampaignReview,
  CampaignSummary,
  CampaignTask,
} from "./campaign-types.ts";
import { evidence, profileDigest, verify } from "./verification.ts";
import { patch, sweep } from "./sweep.ts";
import { trialReport } from "./trial.ts";

export interface Reservation {
  id: string;
  owner: string;
  key: string;
  baseSha: string;
}
export interface Controller extends CampaignContext {
  launch(options: StartOptions, reservation: Reservation): Promise<RunWithAttempts>;
  repair(options: FollowupOptions, reserve: (head: string | null) => void): Promise<unknown>;
  sleep(ms: number): Promise<void>;
}
interface Campaign extends Omit<CampaignSummary, "paused" | "sealed" | "cancelled"> {
  policyHash?: string;
  cancelled: number;
  paused: number;
  sealed: number;
  drift: number;
  maxRepairs: number;
  handoff: HandoffMode;
  owner: string | null;
}
interface Row extends Pick<CampaignTask, "key" | "task" | "agent" | "runId" | "error"> {
  phase: string;
  checked: string | null;
  repairs: number;
}
const active =
  "('preparing','submitting','manual','needs_input','running','stale','uncertain','repairing','stopped')";
function atLocalLimit(ctx: CampaignContext) {
  return !!ctx.db.query(`SELECT 1 FROM campaign_tasks WHERE phase IN ${active} LIMIT 1 OFFSET 31`).get();
}
const totals = `SELECT c.*,
 count(t.key) total, coalesce(sum(t.phase IN ${active}),0) active,
 coalesce(sum(t.phase IN ('failed','manual','needs_input','uncertain','stale','stopped') OR t.error IS NOT NULL),0) blocked,
 coalesce(sum(t.phase='queued'),0) queued, coalesce(sum(t.phase='done'),0) done
 FROM campaigns c LEFT JOIN campaign_tasks t ON t.campaign=c.id`;
function usage(message: string): never {
  throw new FarcastError("USAGE_ERROR", message);
}
function required(value: string | undefined, name: string) {
  const text = value?.trim();
  if (!text || redactSecrets(text) !== text) usage(`Supply ${name} without credentials`);
  return text;
}
function limit(n: number, min: number, max: number) {
  if (!Number.isSafeInteger(n) || n < min || n > max) usage(`Expected an integer from ${min} to ${max}`);
  return n;
}
function message(e: unknown) {
  return redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 1000);
}
function summary(c: Campaign): CampaignSummary {
  const {
    id,
    objective,
    repo,
    base,
    baseSha,
    profile,
    maxActive,
    maxTasks,
    total,
    active,
    blocked,
    queued,
    done,
    updatedAt,
  } = c;
  return {
    id,
    objective,
    repo,
    base,
    baseSha,
    profile,
    maxActive,
    maxTasks,
    total,
    active,
    blocked,
    queued,
    done,
    updatedAt,
    automation: c.automation,
    calls: c.calls,
    maxCalls: c.maxCalls,
    cancelled: !!c.cancelled,
    revision: c.revision,
    baseChanged: !!c.drift,
    maxRepairs: c.maxRepairs,
    paused: !!c.paused,
    sealed: !!c.sealed,
  };
}
export function listCampaigns({ db }: Pick<CampaignContext, "db">) {
  const campaigns = db
    .query<Campaign, []>(totals + " GROUP BY c.id ORDER BY c.updatedAt DESC")
    .all()
    .map(summary);
  const byId = new Map(campaigns.map(c => [c.id, c]));
  const monitors = db.query<{ campaign: string; action: string; state: string }, []>(
    "SELECT campaign,action,state FROM campaign_actions WHERE action GLOB 'monitor/*' ORDER BY rowid",
  ).all();
  for (const { campaign, action, state } of monitors) {
    const item = byId.get(campaign);
    if (item) (item.actions ??= []).push({ action, state });
  }
  return campaigns;
}
function get(ctx: CampaignContext, id: string) {
  const c = ctx.db.query<Campaign, [string]>(totals + " WHERE c.id=? GROUP BY c.id").get(id);
  if (!c) throw new FarcastError("NOT_FOUND", "Campaign not found");
  return c;
}
function rows(ctx: CampaignContext, id: string) {
  return ctx.db.query<Row, [string]>("SELECT * FROM campaign_tasks WHERE campaign=? ORDER BY rowid").all(id);
}
function emit(ctx: CampaignContext, id: string, kind: string, text: string) {
  ctx.db
    .query("INSERT INTO campaign_events(campaign,kind,message,time) VALUES(?,?,?,?)")
    .run(id, kind, redactSecrets(text), ctx.now());
}
async function remoteHead(ctx: CampaignContext, repo: string, base: string) {
  const result = await ctx.runner.run(
    ["git", "ls-remote", "--", normalizeRepoRemote(repo), "refs/heads/" + base],
    { timeoutMs: 30000, env: { GIT_TERMINAL_PROMPT: "0" } },
  );
  const sha = result.stdout.split(/\s/)[0];
  if (result.exitCode || !sha || !/^[0-9a-f]{40}$/.test(sha))
    throw new FarcastError("GIT_ERROR", "Cannot resolve campaign base branch");
  return sha;
}
function enabled(ctx: CampaignContext, r: Reservation) {
  const c = get(ctx, r.id);
  if (c.paused || c.owner !== r.owner) usage("Campaign paused or ownership changed");
  return c;
}
export function reserve(ctx: CampaignContext, r: Reservation, runId: string) {
  const c = enabled(ctx, r);
  if (
    c.active >= c.maxActive ||
    atLocalLimit(ctx) ||
    !ctx.db
      .query(
        "UPDATE campaign_tasks SET runId=?,phase='preparing' WHERE campaign=? AND key=? AND phase='queued'",
      )
      .run(runId, r.id, r.key).changes
  )
    usage("Task already reserved or at capacity");
  spend(ctx, r.id);
  emit(ctx, r.id, "dispatching", r.key + " " + runId);
}
export function submitting(ctx: CampaignContext, r: Reservation, sha?: string | null) {
  ctx.db
    .transaction(() => {
      enabled(ctx, r);
      if (sha !== r.baseSha) usage("Handoff base differs from campaign baseline");
      if (
        !ctx.db
          .query(
            "UPDATE campaign_tasks SET phase='submitting' WHERE campaign=? AND key=? AND phase='preparing'",
          )
          .run(r.id, r.key).changes
      )
        usage("Lost launch reservation");
    })
    .immediate();
}
async function details(ctx: CampaignContext, c: Campaign, row: Row): Promise<CampaignTask> {
  const run = row.runId ? await ctx.service.getRunDetails(row.runId) : undefined;
  const a = run?.attempts[0];
  const history = a
    ? ctx.db
        .query<
          {
            mode: string;
            status: string;
            headSha: string;
            baseSha: string;
            profile: string;
            started: string;
            finished: string | null;
            members: string;
          },
          [string]
        >(
          "SELECT mode,status,head_sha headSha,base_sha baseSha,profile,started,finished,members FROM verification_jobs WHERE attempt_id=? ORDER BY id DESC LIMIT 20",
        )
        .all(a.id)
        .map((j) => ({ ...j, members: JSON.parse(j.members) as string[] }))
    : [];
  const headSha = a?.resultSha ?? null;
  const proof = a ? evidence(ctx, a.id, c.profile ?? undefined) : null;
  if (proof && (c.drift || proof.baseSha !== c.baseSha))
    proof.eligible = false;
  const reviews =
    row.runId && headSha
      ? ctx.db
          .query<CampaignReview, [string, string, string]>(
            "SELECT reviewer,headSha,baseSha,win,risk,recommendation,findings,complete FROM campaign_reviews WHERE runId=? AND headSha=? AND baseSha=?",
          )
          .all(row.runId, headSha, c.baseSha)
          .map((r) => ({ ...r, complete: !!r.complete }))
      : [];
  const status = a?.sync?.phase === "needs_input" && row.phase === "running" ? "needs_input" : row.phase;
  return {
    ...(status === "manual" ? { instructions: run?.events.find((e) => e.kind === "launched")?.message } : {}),
    ...(a?.prUrl ? { prUrl: a.prUrl } : {}),
    history,
    repairs: row.repairs,
    key: row.key,
    task: row.task,
    agent: row.agent,
    runId: row.runId,
    status,
    headSha,
    error: row.error ?? a?.error ?? null,
    evidence: proof,
    reviews,
    decision: "pending",
    overlaps: [],
  };
}
function setPhase(ctx: CampaignContext, id: string, key: string, phase: string, error: string | null = null) {
  ctx.db
    .transaction(() => {
      ctx.db
        .query("UPDATE campaign_tasks SET phase=?,error=? WHERE campaign=? AND key=?")
        .run(phase, error, id, key);
      emit(ctx, id, phase, key + " " + (error ?? phase));
    })
    .immediate();
}

async function stopTask(ctx: Controller, id: string, row: Row) {
  if (!row.runId) return { key: row.key, remote: "unconfirmed" };
  try {
    const response = await ctx.service.stop({ runId: row.runId });
    const a = response.attempts[0];
    const confirmed = a?.agent === "codex" && a.stopped;
    setPhase(
      ctx,
      id,
      row.key,
      confirmed ? "abandoned" : "stopped",
      confirmed ? null : "Remote cancellation unconfirmed",
    );
    return {
      key: row.key,
      remote: confirmed ? "acknowledged" : "unconfirmed",
      message: a?.message,
    };
  } catch (error) {
    return { key: row.key, remote: "unconfirmed", message: message(error) };
  }
}

async function dispatch(ctx: Controller, c: Campaign, row: Row, owner: string) {
  const { id, repo, base, handoff, baseSha } = c;
  const { key, task, agent } = row;
  try {
    const run = await ctx.launch(
      { repo, base, handoff, task, agent, repoLocalPath: process.cwd() },
      { id, owner, key, baseSha },
    );
    if (run.attempts[0]?.pendingCommand) setPhase(ctx, id, key, "manual");
    if (get(ctx, id).cancelled) await stopTask(ctx, id, { ...row, runId: run.id });
  } catch (e) {
    if (get(ctx, id).owner !== owner) return;
    const current = rows(ctx, id).find((t) => t.key === key);
    if (current?.phase === "queued" && (get(ctx, id).paused || atLocalLimit(ctx))) return;
    if (current?.phase === "queued" && e instanceof FarcastError && e.message.includes("budget exhausted"))
      throw e;
    setPhase(
      ctx,
      id,
      key,
      ["submitting", "uncertain"].includes(current?.phase ?? "") ? "uncertain" : "failed",
      message(e),
    );
  }
}

function needsCheck(row: Row) {
  return row.phase === "done" && !row.checked;
}

async function automaticCheck(
  ctx: Controller,
  c: Campaign,
  row: Row,
  owner: string,
  baseChanged: () => Promise<boolean>,
) {
  const { id, baseSha, profile } = c;
  const { key, runId } = row;
  if (!runId || !profile) return;
  const a = (await ctx.service.getRunDetails(runId)).attempts[0];
  if (!a?.resultSha || a.baseSha !== baseSha || a.status !== "done")
    usage("Cannot verify campaign result. Inspect the attempt and its base.");
  const reservation = { id, key, baseSha, owner };
  let head = a.resultSha;
  // Leave checked unset until a terminal decision or the atomic repair reservation.
  const finish = (error: string | null = null) => {
    ctx.db.transaction(() => {
      if (get(ctx, id).owner !== owner) return;
      const changed = ctx.db.query(`UPDATE campaign_tasks SET checked=?,error=?
        WHERE runId=? AND phase='done' AND checked IS NULL AND EXISTS
        (SELECT 1 FROM attempts WHERE id=? AND status='done' AND result_sha=? AND base_sha=?)`)
        .run(head, error, runId, a.id, head, baseSha).changes;
      if (changed && error) emit(ctx, id, "verification.escalated", `${key} ${head}: ${error}`);
    }).immediate();
  };
  try {
    enabled(ctx, reservation);
    let result = evidence(ctx, a.id, profile);
    if (!result?.current) {
      const { pulled } = await ctx.service.pull({ runId });
      enabled(ctx, reservation);
      head = pulled[0]?.resultSha ?? head;
      await verify(
        {
          ...ctx,
          automatic: true,
          beforeUpload: () => {
            enabled(ctx, reservation);
            spend(ctx, id);
          },
        },
        { action: "verify", runId, profile },
      );
      result = evidence(ctx, a.id, profile);
    }
    if (!result?.current || result.headSha !== head || result.baseSha !== baseSha) return;
    if (result.eligible) return finish();
    const settings = ctx.config.verification?.profiles?.[profile];
    if (
      !result.automatic || settings?.auto !== true || settings.repo !== c.repo ||
      profileDigest(ctx, settings) !== result.profileDigest
    )
      return finish("Inspect verification manually: missing or changed automatic approval");
    if (result.status !== "failed" || !result.finished)
      return finish("Verification interrupted or incomplete. Inspect the job before retrying.");
    if (row.repairs >= c.maxRepairs)
      return finish(c.maxRepairs
        ? `Repair limit reached (${row.repairs}/${c.maxRepairs}). Review the failure.`
        : "Verification failed. Automatic repairs disabled.");
    const step = result.steps.findIndex((s) => s.exitCode !== 0);
    if (step < 0) return finish("Missing failed verification step");
    const current = enabled(ctx, reservation);
    if (current.active >= current.maxActive || atLocalLimit(ctx) || (await baseChanged())) return;
    await ctx.repair({
      runId,
      agent: row.agent,
      message: `Verification of ${head} failed at step ${step + 1} (exit ${result.steps[step]!.exitCode}). Reproduce and fix the problem without weakening checks. Push a new result to the same handoff branch.`,
    }, (remote) => {
      ctx.db.transaction(() => {
        const live = enabled(ctx, reservation);
        const latest = evidence(ctx, a.id, profile);
        if (remote !== head || !latest?.current || latest.id !== result.id)
          usage("Verification or handoff changed before repair. Inspect the latest result.");
        if (live.active >= live.maxActive || atLocalLimit(ctx)) usage("Campaign capacity exhausted");
        if (!ctx.db.query(`UPDATE campaign_tasks SET repairs=repairs+1,phase='repairing',checked=?,error=NULL
          WHERE runId=? AND phase='done' AND checked IS NULL AND repairs<?`).run(head, runId, live.maxRepairs).changes)
          usage("Lost repair reservation");
        spend(ctx, id);
        emit(ctx, id, "repairing", `${key} ${head} (${row.repairs + 1}/${live.maxRepairs})`);
      }).immediate();
    });
    if (get(ctx, id).cancelled) await stopTask(ctx, id, row);
  } catch (e) {
    const state = rows(ctx, id).find((t) => t.key === key);
    if (state?.phase !== "repairing" && e instanceof FarcastError && e.message.includes("budget exhausted"))
      throw e;
    if (state?.phase === "repairing" && get(ctx, id).owner === owner)
      setPhase(ctx, id, key, "uncertain", `Repair submission uncertain. Check the remote session. ${message(e)}`);
    else if (!get(ctx, id).paused) finish(message(e));
  }
}

async function tick(ctx: Controller, c: Campaign): Promise<CampaignResult> {
  const { db } = ctx;
  const { id } = c;
  async function baseChanged() {
    if ((await remoteHead(ctx, c.repo, c.base)) === c.baseSha) return false;
    db.transaction(() => {
      db.query("UPDATE campaigns SET paused=1,drift=1 WHERE id=?").run(id);
      emit(ctx, id, "base.changed", "Base moved. Start a fresh campaign on the new base.");
    }).immediate();
    return true;
  }
  const automation = policy(ctx, c)?.p;
  if ((c.profile || automation) && !ctx.compute) usage("Use the CLI worker for automatic verification");
  const owner = randomUUID();
  const now = () => Date.parse(ctx.now());
  if (
    !db
      .query("UPDATE campaigns SET owner=?,expires=? WHERE id=? AND (owner IS NULL OR expires<=?)")
      .run(owner, now() + 90000, id, now()).changes
  )
    return { idle: true, busy: true };
  const heartbeat = setInterval(
    () => db.query("UPDATE campaigns SET expires=? WHERE id=? AND owner=?").run(now() + 90000, id, owner),
    30000,
  );
  try {
    for (const row of rows(ctx, id)) {
      const runId = row.runId;
      if (!runId) continue;
      if (["preparing", "submitting", "repairing"].includes(row.phase)) {
        row.phase = "uncertain";
        setPhase(
          ctx,
          id,
          row.key,
          "uncertain",
          "Interrupted submission. Check the remote session before resolving.",
        );
      }
      if (["done", "failed", "abandoned", "stopped", "archived"].includes(row.phase)) continue;
      if (get(ctx, id).owner !== owner) return { idle: true };
      const a = (await ctx.service.getRunDetails(runId)).attempts[0];
      if (!a || a.status === "failed" || (a.sync?.nextCheckAt && Date.parse(a.sync.nextCheckAt) > now()))
        continue;
      let release;
      try {
        release = ctx.service.claimWatcher?.(runId, 180);
      } catch {
        continue;
      }
      try {
        const last = Date.parse(a.sync?.lastProviderCheckAt ?? "");
        await ctx.service.status({
          runId,
          resultOnly: row.phase === "uncertain" || now() - last < 600000,
          waitDelayMs: Math.min(120000, 15000 + Math.max(0, now() - Date.parse(a.createdAt)) / 5),
        });
      } finally {
        release?.();
      }
    }
    c = get(ctx, id);
    if (!c.paused && automation?.discovery && !c.sealed && !c.queued && c.total < c.maxTasks) {
      if (!(await baseChanged())) {
        await discover(
          ctx,
          summary(c),
          automation,
          rows(ctx, id).map(({ key, task }) => ({ key, task })),
          (key, task, agent) => {
            enabled(ctx, { id, key, owner, baseSha: c.baseSha });
            mutate(ctx, id, { action: "add", campaignId: id, key, task, agent });
          },
        );
      }
      c = get(ctx, id);
    }
    const ready = rows(ctx, id);
    if (
      !c.paused &&
      ((c.queued && c.active < c.maxActive) ||
        (c.profile && ready.some(needsCheck)))
    ) {
      if (!(await baseChanged())) {
        for (const row of ready.sort((a, b) => Number(a.phase === "queued") - Number(b.phase === "queued"))) {
          if (row.phase !== "queued" && !(c.profile && needsCheck(row))) continue;
          const current = get(ctx, id);
          if (current.owner !== owner || current.paused) break;
          if (row.phase === "done" && c.profile) await automaticCheck(ctx, current, row, owner, baseChanged);
          if (row.phase === "queued" && current.active < current.maxActive && !atLocalLimit(ctx))
            await dispatch(ctx, current, row, owner);
        }
      }
    }
    if (automation?.reviewers) {
      for (const row of rows(ctx, id)) {
        if (row.phase !== "done") continue;
        const live = get(ctx, id);
        if (live.paused || live.owner !== owner) break;
        await panel(ctx, summary(live), automation, await details(ctx, live, row));
      }
    }
    const current = get(ctx, id);
    const pending =
      !current.cancelled &&
      rows(ctx, id).some((r) => ["manual", "needs_input", "running", "stale", "uncertain"].includes(r.phase) ||
        (!current.paused && current.profile && needsCheck(r)));
    return {
      campaign: summary(current),
      idle: !pending && (!!current.paused || !current.queued || current.active >= current.maxActive),
      delayMs: 15000,
    };
  } catch (error) {
    db.query("UPDATE campaigns SET paused=1 WHERE id=? AND owner=?").run(id, owner);
    emit(ctx, id, "worker.error", message(error));
    throw error;
  } finally {
    clearInterval(heartbeat);
    db.query("UPDATE campaigns SET owner=NULL,expires=NULL WHERE id=? AND owner=?").run(id, owner);
  }
}

function mutate(ctx: Controller, id: string, i: CampaignInput) {
  const { db } = ctx;
  db.transaction(() => {
    const c = get(ctx, id);
    if (c.cancelled && i.action !== "resolve") usage("Campaign was cancelled");
    if (i.action === "add") {
      const key = required(i.key, "a task key"),
        task = required(i.task, "a task");
      if (!SUBSCRIBER_PATTERN.test(key) || !i.agent || !["claude", "codex", "agy", "kiro"].includes(i.agent))
        usage("Specify a safe key and one agent");
      const previous = rows(ctx, id).find((r) => r.key === key);
      if (previous) {
        if (previous.agent !== i.agent || previous.task !== task) usage("Key already used for another task");
        return;
      }
      if (c.sealed || c.total >= c.maxTasks) usage("Campaign sealed or at task limit");
      db.query("INSERT INTO campaign_tasks(campaign,key,task,agent) VALUES(?,?,?,?)").run(
        id,
        key,
        task,
        i.agent,
      );
      emit(ctx, id, "queued", key);
    } else if (i.action === "resolve") {
      const key = required(i.key, "a task key");
      if (
        !db
          .query(
            "UPDATE campaign_tasks SET phase='abandoned',error=NULL WHERE campaign=? AND key=? AND phase IN ('uncertain','stale','manual','needs_input','stopped','failed')",
          )
          .run(id, key).changes
      )
        usage("Only a blocked submission can be abandoned");
      emit(ctx, id, "abandoned", key + " may still be running remotely");
    } else {
      if (i.action === "resume" && c.drift) usage("Campaign base changed. Create a fresh campaign.");
      if (i.action === "resume" && (c.profile || c.automation) && !ctx.compute)
        usage("Use the CLI for automatic verification");
      if (i.action === "seal") db.query("UPDATE campaigns SET sealed=1 WHERE id=?").run(id);
      else db.query("UPDATE campaigns SET paused=? WHERE id=?").run(Number(i.action === "pause"), id);
      emit(ctx, id, i.action, i.action);
    }
  }).immediate();
  return { campaign: summary(get(ctx, id)) };
}
async function notifications(ctx: Controller, c: Campaign, i: CampaignInput) {
  const subscriber = required(i.subscriber, "a subscriber");
  if (!SUBSCRIBER_PATTERN.test(subscriber)) usage("Invalid subscriber");
  const { db } = ctx;
  if (i.action === "ack") {
    const event = limit(i.event ?? 0, 1, Number.MAX_SAFE_INTEGER);
    if (!db.query("SELECT 1 FROM campaign_events WHERE campaign=? AND id=?").get(c.id, event))
      usage("Unknown campaign event");
    db.query("INSERT OR IGNORE INTO campaign_acks VALUES(?,?)").run(subscriber, event);
  }
  let remaining = i.action === "ack" ? 0 : limit(i.timeoutSeconds ?? 30, 0, 3600) * 1000;
  for (;;) {
    const events = db
      .query<NonNullable<CampaignResult["events"]>[number], [string, string]>(
        "SELECT id,kind,message,time FROM campaign_events WHERE campaign=? AND NOT EXISTS (SELECT 1 FROM campaign_acks WHERE event=id AND subscriber=?) ORDER BY id LIMIT 100",
      )
      .all(c.id, subscriber);
    const current = get(ctx, c.id);
    const drained = !!current.sealed && !current.active && !current.queued &&
      (!!current.cancelled || !current.profile || !rows(ctx, c.id).some(needsCheck));
    if (events.length || remaining <= 0 || drained) return { events, drained, campaign: summary(current) };
    await ctx.sleep(500);
    remaining -= 500;
  }
}

export async function campaign(ctx: Controller, i: CampaignInput): Promise<CampaignResult> {
  const { db } = ctx;
  if (i.action === "list") return { campaigns: listCampaigns(ctx) };
  if (i.action === "verify") return verify(ctx, i);
  if (i.action === "create") {
    const id = randomUUID().replaceAll("-", "").slice(0, 12);
    const objective = required(i.objective, "an objective");
    const repo = assertSafeGitRemote(required(i.repo, "a repository"));
    const base = assertSafeGitRef(i.base ?? "main");
    const maxActive = limit(i.maxActive ?? 2, 1, 32),
      maxTasks = limit(i.maxTasks ?? 5, 1, 1000),
      maxRepairs = limit(i.maxRepairs ?? 0, 0, 3);
    const profile = i.profile && ctx.config.verification?.profiles?.[i.profile];
    if (
      i.profile &&
      (!profile || !profile.auto || profile.repo !== repo || !profile.includePaths?.length || !ctx.compute)
    )
      usage("Configure an approved automatic profile for this repo in the CLI");
    if (maxRepairs && !i.profile) usage("Automatic repairs require a verification profile");
    if (i.automation && !ctx.compute) usage("Configure automation through the CLI");
    const automation = policy(ctx, { repo, base, automation: i.automation });
    const maxCalls = i.maxCalls === undefined ? null : limit(i.maxCalls, 1, 100000);
    if (automation?.p.reviewers && !i.profile) usage("Automated reviewers require --profile");
    if (automation && !maxCalls) usage("Automation requires --max-calls");
    const sha = await remoteHead(ctx, repo, base);
    db.transaction(() => {
      db.query(
        `INSERT INTO campaigns(id,objective,repo,base,baseSha,handoff,maxActive,maxTasks,maxRepairs,profile,updatedAt)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        objective,
        repo,
        base,
        sha,
        i.handoff ?? "github",
        maxActive,
        maxTasks,
        maxRepairs,
        i.profile || null,
        ctx.now(),
      );
      db.query("UPDATE campaigns SET automation=?,policyHash=?,maxCalls=? WHERE id=?").run(
        i.automation || null,
        automation?.hash ?? null,
        maxCalls,
        id,
      );
      emit(ctx, id, "created", "Paused until resumed");
    }).immediate();
    return { campaign: summary(get(ctx, id)) };
  }
  const id = required(i.campaignId, "a campaign ID");
  const c = get(ctx, id);
  switch (i.action) {
    case "add":
    case "resolve":
    case "pause":
    case "resume":
    case "seal":
      return mutate(ctx, id, i);
    case "wait":
    case "ack":
      return notifications(ctx, c, i);
    case "cancel": {
      db.transaction(() => {
        db.query("UPDATE campaigns SET cancelled=1,paused=1,sealed=1 WHERE id=?").run(id);
        db.query(
          "UPDATE campaign_tasks SET phase='abandoned' WHERE campaign=? AND phase='queued' AND runId IS NULL",
        ).run(id);
        emit(ctx, id, "cancelled", "New dispatch stopped. Remote cancellation requires confirmation.");
      }).immediate();
      const results = [];
      for (const row of rows(ctx, id)) {
        if (["submitting", "preparing", "repairing"].includes(row.phase)) {
          results.push({
            key: row.key,
            remote: "unconfirmed",
            message: "Submission in progress. Reconcile the remote session.",
          });
          continue;
        }
        if (!row.runId || !["manual", "needs_input", "running", "stale", "uncertain"].includes(row.phase))
          continue;
        results.push(await stopTask(ctx, id, row));
      }
      return { campaign: summary(get(ctx, id)), results };
    }
    case "tick":
      return tick(ctx, c);
  }
  const info = summary(c);
  let automation;

  if (c.automation && !c.cancelled) {
    try {
      automation = policy(ctx, c)?.p;
      info.requiredReviewers = Object.keys(automation?.reviewers ?? {});
    } catch (error) {
      if (i.action !== "status" && i.action !== "trial") throw error;
      info.policyError = message(error);
    }
  }
  if (c.cancelled && !["status", "trial", "sweep", "packet"].includes(i.action)) usage("Campaign was cancelled");
  const tasks = await Promise.all(rows(ctx, id).map((r) => details(ctx, c, r)));
  if (i.action === "status" || i.action === "trial" || i.action === "sweep") {
    if (i.action === "sweep" && !c.drift && (await remoteHead(ctx, c.repo, c.base)) !== c.baseSha) {
      info.baseChanged = true;
      for (const task of tasks) if (task.evidence) task.evidence.eligible = false;
    }
    const actions = db
      .query<{ action: string; state: string }, [string]>(
        "SELECT action,state FROM campaign_actions WHERE campaign=? ORDER BY rowid",
      )
      .all(id);
    const status = { campaign: info, actions, tasks: await sweep(ctx, info, tasks) };
    return i.action === "trial" ? { trial: trialReport(status, automation) } : status;
  }
  const t = tasks.find((t) => (i.key ? t.key === i.key : t.runId === i.runId));
  if (!t?.runId || (i.runId && i.runId !== t.runId)) usage("Select a launched campaign task");
  const packet = await patch(ctx, info, t);
  if (i.action === "packet") return { packet: { ...packet, task: t.task, evidence: t.evidence } };
  if (packet.headSha !== i.headSha || c.drift) usage("The result changed. Request a fresh review packet.");
  if (i.action === "review") {
    if (
      i.baseSha !== c.baseSha ||
      !["low", "medium", "high"].includes(i.risk ?? "") ||
      !["low", "medium", "high"].includes(i.win ?? "") ||
      !["ship", "drop", "hold", "fix"].includes(i.recommendation ?? "")
    )
      usage("Supply current baseline, win, risk and recommendation");
    if (i.complete && packet.incomplete) usage("Incomplete review packet");
    const reviewer = required(i.reviewer, "reviewer"),
      findings = required(i.findings, "findings");
    if (reviewer.startsWith("auto/")) usage("Reserved reviewer identity");
    db.transaction(() => {
      db.query("INSERT OR REPLACE INTO campaign_reviews VALUES(?,?,?,?,?,?,?,?,?)").run(
        t.runId!,
        i.headSha!,
        c.baseSha,
        reviewer,
        i.win!,
        i.risk!,
        i.recommendation!,
        findings,
        Number(i.complete === true),
      );
      emit(ctx, id, "review", t.key + " " + reviewer);
    }).immediate();
    return {
      campaign: summary(get(ctx, id)),
      reviews: (
        await details(
          ctx,
          c,
          rows(ctx, id).find((r) => r.key === t.key)!,
        )
      ).reviews,
    };
  }
  if (i.action === "deliver") {
    const config = policy(ctx, c);
    if (!ctx.compute || !config) usage("Delivery requires CLI automation");
    return deliver(ctx, info, config.p, tasks, t, !!i.dryRun);
  }
  if (
    i.action !== "ship" ||
    (await sweep(ctx, info, tasks)).find((item) => item.key === t.key)?.decision !== "ship"
  )
    usage("Current verified result and complete low-risk reviews without conflicts required");
  if (t.prUrl) usage("A pull request already exists for this task");
  if ((await remoteHead(ctx, c.repo, c.base)) !== c.baseSha) usage("Base branch moved");
  if (get(ctx, id).revision !== c.revision) usage("Campaign changed during review. Repeat the sweep");
  const shipped = await ctx.service.ship({
    runId: t.runId,
    title: required(i.title, "a PR title"),
    expectedSha: packet.headSha,
    draft: true,
  });
  return { shipped };
}
