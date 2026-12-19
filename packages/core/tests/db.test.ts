import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FarcastDb, SCHEMA_VERSION } from "../src/db.ts";
import { FarcastError, type AttemptRecord, type RunRecord } from "../src/types.ts";

let openDbs: FarcastDb[] = [];

function createTestDb(): FarcastDb {
  const db = new FarcastDb(":memory:");
  openDbs.push(db);
  return db;
}

function makeRun(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
  const now = "2026-12-12T10:00:00.000Z";
  return {
    id,
    task: "Fix auth bug",
    repo: "acme/app",
    baseBranch: "main",
    handoffMode: "artifacts",
    groupId: `grp-${id}`,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeAttempt(id: string, runId: string, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  const now = "2026-12-12T10:00:00.000Z";
  return {
    id,
    runId,
    agent: "claude",
    sessionId: null,
    link: null,
    status: "queued",
    lastReportedStatus: null,
    artifactsRepo: `run-${id}`,
    artifactsRemote: `https://acct.artifacts.cloudflare.net/git/default/run-${id}.git`,
    artifactsTokenId: "tok_123",
    handoffBranch: "result",
    resultSha: null,
    baseSha: "1111111111111111111111111111111111111111",
    worktreePath: null,
    prUrl: null,
    tmuxSession: null,
    logPath: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

let tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-db-test-"));
  tempDirs.push(dir);
  return path.join(dir, "farcast.db");
}

afterEach(() => {
  for (const db of openDbs) {
    db.close();
  }
  openDbs = [];
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("FarcastDb storage", () => {
  test("waits for another process's write lock instead of failing with SQLITE_BUSY", async () => {
    const dbPath = tempDbPath();
    const db = new FarcastDb(dbPath);
    openDbs.push(db);

    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite");
         const db = new Database(${JSON.stringify(dbPath)});
         db.exec("BEGIN IMMEDIATE");
         db.exec("INSERT INTO runs VALUES ('held', 't', 'r', 'main', 'artifacts', 'g', 'x', 'x')");
         console.log("locked");
         Bun.sleepSync(300);
         db.exec("COMMIT");
         db.close();`,
      ],
      { stdout: "pipe" }
    );
    const reader = holder.stdout.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain("locked");

    db.createRun(makeRun("run_waiter"));
    expect(await holder.exited).toBe(0);
    expect(db.getRun("held")?.id).toBe("held");
    expect(db.getRun("run_waiter")?.id).toBe("run_waiter");
  });

  test("migrates an unversioned database and keeps its rows", () => {
    const dbPath = tempDbPath();
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, task TEXT NOT NULL, repo TEXT NOT NULL, base_branch TEXT NOT NULL,
        handoff_mode TEXT NOT NULL, group_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE invocations (id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT NOT NULL, source TEXT NOT NULL,
        action TEXT NOT NULL, run_id TEXT, args_summary TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER,
        duration_ms INTEGER, message TEXT);
      CREATE INDEX idx_invocations_time ON invocations(id DESC);
      INSERT INTO runs VALUES ('run_legacy', 't', 'acme/app', 'main', 'artifacts', 'g', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();

    const db = new FarcastDb(dbPath);
    openDbs.push(db);
    expect(db.getRun("run_legacy")?.repo).toBe("acme/app");

    const raw = new Database(dbPath, { readonly: true });
    try {
      expect(raw.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(
        SCHEMA_VERSION
      );
      expect(
        raw.query("SELECT name FROM sqlite_schema WHERE name = 'idx_invocations_time'").get()
      ).toBeNull();
    } finally {
      raw.close();
    }
  });

  test("upgrades a populated v4 database (before exec_verdict) and keeps verdicts across reopen", () => {
    const dbPath = tempDbPath();
    const v4 = new Database(dbPath, { create: true });
    // Net schema after migrations 1-4 (the host column was added, then dropped).
    v4.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, task TEXT NOT NULL, repo TEXT NOT NULL, base_branch TEXT NOT NULL,
        handoff_mode TEXT NOT NULL, group_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE attempts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        agent TEXT NOT NULL, session_id TEXT, link TEXT, status TEXT NOT NULL, last_reported_status TEXT,
        artifacts_repo TEXT, artifacts_remote TEXT, artifacts_token_id TEXT, handoff_branch TEXT NOT NULL,
        result_sha TEXT, base_sha TEXT, worktree_path TEXT, pr_url TEXT, tmux_session TEXT, log_path TEXT,
        error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT,
        attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE, time TEXT NOT NULL,
        kind TEXT NOT NULL, message TEXT NOT NULL);
      CREATE TABLE invocations (id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT NOT NULL, source TEXT NOT NULL,
        action TEXT NOT NULL, run_id TEXT, args_summary TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER,
        duration_ms INTEGER, message TEXT);
      INSERT INTO runs VALUES ('run_v4', 't', 'acme/app', 'main', 'github', 'g', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO attempts (id, run_id, agent, status, handoff_branch, result_sha, created_at, updated_at)
        VALUES ('att_v4', 'run_v4', 'codex', 'done', 'farcast/att_v4', 'abc123', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      PRAGMA user_version = 4;
    `);
    v4.close();

    const db = new FarcastDb(dbPath);
    const old = db.getAttempt("att_v4");
    expect(old?.resultSha).toBe("abc123");
    expect(old?.execVerdict).toBeNull();
    const verdict = { passed: true, exitCode: 0, durationMs: 1200, headSha: "abc123", checkedAt: "2026-01-02T00:00:00.000Z", dirty: true };
    db.updateAttempt("att_v4", { execVerdict: verdict });
    db.close();

    const reopened = new FarcastDb(dbPath);
    openDbs.push(reopened);
    expect(reopened.getAttempt("att_v4")?.execVerdict).toEqual(verdict);
  });

  test("parses malformed or partial exec_verdict JSON tolerantly", () => {
    const dbPath = tempDbPath();
    const db = new FarcastDb(dbPath);
    db.createRun(makeRun("run_bad"));
    for (const id of ["a_bad", "a_null", "a_partial", "a_old"]) db.createAttempt(makeAttempt(id, "run_bad"));
    db.close();
    const raw = new Database(dbPath);
    const set = raw.prepare("UPDATE attempts SET exec_verdict = ?1 WHERE id = ?2");
    set.run("{not json", "a_bad");
    set.run("null", "a_null");
    set.run('{"passed":"yes","exitCode":0}', "a_partial");
    set.run('{"passed":false,"exitCode":2,"headSha":"abc"}', "a_old");
    raw.close();

    const reopened = new FarcastDb(dbPath);
    openDbs.push(reopened);
    expect(reopened.getAttempt("a_bad")?.execVerdict).toBeNull();
    expect(reopened.getAttempt("a_null")?.execVerdict).toBeNull();
    expect(reopened.getAttempt("a_partial")?.execVerdict).toBeNull();
    const old = reopened.getAttempt("a_old")?.execVerdict;
    expect(old).toEqual({ passed: false, exitCode: 2, durationMs: 0, headSha: "abc", checkedAt: "" });
    expect(old && "dirty" in old).toBe(false);
  });

  test("refuses a database from a newer schema", () => {
    const dbPath = tempDbPath();
    const future = new Database(dbPath, { create: true });
    future.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    future.close();

    expect(() => new FarcastDb(dbPath)).toThrow(/newer than this build supports/);
  });

  test("reports a damaged database file with recovery steps", () => {
    const dbPath = tempDbPath();
    fs.writeFileSync(dbPath, "this is not a sqlite database, just some text padding it out ".repeat(20));

    try {
      new FarcastDb(dbPath);
      throw new Error("expected FarcastDb to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(FarcastError);
      expect((error as FarcastError).code).toBe("UNAVAILABLE");
      expect((error as FarcastError).message).toContain("damaged or is not a SQLite database");
    }
  });

  test("rolls back every write in a failed transaction", () => {
    const db = createTestDb();
    expect(() =>
      db.transaction(() => {
        db.createRun(makeRun("run_partial"));
        db.createAttempt(makeAttempt("att_partial", "run_partial"));
        db.createAttempt(makeAttempt("att_partial", "run_partial"));
      })
    ).toThrow();
    expect(db.getRun("run_partial")).toBeNull();
    expect(db.getAttempt("att_partial")).toBeNull();
  });
});

describe("FarcastDb", () => {
  test("creates and retrieves runs, attempts, and events", () => {
    const db = createTestDb();
    db.createRun(makeRun("run_alpha123"));
    db.createAttempt(makeAttempt("att_claude_1", "run_alpha123", { agent: "claude" }));
    db.createAttempt(makeAttempt("att_codex_1", "run_alpha123", { agent: "codex", status: "running" }));

    const run = db.getRunWithAttempts("run_alpha123");
    expect(run).not.toBeNull();
    expect(run?.attempts.length).toBe(2);
    expect(run?.attempts.map((a) => a.agent)).toEqual(["claude", "codex"]);

    db.addEvent("att_claude_1", "created", "Run initialized");
    db.addEvent("att_claude_1", "launched", "Session started");

    const details = db.getRunWithDetails("run_alpha123");
    expect(details?.events.length).toBe(2);
    expect(details?.events[0]?.kind).toBe("created");
    expect(details?.events[1]?.kind).toBe("launched");
  });

  test("supports unique runId prefix matching and rejects ambiguous prefixes", () => {
    const db = createTestDb();
    db.createRun(makeRun("abc11111"));
    db.createRun(makeRun("abc22222"));
    db.createRun(makeRun("def99999"));

    expect(db.getRun("def")?.id).toBe("def99999");
    expect(db.getRun("abc1")?.id).toBe("abc11111");
    expect(db.getRun("zzz")).toBeNull();

    let caught: unknown = null;
    try {
      db.getRun("abc");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FarcastError);
    expect((caught as FarcastError).code).toBe("USAGE_ERROR");
  });

  test("always redacts secrets in addEvent and updateAttempt error", () => {
    const db = createTestDb();
    db.createRun(makeRun("run_sec1"));
    db.createAttempt(makeAttempt("att_sec1", "run_sec1"));

    const leakedToken = "art_v2_x_deadbeef0123456789abcdef0123456789abcdef?expires=1770000000";
    const ev = db.addEvent("att_sec1", "error", `git push failed with ${leakedToken}`);
    expect(ev.message).not.toContain("deadbeef0123456789");
    expect(ev.message).toContain("[REDACTED_ARTIFACTS_TOKEN]");

    const storedEvents = db.listEvents("att_sec1");
    expect(storedEvents[0]?.message).not.toContain("deadbeef0123456789");

    const updated = db.updateAttempt("att_sec1", {
      status: "failed",
      error: `Authorization: Bearer ${leakedToken}`,
    });
    expect(updated.error).not.toContain("deadbeef0123456789");
  });

  test("filters listRuns by agent, status, and limit", () => {
    const db = createTestDb();
    db.createRun(makeRun("run_1", { createdAt: "2026-12-12T10:00:00.000Z" }));
    db.createAttempt(makeAttempt("att_1a", "run_1", { agent: "claude", status: "done" }));
    db.createAttempt(makeAttempt("att_1b", "run_1", { agent: "codex", status: "running" }));

    db.createRun(makeRun("run_2", { createdAt: "2026-12-12T11:00:00.000Z" }));
    db.createAttempt(makeAttempt("att_2a", "run_2", { agent: "agy", status: "done" }));

    expect(db.listRuns({ limit: 1 }).map((r) => r.id)).toEqual(["run_2"]);
    const claudeDone = db.listRuns({ agent: "claude", status: "done" });
    expect(claudeDone.length).toBe(1);
    expect(claudeDone[0]?.id).toBe("run_1");
    expect(claudeDone[0]?.attempts.length).toBe(1);
    expect(claudeDone[0]?.attempts[0]?.agent).toBe("claude");
  });

  test("lists stale attempts and marks reported status", () => {
    const db = createTestDb();
    db.createRun(makeRun("run_stale"));
    db.createAttempt(
      makeAttempt("att_old", "run_stale", {
        status: "running",
        updatedAt: "2026-12-12T06:00:00.000Z",
      })
    );
    db.createAttempt(
      makeAttempt("att_fresh", "run_stale", {
        status: "running",
        updatedAt: "2026-12-12T11:30:00.000Z",
      })
    );
    db.createAttempt(
      makeAttempt("att_done", "run_stale", {
        status: "done",
        updatedAt: "2026-12-12T05:00:00.000Z",
      })
    );

    const stale = db.listStaleAttempts("2026-12-12T09:00:00.000Z");
    expect(stale.map((a) => a.id)).toEqual(["att_old"]);

    db.markReportedStatus("att_old", "running");
    expect(db.getAttempt("att_old")?.lastReportedStatus).toBe("running");
  });

  test("listEvents respects limit and preserves chronological order", () => {
    const db = createTestDb();
    db.createRun(makeRun("run_ev"));
    db.createAttempt(makeAttempt("att_ev", "run_ev"));

    for (let i = 1; i <= 5; i++) {
      db.addEvent("att_ev", "output", `line ${i}`);
    }

    const latestTwo = db.listEvents("att_ev", 2);
    expect(latestTwo.map((e) => e.message)).toEqual(["line 4", "line 5"]);
  });

  test("records and lists invocations in reverse chronological order with secret redaction", () => {
    const db = createTestDb();
    const leakedToken = "art_v2_x_deadbeef0123456789abcdef0123456789abcdef?expires=1770000000";

    const first = db.recordInvocation({
      source: "cli",
      action: "start",
      runId: "run_100",
      argsSummary: `farcast start --agent claude --task 'use ${leakedToken}'`,
      status: "ok",
      exitCode: 0,
      durationMs: 42,
      message: `Started with token ${leakedToken}`,
    });

    const second = db.recordInvocation({
      source: "mcp",
      action: "farcast_pull",
      runId: "run_100",
      argsSummary: "farcast pull run_100 --agent claude",
      status: "error",
      exitCode: 1,
      durationMs: 18,
      message: "Pull failed",
    });

    expect(first.id).toBeGreaterThan(0);
    expect(second.id).toBeGreaterThan(first.id);
    expect(first.argsSummary).not.toContain("deadbeef0123456789");
    expect(first.argsSummary).toContain("[REDACTED_ARTIFACTS_TOKEN]");
    expect(first.message).not.toContain("deadbeef0123456789");
    expect(first.message).toContain("[REDACTED_ARTIFACTS_TOKEN]");

    const all = db.listInvocations();
    expect(all).toHaveLength(2);
    expect(all[0]?.id).toBe(second.id);
    expect(all[0]?.source).toBe("mcp");
    expect(all[0]?.action).toBe("farcast_pull");
    expect(all[0]?.status).toBe("error");
    expect(all[0]?.exitCode).toBe(1);
    expect(all[0]?.durationMs).toBe(18);
    expect(all[1]?.id).toBe(first.id);
    expect(all[1]?.argsSummary).not.toContain("deadbeef0123456789");

    const topOne = db.listInvocations(1);
    expect(topOne).toHaveLength(1);
    expect(topOne[0]?.id).toBe(second.id);
  });

  test("listRecentEvents joins attempts with runId and agent in newest-first order", () => {
    const db = createTestDb();
    db.createRun(makeRun("run_a"));
    db.createAttempt(makeAttempt("run_a-claude", "run_a", { agent: "claude" }));
    db.createAttempt(makeAttempt("run_a-codex", "run_a", { agent: "codex" }));

    db.addEvent("run_a-claude", "created", "Claude queued");
    db.addEvent("run_a-codex", "launched", "Codex started");
    db.addEvent("run_a-claude", "status", "Claude finished");

    const recent = db.listRecentEvents(2);
    expect(recent).toHaveLength(2);
    expect(recent[0]?.runId).toBe("run_a");
    expect(recent[0]?.agent).toBe("claude");
    expect(recent[0]?.message).toBe("Claude finished");
    expect(recent[1]?.runId).toBe("run_a");
    expect(recent[1]?.agent).toBe("codex");
    expect(recent[1]?.message).toBe("Codex started");
  });
});

describe("FarcastService monitor snapshot & telemetry", () => {
  test("builds MonitorSnapshot with mapped agent statuses, unified events, and invocations", async () => {
    const { FarcastService } = await import("../src/service.ts");
    const db = createTestDb();
    const fixedNow = new Date("2026-12-12T12:00:00.000Z");
    const service = new FarcastService({
      db,
      now: () => fixedNow,
    });

    db.createRun(
      makeRun("run_snap_1", {
        task: "Refactor auth middleware",
        createdAt: "2026-12-12T11:00:00.000Z",
        updatedAt: "2026-12-12T11:10:00.000Z",
      })
    );
    db.createAttempt(
      makeAttempt("run_snap_1-claude", "run_snap_1", {
        agent: "claude",
        status: "done",
        worktreePath: "/tmp/wt/claude",
        startedAt: "2026-12-12T11:00:05.000Z",
        finishedAt: "2026-12-12T11:05:00.000Z",
      })
    );
    db.createAttempt(
      makeAttempt("run_snap_1-codex", "run_snap_1", {
        agent: "codex",
        status: "done",
        worktreePath: null,
        startedAt: "2026-12-12T11:00:06.000Z",
        finishedAt: "2026-12-12T11:06:00.000Z",
      })
    );
    db.createAttempt(
      makeAttempt("run_snap_1-agy", "run_snap_1", {
        agent: "agy",
        status: "running",
        startedAt: "2026-12-12T11:00:07.000Z",
      })
    );

    db.addEvent("run_snap_1-agy", "output", "Running integration tests");
    service.recordInvocation({
      source: "mcp",
      action: "farcast_status",
      runId: "run_snap_1",
      argsSummary: "farcast status run_snap_1",
      status: "ok",
      exitCode: 0,
      durationMs: 12,
      message: "Returned status for 1 run(s)",
    });

    const snapshot = await service.getMonitorSnapshot();
    expect(snapshot.activeRunId).toBe("run_snap_1");
    expect(snapshot.thread).toBe("Refactor auth middleware");
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.runs[0]?.agentCount).toBe(3);
    expect(snapshot.runs[0]?.counts.pulled).toBe(1);
    expect(snapshot.runs[0]?.counts.ready).toBe(1);
    expect(snapshot.runs[0]?.counts.running).toBe(1);

    expect(snapshot.agents).toHaveLength(3);
    const byKey = new Map(snapshot.agents.map((a) => [a.agentKey, a]));
    expect(byKey.get("claude")?.agent).toBe("Claude");
    expect(byKey.get("claude")?.status).toBe("pulled");
    expect(byKey.get("claude")?.step).toBe("Pulled into worktree");
    expect(byKey.get("codex")?.agent).toBe("Codex");
    expect(byKey.get("codex")?.status).toBe("ready");
    expect(byKey.get("codex")?.step).toBe("Ready to pull");
    expect(byKey.get("agy")?.agent).toBe("Antigravity");
    expect(byKey.get("agy")?.status).toBe("running");
    expect(byKey.get("agy")?.step).toBe("Running integration tests");

    expect(snapshot.invocations).toHaveLength(1);
    expect(snapshot.events.some((e) => e.source === "agent" && e.actor === "Antigravity")).toBe(true);
    expect(snapshot.events.some((e) => e.source === "mcp" && e.actor === "MCP")).toBe(true);
  });
});

test("watcher ownership survives late cleanup and recovers from dead or expired processes", () => {
  const db = createTestDb();
  db.createRun(makeRun("run_watch"));
  const old = db.claimWatcher("run_watch", 10, 0, 100, () => true);
  expect(() => db.claimWatcher("run_watch", 11, 1, 101, () => true)).toThrow("already has a watcher");
  const release = db.claimWatcher("run_watch", 11, 2, 102, () => false);
  old();
  expect(db.watcherPid("run_watch", 3, () => true)).toBe(11);
  expect(db.watcherPid("run_watch", 102, () => true)).toBeUndefined();
  release();
});
