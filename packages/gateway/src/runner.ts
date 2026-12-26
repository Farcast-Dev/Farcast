import { buildEnv } from "../../core/src/compute-policy.ts";
import { GATEWAY_SETUP_MINUTES, type GatewayProviderName } from "../../core/src/gateway-protocol.ts";
import type { SnapshotBucket } from "./bindings.ts";
import { GAP_MARKER, flushLine, takeLines } from "./logs.ts";
import { ProviderError, type ProcessSpec, type SandboxProvider, type SandboxSpec } from "./provider.ts";
import { type JobPatch, type JobRow, type Outcome, type Store, commandsOf, definitionOf, lifetimeMinutes, stepsOf } from "./store.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const CREATE_LIMIT = 5 * MINUTE;
const READY_LIMIT = 5 * MINUTE;
const UPLOAD_LIMIT = 5 * MINUTE;
const SETUP_LIMIT = GATEWAY_SETUP_MINUTES * MINUTE;
const DRAIN_LIMIT = MINUTE;

/** A snapshot must outlive every phase before the upload ends, with room for restarts and slow calls. */
export const SOURCE_MARGIN = 2 * (CREATE_LIMIT + READY_LIMIT + UPLOAD_LIMIT);

/** How long after the last create request an empty search proves that no sandbox appeared. */
const CREATE_SETTLE = 3 * MINUTE;
const CLEANUP_PATIENCE = 15 * MINUTE;
const CLEANUP_SLOW_POLL = 5 * MINUTE;

/** Must exceed one provider call. After a crash a job resumes when this ends. */
export const LEASE_MS = 90 * SECOND;
const PAGES_PER_TURN = 16;
const LOG_TURN = 30 * SECOND;

const ARCHIVE = "/tmp/farcast-source.tgz";
const WORKSPACE = "/tmp/farcast-workspace";

export type Providers = Partial<Record<GatewayProviderName, SandboxProvider>>;

