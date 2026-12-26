import {
  GATEWAY_MAX_LOG_BYTES,
  type GatewayCleanupState,
  type GatewayJob,
  type GatewayJobDefinition,
  type GatewayJobState,
  type GatewayProviderName,
  type GatewayStep,
} from "../../core/src/gateway-protocol.ts";
import { redactSecrets } from "../../core/src/redact.ts";
import type { DurableStorage, SqlValue } from "./bindings.ts";
import { flushLine, pieces } from "./logs.ts";

export const DAY_MS = 86_400_000;
export const SNAPSHOT_TTL_MS = DAY_MS;
export const RESULT_TTL_MS = 7 * DAY_MS;
/** Create, network check, upload, unpack and cleanup, on top of the job's own limit. */
const LIFETIME_MARGIN_MINUTES = 30;

/** Append only. Shipped entries are never edited. */
const MIGRATIONS = [
  `CREATE TABLE tokens (
     label TEXT PRIMARY KEY, hash TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
   );
   CREATE TABLE images (
     provider TEXT NOT NULL, provider_key TEXT NOT NULL, alias TEXT NOT NULL, reference TEXT NOT NULL,
     image_id TEXT, status TEXT NOT NULL,
     PRIMARY KEY (provider, provider_key, alias, reference)
   );
   CREATE TABLE uploads (
     id TEXT PRIMARY KEY, label TEXT NOT NULL, sha TEXT NOT NULL, object_key TEXT NOT NULL, size INTEGER NOT NULL,
     day TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, due_at INTEGER NOT NULL
   );
   CREATE INDEX uploads_owner ON uploads (label, day);
   CREATE TABLE jobs (
     id TEXT PRIMARY KEY, label TEXT NOT NULL, idem_key TEXT NOT NULL, request_hash TEXT NOT NULL,
     name TEXT NOT NULL, provider TEXT NOT NULL, provider_key TEXT NOT NULL, definition TEXT NOT NULL, image_id TEXT NOT NULL,
     commands TEXT NOT NULL, source_sha TEXT NOT NULL, source_key TEXT NOT NULL, source_size INTEGER NOT NULL,
     day TEXT NOT NULL, minutes INTEGER NOT NULL,
     state TEXT NOT NULL, cleanup TEXT NOT NULL, reason TEXT, steps TEXT NOT NULL,
     phase TEXT NOT NULL, phase_at INTEGER NOT NULL, deadline INTEGER, due_at INTEGER, rev INTEGER NOT NULL DEFAULT 0,
     sandbox_id TEXT, create_attempts INTEGER NOT NULL DEFAULT 0, create_attempt_at INTEGER, started_at INTEGER,
     step INTEGER NOT NULL DEFAULT -1, outcome TEXT, outcome_reason TEXT,
     cursor TEXT, hold TEXT NOT NULL DEFAULT '', skip INTEGER NOT NULL DEFAULT 0,
     log_seq INTEGER NOT NULL DEFAULT 0, log_bytes INTEGER NOT NULL DEFAULT 0, truncated INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL, finished_at INTEGER,
     UNIQUE (label, idem_key)
   );
   CREATE INDEX jobs_due ON jobs (due_at);
   CREATE TABLE logs (
     job_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL,
     PRIMARY KEY (job_id, seq)
   );`,
];

/** `done` means that no sandbox can exist, so the job no longer holds a slot. */
export type Phase = "queued" | "create" | "ready" | "upload" | "start" | "watch" | "drain" | "cleanup" | "done";

export type Outcome = "passed" | "failed" | "timed_out" | "unknown";

export interface JobRow {
  id: string;
  label: string;
  idem_key: string;
  request_hash: string;
  name: string;
  provider: GatewayProviderName;
  /** Identifies the key of `provider` that this job began with. Another key may belong to a project that cannot see the sandbox. */
  provider_key: string;
  definition: string;
  image_id: string;
  commands: string;
  source_sha: string;
  source_key: string;
  source_size: number;
  day: string;
  /** Reserved minutes, replaced by the used minutes once the sandbox is gone. */
  minutes: number;
  state: GatewayJobState;
  cleanup: GatewayCleanupState;
  reason: string | null;
  steps: string;
  phase: Phase;
  phase_at: number;
  deadline: number | null;
  due_at: number | null;
  /** Changes with every transition. A write based on an older value is dropped. */
  rev: number;
  sandbox_id: string | null;
  create_attempts: number;
  create_attempt_at: number | null;
  started_at: number | null;
  /** -1 is the setup process, 0 and up are the job's commands. */
  step: number;
  outcome: Outcome | null;
  outcome_reason: string | null;
  cursor: string | null;
  hold: string;
  skip: number;
  log_seq: number;
  log_bytes: number;
  truncated: number;
  created_at: number;
  finished_at: number | null;
}

export type JobPatch = Partial<Omit<JobRow, "id" | "rev" | "sandbox_id">>;

export interface UploadRow {
  id: string;
  label: string;
  sha: string;
  object_key: string;
  size: number;
  day: string;
  state: "pending" | "stored" | "deleting";
  expires_at: number;
  due_at: number;
}

export interface TokenRow {
  label: string;
  hash: string;
  created_at: number;
  revoked_at: number | null;
}

export class Store {
  constructor(
    private readonly storage: DurableStorage,
    readonly now: () => number,
    private readonly secrets: (string | undefined)[],
  ) {
    storage.transactionSync(() => {
      this.rows("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      const version = Number(this.meta("schema_version") ?? 0);
      for (const migration of MIGRATIONS.slice(version)) this.rows(migration);
      if (version < MIGRATIONS.length) this.setMeta("schema_version", String(MIGRATIONS.length));
    });
  }

  rows<T = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): T[] {
    return this.storage.sql.exec(query, ...bindings).toArray() as T[];
  }

