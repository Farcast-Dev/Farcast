import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./redact.ts";
import {
  FarcastError,
  type AgentName,
  type AttemptRecord,
  type AttemptStatus,
  type EventKind,
  type EventRecord,
  type ExecVerdict,
  type HandoffMode,
  type InvocationRecord,
  type InvocationSource,
  type InvocationStatus,
  type ListOptions,
  type RecordInvocationInput,
  type RunRecord,
  type RunWithAttempts,
  type RunWithDetails,
} from "./types.ts";

export type AttemptPatch = Partial<
  Omit<AttemptRecord, "id" | "runId" | "agent" | "createdAt">
>;

interface RunRow {
  id: string;
  task: string;
  repo: string;
  base_branch: string;
  handoff_mode: string;
  group_id: string;
  created_at: string;
  updated_at: string;
}

interface AttemptRow {
  id: string;
  run_id: string;
  agent: string;
  session_id: string | null;
  link: string | null;
  status: string;
  last_reported_status: string | null;
  artifacts_repo: string | null;
  artifacts_remote: string | null;
  artifacts_token_id: string | null;
  handoff_branch: string;
  result_sha: string | null;
  base_sha: string | null;
  worktree_path: string | null;
  pr_url: string | null;
  tmux_session: string | null;
  log_path: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  exec_verdict?: string | null;
  pr_branch?: string | null;
  shipped_sha?: string | null;
  handoff_cleaned_at?: string | null;
}

interface EventRow {
  id: number;
  attempt_id: string;
  time: string;
  kind: string;
  message: string;
}

interface RecentEventRow extends EventRow {
  run_id: string;
  agent: string;
}

interface InvocationRow {
  id: number;
  time: string;
  source: string;
  action: string;
  run_id: string | null;
  args_summary: string;
  status: string;
  exit_code: number | null;
  duration_ms: number | null;
  message: string | null;
}

function mapRunRow(row: RunRow): RunRecord {
  return {
    id: row.id,
    task: row.task,
    repo: row.repo,
    baseBranch: row.base_branch,
    handoffMode: row.handoff_mode as HandoffMode,
    groupId: row.group_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAttemptRow(row: AttemptRow): AttemptRecord {
  return {
    id: row.id,
    runId: row.run_id,
    agent: row.agent as AgentName,
    sessionId: row.session_id,
    link: row.link,
    status: row.status as AttemptStatus,
    lastReportedStatus: (row.last_reported_status as AttemptStatus | null) ?? null,
    artifactsRepo: row.artifacts_repo,
    artifactsRemote: row.artifacts_remote,
    artifactsTokenId: row.artifacts_token_id,
    handoffBranch: row.handoff_branch,
    resultSha: row.result_sha,
    baseSha: row.base_sha,
    worktreePath: row.worktree_path,
    prUrl: row.pr_url,
    tmuxSession: row.tmux_session,
    logPath: row.log_path,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    execVerdict: parseExecVerdict(row.exec_verdict),
    prBranch: row.pr_branch ?? null,
    shippedSha: row.shipped_sha ?? null,
    handoffCleanedAt: row.handoff_cleaned_at ?? null,
  };
}

function parseExecVerdict(raw: string | null | undefined): ExecVerdict | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<ExecVerdict>;
    if (typeof v.passed !== "boolean" || typeof v.exitCode !== "number") return null;
    return {
      passed: v.passed,
      exitCode: v.exitCode,
      durationMs: typeof v.durationMs === "number" ? v.durationMs : 0,
      headSha: typeof v.headSha === "string" ? v.headSha : null,
      checkedAt: typeof v.checkedAt === "string" ? v.checkedAt : "",
      ...(typeof v.dirty === "boolean" ? { dirty: v.dirty } : {}),
    };
  } catch {
    return null;
  }
}

function mapEventRow(row: EventRow): EventRecord {
  return {
    id: row.id,
    attemptId: row.attempt_id,
    time: row.time,
    kind: row.kind as EventKind,
    message: row.message,
  };
}

function mapInvocationRow(row: InvocationRow): InvocationRecord {
  return {
    id: row.id,
    time: row.time,
    source: row.source as InvocationSource,
    action: row.action,
    runId: row.run_id,
    argsSummary: row.args_summary,
    status: row.status as InvocationStatus,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    message: row.message,
  };
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, "\\$&");
}

