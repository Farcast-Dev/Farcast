import { commandOK, invoke } from "./automation.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CampaignContext, CampaignInput } from "./campaign-types.ts";
import { executeCompute, type ComputePlan, type StepResult } from "./compute.ts";
import { FarcastError } from "./types.ts";

export interface VerificationProfile {
  repo: string;
  commands: string[];
  image: string;
  allow?: string[];
  timeoutSeconds?: number;
  workdir?: string;
  benchmark?: string;
  auto?: boolean;
  includePaths?: string[];
  native?: Partial<Record<"macos" | "windows" | "ios" | "android", string[]>>;
}

export const verificationSchema = `
CREATE TABLE verification_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  head_sha TEXT NOT NULL, base_sha TEXT NOT NULL,
  profile TEXT NOT NULL, profile_digest TEXT NOT NULL, approval TEXT NOT NULL,
  mode TEXT NOT NULL, status TEXT NOT NULL, started TEXT NOT NULL, finished TEXT,
  steps TEXT, benchmark TEXT, members TEXT NOT NULL
);
CREATE INDEX verification_attempt ON verification_jobs(attempt_id, mode, id);
`;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

interface Job {
  automatic: number;
  id: number;
  headSha: string;
  baseSha: string;
  profile: string;
  profileDigest: string;
  approval: string;
  status: string;
  mode: string;
  started: string;
  finished: string | null;
  steps: string | null;
  benchmark: string | null;
}

export function profileDigest(ctx: CampaignContext, profile?: VerificationProfile) {
  return digest([profile, ctx.config.compute]);
}

export function evidence(ctx: CampaignContext, attemptId: string, requiredProfile = "default") {
  const job = ctx.db
    .query<Job & { current: number }, [string, string]>(
      `
    SELECT j.id, j.automatic, j.head_sha AS headSha, j.base_sha AS baseSha, j.profile,
      j.profile_digest AS profileDigest, j.approval, j.status, j.mode, j.started, j.finished, j.steps, j.benchmark,
      (a.status='done' AND a.result_sha=j.head_sha AND a.base_sha=j.base_sha) AS current
    FROM verification_jobs j JOIN attempts a ON a.id=j.attempt_id
    WHERE j.attempt_id=? AND j.profile=? AND j.mode='verify' ORDER BY j.id DESC LIMIT 1
  `,
    )
    .get(attemptId, requiredProfile);
  if (!job) return null;
  const profile = ctx.config.verification?.profiles?.[job.profile];
  const sample = ctx.db
    .query<{ benchmark: string }, [string, string, string, string]>(
      `
    SELECT benchmark FROM verification_jobs WHERE attempt_id=? AND head_sha=? AND base_sha=? AND profile_digest=?
    AND mode='benchmark' AND status='passed' ORDER BY id DESC LIMIT 1
  `,
    )
    .get(attemptId, job.headSha, job.baseSha, job.profileDigest);
  return {
    ...job,
    benchmark: sample ? (JSON.parse(sample.benchmark) as ReturnType<typeof compareSamples>) : undefined,
    steps: JSON.parse(job.steps ?? "[]") as StepResult[],
    eligible: Boolean(
      job.current && job.status === "passed" && profile && profileDigest(ctx, profile) === job.profileDigest,
    ),
  };
}

function invalid(message: string): never {
  throw new FarcastError("USAGE_ERROR", message);
}

function manifest(root: string, plan: ComputePlan) {
  return plan.files.map((name) => {
    const file = path.join(root, name);
    return [
      name,
      fs.statSync(file).mode & 0o111,
      createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    ];
  });
}

function compareSamples(before: number[], after: number[]) {
  const range = (values: number[]) => [Math.min(...values), Math.max(...values)];
  const direction =
    Math.min(...before) > Math.max(...after)
      ? "faster"
      : Math.min(...after) > Math.max(...before)
        ? "slower"
        : "inconclusive";
  return { before, after, baselineRangeMs: range(before), candidateRangeMs: range(after), direction };
}