/** Advances jobs. Every turn re-reads its job, persists its intent, makes one external step and commits by revision. */
export class Runner {
  private readonly active = new Set<string>();
  private readonly revisit = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly providers: Providers,
    private readonly bucket: SnapshotBucket,
    private readonly callTimeoutMs: number,
    private readonly host: { keyId: (provider: GatewayProviderName) => Promise<string>; waitUntil: (work: Promise<void>) => void; leaseMs: number },
  ) {}

  async runDue(): Promise<void> {
    const now = this.store.now();
    const due = this.store.rows<{ id: string }>("SELECT id FROM jobs WHERE due_at <= ?", now);
    this.store.rows("UPDATE jobs SET due_at = ? WHERE due_at <= ?", now + this.host.leaseMs, now);
    await this.store.arm();
    // The alarm does not wait for the turns, because no other alarm can run until it returns.
    for (const { id } of due) {
      if (this.active.has(id)) this.revisit.add(id);
      else this.detach(id, () => this.turn(id));
    }
    this.detach("snapshots", () => this.expireSnapshots());
    this.store.pruneResults();
    await this.store.arm();
  }

  private detach(id: string, work: () => Promise<void>): void {
    if (this.active.has(id)) return;
    this.active.add(id);
    const run = async () => {
      try {
        await work();
      } finally {
        this.active.delete(id);
        // Something, such as a cancel, made the job due during this turn.
        if (this.revisit.delete(id))
          this.store.rows("UPDATE jobs SET due_at = ? WHERE id = ? AND due_at IS NOT NULL", this.store.now(), id);
        await this.store.arm();
      }
    };
    // The lease brings the job back if this fails.
    this.host.waitUntil(run().catch((error) => console.error(this.store.redact(message(error)))));
  }

  /** Every external call goes through here, so none can outlast its bound even if it ignores the signal. */
  async call<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new ProviderError("retryable", "The call did not finish in time."));
        controller.abort();
      }, this.callTimeoutMs);
    });
    try {
      return await Promise.race([run(controller.signal), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async turn(id: string): Promise<void> {
    const job = this.store.job(id);
    if (!job) return;
    try {
      if (job.phase !== "cleanup" && job.phase !== "done" && job.provider_key !== (await this.host.keyId(job.provider))) {
        this.store.finish(job, "unknown", "The provider key changed while the job was active.");
        return;
      }
      switch (job.phase) {
        case "queued":
        case "create":
          return await this.create(job);
        case "ready":
          return await this.awaitReady(job);
        case "upload":
          return await this.upload(job);
        case "start":
          return await this.start(job);
        case "watch":
          return await this.watch(job);
        case "drain":
          return await this.drain(job);
        case "cleanup":
          return await this.cleanup(job);
        case "done":
          return;
      }
    } catch (error) {
      // A bug or a storage error. The lease brings the job back, and its deadlines still apply.
      console.error(this.store.redact(`Job ${id}, ${job.phase}: ${message(error)}`));
    }
  }

  private async create(queued: JobRow): Promise<void> {
    const now = this.store.now();
    if (!this.providers[queued.provider] && queued.phase === "queued") {
      this.store.finish(queued, "provider_error", "The provider has no key.");
      return;
    }
    if (queued.deadline !== null && now >= queued.deadline) return this.recoverCreate(queued);

    const job = this.store.commit(queued, {
      phase: "create",
      state: "creating",
      cleanup: "pending",
      create_attempts: queued.create_attempts + 1,
      create_attempt_at: now,
      ...(queued.phase === "queued" ? { phase_at: now, started_at: now, deadline: now + CREATE_LIMIT } : {}),
    });
    if (!job) return;
    let sandboxId: string;
    try {
      ({ sandboxId } = await this.call((signal) => this.provider(job).create(specOf(job), signal)));
    } catch (error) {
      if (kind(error) === "retryable") return this.later(job);
      // A refused first request cannot have left a sandbox behind. A refused retry can.
      this.store.finish(job, "provider_error", `The provider refused the sandbox: ${message(error)}`, job.create_attempts === 1);
      return;
    }
    this.created(job, sandboxId);
  }

  private created(job: JobRow, sandboxId: string): void {
    // Not guarded by the revision: a job cancelled meanwhile needs the ID for its cleanup.
    this.store.rows("UPDATE jobs SET sandbox_id = ? WHERE id = ? AND sandbox_id IS NULL", sandboxId, job.id);
    this.enter(job, "ready", READY_LIMIT);
  }

  private async recoverCreate(job: JobRow): Promise<void> {
    let found: string[] = [];
    try {
      found = await this.call((signal) => this.provider(job).findByJob(job.id, signal));
    } catch {
      // Still unclear. Cleanup keeps searching.
    }
    const [only, ...others] = found;
    if (only && !others.length) this.created(job, only);
    else this.store.finish(job, "unknown", "The provider never confirmed whether it created the sandbox.");
  }

  private async awaitReady(job: JobRow): Promise<void> {
    try {
      const status = await this.call((signal) => this.provider(job).status(sandboxOf(job), specOf(job), signal));
      if (status.status === "ready") this.enter(job, "upload", UPLOAD_LIMIT);
      else if (status.status === "pending") this.retry(job, "The sandbox did not become ready in time.");
      else this.store.finish(job, "provider_error", status.message);
    } catch (error) {
      this.retry(job, error);
    }
  }

  private async upload(job: JobRow): Promise<void> {
    try {
      await this.call(async (signal) => {
        const source = await this.bucket.get(job.source_key);
        if (!source) throw new ProviderError("rejected", "The snapshot is no longer stored.");
        await this.provider(job).upload(sandboxOf(job), ARCHIVE, source.body, job.source_size, signal);
      });
      this.enter(job, "start", SETUP_LIMIT, { state: "running", step: -1 });
    } catch (error) {
      this.retry(job, error);
    }
  }

  private async start(pending: JobRow): Promise<void> {
    const now = this.store.now();
    const steps = stepsOf(pending);
    const step = steps[pending.step];
    let job: JobRow | null = pending;
    if (step && step.startedAt === null) {
      const deadline = pending.step === 0 ? now + definitionOf(pending).timeoutMinutes * MINUTE : (pending.deadline ?? now);
      if (now >= deadline) {
        this.store.finish(pending, "timed_out", timeoutReason(pending));
        return;
      }
      step.startedAt = now;
      job = this.store.append(pending, `$ ${step.command}\n`, { steps: JSON.stringify(steps), phase_at: now, deadline });
      if (!job) return;
    } else if (now >= (pending.deadline ?? now)) {
      // An earlier request may have started it. Look for a result, but do not start anything this late.
      this.store.commit(pending, { phase: "watch", due_at: now });
      return;
    }
    const current = job;
    try {
      await this.call((signal) => this.provider(current).start(sandboxOf(current), processOf(current, now), signal));
      this.store.commit(current, { phase: "watch", due_at: this.nextPoll(current) });
    } catch (error) {
      if (await this.sandboxEnded(current)) this.retry(current, new ProviderError("rejected", "The sandbox ended early."));
      else if (kind(error) === "rejected") this.retry(current, error);
      // Also past the deadline, because the command may have run. The next turn then looks for its result.
      else this.later(current);
    }
  }

  /** Asked only after a failed call, so a dead sandbox does not look like an outage. */
  private async sandboxEnded(job: JobRow): Promise<boolean> {
    try {
      const { status } = await this.call((signal) => this.provider(job).status(sandboxOf(job), specOf(job), signal));
      return status === "gone";
    } catch {
      return false;
    }
  }

  private async watch(job: JobRow): Promise<void> {
    try {
      const process = await this.call((signal) => this.provider(job).inspect(sandboxOf(job), processName(job.id, job.step), signal));
      // Without a process there are no more logs to wait for.
      if (!process) return this.settle({ ...job, outcome: "unknown", outcome_reason: "The provider no longer knows the process." });
      switch (process.state) {
        case "exited":
          return process.exitCode === 0
            ? this.conclude(job, "passed", null, 0)
            : this.conclude(job, "failed", `Exit code ${process.exitCode}.`, process.exitCode);
        case "timed_out":
          return this.conclude(job, "timed_out", timeoutReason(job));
        case "lost":
          return this.conclude(job, "unknown", process.message);
        case "running":
          if (this.store.now() >= (job.deadline ?? 0)) return this.conclude(job, "timed_out", timeoutReason(job));
      }
    } catch (error) {
      if (await this.sandboxEnded(job)) return this.retry(job, new ProviderError("rejected", "The sandbox ended early."));
      // A command that ended during an outage can still be read while its sandbox lives.
      return this.retry(job, error, job.step < 0 ? job.deadline : (job.started_at ?? 0) + specOf(job).maxLifetimeSeconds * SECOND);
    }
    let current: JobRow | null = job;
    try {
      ({ job: current } = await this.pullLogs(job));
    } catch {
      current = this.store.job(job.id) ?? null;
      if (current?.phase !== "watch" || current.step !== job.step) return;
    }
    if (current) this.store.commit(current, { due_at: this.nextPoll(current) });
  }

  /** Saves the provider's verdict before the last log lines are read. */
  private conclude(job: JobRow, outcome: Outcome, reason: string | null, exitCode: number | null = null): void {
    const now = this.store.now();
    const steps = stepsOf(job);
    const step = steps[job.step];
    if (step) Object.assign(step, { exitCode, finishedAt: now });
    this.enter(job, "drain", DRAIN_LIMIT, {
      steps: JSON.stringify(steps),
      outcome,
      outcome_reason: reason,
      // The remaining job time belongs to the next command, so the drain is timed by phase_at.
      deadline: job.deadline,
    });
  }

  private async drain(job: JobRow): Promise<void> {
    const expired = () => this.store.now() >= job.phase_at + DRAIN_LIMIT;
    let current: JobRow;
    try {
      const pulled = await this.pullLogs(job);
      if (!pulled.job) return;
      current = pulled.job;
      if (pulled.more) {
        if (!expired()) {
          this.store.commit(current, { due_at: this.store.now() });
          return;
        }
        const marked = this.markGap(current);
        if (!marked) return;
        current = marked;
      }
    } catch {
      const latest = this.store.job(job.id);
      if (latest?.phase !== "drain" || latest.step !== job.step) return;
      if (!expired()) return this.later(latest);
      const marked = this.markGap(latest);
      if (!marked) return;
      current = marked;
    }
    this.settle(current);
  }

  private markGap(job: JobRow): JobRow | null {
    return this.store.append(job, GAP_MARKER, { hold: "", skip: 0 });
  }

  private settle(job: JobRow): void {
    const outcome = job.outcome ?? "unknown";
    if (outcome !== "passed") {
      if (job.step < 0) this.store.finish(job, "provider_error", `The snapshot could not be unpacked. ${job.outcome_reason ?? ""}`);
      else this.store.finish(job, outcome, job.outcome_reason);
      return;
    }
    if (job.step + 1 >= commandsOf(job).length) {
      this.store.finish(job, "passed", null);
      return;
    }
    this.store.append(job, flushLine({ hold: job.hold, skip: job.skip === 1 }), {
      phase: "start",
      due_at: this.store.now(),
      step: job.step + 1,
      outcome: null,
      outcome_reason: null,
      cursor: null,
      hold: "",
      skip: 0,
    });
  }

  private async pullLogs(job: JobRow): Promise<{ job: JobRow | null; more: boolean }> {
    const until = this.store.now() + LOG_TURN;
    let current = job;
    for (let page = 0; page < PAGES_PER_TURN && this.store.now() < until; page++) {
      const { step, cursor } = current;
      const result = await this.call((signal) =>
        this.provider(job).logs(sandboxOf(job), processName(job.id, step), cursor, signal));
      const { text, hold, skip } = takeLines({ hold: current.hold, skip: current.skip === 1 }, result);
      const next = this.store.append(current, text, {
        cursor: result.cursor ?? cursor,
        hold,
        skip: skip ? 1 : 0,
      });
      if (!next) return { job: null, more: false };
      current = next;
      if (!result.more || current.cursor === cursor) return { job: current, more: false };
    }
    return { job: current, more: true };
  }

  private async cleanup(job: JobRow): Promise<void> {
    if (await this.isGone(job)) {
      this.store.release(job);
      return;
    }
    const waited = this.store.now() - job.phase_at;
    if (waited < CLEANUP_PATIENCE) return this.later(job);
    this.store.commit(job, { cleanup: "unconfirmed", due_at: this.store.now() + CLEANUP_SLOW_POLL });
  }

  private async isGone(job: JobRow): Promise<boolean> {
    // Another key can answer "not found" for a sandbox that still runs. The operator must resolve it.
    if (job.provider_key !== (await this.host.keyId(job.provider))) return false;
    try {
      const provider = this.provider(job);
      const ids = new Set(job.sandbox_id ? [job.sandbox_id] : []);
      // More than one create request means that the known ID may not be the only sandbox.
      if (!job.sandbox_id || job.create_attempts > 1) {
        for (const id of await this.call((signal) => provider.findByJob(job.id, signal))) ids.add(id);
      }
      const [first] = ids;
      if (!first) return this.store.now() >= (job.create_attempt_at ?? 0) + CREATE_SETTLE;
      this.store.rows("UPDATE jobs SET sandbox_id = ? WHERE id = ? AND sandbox_id IS NULL", first, job.id);
      const gone = await Promise.all(
        [...ids].map(async (id) => {
          // A failed delete does not matter if the sandbox has already ended by itself.
          await this.call((signal) => provider.destroy(id, signal)).catch(() => {});
          return this.call((signal) => provider.isGone(id, signal));
        }),
      );
      return gone.every(Boolean);
    } catch {
      return false;
    }
  }

  private async expireSnapshots(): Promise<void> {
    const now = this.store.now();
    // The new due time makes a failed delete retry later. The row goes last, so no object is forgotten.
    const expired = this.store.rows<{ id: string; object_key: string }>(
      "UPDATE uploads SET state = 'deleting', due_at = ? WHERE due_at <= ? RETURNING id, object_key",
      now + CLEANUP_SLOW_POLL,
      now,
    );
    await Promise.all(
      expired.map(async ({ id, object_key }) => {
        try {
          await this.call(() => this.bucket.delete(object_key));
          this.store.rows("DELETE FROM uploads WHERE id = ?", id);
        } catch {
          console.error(`Snapshot ${id} could not be deleted yet.`);
        }
      }),
    );
  }

  private provider(job: JobRow): SandboxProvider {
    const provider = this.providers[job.provider];
    if (!provider) throw new ProviderError("auth", "The provider has no key.");
    return provider;
  }

  private enter(job: JobRow, phase: JobRow["phase"], limit: number, patch: JobPatch = {}): void {
    const now = this.store.now();
    this.store.commit(job, { phase, phase_at: now, due_at: now, deadline: now + limit, ...patch });
  }

  private later(job: JobRow): void {
    this.store.commit(job, { due_at: this.nextPoll(job) });
  }

  private nextPoll(job: JobRow): number {
    const now = this.store.now();
    const next = now + (now - job.phase_at < MINUTE ? 5 : 15) * SECOND;
    return job.deadline !== null && job.deadline > now ? Math.min(next, job.deadline) : next;
  }

  /** Tries again until the deadline. A refusal ends the job at once. */
  private retry(job: JobRow, error: unknown, deadline: number | null = job.deadline): void {
    if (kind(error) !== "rejected" && this.store.now() < (deadline ?? 0)) return this.later(job);
    // Once a command may have run, its result is unknown rather than absent.
    const state = job.step < 0 ? "provider_error" : "unknown";
    this.store.finish(job, state, typeof error === "string" ? error : message(error));
  }
}

function kind(error: unknown): ProviderError["kind"] {
  return error instanceof ProviderError ? error.kind : "retryable";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected error.";
}

function timeoutReason(job: JobRow): string {
  return job.step < 0 ? "It took too long." : `The job reached its limit of ${definitionOf(job).timeoutMinutes} minutes.`;
}

function sandboxOf(job: JobRow): string {
  if (!job.sandbox_id) throw new ProviderError("rejected", "The sandbox ID is missing.");
  return job.sandbox_id;
}

function specOf(job: JobRow): SandboxSpec {
  const { cpu, memoryGiB, network, env } = definitionOf(job);
  return {
    jobId: job.id,
    imageId: job.image_id,
    cpu,
    memoryGiB,
    network,
    env: { ...env, ...buildEnv(memoryGiB) },
    maxLifetimeSeconds: lifetimeMinutes(job) * 60,
  };
}

function processName(jobId: string, step: number): string {
  return `${jobId}-${step < 0 ? "setup" : `step-${step}`}`;
}

/** Providers know a process by its name, so a repeated start may carry a shorter timeout. */
function processOf(job: JobRow, now: number): ProcessSpec {
  const name = processName(job.id, job.step);
  if (job.step < 0) {
    return {
      name,
      command:
        `echo '${job.source_sha}  ${ARCHIVE}' | sha256sum -c - >/dev/null && ` +
        `mkdir -p ${WORKSPACE} && tar -xzof ${ARCHIVE} -C ${WORKSPACE} && rm -f ${ARCHIVE}`,
      cwd: "/tmp",
      timeoutSeconds: SETUP_LIMIT / SECOND,
    };
  }
  return {
    name,
    command: commandsOf(job)[job.step] ?? "",
    cwd: WORKSPACE,
    timeoutSeconds: Math.max(1, Math.ceil(((job.deadline ?? now) - now) / SECOND)),
  };
}