// Ordered schema migrations; PRAGMA user_version records how many have been applied.
// Migration 1 uses IF NOT EXISTS because databases created before versioning already have it.
const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  repo TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  handoff_mode TEXT NOT NULL,
  group_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  session_id TEXT,
  link TEXT,
  status TEXT NOT NULL,
  last_reported_status TEXT,
  artifacts_repo TEXT,
  artifacts_remote TEXT,
  artifacts_token_id TEXT,
  handoff_branch TEXT NOT NULL,
  result_sha TEXT,
  base_sha TEXT,
  worktree_path TEXT,
  pr_url TEXT,
  tmux_session TEXT,
  log_path TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  time TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  source TEXT NOT NULL,
  action TEXT NOT NULL,
  run_id TEXT,
  args_summary TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  duration_ms INTEGER,
  message TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attempts_run_id ON attempts(run_id);
CREATE INDEX IF NOT EXISTS idx_attempts_status ON attempts(status);
CREATE INDEX IF NOT EXISTS idx_events_attempt_id ON events(attempt_id, id);
CREATE INDEX IF NOT EXISTS idx_invocations_time ON invocations(id DESC);
`,
  // id is the rowid, so this index never helped.
  "DROP INDEX IF EXISTS idx_invocations_time;",
  // Claude host per attempt: local, cloud, or ssh:<destination>.
  "ALTER TABLE attempts ADD COLUMN host TEXT;",
  // Claude runs only in the cloud now, so the per-attempt host is gone.
  "ALTER TABLE attempts DROP COLUMN host;",
  // Latest `farcast exec --run` verdict (JSON ExecVerdict; never command bodies).
  "ALTER TABLE attempts ADD COLUMN exec_verdict TEXT;",
  // Head branch and commit of the attempt's PR, and when its handoff branch/repo was confirmed gone.
  `ALTER TABLE attempts ADD COLUMN pr_branch TEXT;