  transaction<T>(run: () => T): T {
    return this.storage.transactionSync(run);
  }

  meta(key: string): string | undefined {
    return this.rows<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)[0]?.value;
  }

  setMeta(key: string, value: string): void {
    this.rows("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  job(id: string): JobRow | undefined {
    return this.rows<JobRow>("SELECT * FROM jobs WHERE id = ?", id)[0];
  }

  /** Null when the job changed since `job` was read. The caller must then stop. */
  commit(job: JobRow, patch: JobPatch): JobRow | null {
    const entries = Object.entries(patch);
    const row = this.rows<JobRow>(
      `UPDATE jobs SET ${entries.map(([column]) => `${column} = ?, `).join("")}rev = rev + 1 WHERE id = ? AND rev = ? RETURNING *`,
      ...entries.map(([, value]) => value),
      job.id,
      job.rev,
    )[0];
    return row ?? null;
  }

  /** Redacts and stores whole lines together with `patch`. Past the size cap the oldest output goes first. */
  append(job: JobRow, text: string, patch: JobPatch): JobRow | null {
    return this.transaction(() => {
      if (this.job(job.id)?.rev !== job.rev) return null;
      let { log_seq, log_bytes, truncated } = job;
      for (const piece of pieces(this.redact(text))) {
        const bytes = new TextEncoder().encode(piece).byteLength;
        log_bytes += bytes;
        this.rows("INSERT INTO logs (job_id, seq, text, bytes) VALUES (?, ?, ?, ?)", job.id, ++log_seq, piece, bytes);
      }
      while (log_bytes > GATEWAY_MAX_LOG_BYTES) {
        const [oldest] = this.rows<{ bytes: number }>(
          "DELETE FROM logs WHERE job_id = ? AND seq = (SELECT MIN(seq) FROM logs WHERE job_id = ?) RETURNING bytes",
          job.id,
          job.id,
        );
        if (!oldest) break;
        log_bytes -= oldest.bytes;
        truncated = 1;
      }
      return this.commit(job, { ...patch, log_seq, log_bytes, truncated });
    });
  }

  /** Ends the job's result. Cleanup then runs unless no sandbox can exist. */
  finish(job: JobRow, state: GatewayJobState, reason: string | null, nothingCreated = false): JobRow | null {
    const now = this.now();
    const requested = job.create_attempts > 0;
    const done = !requested || nothingCreated;
    const steps = stepsOf(job).map((step) =>
      step.startedAt !== null && step.finishedAt === null ? { ...step, finishedAt: now } : step);
    return this.append(job, flushLine({ hold: job.hold, skip: job.skip === 1 }), {
      state,
      reason: reason && this.redact(reason).slice(0, 500),
      steps: JSON.stringify(steps),
      finished_at: now,
      phase: done ? "done" : "cleanup",
      phase_at: now,
      cleanup: !requested ? "none" : done ? "confirmed" : "pending",
      deadline: null,
      due_at: done ? null : now,
      hold: "",
      skip: 0,
      ...(done ? { minutes: 0 } : {}),
    });
  }

  /**
   * Frees the slot and replaces the reserved minutes with the used ones. A sandbox counts until its end is
   * confirmed, because until then it may still cost money. Without one, nothing was used.
   */
  release(job: JobRow): JobRow | null {
    const existed = this.job(job.id)?.sandbox_id;
    const used = existed ? Math.ceil((this.now() - (job.started_at ?? this.now())) / 60_000) : 0;
    return this.commit(job, { phase: "done", cleanup: "confirmed", due_at: null, minutes: Math.min(lifetimeMinutes(job), used) });
  }

  pruneResults(): void {
    const before = this.now() - RESULT_TTL_MS;
    this.transaction(() => {
      this.rows("DELETE FROM logs WHERE job_id IN (SELECT id FROM jobs WHERE finished_at <= ? AND phase = 'done')", before);
      this.rows("DELETE FROM jobs WHERE finished_at <= ? AND phase = 'done'", before);
    });
  }

  /** Earliest time at which the alarm has something to do. */
  nextDue(): number | null {
    const [row] = this.rows<{ at: number | null }>(
      `SELECT MIN(at) AS at FROM (
         SELECT MIN(due_at) AS at FROM jobs
         UNION ALL SELECT MIN(due_at) FROM uploads
         UNION ALL SELECT MIN(finished_at) + ? FROM jobs WHERE phase = 'done'
       )`,
      RESULT_TTL_MS,
    );
    return row?.at ?? null;
  }

  async arm(): Promise<void> {
    const next = this.nextDue();
    if (next === null) await this.storage.deleteAlarm();
    else await this.storage.setAlarm(Math.max(next, this.now()));
  }
}

export function definitionOf(job: JobRow): GatewayJobDefinition {
  return JSON.parse(job.definition) as GatewayJobDefinition;
}

/** No sandbox outlives this, so no job is charged more. */
export function lifetimeMinutes(job: JobRow): number {
  return definitionOf(job).timeoutMinutes + LIFETIME_MARGIN_MINUTES;
}

export function commandsOf(job: JobRow): string[] {
  return JSON.parse(job.commands) as string[];
}

export function stepsOf(job: JobRow): GatewayStep[] {
  return JSON.parse(job.steps) as GatewayStep[];
}

export function publicJob(row: JobRow, admin = false): GatewayJob {
  return {
    id: row.id,
    job: row.name,
    tokenLabel: row.label,
    provider: row.provider,
    state: row.state,
    cleanup: row.cleanup,
    reason: row.reason,
    steps: stepsOf(row),
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    ...(admin ? { sandboxId: row.sandbox_id } : {}),
  };
}