export async function verify(ctx: CampaignContext, input: CampaignInput) {
  const run = await ctx.service.getRunDetails(input.runId ?? invalid("Specify a run to verify"));
  const profile = input.profile ?? "default";
  const settings = ctx.config.verification?.profiles?.[profile];
  if (
    !settings ||
    settings.repo !== run.repo ||
    typeof settings.image !== "string" ||
    !settings.image.trim() ||
    !Array.isArray(settings.commands) ||
    !settings.commands.length ||
    !settings.commands.every((c) => typeof c === "string") ||
    (settings.allow !== undefined &&
      (!Array.isArray(settings.allow) || !settings.allow.every((d) => typeof d === "string")))
  ) {
    invalid("Configure a local verification profile with matching repo, image and commands in config.json");
  }
  const runners = Object.entries(settings.native ?? {});
  if (
    runners.some(([name, cmd]) => !["macos", "windows", "ios", "android"].includes(name) || !commandOK(cmd))
  )
    invalid("Native runners require a supported platform and trusted command");
  const attempts = run.attempts.filter((a) => !input.agent || input.agent === a.agent);
  const attempt = attempts[0];
  if (!attempt || attempts.length !== 1) invalid("Select exactly one agent to verify");
  const { id: attemptId, resultSha: headSha, baseSha, worktreePath } = attempt;
  const sha = /^[a-f0-9]{40}$/;
  if (
    attempt.status !== "done" ||
    !worktreePath ||
    !headSha ||
    !baseSha ||
    !sha.test(headSha) ||
    !sha.test(baseSha)
  )
    invalid("Verification needs a completed, pulled result with a known base");
  if (input.benchmark && input.integrate?.length) invalid("Choose benchmark or integration");
  const mode = input.benchmark ? "benchmark" : input.integrate?.length ? "integration" : "verify";
  if (input.benchmark && typeof settings.benchmark !== "string") invalid("Configure a benchmark command");
  const commands = input.benchmark ? [...settings.commands, settings.benchmark!] : [...settings.commands];
  const git = async (cwd: string, ...args: string[]) => {
    const result = await ctx.runner.run(
      [
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "user.email=verification@localhost",
        "-c",
        "user.name=Farcast",
        ...args,
      ],
      {
        cwd,
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_COUNT: "0",
          GIT_NO_REPLACE_OBJECTS: "1",
        },
      },
    );
    if (result.exitCode)
      invalid(
        "Cannot prepare Git verification snapshot. Check the base, commit availability and merge conflicts",
      );
    return result.stdout.trim();
  };
  if (
    (await git(worktreePath, "rev-parse", "HEAD")) !== headSha ||
    (await git(worktreePath, "status", "--porcelain"))
  )
    invalid("Verification requires a clean checkout at the result commit");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-check-"));
  try {
    const roots = input.benchmark ? ["base", "candidate"] : ["candidate"];
    const plans: ComputePlan[] = [];
    const inputs = [];
    const members = [headSha];
    const opts = (repo: string, dryRun: boolean) => ({
      provider: "modal" as const,
      repo,
      commands,
      image: settings.image,
      allow: settings.allow,
      timeoutSeconds: settings.timeoutSeconds,
      workdir: settings.workdir,
      keepGoing: false,
      dryRun,
    });
    for (const label of roots) {
      const root = path.join(tmp, label);
      await git(tmp, "clone", "--shared", "--no-checkout", "--", worktreePath, root);
      await git(root, "merge-base", "--is-ancestor", baseSha, headSha);
      await git(root, "checkout", "--detach", label === "base" ? baseSha : headSha);
      for (const id of input.integrate ?? []) {
        const extra = await ctx.service.getRunDetails(id);
        const member = extra.attempts[0];
        if (
          extra.repo !== run.repo ||
          extra.attempts.length !== 1 ||
          !member ||
          member.status !== "done" ||
          member.baseSha !== baseSha ||
          !member.resultSha ||
          !sha.test(member.resultSha) ||
          members.includes(member.resultSha)
        )
          invalid("Integration requires distinct completed runs from the same repo and base");
        await git(root, "merge-base", "--is-ancestor", baseSha, member.resultSha);
        await git(root, "merge", "--no-ff", "--no-edit", member.resultSha);
        members.push(member.resultSha);
      }
      const { plan } = await executeCompute(
        opts(root, true),
        ctx.config.compute ?? {},
        ctx.runner,
        undefined,
        undefined,
        true,
      );
      plans.push(plan);
      inputs.push(manifest(root, plan));
    }
    const fingerprint = profileDigest(ctx, settings);
    const approval = digest([attemptId, baseSha, members, profile, fingerprint, mode, plans, inputs]);
    const common = {
      native: runners.map(([name]) => name),
      attemptId,
      headSha,
      baseSha,
      members,
      profile,
      mode,
      approval,
      plans,
    };
    if (input.dryRun) return { ...common, status: "preview" as const };
    if (ctx.automatic) {
      const scope = settings.includePaths;
      if (
        mode !== "verify" ||
        settings.auto !== true ||
        !Array.isArray(scope) ||
        !scope.every((p) => typeof p === "string" && p.length > 0) ||
        !plans.every((plan) =>
          plan.files.every((file) => scope.some((p) => (p.endsWith("/") ? file.startsWith(p) : p === file))),
        )
      )
        invalid("Automatic verification requires local approval for all upload paths");
    } else if (input.approval !== approval)
      invalid("Review the current dry run and supply its matching approval digest");
    if (!ctx.compute?.configured()) throw new FarcastError("UNAVAILABLE", "Configure Modal first");
    const job = ctx.db
      .transaction(() => {
        if (
          ctx.db
            .query(
              "SELECT 1 FROM verification_jobs WHERE attempt_id=? AND approval=? AND (status='running' OR ?=1)",
            )
            .get(attemptId, approval, Number(Boolean(ctx.automatic)))
        )
          invalid("Verification already submitted. Inspect its previous outcome before retrying");
        return ctx.db
          .query(
            `INSERT INTO verification_jobs
      (attempt_id,head_sha,base_sha,profile,profile_digest,approval,mode,status,started,members,automatic)
      VALUES (?,?,?,?,?,?,?,'running',?,?,?)`,
          )
          .run(
            attemptId,
            headSha,
            baseSha,
            profile,
            fingerprint,
            approval,
            mode,
            ctx.now(),
            JSON.stringify(members),
            Number(Boolean(ctx.automatic)),
          ).lastInsertRowid;
      })
      .immediate();
    const steps: (StepResult & { platform?: string })[] = [];
    const before: number[] = [],
      after: number[] = [];
    let status: "error" | "passed" | "failed" = "error";
    let benchmark: ReturnType<typeof compareSamples> | undefined;
    try {
      const order = input.benchmark ? [0, 1, 1, 0, 0, 1] : [0];
      for (const i of order) {
        const root = path.join(tmp, roots[i]!);
        const current = (await ctx.service.getRunDetails(run.id)).attempts.find((a) => a.id === attemptId);
        if (current?.status !== "done" || current.resultSha !== headSha || current.baseSha !== baseSha)
          invalid("Candidate changed before submission");
        ctx.beforeUpload?.();
        const provider = ctx.compute!;
        const nativeSteps: (StepResult & { platform: string })[] = [];
        const result = await executeCompute(
          opts(root, false),
          ctx.config.compute ?? {},
          ctx.runner,
          {
            configured: () => provider.configured(),
            async run(plan, archive, commands, log, env) {
              const checked = await provider.run(plan, archive, commands, log, env);
              if (
                checked.length === commands.length &&
                checked.every((s) => s.exitCode === 0) &&
                mode !== "benchmark"
              ) {
                const archiveDigest = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
                for (const [platform, cmd] of runners) {
                  ctx.beforeUpload?.();
                  const response = await invoke(
                    ctx,
                    cmd,
                    {
                      action: "verify",
                      platform,
                      archive,
                      archiveDigest,
                      repo: run.repo,
                      headSha,
                      baseSha,
                      members,
                      workdir: plan.workdir,
                    },
                    plan.timeoutSeconds * 1000,
                  );
                  if (
                    response.archiveDigest !== archiveDigest ||
                    response.platform !== platform ||
                    response.headSha !== headSha ||
                    typeof response.exitCode !== "number" ||
                    !Number.isSafeInteger(response.exitCode) ||
                    typeof response.durationMs !== "number" ||
                    !Number.isFinite(response.durationMs) ||
                    response.durationMs < 0
                  )
                    invalid("Native runner returned missing or mismatched evidence");
                  nativeSteps.push({
                    platform,
                    exitCode: response.exitCode,
                    durationMs: response.durationMs,
                  });
                  if (response.exitCode !== 0) break;
                }
              }
              return checked;
            },
          },
          undefined,
          true,
        );
        steps.push(...result.steps.map(({ exitCode, durationMs }) => ({ exitCode, durationMs })));
        steps.push(...nativeSteps);
        if (steps.some((s) => s.exitCode !== 0)) {
          status = "failed";
          break;
        }
        if (result.steps.length !== commands.length)
          throw new FarcastError("UNAVAILABLE", "Missing verification steps");
        (i ? after : before).push(result.steps.at(-1)!.durationMs);
      }
      if (status !== "failed") {
        status = "passed";
        if (input.benchmark) benchmark = compareSamples(before, after);
      }
      return { ...common, status, steps, benchmark };
    } finally {
      ctx.db
        .query("UPDATE verification_jobs SET status=?,finished=?,steps=?,benchmark=? WHERE id=?")
        .run(status, ctx.now(), JSON.stringify(steps), benchmark ? JSON.stringify(benchmark) : null, job);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