ALTER TABLE attempts ADD COLUMN shipped_sha TEXT;
ALTER TABLE attempts ADD COLUMN handoff_cleaned_at TEXT;`,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

const ATTEMPT_BATCH_SIZE = 500;

const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

// SQLITE_CORRUPT and SQLITE_NOTADB; extended codes keep the primary code in the low byte.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

function isDamagedDatabaseError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("errno" in error)) return false;
  const errno = (error as { errno: unknown }).errno;
  return typeof errno === "number" && DAMAGED_SQLITE_CODES.has(errno & 0xff);
}

export class FarcastDb {
  private readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    try {
      // CLI, MCP server and monitor write from separate processes; wait instead of failing with SQLITE_BUSY.
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      // With WAL, NORMAL only fsyncs at checkpoints: app crashes lose nothing, power loss may drop recent commits.
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.migrate();
    } catch (error) {
      this.db.close();
      if (isDamagedDatabaseError(error)) {
        throw new FarcastError(
          "UNAVAILABLE",
          `The Farcast database at ${dbPath} is damaged or is not a SQLite database. Move it and any -wal/-shm files next to it aside; Farcast creates a new one on the next start.`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  private schemaVersion(): number {
    return this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  }

  private migrate(): void {
    if (this.schemaVersion() === SCHEMA_VERSION) return;
    // IMMEDIATE takes the write lock first, so concurrent processes migrate one at a time.
    this.db.transaction(() => {
      const current = this.schemaVersion();
      if (current > SCHEMA_VERSION) {
        throw new FarcastError(
          "UNAVAILABLE",
          `The Farcast database schema (v${current}) is newer than this build supports (v${SCHEMA_VERSION}). Upgrade farcast.`
        );
      }
      for (const sql of MIGRATIONS.slice(current)) {
        this.db.exec(sql);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }).immediate();
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  createRun(run: RunRecord): RunRecord {
    this.db
      .query(
        `INSERT INTO runs (id, task, repo, base_branch, handoff_mode, group_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
      )
      .run(
        run.id,
        run.task,
        run.repo,
        run.baseBranch,
        run.handoffMode,
        run.groupId,
        run.createdAt,
        run.updatedAt
      );
    return { ...run };
  }

  createAttempt(attempt: AttemptRecord): AttemptRecord {
    const safeError = attempt.error ? redactSecrets(attempt.error) : null;
    this.db
      .query(
        `INSERT INTO attempts (
          id, run_id, agent, session_id, link, status, last_reported_status,
          artifacts_repo, artifacts_remote, artifacts_token_id, handoff_branch,
          result_sha, base_sha, worktree_path, pr_url, tmux_session, log_path,
          error, created_at, updated_at, started_at, finished_at
        ) VALUES (
          ?1, ?2, ?3, ?4, ?5, ?6, ?7,
          ?8, ?9, ?10, ?11,
          ?12, ?13, ?14, ?15, ?16, ?17,
          ?18, ?19, ?20, ?21, ?22
        )`
      )
      .run(
        attempt.id,
        attempt.runId,
        attempt.agent,
        attempt.sessionId,
        attempt.link,
        attempt.status,
        attempt.lastReportedStatus,
        attempt.artifactsRepo,
        attempt.artifactsRemote,
        attempt.artifactsTokenId,
        attempt.handoffBranch,
        attempt.resultSha,
        attempt.baseSha,
        attempt.worktreePath,
        attempt.prUrl,
        attempt.tmuxSession,
        attempt.logPath,
        safeError,
        attempt.createdAt,
        attempt.updatedAt,
        attempt.startedAt,
        attempt.finishedAt
      );
    const { pendingCommand: _transient, ...stored } = attempt;
    return { ...stored, error: safeError };
  }

  resolveRunId(runIdOrPrefix: string): string | null {
    const trimmed = runIdOrPrefix.trim();
    if (!trimmed) return null;

    const exact = this.db
      .query<{ id: string }, [string]>("SELECT id FROM runs WHERE id = ?1")
      .get(trimmed);
    if (exact) return exact.id;

    const matches = this.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM runs WHERE id LIKE ?1 ESCAPE '\\' ORDER BY created_at DESC LIMIT 10"
      )
      .all(`${escapeLikePrefix(trimmed)}%`);

    if (matches.length === 0) return null;
    if (matches.length === 1) return matches[0]!.id;

    throw new FarcastError(
      "USAGE_ERROR",
      `Ambiguous run ID prefix "${trimmed}" matches multiple runs: ${matches.map((m) => m.id).join(", ")}`,
      {
        details: {
          prefix: trimmed,
          matches: matches.map((m) => m.id),
        },
      }
    );
  }

  getRun(runId: string): RunRecord | null {
    const resolvedId = this.resolveRunId(runId);
    if (!resolvedId) return null;
    const row = this.db
      .query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?1")
      .get(resolvedId);
    return row ? mapRunRow(row) : null;
  }

  getRunWithAttempts(runId: string): RunWithAttempts | null {
    const run = this.getRun(runId);
    if (!run) return null;
    const attempts = this.listAttemptsByRun(run.id);
    return { ...run, attempts };
  }

  getRunWithDetails(runId: string, eventLimit?: number): RunWithDetails | null {
    const runWithAttempts = this.getRunWithAttempts(runId);
    if (!runWithAttempts) return null;
    const events = this.listEventsByRun(runWithAttempts.id, eventLimit);
    return { ...runWithAttempts, events };
  }

  listRuns(opts: ListOptions = {}): RunWithAttempts[] {
    const hasAttemptFilter = Boolean(opts.agent || opts.status);
    const limit = opts.limit && opts.limit > 0 ? opts.limit : undefined;

    let runRows: RunRow[];
    if (hasAttemptFilter) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (opts.agent) {
        params.push(opts.agent);
        clauses.push(`a.agent = ?${params.length}`);
      }
      if (opts.status) {
        params.push(opts.status);
        clauses.push(`a.status = ?${params.length}`);
      }
      let sql = `SELECT DISTINCT r.* FROM runs r INNER JOIN attempts a ON a.run_id = r.id WHERE ${clauses.join(" AND ")} ORDER BY r.created_at DESC, r.rowid DESC`;
      if (limit !== undefined) {
        params.push(limit);
        sql += ` LIMIT ?${params.length}`;
      }
      runRows = this.db.query<RunRow, Array<string | number>>(sql).all(...params);
    } else {
      if (limit !== undefined) {
        runRows = this.db
          .query<RunRow, [number]>(
            "SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?1"
          )
          .all(limit);
      } else {
        runRows = this.db
          .query<RunRow, []>("SELECT * FROM runs ORDER BY created_at DESC, rowid DESC")
          .all();
      }
    }

    const attemptsByRun = this.listAttemptsByRuns(runRows.map((row) => row.id));
    return runRows.map((row) => {
      const run = mapRunRow(row);
      let attempts = attemptsByRun.get(run.id) ?? [];
      if (opts.agent) {
        attempts = attempts.filter((a) => a.agent === opts.agent);
      }
      if (opts.status) {
        attempts = attempts.filter((a) => a.status === opts.status);
      }
      return { ...run, attempts };
    });
  }

  getAttempt(attemptId: string): AttemptRecord | null {
    const trimmed = attemptId.trim();
    if (!trimmed) return null;

    const exact = this.db
      .query<AttemptRow, [string]>("SELECT * FROM attempts WHERE id = ?1")
      .get(trimmed);
    if (exact) return mapAttemptRow(exact);

    const matches = this.db
      .query<AttemptRow, [string]>(
        "SELECT * FROM attempts WHERE id LIKE ?1 ESCAPE '\\' ORDER BY created_at DESC LIMIT 10"
      )
      .all(`${escapeLikePrefix(trimmed)}%`);

    if (matches.length === 0) return null;
    if (matches.length === 1) return mapAttemptRow(matches[0]!);

    throw new FarcastError(
      "USAGE_ERROR",
      `Ambiguous attempt ID prefix "${trimmed}" matches multiple attempts: ${matches.map((m) => m.id).join(", ")}`
    );
  }

  /** The git remote of the Artifacts-handoff attempt that owns `repoName`, or null when none does. */
  getArtifactsRepoRemote(repoName: string): string | null {
    const row = this.db
      .query<{ remote: string }, [string]>(
        `SELECT a.artifacts_remote AS remote FROM attempts a JOIN runs r ON r.id = a.run_id
         WHERE r.handoff_mode = 'artifacts' AND a.artifacts_repo = ?1 AND a.artifacts_remote IS NOT NULL
         ORDER BY a.created_at DESC LIMIT 1`
      )
      .get(repoName);
    return row?.remote ?? null;
  }

  listAttemptsByRun(runId: string): AttemptRecord[] {
    const rows = this.db
      .query<AttemptRow, [string]>(
        "SELECT * FROM attempts WHERE run_id = ?1 ORDER BY created_at ASC, rowid ASC"
      )
      .all(runId);
    return rows.map(mapAttemptRow);
  }

  /** GitHub-handoff attempts whose handoff branch is `branch`, with their run's repo. */
  listGitHubHandoffBranchOwners(branch: string): Array<{ attemptId: string; repo: string }> {
    return this.db
      .query<{ attemptId: string; repo: string }, [string]>(
        `SELECT a.id AS attemptId, r.repo AS repo FROM attempts a
         JOIN runs r ON r.id = a.run_id
         WHERE r.handoff_mode = 'github' AND a.handoff_branch = ?1`
      )
      .all(branch);
  }

  private listAttemptsByRuns(runIds: readonly string[]): Map<string, AttemptRecord[]> {
    const byRun = new Map<string, AttemptRecord[]>();
    if (runIds.length === 0) return byRun;
    const rows: AttemptRow[] = [];
    for (let i = 0; i < runIds.length; i += ATTEMPT_BATCH_SIZE) {
      const batch = runIds.slice(i, i + ATTEMPT_BATCH_SIZE);
      const placeholders = batch.map((_, j) => `?${j + 1}`).join(", ");
      rows.push(
        ...this.db
          .query<AttemptRow, string[]>(
            `SELECT * FROM attempts WHERE run_id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`
          )
          .all(...batch)
      );
    }
    for (const row of rows) {
      const attempt = mapAttemptRow(row);
      const list = byRun.get(attempt.runId);
      if (list) list.push(attempt);
      else byRun.set(attempt.runId, [attempt]);
    }
    return byRun;
  }

  updateAttempt(attemptId: string, patch: AttemptPatch): AttemptRecord {
    return this.transaction(() => this.updateAttemptUnsafe(attemptId, patch));
  }

  private updateAttemptUnsafe(attemptId: string, patch: AttemptPatch): AttemptRecord {
    const existing = this.getAttempt(attemptId);
    if (!existing) {
      throw new FarcastError("NOT_FOUND", `Attempt "${attemptId}" not found`);
    }

    const updatedAt = patch.updatedAt ?? new Date().toISOString();
    const sets: string[] = [];
    const params: Array<string | null> = [];

    const pushField = (column: string, value: string | null) => {
      params.push(value);
      sets.push(`${column} = ?${params.length}`);
    };

    if (patch.sessionId !== undefined) pushField("session_id", patch.sessionId);
    if (patch.link !== undefined) pushField("link", patch.link);
    if (patch.status !== undefined) pushField("status", patch.status);
    if (patch.lastReportedStatus !== undefined) {
      pushField("last_reported_status", patch.lastReportedStatus);
    }
    if (patch.artifactsRepo !== undefined) pushField("artifacts_repo", patch.artifactsRepo);
    if (patch.artifactsRemote !== undefined) pushField("artifacts_remote", patch.artifactsRemote);
    if (patch.artifactsTokenId !== undefined) pushField("artifacts_token_id", patch.artifactsTokenId);
    if (patch.handoffBranch !== undefined) pushField("handoff_branch", patch.handoffBranch);
    if (patch.resultSha !== undefined) pushField("result_sha", patch.resultSha);
    if (patch.baseSha !== undefined) pushField("base_sha", patch.baseSha);
    if (patch.worktreePath !== undefined) pushField("worktree_path", patch.worktreePath);
    if (patch.prUrl !== undefined) pushField("pr_url", patch.prUrl);
    if (patch.tmuxSession !== undefined) pushField("tmux_session", patch.tmuxSession);
    if (patch.logPath !== undefined) pushField("log_path", patch.logPath);
    if (patch.error !== undefined) {
      pushField("error", patch.error ? redactSecrets(patch.error) : null);
    }
    if (patch.startedAt !== undefined) pushField("started_at", patch.startedAt);
    if (patch.finishedAt !== undefined) pushField("finished_at", patch.finishedAt);
    if (patch.execVerdict !== undefined) {
      pushField("exec_verdict", patch.execVerdict ? JSON.stringify(patch.execVerdict) : null);
    }
    if (patch.prBranch !== undefined) pushField("pr_branch", patch.prBranch);
    if (patch.shippedSha !== undefined) pushField("shipped_sha", patch.shippedSha);
    if (patch.handoffCleanedAt !== undefined) pushField("handoff_cleaned_at", patch.handoffCleanedAt);

    pushField("updated_at", updatedAt);
    params.push(existing.id);

    this.db
      .query<void, Array<string | null>>(
        `UPDATE attempts SET ${sets.join(", ")} WHERE id = ?${params.length}`
      )
      .run(...params);

    this.db
      .query("UPDATE runs SET updated_at = ?1 WHERE id = ?2")
      .run(updatedAt, existing.runId);

    const updated = this.getAttempt(existing.id);
    if (!updated) {
      throw new FarcastError("INTERNAL_ERROR", `Failed to reload updated attempt "${existing.id}"`);
    }
    return updated;
  }

  addEvent(
    attemptId: string,
    kind: EventKind,
    message: string,
    extraSecrets: readonly (string | null | undefined)[] = []
  ): EventRecord {
    const time = new Date().toISOString();
    const safeMessage = redactSecrets(message, extraSecrets);
    const result = this.db
      .query(
        "INSERT INTO events (attempt_id, time, kind, message) VALUES (?1, ?2, ?3, ?4)"
      )
      .run(attemptId, time, kind, safeMessage);

    return {
      id: Number(result.lastInsertRowid),
      attemptId,
      time,
      kind,
      message: safeMessage,
    };
  }

  listEvents(attemptId: string, limit?: number): EventRecord[] {
    if (limit !== undefined && limit > 0) {
      const rows = this.db
        .query<EventRow, [string, number]>(
          "SELECT * FROM events WHERE attempt_id = ?1 ORDER BY id DESC LIMIT ?2"
        )
        .all(attemptId, limit);
      return rows.reverse().map(mapEventRow);
    }
    const rows = this.db
      .query<EventRow, [string]>("SELECT * FROM events WHERE attempt_id = ?1 ORDER BY id ASC")
      .all(attemptId);
    return rows.map(mapEventRow);
  }

  listEventsByRun(runId: string, limit?: number): EventRecord[] {
    if (limit !== undefined && limit > 0) {
      const rows = this.db
        .query<EventRow, [string, number]>(
          `SELECT e.* FROM events e
           INNER JOIN attempts a ON a.id = e.attempt_id
           WHERE a.run_id = ?1
           ORDER BY e.id DESC
           LIMIT ?2`
        )
        .all(runId, limit);
      return rows.reverse().map(mapEventRow);
    }
    const rows = this.db
      .query<EventRow, [string]>(
        `SELECT e.* FROM events e
         INNER JOIN attempts a ON a.id = e.attempt_id
         WHERE a.run_id = ?1
         ORDER BY e.id ASC`
      )
      .all(runId);
    return rows.map(mapEventRow);
  }

  listRecentEvents(limit = 100): Array<EventRecord & { runId: string; agent: AgentName }> {
    const safeLimit = limit > 0 ? Math.floor(limit) : 100;
    const rows = this.db
      .query<RecentEventRow, [number]>(
        `SELECT e.id, e.attempt_id, e.time, e.kind, e.message, a.run_id, a.agent
         FROM events e
         INNER JOIN attempts a ON a.id = e.attempt_id
         ORDER BY e.id DESC
         LIMIT ?1`
      )
      .all(safeLimit);
    return rows.map((row) => ({
      ...mapEventRow(row),
      runId: row.run_id,
      agent: row.agent as AgentName,
    }));
  }

  recordInvocation(input: RecordInvocationInput): InvocationRecord {
    const time = new Date().toISOString();
    const runId = input.runId ?? null;
    const argsSummary = redactSecrets(input.argsSummary);
    const exitCode = input.exitCode ?? null;
    const durationMs = input.durationMs ?? null;
    const message = input.message != null ? redactSecrets(input.message) : null;

    const result = this.db
      .query(
        `INSERT INTO invocations (
          time, source, action, run_id, args_summary, status, exit_code, duration_ms, message
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
      )
      .run(
        time,
        input.source,
        input.action,
        runId,
        argsSummary,
        input.status,
        exitCode,
        durationMs,
        message
      );

    return {
      id: Number(result.lastInsertRowid),
      time,
      source: input.source,
      action: input.action,
      runId,
      argsSummary,
      status: input.status,
      exitCode,
      durationMs,
      message,
    };
  }

  listInvocations(limit = 50): InvocationRecord[] {
    const safeLimit = limit > 0 ? Math.floor(limit) : 50;
    const rows = this.db
      .query<InvocationRow, [number]>(
        "SELECT * FROM invocations ORDER BY id DESC LIMIT ?1"
      )
      .all(safeLimit);
    return rows.map(mapInvocationRow);
  }

  listStaleAttempts(olderThanIso: string): AttemptRecord[] {
    const rows = this.db
      .query<AttemptRow, [string]>(
        `SELECT * FROM attempts
         WHERE status IN ('queued', 'running')
           AND updated_at < ?1
         ORDER BY updated_at ASC`
      )
      .all(olderThanIso);
    return rows.map(mapAttemptRow);
  }

  /**
   * GitHub-handoff attempts last updated before the cutoff whose branch is not confirmed gone, except
   * those with a PR opened from the handoff branch (or from an unrecorded head, before pr_branch existed).
   */
  listGcHandoffBranchAttempts(olderThanIso: string): AttemptRecord[] {
    const rows = this.db
      .query<AttemptRow, [string]>(
        `SELECT a.* FROM attempts a
         JOIN runs r ON r.id = a.run_id
         WHERE r.handoff_mode = 'github'
           AND a.updated_at < ?1
           AND (a.pr_url IS NULL OR a.pr_url = '' OR (a.pr_branch IS NOT NULL AND a.pr_branch != a.handoff_branch))
           AND a.handoff_branch != ''
           AND a.handoff_cleaned_at IS NULL
         ORDER BY a.updated_at ASC`
      )
      .all(olderThanIso);
    return rows.map(mapAttemptRow);
  }

  hasEvent(attemptId: string, kind: EventKind): boolean {
    return (
      this.db
        .query<{ one: number }, [string, string]>(
          "SELECT 1 AS one FROM events WHERE attempt_id = ?1 AND kind = ?2 LIMIT 1"
        )
        .get(attemptId, kind) !== null
    );
  }

  listAllWorktreePaths(): string[] {
    const rows = this.db
      .query<{ worktree_path: string }, []>(
        "SELECT DISTINCT worktree_path FROM attempts WHERE worktree_path IS NOT NULL AND worktree_path != ''"
      )
      .all();
    return rows.map((r) => r.worktree_path);
  }

  markReportedStatus(attemptId: string, status: AttemptStatus): void {
    this.db
      .query("UPDATE attempts SET last_reported_status = ?1 WHERE id = ?2")
      .run(status, attemptId);
  }

  close(): void {
    this.db.close();
  }
}
