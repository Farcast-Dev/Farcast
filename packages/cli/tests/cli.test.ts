import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EXIT_CODE,
  FarcastError,
  type AttemptRecord,
  type CleanResult,
  type CompareResult,
  type DoctorResult,
  type GcResult,
  type LogsResult,
  type PullResult,
  type RecordInvocationInput,
  type RunRecord,
  type RunWithAttempts,
  type RunWithDetails,
  type ShipResult,
  type StatusResult,
} from "../../core/src/types.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { CLI_VERSION, HELP_TEXT, buildCliReproducer, parseCliArgs } from "../src/args.ts";
import {
  formatAttachResult,
  formatCleanResult,
  formatError,
  formatGcResult,
  formatRelativeAge,
  formatStartResult,
  formatTable,
  neutralizeTerminalControls,
} from "../src/format.ts";
import { runCli } from "../src/commands.ts";

const FIXED_NOW = Date.parse("2026-12-12T23:55:00Z");

const SAMPLE_RUN: RunRecord = {
  id: "run-abc123",
  task: "Add retry logic to webhook dispatcher",
  repo: "acme/widgets",
  baseBranch: "main",
  handoffMode: "artifacts",
  groupId: "grp-1",
  createdAt: "2026-12-12T23:50:00Z", // 5m ago
  updatedAt: "2026-12-12T23:54:00Z", // 1m ago
};

const SAMPLE_ATTEMPT_CLAUDE: AttemptRecord = {
  id: "att-claude-1",
  runId: SAMPLE_RUN.id,
  agent: "claude",
  sessionId: "sess-claude-9",
  link: "https://claude.ai/code/session-9",
  status: "done",
  lastReportedStatus: "running",
  artifactsRepo: "farcast-run-abc123-claude",
  artifactsRemote: "https://artifacts.example.com/farcast-run-abc123-claude.git",
  artifactsTokenId: "tok-1",
  handoffBranch: "farcast/run-abc123/claude",
  resultSha: "abcdef1234567890abcdef1234567890abcdef12",
  baseSha: "1111111111111111111111111111111111111111",
  worktreePath: "/tmp/farcast/wt/run-abc123/claude",
  prUrl: null,
  tmuxSession: "farcast-claude-1",
  logPath: "/tmp/farcast/logs/att-claude-1.log",
  error: null,
  createdAt: "2026-12-12T23:50:00Z",
  updatedAt: "2026-12-12T23:54:00Z",
  startedAt: "2026-12-12T23:50:05Z",
  finishedAt: "2026-12-12T23:54:00Z",
};

const SAMPLE_ATTEMPT_CODEX: AttemptRecord = {
  ...SAMPLE_ATTEMPT_CLAUDE,
  id: "att-codex-1",
  agent: "codex",
  sessionId: "sess-codex-4",
  link: "https://chatgpt.com/codex/tasks/4",
  status: "running",
  lastReportedStatus: "running",
  handoffBranch: "farcast/run-abc123/codex",
  resultSha: null,
  worktreePath: null,
  finishedAt: null,
};

const SAMPLE_RUN_WITH_ATTEMPTS: RunWithAttempts = {
  ...SAMPLE_RUN,
  attempts: [SAMPLE_ATTEMPT_CLAUDE, SAMPLE_ATTEMPT_CODEX],
};

const SAMPLE_STATUS_RESULT: StatusResult = {
  runs: [
    {
      run: SAMPLE_RUN,
      attempts: [
        {
          attempt: SAMPLE_ATTEMPT_CLAUDE,
          previousStatus: "running",
          changed: true,
          adapterState: "done",
          resultSha: SAMPLE_ATTEMPT_CLAUDE.resultSha,
          message: "Completed and pushed handoff branch",
        },
        {
          attempt: SAMPLE_ATTEMPT_CODEX,
          previousStatus: "running",
          changed: false,
          adapterState: "running",
          resultSha: null,
          message: "Running unit tests",
        },
      ],
    },
  ],
};

const SAMPLE_FOLLOWUP_RESULT = {
  runId: SAMPLE_RUN.id,
  attempts: [
    {
      attemptId: SAMPLE_ATTEMPT_CODEX.id,
      agent: "codex",
      message: "Queued follow-up prompt",
      link: SAMPLE_ATTEMPT_CODEX.link,
    },
  ],
};

const SAMPLE_STOP_RESULT = {
  runId: SAMPLE_RUN.id,
  attempts: [
    {
      attemptId: SAMPLE_ATTEMPT_CODEX.id,
      agent: "codex",
      stopped: true,
      message: "Stopped remote session",
    },
  ],
};

const SAMPLE_PULL_RESULT: PullResult = {
  runId: SAMPLE_RUN.id,
  pulled: [
    {
      attemptId: SAMPLE_ATTEMPT_CLAUDE.id,
      agent: "claude",
      worktreePath: "/tmp/farcast/wt/run-abc123/claude",
      branch: "farcast/run-abc123/claude",
      resultSha: "abcdef1234567890abcdef1234567890abcdef12",
    },
  ],
};

const SAMPLE_COMPARE_RESULT: CompareResult = {
  run: SAMPLE_RUN,
  entries: [
    {
      attemptId: SAMPLE_ATTEMPT_CLAUDE.id,
      agent: "claude",
      status: "done",
      resultSha: "abcdef1234567890",
      worktreePath: "/tmp/farcast/wt/run-abc123/claude",
      filesChanged: 2,
      insertions: 48,
      deletions: 12,
      statSummary: "2 files changed, 48 insertions(+), 12 deletions(-)",
      files: [
        { path: "src/dispatcher.ts", insertions: 35, deletions: 10 },
        { path: "tests/dispatcher.test.ts", insertions: 13, deletions: 2 },
      ],
      commitCount: 3,
      uniqueFiles: [],
      execVerdict: {
        passed: true,
        exitCode: 0,
        durationMs: 4200,
        headSha: "abcdef1234567890",
        checkedAt: "2026-01-01T00:00:00.000Z",
      },
      link: SAMPLE_ATTEMPT_CLAUDE.link,
      error: null,
    },
    {
      attemptId: SAMPLE_ATTEMPT_CODEX.id,
      agent: "codex",
      status: "failed",
      resultSha: null,
      worktreePath: null,
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      statSummary: "",
      files: [],
      commitCount: 0,
      uniqueFiles: [],
      execVerdict: null,
      link: SAMPLE_ATTEMPT_CODEX.link,
      error: "Test suite timed out",
    },
  ],
  sharedFiles: [],
};

const SAMPLE_SHIP_RESULT: ShipResult = {
  runId: SAMPLE_RUN.id,
  attemptId: SAMPLE_ATTEMPT_CLAUDE.id,
  agent: "claude",
  branch: "feat/webhook-retry",
  prUrl: "https://github.com/acme/widgets/pull/42",
  draft: false,
};

const SAMPLE_CLEAN_RESULT: CleanResult = {
  runId: SAMPLE_RUN.id,
  cleanedAttempts: [
    {
      attemptId: SAMPLE_ATTEMPT_CLAUDE.id,
      agent: "claude",
      artifactsDeleted: true,
      tokensRevoked: 2,
      worktreeRemoved: true,
    },
  ],
};

const SAMPLE_LOGS_RESULT: LogsResult = {
  run: SAMPLE_RUN,
  attempts: [
    {
      attemptId: SAMPLE_ATTEMPT_CLAUDE.id,
      agent: "claude",
      status: "done",
      events: [
        {
          id: 1,
          attemptId: SAMPLE_ATTEMPT_CLAUDE.id,
          time: "2026-12-12T23:50:05Z",
          kind: "launched",
          message: "Launched claude cloud session",
        },
        {
          id: 2,
          attemptId: SAMPLE_ATTEMPT_CLAUDE.id,
          time: "2026-12-12T23:54:00Z",
          kind: "status",
          message: "Attempt completed with SHA abcdef12",
        },
      ],
      lastOutput: "All 14 tests passed.\nPushed commit abcdef12.",
    },
  ],
};

const SAMPLE_DOCTOR_RESULT: DoctorResult = {
  ok: true,
  checkedAt: "2026-12-12T23:55:00Z",
  environment: {
    bunVersion: "1.2.0",
    platform: "linux",
    farcastHome: "/home/user/.farcast",
    worktreesDir: "/home/user/.farcast/worktrees",
    dbPath: "/home/user/.farcast/farcast.db",
  },
  checks: [
    { name: "git", ok: true, detail: "git 2.45.0", required: true },
    { name: "gh", ok: true, detail: "authenticated as octocat", required: true },
    { name: "tmux", ok: false, detail: "not installed", required: false },
  ],
  adapters: [
    {
      agent: "claude",
      installed: true,
      version: "1.0.40",
      authenticated: true,
      cloudSupported: true,
      notes: ["ready"],
    },
    {
      agent: "codex",
      installed: true,
      version: "0.21.0",
      authenticated: true,
      cloudSupported: true,
      notes: [],
    },
    {
      agent: "agy",
      installed: false,
      version: null,
      authenticated: null,
      cloudSupported: null,
      notes: ["install agy CLI"],
    },
  ],
};

const SAMPLE_GC_RESULT: GcResult = {
  dryRun: true,
  maxAgeDays: 7,
  deletedArtifactsRepos: ["farcast-old-1"],
  removedWorktrees: ["/tmp/farcast/wt/old-1/claude"],
  markedStaleAttempts: ["att-old-2"],
  deletedHandoffBranches: ["acme/app:farcast/att-old-3"],
  skippedHandoffBranches: [],
  removedPendingPrompts: [],
  errors: [],
};

interface MockCallLog {
  method: string;
  args: unknown[];
}

function createMockService(overrides: Partial<FarcastServiceApi> = {}): {
  service: FarcastServiceApi;
  calls: MockCallLog[];
} {
  const calls: MockCallLog[] = [];
  const record = <T>(method: string, result: T) => {
    return async (...args: unknown[]): Promise<T> => {
      calls.push({ method, args });
      return result;
    };
  };

  const service: FarcastServiceApi = {
    start: record("start", SAMPLE_RUN_WITH_ATTEMPTS),
    list: record("list", [SAMPLE_RUN_WITH_ATTEMPTS]),
    getRunDetails: record<RunWithDetails>("getRunDetails", {
      ...SAMPLE_RUN_WITH_ATTEMPTS,
      events: [],
    }),
    status: record("status", SAMPLE_STATUS_RESULT),
    followup: record("followup", SAMPLE_FOLLOWUP_RESULT),
    stop: record("stop", SAMPLE_STOP_RESULT),
    pull: record("pull", SAMPLE_PULL_RESULT),
    attach: record("attach", SAMPLE_RUN_WITH_ATTEMPTS),
    wait: record("wait", SAMPLE_STATUS_RESULT),
    compare: record("compare", SAMPLE_COMPARE_RESULT),
    ship: record("ship", SAMPLE_SHIP_RESULT),
    clean: record("clean", SAMPLE_CLEAN_RESULT),
    logs: record("logs", SAMPLE_LOGS_RESULT),
    doctor: record("doctor", SAMPLE_DOCTOR_RESULT),
    gc: record("gc", SAMPLE_GC_RESULT),
    close: () => {
      calls.push({ method: "close", args: [] });
    },
    ...overrides,
  };

  return { service, calls };
}

async function execCli(
  argv: string[],
  service: FarcastServiceApi
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    service,
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    now: () => FIXED_NOW,
    copyToClipboard: async () => false,
  });
  return { exitCode, stdout, stderr };
}

describe("one-shot sync and session commands", () => {
  test("sync, changed status and individual acknowledgements pass through and record reproducible commands", async () => {
    const invocations: RecordInvocationInput[] = [];
    const syncIds: (string | undefined)[] = [];
    const requests: unknown[] = [];
    const event = { id: 3, kind: "status" as const, time: SAMPLE_RUN.updatedAt, attemptId: "att", message: "Done" };
    const { service, calls } = createMockService({
      sync: async id => { syncIds.push(id); return SAMPLE_STATUS_RESULT; },
      notifications: async options => { requests.push(options); return [event]; },
      recordInvocation: entry => invocations.push(entry),
    });
    const args = ["notifications", "abc", "--subscriber", "review"];
    expect((await execCli(["sync"], service)).stdout).toContain("Run run-abc123");
    expect(JSON.parse((await execCli(["sync", "abc", "--json"], service)).stdout)).toEqual(SAMPLE_STATUS_RESULT);
    expect(syncIds).toEqual([undefined, "abc"]);
    await execCli(["status", "abc", "--changed", "--subscriber", "review"], service);
    expect(calls[0]?.args).toEqual([{ runId: "abc", changed: true, subscriber: "review" }]);
    expect((await execCli(args, service)).stdout).toContain("Done");
    expect(JSON.parse((await execCli([...args, "--ack", "7", "--json"], service)).stdout)).toEqual([event]);
    expect(requests).toEqual([{ runId: "abc", subscriber: "review" }, { runId: "abc", subscriber: "review", ack: 7 }]);
    expect(invocations.map(i => i.argsSummary)).toEqual([
      "farcast sync", "farcast sync abc", "farcast status abc --changed --subscriber review",
      "farcast notifications abc --subscriber review", "farcast notifications abc --subscriber review --ack 7",
    ]);
  });

  test("rejects missing selectors, ambiguous subscriber use and invalid event IDs", () => {
    for (const args of [
      ["sync", "abc", "def"], ["links"], ["open", "abc"], ["open", "abc", "--agent", "all"],
      ["notifications", "abc"], ["notifications", "abc", "--subscriber", "--json"],
      ["status", "--changed", "--subscriber", "bad name"], ["status", "--subscriber", "review"], ["status", "--changed", "--subscriber", " "],
      ...["0", "1.1", "1e2", "-1", "9007199254740993"].map(id =>
        ["notifications", "abc", "--subscriber", "review", "--ack", id]),
    ]) expect(() => parseCliArgs(args)).toThrow(FarcastError);
  });

  test("start, status, sync and wait include full links and health alongside provider messages", async () => {
    const attempt = {
      ...SAMPLE_ATTEMPT_CODEX,
      links: {
        session: `https://chatgpt.com/codex/tasks/${"x".repeat(80)}`, sessionId: "id", instructions: null,
        branch: "https://github.com/acme/widgets/tree/feature", commit: `https://github.com/acme/widgets/commit/${"a".repeat(40)}`,
        pr: SAMPLE_SHIP_RESULT.prUrl, worktree: "/tmp/example",
      },
      sync: {
        phase: "retrying", lastCheckedAt: SAMPLE_RUN.updatedAt, lastProgressAt: SAMPLE_RUN.createdAt,
        nextCheckAt: "2026-12-13T01:00:00Z", consecutiveFailures: 2, error: "offline",
        providerState: "running", lastProviderCheckAt: null,
      },
    };
    const run = { ...SAMPLE_RUN, attempts: [attempt] };
    const status = async () => ({ runs: [{ run: SAMPLE_RUN, attempts: [{ ...SAMPLE_STATUS_RESULT.runs[0]!.attempts[1]!, attempt }] }] });
    const { service } = createMockService({
      start: async () => run, status, wait: status, sync: status, getRunDetails: async () => ({ ...run, events: [] }),
    });
    for (const args of [["start", "--agent", "codex", "work"], ["status"], ["sync"], ["wait", "abc"], ["links", "abc"]]) {
      const { stdout } = await execCli(args, service);
      for (const link of Object.values(attempt.links)) if (link) expect(stdout).toContain(link);
      if (args[0] !== "links") {
        for (const detail of ["retrying", "offline", attempt.sync.nextCheckAt, "consecutive failures: 2"]) expect(stdout).toContain(detail);
      }
    }
    const result = await execCli(["links", "abc", "--json"], service);
    expect(JSON.parse(result.stdout).attempts[0].links).toEqual(attempt.links);
  });

  test("open selects only trusted provider sessions and falls back when absent, unsafe or headless", async () => {
    const opened: string[] = [];
    const args = ["open", "abc", "--agent", "codex", "--json"];
    const attempt = { ...SAMPLE_ATTEMPT_CODEX };
    const { service } = createMockService({
      getRunDetails: async () => ({ ...SAMPLE_RUN, attempts: [attempt], events: [] }),
    });
    async function open(fail = false) {
      let output = "";
      expect(await runCli(args, { service, stdout: s => { output += s; }, openUrl: url => {
        if (fail) throw new Error("headless");
        opened.push(url);
      } })).toBe(0);
      return JSON.parse(output);
    }
    expect((await open()).opened).toBe(true);
    expect((await open(true)).links.session).toBe(attempt.link);
    for (const link of [null, "javascript:alert(1)", "http://chatgpt.com/local/a", "https://chatgpt.com.evil.local/local/a",
      "https://x@chatgpt.com/local/a", "https://chatgpt.com:8443/local/a", "https://claude.ai/code/session_x"]) {
      attempt.link = link;
      const result = await open();
      expect(result.opened).toBe(false);
      expect(result.links.sessionId).toBe(attempt.sessionId);
      expect(result.links.session).toBeNull();
    }
    expect(opened).toEqual([SAMPLE_ATTEMPT_CODEX.link!]);
    expect((await execCli(["open", "abc", "--agent", "kiro"], service)).exitCode).toBe(EXIT_CODE.NOT_FOUND);
  });
});

describe("parseCliArgs", () => {
  test("parses --help, -h, empty argv, and command --help", () => {
    expect(parseCliArgs([])).toEqual({ kind: "help", json: false });
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help", json: false });
    for (const command of ["sync", "links", "open", "notifications", "watch"] as const) {
      for (const args of [[], ["abc"]]) {
        expect(parseCliArgs([command, ...args, "--help"])).toEqual({ kind: "help", command, json: false });
      }
    }
    expect(parseCliArgs(["-h"])).toEqual({ kind: "help", json: false });
    expect(parseCliArgs(["start", "--help"])).toEqual({
      kind: "help",
      command: "start",
      json: false,
    });
    expect(parseCliArgs(["help", "compare"])).toEqual({
      kind: "help",
      command: "compare",
      json: false,
    });
  });

  test("parses --version and -v with and without --json", () => {
    expect(parseCliArgs(["--version"])).toEqual({ kind: "version", json: false });
    expect(parseCliArgs(["-v"])).toEqual({ kind: "version", json: false });
    expect(parseCliArgs(["--json", "--version"])).toEqual({ kind: "version", json: true });
  });

  test("parses start with positional task and all optional flags", () => {
    const parsed = parseCliArgs([
      "start",
      "--agent",
      "all",
      "--repo",
      "acme/widgets",
      "--base",
      "develop",
      "--handoff",
      "github",
      "--env",
      "prod-env",
      "--project",
      "proj-42",
      "--agy-model",
      "gemini-4-neon-low",
      "--json",
      "Fix flaky webhook tests",
    ]);

    expect(parsed).toEqual({
      kind: "command",
      command: "start",
      json: true,
      options: {
        agent: "all",
        repo: "acme/widgets",
        base: "develop",
        handoff: "github",
        env: "prod-env",
        project: "proj-42",
        agyModel: "gemini-4-neon-low",
        task: "Fix flaky webhook tests",
      },
    });
  });

  test("parses start with --task and --flag=value syntax", () => {
    const parsed = parseCliArgs([
      "--json",
      "start",
      "--agent=claude",
      "--repo=acme/widgets",
      "--task=Implement dark mode",
    ]);

    expect(parsed).toEqual({
      kind: "command",
      command: "start",
      json: true,
      options: {
        agent: "claude",
        repo: "acme/widgets",
        task: "Implement dark mode",
      },
    });
  });

  test("parses start agent subsets, task sources, and an omitted --repo", () => {
    const start = (argv: string[]) => parseCliArgs(["start", ...argv]);
    expect(start(["--agent", "codex,claude,codex", "t"])).toEqual({
      kind: "command",
      command: "start",
      json: false,
      options: { agent: ["claude", "codex"], task: "t" },
    });
    expect(start(["--agent", "agy,agy", "--repo", "acme/widgets", "t"])).toMatchObject({
      options: { agent: "agy", repo: "acme/widgets" },
    });
    expect(start(["--agent", "kiro", "t"])).toMatchObject({ options: { agent: "kiro" } });
    expect(start(["--agent", "kiro,codex", "t"])).toMatchObject({ options: { agent: ["codex", "kiro"] } });
    expect(start(["--agent", "all", "t"])).toMatchObject({ options: { agent: "all" } });
    expect(start(["--agent", "claude", "--task-file", "task.md"])).toEqual({
      kind: "command",
      command: "start",
      json: false,
      options: { agent: "claude", task: "" },
      taskSource: { file: "task.md" },
    });
    expect(start(["--agent", "claude", "--task", "-"])).toMatchObject({ taskSource: "stdin" });
  });

  test("parses list with filters", () => {
    expect(parseCliArgs(["list"])).toEqual({
      kind: "command",
      command: "list",
      json: false,
      options: {},
    });
    expect(parseCliArgs(["list", "--agent", "codex", "--status", "running", "--limit", "10"])).toEqual({
      kind: "command",
      command: "list",
      json: false,
      options: { agent: "codex", status: "running", limit: 10 },
    });
    expect(parseCliArgs(["list", "--agent", "kiro"])).toMatchObject({ options: { agent: "kiro" } });
  });

  test("parses status with optional run, --changed, and --stale-timeout", () => {
    expect(parseCliArgs(["status"])).toEqual({
      kind: "command",
      command: "status",
      json: false,
      options: {},
    });
    expect(parseCliArgs(["status", "run-1", "--changed", "--stale-timeout", "900"])).toEqual({
      kind: "command",
      command: "status",
      json: false,
      options: { runId: "run-1", changed: true, staleTimeoutSeconds: 900 },
    });
  });

  test("parses followup, stop, pull, wait, compare, ship, clean, logs, doctor, gc", () => {
    expect(parseCliArgs(["followup", "run-1", "Please add tests", "--agent", "agy"])).toEqual({
      kind: "command",
      command: "followup",
      json: false,
      options: { runId: "run-1", message: "Please add tests", agent: "agy" },
    });

    expect(parseCliArgs(["stop", "run-1", "--agent", "claude"])).toEqual({
      kind: "command",
      command: "stop",
      json: false,
      options: { runId: "run-1", agent: "claude" },
    });

    expect(parseCliArgs(["pull", "run-1", "--agent", "codex"])).toEqual({
      kind: "command",
      command: "pull",
      json: false,
      options: { runId: "run-1", agent: "codex" },
    });

    expect(parseCliArgs(["wait", "run-1", "--timeout", "120", "--interval", "5", "--agent", "claude"])).toEqual({
      kind: "command",
      command: "wait",
      json: false,
      options: { runId: "run-1", timeoutSeconds: 120, intervalSeconds: 5, agent: "claude" },
    });

    expect(parseCliArgs(["compare", "run-1"])).toEqual({
      kind: "command",
      command: "compare",
      json: false,
      options: { runId: "run-1" },
    });

    expect(
      parseCliArgs([
        "ship",
        "run-1",
        "--agent",
        "claude",
        "--title",
        "Retry webhooks",
        "--body",
        "Adds exponential backoff",
        "--branch",
        "feat/retry",
        "--no-draft",
      ])
    ).toEqual({
      kind: "command",
      command: "ship",
      json: false,
      options: {
        runId: "run-1",
        agent: "claude",
        title: "Retry webhooks",
        body: "Adds exponential backoff",
        branch: "feat/retry",
        draft: false,
      },
    });

    expect(parseCliArgs(["clean", "run-1", "--agent", "agy", "--rotate-agy-secret"])).toEqual({
      kind: "command",
      command: "clean",
      json: false,
      options: { runId: "run-1", agent: "agy", rotateAgySecret: true },
    });

    expect(parseCliArgs(["clean", "run-1", "--dry-run", "--force", "--discard"])).toEqual({
      kind: "command",
      command: "clean",
      json: false,
      options: { runId: "run-1", dryRun: true, force: true, discard: true },
    });

    expect(parseCliArgs(["pull", "run-1", "--force"])).toEqual({
      kind: "command",
      command: "pull",
      json: false,
      options: { runId: "run-1", force: true },
    });
    expect(buildCliReproducer("clean", { runId: "run-1", dryRun: true, force: true })).toBe(
      "farcast clean run-1 --dry-run --force"
    );

    expect(parseCliArgs(["logs", "run-1", "--agent", "claude", "--limit", "50"])).toEqual({
      kind: "command",
      command: "logs",
      json: false,
      options: { runId: "run-1", agent: "claude", limit: 50 },
    });

    expect(parseCliArgs(["doctor", "--json"])).toEqual({
      kind: "command",
      command: "doctor",
      json: true,
      options: {},
    });

    expect(parseCliArgs(["gc", "--max-age-days", "14", "--dry-run"])).toEqual({
      kind: "command",
      command: "gc",
      json: false,
      options: { maxAgeDays: 14, dryRun: true },
    });
  });

  test("supports -- separator for dash-prefixed positional args", () => {
    const parsed = parseCliArgs(["followup", "run-1", "--", "--ensure-no-regressions"]);
    expect(parsed).toEqual({
      kind: "command",
      command: "followup",
      json: false,
      options: { runId: "run-1", message: "--ensure-no-regressions" },
    });
  });

  test("throws USAGE_ERROR (exitCode 2) for invalid inputs", () => {
    const invalidCases: string[][] = [
      ["unknown-cmd"],
      ["--unknown-global", "list"],
      ["start", "--repo", "acme/widgets", "missing agent"],
      ["start", "--agent", "claude", "--repo", "", "task"],
      ["start", "--agent", "claude", "--repo", "acme/widgets"], // missing task
      ["start", "--agent", "claude", "--repo", "acme/widgets", "--task", "a", "b"], // both task & positional
      ["start", "--agent", "claude", "--task-file", "t.md", "b"], // file & positional
      ["start", "--agent", "claude", "--task-file", "t.md", "--task", "-"], // file & stdin
      ["start", "--agent", "claude", "--task", "-", "b"], // stdin & positional
      ["start", "--agent", "invalid", "--repo", "acme/widgets", "task"],
      ["start", "--agent", "claude,all", "task"],
      ["start", "--agent", "claude,", "task"],
      ["start", "--agent", "claude", "--repo", "acme/widgets", "--handoff", "s3", "task"],
      ["start", "--agent", "claude", "--repo", "acme/widgets", "--timeout", "300", "task"], // --timeout was removed
      ["list", "--agent", "all"], // list only accepts single agent
      ["list", "--status", "bogus"],
      ["list", "--limit", "1.5"],
      ["list", "--limit", "-3"],
      ["list", "unexpected-positional"],
      ["status", "--stale-timeout", "-10"],
      ["status", "--changed=true"], // boolean flag does not take value
      ["followup", "run-1"], // missing message
      ["stop"], // missing run
      ["pull"], // missing run
      ["wait", "run-1", "--interval", "0"],
      ["compare"], // missing run
      ["compare", "run-1", "extra"],
      ["ship", "run-1", "--draft", "--no-draft"],
      ["clean"], // missing run
      ["logs", "run-1", "--limit", "notanumber"],
      ["doctor", "extra"],
      ["gc", "--max-age-days", "-1"],
      ["gc", "--bogus"],
      ["pull", "run-1", "--agent"], // missing flag value
      ["start", "--agent", "claude", "--repo", "acme/widgets", "--host", "cloud", "task"], // --host was removed
      ["attach"], // missing run
      ["attach", "run-1"], // missing session
      ["attach", "run-1", "session_1", "extra"],
      ["attach", "run-1", "session_1", "--agent", "all"],
    ];

    for (const argv of invalidCases) {
      let caught: unknown;
      try {
        parseCliArgs(argv);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FarcastError);
      const fe = caught as FarcastError;
      expect(fe.code).toBe("USAGE_ERROR");
      expect(fe.exitCode).toBe(EXIT_CODE.USAGE);
    }
  });
});

describe("claude attach", () => {
  test("parses attach with and without --agent", () => {
    expect(parseCliArgs(["attach", "run-1", "session_01abc"])).toEqual({
      kind: "command",
      command: "attach",
      options: { runId: "run-1", session: "session_01abc" },
      json: false,
    });
    expect(parseCliArgs(["attach", "run-1", "cse_9", "--agent", "claude", "--json"])).toEqual({
      kind: "command",
      command: "attach",
      options: { runId: "run-1", session: "cse_9", agent: "claude" },
      json: true,
    });
  });

  test("missing attach session exits 2 without calling the service", async () => {
    const missing = createMockService();
    const attachRes = await execCli(["attach", "run-1", "--json"], missing.service);
    expect(attachRes.exitCode).toBe(EXIT_CODE.USAGE);
    expect(JSON.parse(attachRes.stderr).error.code).toBe("USAGE_ERROR");
    expect(missing.calls).toHaveLength(0);
  });

  test("attach maps service errors to exit codes 2 and 3", async () => {
    const usage = createMockService({
      attach: async () => {
        throw new FarcastError("USAGE_ERROR", "only queued attempts awaiting a session can be attached");
      },
    });
    expect((await execCli(["attach", "run-1", "session_1"], usage.service)).exitCode).toBe(EXIT_CODE.USAGE);

    const notFound = createMockService({
      attach: async () => {
        throw new FarcastError("NOT_FOUND", "Run not found");
      },
    });
    expect((await execCli(["attach", "nope", "session_1"], notFound.service)).exitCode).toBe(EXIT_CODE.NOT_FOUND);
  });

  test("start passes cwd as repoLocalPath but keeps it out of the telemetry reproducer", async () => {
    const invocations: RecordInvocationInput[] = [];
    const { service, calls } = createMockService({
      recordInvocation: (input) => {
        invocations.push(input);
      },
    });
    const res = await execCli(
      ["start", "--agent", "claude", "--repo", "acme/widgets", "task"],
      service
    );
    expect(res.exitCode).toBe(EXIT_CODE.OK);
    expect(calls[0]?.args[0]).toMatchObject({ repoLocalPath: process.cwd() });
    expect(invocations[0]?.argsSummary).toBe("farcast start --agent claude --repo acme/widgets task");

    await execCli(["attach", "run-abc123", "https://claude.ai/code/session_01abc"], service);
    expect(invocations[1]?.action).toBe("attach");
    expect(invocations[1]?.runId).toBe("run-abc123");
    expect(invocations[1]?.argsSummary).toBe("farcast attach run-abc123 https://claude.ai/code/session_01abc");
  });

  test("start reads the task from --task-file or stdin and records it in the reproducer", async () => {
    const invocations: RecordInvocationInput[] = [];
    const { service, calls } = createMockService({
      recordInvocation: (input) => {
        invocations.push(input);
      },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-cli-task-"));
    try {
      const file = path.join(dir, "task.md");
      fs.writeFileSync(file, "Fix the\nlogin form\n");
      const deps = { service, stdout: () => {}, stderr: () => {}, now: () => FIXED_NOW };
      expect(await runCli(["start", "--agent", "codex", "--task-file", file], deps)).toBe(EXIT_CODE.OK);
      expect(calls[0]?.args[0]).toMatchObject({ task: "Fix the\nlogin form\n" });
      expect(invocations[0]?.argsSummary).toBe("farcast start --agent codex 'Fix the\nlogin form\n'");

      const viaStdin = { ...deps, readStdin: async () => "from stdin" };
      expect(await runCli(["start", "--agent", "codex", "--task", "-"], viaStdin)).toBe(EXIT_CODE.OK);
      expect(calls[1]?.args[0]).toMatchObject({ task: "from stdin" });

      const empty = { ...deps, readStdin: async () => "  \n" };
      expect(await runCli(["start", "--agent", "codex", "--task", "-"], empty)).toBe(EXIT_CODE.USAGE);
      expect(await runCli(["start", "--agent", "codex", "--task-file", path.join(dir, "missing.md")], deps)).toBe(
        EXIT_CODE.USAGE
      );
      expect(calls).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("start copies a pending cloud command to the clipboard, except with --json", async () => {
    const pendingCommand = `claude --cloud "$(cat '/tmp/farcast/pending/att-claude-1.prompt.txt')"`;
    const { service } = createMockService({
      start: async () => ({
        ...SAMPLE_RUN,
        attempts: [{ ...SAMPLE_ATTEMPT_CLAUDE, status: "queued", sessionId: null, link: null, pendingCommand }],
      }),
    });
    const copied: string[] = [];
    let stdout = "";
    const deps = {
      service,
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: () => {},
      now: () => FIXED_NOW,
      copyToClipboard: async (text: string) => {
        copied.push(text);
        return true;
      },
    };
    expect(await runCli(["start", "--agent", "claude", "--repo", "acme/widgets", "task"], deps)).toBe(EXIT_CODE.OK);
    expect(copied).toEqual([pendingCommand]);
    expect(stdout).toContain("(command copied to your clipboard)");

    await runCli(["start", "--agent", "claude", "--repo", "acme/widgets", "--json", "task"], deps);
    expect(copied).toHaveLength(1);
  });

  test("formatStartResult prints the pending command and the attach hint", () => {
    const pendingCommand = `cd '/home/me/repo' && claude --cloud "$(cat '/tmp/farcast/pending/att-claude-1.prompt.txt')"`;
    const run: RunWithAttempts = {
      ...SAMPLE_RUN,
      attempts: [
        { ...SAMPLE_ATTEMPT_CLAUDE, status: "queued", sessionId: null, link: null, pendingCommand, waitCommand: "farcast wait abc123 --agent claude --timeout 3600 --json" },
      ],
    };
    const out = formatStartResult({ ...run, monitorUrl: "http://127.0.0.1:4319/" });
    expect(out).toContain("Monitor: http://127.0.0.1:4319/");
    expect(out).toContain(`  ${pendingCommand}`);
    expect(out).toContain("farcast wait abc123 --agent claude --timeout 3600 --json");
    expect(out).toContain("`farcast attach run-abc123 <session-url>` is optional");
    expect(out).not.toContain("clipboard");
    expect(formatStartResult(run, { copied: true })).toContain("(command copied to your clipboard)");
    expect(formatStartResult(SAMPLE_RUN_WITH_ATTEMPTS)).not.toContain("farcast attach");
    expect(formatAttachResult(SAMPLE_RUN_WITH_ATTEMPTS)).toContain("session sess-claude-9");
  });
});

describe("buildCliReproducer and formatters", () => {
  test("gc output lists handoff branches and pending prompts; clean shows the manual agy rotation", () => {
    const gcOut = formatGcResult({ ...SAMPLE_GC_RESULT, removedPendingPrompts: ["/tmp/p/x.prompt.txt"] });
    expect(gcOut).toContain("Branches deleted:        1");
    expect(gcOut).toContain("acme/app:farcast/att-old-3");
    expect(gcOut).toContain("/tmp/p/x.prompt.txt");

    const cleanBase = {
      runId: "run-1",
      cleanedAttempts: [
        { attemptId: "a1", agent: "agy" as const, artifactsDeleted: true, tokensRevoked: 1, worktreeRemoved: false },
      ],
    };
    expect(formatCleanResult(cleanBase)).not.toContain("ACTION REQUIRED");
    expect(formatCleanResult({ ...cleanBase, manualAction: "rotate ARTIFACTS_TOKEN yourself" })).toContain(
      "ACTION REQUIRED: rotate ARTIFACTS_TOKEN yourself"
    );
  });

  test("buildCliReproducer formats records and raw arrays with shell quoting and redaction", () => {
    expect(
      buildCliReproducer("start", {
        agent: "claude",
        repo: "acme/widgets",
        task: "Fix tests for 'edge' case",
      })
    ).toBe(`farcast start --agent claude --repo acme/widgets 'Fix tests for '\\''edge'\\'' case'`);
    expect(buildCliReproducer("start", { agent: ["claude", "codex"], task: "t" })).toBe(
      "farcast start --agent claude,codex t"
    );

    expect(
      buildCliReproducer("ship", {
        runId: "run-1",
        agent: "claude",
        draft: false,
      })
    ).toBe("farcast ship run-1 --agent claude --no-draft");

    expect(buildCliReproducer("followup", ["run-1", "token art_v1_supersecret123456"])).toBe(
      "farcast followup run-1 'token [REDACTED_ARTIFACTS_TOKEN]'"
    );
  });

  test("formatRelativeAge formats seconds, minutes, hours, days, and invalid dates", () => {
    expect(formatRelativeAge("2026-12-12T23:54:30Z", FIXED_NOW)).toBe("30s");
    expect(formatRelativeAge("2026-12-12T23:50:00Z", FIXED_NOW)).toBe("5m");
    expect(formatRelativeAge("2026-12-12T21:55:00Z", FIXED_NOW)).toBe("2h");
    expect(formatRelativeAge("2026-12-09T23:55:00Z", FIXED_NOW)).toBe("3d");
    expect(formatRelativeAge(null, FIXED_NOW)).toBe("-");
    expect(formatRelativeAge("invalid-date", FIXED_NOW)).toBe("-");
  });

  test("formatTable aligns columns cleanly without trailing spaces", () => {
    const table = formatTable(
      ["A", "LONG_HEADER"],
      [
        ["1", "x"],
        ["222", "yyyy"],
      ]
    );
    expect(table).toBe(["A    LONG_HEADER", "---  -----------", "1    x", "222  yyyy"].join("\n"));
  });

  test("formatError redacts secrets in both human and JSON modes", () => {
    const err = new FarcastError(
      "ARTIFACTS_ERROR",
      "Push failed with token art_v1_secretvalue999?expires=1700000000",
      {
        cliReproducer: "farcast pull run-1",
      }
    );

    const human = formatError(err, false);
    expect(human.exitCode).toBe(EXIT_CODE.FAILED);
    expect(human.text).toContain("[REDACTED_ARTIFACTS_TOKEN]");
    expect(human.text).not.toContain("secretvalue999");
    expect(human.text).toContain("Reproduce: farcast pull run-1");

    const jsonOut = formatError(err, true);
    expect(jsonOut.exitCode).toBe(EXIT_CODE.FAILED);
    const parsed = JSON.parse(jsonOut.text);
    expect(parsed).toEqual({
      error: {
        code: "ARTIFACTS_ERROR",
        exitCode: 1,
        message: "Push failed with token [REDACTED_ARTIFACTS_TOKEN]",
        cliCommand: "farcast pull run-1",
      },
    });
  });
});

describe("runCli all 14 commands (human and --json modes)", () => {
  test("handles --help and --version", async () => {
    const { service } = createMockService();

    const helpRes = await execCli(["--help"], service);
    expect(helpRes.exitCode).toBe(EXIT_CODE.OK);
    expect(helpRes.stdout.trim()).toBe(HELP_TEXT.trim());
    expect(helpRes.stderr).toBe("");

    expect((await execCli(["start", "--help"], service)).stdout).not.toContain("farcast exec");
    const execHelp = await execCli(["exec", "--help"], service);
    expect(execHelp.stdout).toContain("--include-source");
    expect(execHelp.stdout).not.toContain("farcast start");
    expect(parseCliArgs(["exec", "--dry-run", "--include-source", "seed/secrets.ts"])).toMatchObject({
      options: { includeSource: ["seed/secrets.ts"] },
    });

    const verHuman = await execCli(["--version"], service);
    expect(verHuman.exitCode).toBe(EXIT_CODE.OK);
    expect(verHuman.stdout.trim()).toBe(`farcast ${CLI_VERSION}`);

    const verJson = await execCli(["--version", "--json"], service);
    expect(verJson.exitCode).toBe(EXIT_CODE.OK);
    expect(JSON.parse(verJson.stdout)).toEqual({ name: "farcast", version: CLI_VERSION });
  });

  const commandMatrix: Array<{
    name: string;
    argv: string[];
    expectedMethod: string;
    expectedArg: unknown;
    expectedJson: unknown;
    humanSnippets: string[];
  }> = [
    {
      name: "start",
      argv: [
        "start",
        "--agent",
        "all",
        "--repo",
        "acme/widgets",
        "--base",
        "main",
        "--handoff",
        "artifacts",
        "Add retry logic to webhook dispatcher",
      ],
      expectedMethod: "start",
      expectedArg: {
        agent: "all",
        repo: "acme/widgets",
        base: "main",
        handoff: "artifacts",
        task: "Add retry logic to webhook dispatcher",
        repoLocalPath: process.cwd(),
      },
      expectedJson: SAMPLE_RUN_WITH_ATTEMPTS,
      humanSnippets: ["Started run run-abc123", "acme/widgets", "[DONE]", "[RUNNING]"],
    },
    {
      name: "list",
      argv: ["list", "--agent", "claude", "--status", "done", "--limit", "5"],
      expectedMethod: "list",
      expectedArg: { agent: "claude", status: "done", limit: 5 },
      expectedJson: [SAMPLE_RUN_WITH_ATTEMPTS],
      humanSnippets: ["run-abc123", "5m", "acme/widgets", "claude:[DONE]"],
    },
    {
      name: "status",
      argv: ["status", "run-abc123", "--changed", "--stale-timeout", "600"],
      expectedMethod: "status",
      expectedArg: { runId: "run-abc123", changed: true, staleTimeoutSeconds: 600 },
      expectedJson: SAMPLE_STATUS_RESULT,
      humanSnippets: ["Run run-abc123", "running -> done", "abcdef12", "[DONE]"],
    },
    {
      name: "followup",
      argv: ["followup", "run-abc123", "Add backoff jitter", "--agent", "codex"],
      expectedMethod: "followup",
      expectedArg: { runId: "run-abc123", message: "Add backoff jitter", agent: "codex" },
      expectedJson: SAMPLE_FOLLOWUP_RESULT,
      humanSnippets: ["Follow-up sent for run run-abc123", "codex", "Queued follow-up prompt"],
    },
    {
      name: "attach",
      argv: ["attach", "run-abc123", "https://claude.ai/code/session_01abc", "--agent", "claude"],
      expectedMethod: "attach",
      expectedArg: { runId: "run-abc123", session: "https://claude.ai/code/session_01abc", agent: "claude" },
      expectedJson: SAMPLE_RUN_WITH_ATTEMPTS,
      humanSnippets: ["Attached run run-abc123", "sess-claude-9", "farcast status run-abc123"],
    },
    {
      name: "stop",
      argv: ["stop", "run-abc123", "--agent", "codex"],
      expectedMethod: "stop",
      expectedArg: { runId: "run-abc123", agent: "codex" },
      expectedJson: SAMPLE_STOP_RESULT,
      humanSnippets: ["Stop requested for run run-abc123", "[STOPPED]", "Stopped remote session"],
    },
    {
      name: "pull",
      argv: ["pull", "run-abc123", "--agent", "claude"],
      expectedMethod: "pull",
      expectedArg: { runId: "run-abc123", agent: "claude" },
      expectedJson: SAMPLE_PULL_RESULT,
      humanSnippets: ["Pulled 1 attempt(s)", "abcdef12", "/tmp/farcast/wt/run-abc123/claude"],
    },
    {
      name: "wait",
      argv: ["wait", "run-abc123", "--timeout", "120", "--interval", "5", "--agent", "claude"],
      expectedMethod: "wait",
      expectedArg: {
        runId: "run-abc123",
        timeoutSeconds: 120,
        intervalSeconds: 5,
        agent: "claude",
      },
      expectedJson: SAMPLE_STATUS_RESULT,
      humanSnippets: ["Run run-abc123", "[DONE]", "abcdef12"],
    },
    {
      name: "compare",
      argv: ["compare", "run-abc123"],
      expectedMethod: "compare",
      expectedArg: "run-abc123",
      expectedJson: SAMPLE_COMPARE_RESULT,
      humanSnippets: [
        "Compare run run-abc123",
        "+48",
        "-12",
        "src/dispatcher.ts (+35/-10)",
        "Test suite timed out",
        "COMMITS",
        "EXEC",
        "pass",
      ],
    },
    {
      name: "ship",
      argv: [
        "ship",
        "run-abc123",
        "--agent",
        "claude",
        "--title",
        "Webhook retries",
        "--body",
        "Fixes #12",
        "--branch",
        "feat/webhook-retry",
        "--no-draft",
      ],
      expectedMethod: "ship",
      expectedArg: {
        runId: "run-abc123",
        agent: "claude",
        title: "Webhook retries",
        body: "Fixes #12",
        branch: "feat/webhook-retry",
        draft: false,
      },
      expectedJson: SAMPLE_SHIP_RESULT,
      humanSnippets: [
        "Shipped run run-abc123",
        "Draft:   no",
        "https://github.com/acme/widgets/pull/42",
      ],
    },
    {
      name: "clean",
      argv: ["clean", "run-abc123", "--agent", "claude", "--rotate-agy-secret"],
      expectedMethod: "clean",
      expectedArg: { runId: "run-abc123", agent: "claude", rotateAgySecret: true },
      expectedJson: SAMPLE_CLEAN_RESULT,
      humanSnippets: ["Cleaned run run-abc123", "deleted", "removed"],
    },
    {
      name: "logs",
      argv: ["logs", "run-abc123", "--agent", "claude", "--limit", "25"],
      expectedMethod: "logs",
      expectedArg: { runId: "run-abc123", agent: "claude", limit: 25 },
      expectedJson: SAMPLE_LOGS_RESULT,
      humanSnippets: [
        "Logs for run run-abc123",
        "[launched] Launched claude cloud session",
        "All 14 tests passed.",
      ],
    },
    {
      name: "doctor",
      argv: ["doctor"],
      expectedMethod: "doctor",
      expectedArg: undefined,
      expectedJson: SAMPLE_DOCTOR_RESULT,
      humanSnippets: ["Farcast Doctor: [OK]", "[PASS] git:", "[WARN] tmux:", "claude", "1.0.40"],
    },
    {
      name: "gc",
      argv: ["gc", "--max-age-days", "7", "--dry-run"],
      expectedMethod: "gc",
      expectedArg: { maxAgeDays: 7, dryRun: true },
      expectedJson: SAMPLE_GC_RESULT,
      humanSnippets: ["GC dry-run (max-age-days: 7)", "farcast-old-1", "att-old-2"],
    },
  ];

  for (const tc of commandMatrix) {
    test(`${tc.name} works in human mode and --json mode`, async () => {
      // Human mode
      const humanMock = createMockService();
      const humanRes = await execCli(tc.argv, humanMock.service);
      expect(humanRes.exitCode).toBe(EXIT_CODE.OK);
      expect(humanRes.stderr).toBe("");
      expect(humanMock.calls).toHaveLength(1);
      expect(humanMock.calls[0]?.method).toBe(tc.expectedMethod);
      if (tc.expectedArg !== undefined) {
        expect(humanMock.calls[0]?.args[0]).toEqual(tc.expectedArg);
      } else {
        expect(humanMock.calls[0]?.args).toEqual([]);
      }
      for (const snippet of tc.humanSnippets) {
        expect(humanRes.stdout).toContain(snippet);
      }

      // JSON mode
      const jsonMock = createMockService();
      const jsonRes = await execCli([...tc.argv, "--json"], jsonMock.service);
      expect(jsonRes.exitCode).toBe(EXIT_CODE.OK);
      expect(jsonRes.stderr).toBe("");
      expect(JSON.parse(jsonRes.stdout)).toEqual(tc.expectedJson);
    });
  }
});

describe("runCli exit codes and error mapping", () => {
  test("exit code 0 on success", async () => {
    const { service } = createMockService();
    const res = await execCli(["doctor"], service);
    expect(res.exitCode).toBe(0);
  });

  test("exit code 1 on FarcastError FAILED / TIMEOUT / ADAPTER_ERROR and unknown Error", async () => {
    const { service: adapterErrSvc } = createMockService({
      start: async () => {
        throw new FarcastError("ADAPTER_ERROR", "Codex cloud launch failed", {
          cliReproducer: "farcast start --agent codex --repo acme/widgets task",
        });
      },
    });

    const r1 = await execCli(["start", "--agent", "codex", "--repo", "acme/widgets", "task"], adapterErrSvc);
    expect(r1.exitCode).toBe(1);
    expect(r1.stdout).toBe("");
    expect(r1.stderr).toContain("Error [ADAPTER_ERROR]: Codex cloud launch failed");
    expect(r1.stderr).toContain("Reproduce: farcast start");

    const { service: unknownErrSvc } = createMockService({
      list: async () => {
        throw new Error("SQLite disk full");
      },
    });

    const r2 = await execCli(["list", "--json"], unknownErrSvc);
    expect(r2.exitCode).toBe(1);
    expect(r2.stdout).toBe("");
    expect(JSON.parse(r2.stderr)).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        exitCode: 1,
        message: "SQLite disk full",
      },
    });
  });

  test("exit code 2 on usage errors in both human and --json mode", async () => {
    const { service } = createMockService();

    const humanErr = await execCli(["start", "--agent", "invalid", "--repo", "acme/widgets", "task"], service);
    expect(humanErr.exitCode).toBe(2);
    expect(humanErr.stdout).toBe("");
    expect(humanErr.stderr).toContain("Error [USAGE_ERROR]:");

    const jsonErr = await execCli(["start", "--json"], service);
    expect(jsonErr.exitCode).toBe(2);
    expect(jsonErr.stdout).toBe("");
    const parsed = JSON.parse(jsonErr.stderr);
    expect(parsed.error.code).toBe("USAGE_ERROR");
    expect(parsed.error.exitCode).toBe(2);
    expect(typeof parsed.error.message).toBe("string");
  });

  test("exit code 3 on NOT_FOUND", async () => {
    const { service } = createMockService({
      compare: async () => {
        throw new FarcastError("NOT_FOUND", "Run run-missing not found");
      },
    });

    const res = await execCli(["compare", "run-missing", "--json"], service);
    expect(res.exitCode).toBe(3);
    expect(res.stdout).toBe("");
    expect(JSON.parse(res.stderr)).toEqual({
      error: {
        code: "NOT_FOUND",
        exitCode: 3,
        message: "Run run-missing not found",
      },
    });
  });

  test("exit code 4 on UNAVAILABLE and AUTH_ERROR", async () => {
    const { service: unavailableSvc } = createMockService({
      doctor: async () => {
        throw new FarcastError("UNAVAILABLE", "Cloudflare Artifacts API unreachable");
      },
    });

    const r1 = await execCli(["doctor"], unavailableSvc);
    expect(r1.exitCode).toBe(4);
    expect(r1.stderr).toContain("Error [UNAVAILABLE]:");

    const { service: authSvc } = createMockService({
      ship: async () => {
        throw new FarcastError("AUTH_ERROR", "gh CLI not authenticated");
      },
    });

    const r2 = await execCli(["ship", "run-1", "--json"], authSvc);
    expect(r2.exitCode).toBe(4);
    expect(JSON.parse(r2.stderr)).toEqual({
      error: {
        code: "AUTH_ERROR",
        exitCode: 4,
        message: "gh CLI not authenticated",
      },
    });
  });
});

describe("farcast ui command and CLI invocation telemetry", () => {
  test("parses ui defaults, custom flags, and rejects invalid ports/hosts", () => {
    expect(parseCliArgs(["ui"])).toEqual({
      kind: "command",
      command: "ui",
      json: false,
      options: { port: 4319, host: "127.0.0.1", open: false },
    });

    expect(
      parseCliArgs(["ui", "--port", "8080", "--host", "0.0.0.0", "--open", "--json"])
    ).toEqual({
      kind: "command",
      command: "ui",
      json: true,
      options: { port: 8080, host: "0.0.0.0", open: true },
    });

    expect(buildCliReproducer("ui", { port: 4319, host: "127.0.0.1", open: true })).toBe(
      "farcast ui --port 4319 --host 127.0.0.1 --open"
    );

    const invalidUiArgs: string[][] = [
      ["ui", "--port", "0"],
      ["ui", "--port", "65536"],
      ["ui", "--port", "-5"],
      ["ui", "--port", "not-a-port"],
      ["ui", "--port", "80.5"],
      ["ui", "--host", "   "],
      ["ui", "unexpected-positional"],
    ];

    for (const argv of invalidUiArgs) {
      let caught: unknown;
      try {
        parseCliArgs(argv);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FarcastError);
      expect((caught as FarcastError).code).toBe("USAGE_ERROR");
      expect((caught as FarcastError).exitCode).toBe(EXIT_CODE.USAGE);
    }
  });

  test("runCli ui invokes startUiServer, prints URL (human & JSON), handles --open, and skips telemetry recording", async () => {
    const invocations: RecordInvocationInput[] = [];
    const openedUrls: string[] = [];
    const serverCalls: Array<{ port: number; host: string }> = [];

    const { service } = createMockService({
      recordInvocation: (input) => {
        invocations.push(input);
      },
    });

    let humanOut = "";
    let humanErr = "";
    const exitHuman = await runCli(["ui", "--port", "5123", "--host", "127.0.0.1", "--open"], {
      service,
      stdout: (s) => {
        humanOut += s;
      },
      stderr: (s) => {
        humanErr += s;
      },
      startUiServer: async ({ port, host }) => {
        serverCalls.push({ port, host });
        return { url: `http://${host}:${port}`, host, port };
      },
      openUrl: (url) => {
        openedUrls.push(url);
      },
    });

    expect(exitHuman).toBe(EXIT_CODE.OK);
    expect(humanErr).toBe("");
    expect(humanOut).toContain("http://127.0.0.1:5123");
    expect(serverCalls).toEqual([{ port: 5123, host: "127.0.0.1" }]);
    expect(openedUrls).toEqual(["http://127.0.0.1:5123"]);
    expect(invocations).toHaveLength(0);

    let jsonOut = "";
    const exitJson = await runCli(["ui", "--json"], {
      service,
      stdout: (s) => {
        jsonOut += s;
      },
      stderr: () => {},
      startUiServer: async ({ port, host }) => ({
        url: `http://${host}:${port}`,
        host,
        port,
      }),
    });

    expect(exitJson).toBe(EXIT_CODE.OK);
    expect(JSON.parse(jsonOut)).toEqual({
      url: "http://127.0.0.1:4319",
      host: "127.0.0.1",
      port: 4319,
    });
    expect(invocations).toHaveLength(0);
  });

  test("records non-ui CLI invocations for both ok and error outcomes with secret redaction", async () => {
    const invocations: RecordInvocationInput[] = [];
    const leakedToken = "art_v2_x_deadbeef0123456789abcdef0123456789abcdef?expires=1770000000";

    const { service } = createMockService({
      recordInvocation: (input) => {
        invocations.push(input);
      },
      pull: async () => {
        throw new FarcastError("ARTIFACTS_ERROR", `Push failed with ${leakedToken}`);
      },
    });

    const okRes = await execCli(
      ["start", "--agent", "claude", "--repo", "acme/widgets", `Use ${leakedToken}`],
      service
    );
    expect(okRes.exitCode).toBe(EXIT_CODE.OK);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.source).toBe("cli");
    expect(invocations[0]?.action).toBe("start");
    expect(invocations[0]?.runId).toBe(SAMPLE_RUN.id);
    expect(invocations[0]?.status).toBe("ok");
    expect(invocations[0]?.exitCode).toBe(0);
    expect(invocations[0]?.argsSummary).not.toContain("deadbeef0123456789");
    expect(invocations[0]?.argsSummary).toContain("[REDACTED_ARTIFACTS_TOKEN]");

    const errRes = await execCli(["pull", "run-abc123", "--agent", "claude"], service);
    expect(errRes.exitCode).toBe(EXIT_CODE.FAILED);
    expect(invocations).toHaveLength(2);
    expect(invocations[1]?.source).toBe("cli");
    expect(invocations[1]?.action).toBe("pull");
    expect(invocations[1]?.runId).toBe("run-abc123");
    expect(invocations[1]?.status).toBe("error");
    expect(invocations[1]?.exitCode).toBe(1);
    expect(invocations[1]?.message).not.toContain("deadbeef0123456789");
    expect(invocations[1]?.message).toContain("[REDACTED_ARTIFACTS_TOKEN]");
  });
});

describe("neutralizeTerminalControls", () => {
  test("escapes ESC, CR, BEL and C1 controls but keeps newlines and tabs", () => {
    const hostile = "ok\u001b]52;c;cHduZWQ=\u0007\rDONE\u009b2J\ta\r\nb";
    expect(neutralizeTerminalControls(hostile)).toBe(
      "ok\\u001b]52;c;cHduZWQ=\\u0007\\u000dDONE\\u009b2J\ta\nb"
    );
  });

  test("keeps --json output parseable when payloads contain DEL/C1 controls", () => {
    const json = JSON.stringify({ log: "a\u009b2J\u007fb" });
    expect(JSON.parse(neutralizeTerminalControls(json))).toEqual({ log: "a\u009b2J\u007fb" });
  });
});

describe("formatCleanResult", () => {
  test("lists what a dry run would delete and notes a kept handoff branch", () => {
    const text = formatCleanResult({
      runId: "run-1",
      dryRun: true,
      cleanedAttempts: [
        {
          attemptId: "run-1-codex",
          agent: "codex",
          artifactsDeleted: false,
          tokensRevoked: 0,
          worktreeRemoved: false,
          wouldDelete: ["worktree /tmp/wt"],
          handoffSkipped: "Kept handoff branch farcast/run-1-codex: PR https://github.com/a/b/pull/1 uses it",
          warning: "clean will refuse without --force: checkout \"/tmp/wt\": it has uncommitted changes",
        },
      ],
    });
    expect(text).toContain("Dry run: clean run-1 would delete:");
    expect(text).toContain("codex (run-1-codex): worktree /tmp/wt");
    expect(text).toContain("Kept handoff branch farcast/run-1-codex");
    expect(text).toContain("WARNING clean will refuse without --force");
    expect(text).not.toContain("ACTION REQUIRED");
    const withAction = formatCleanResult({ runId: "run-1", dryRun: true, cleanedAttempts: [], manualAction: "rotate it" });
    expect(withAction).toContain("ACTION REQUIRED: rotate it");

    const real = formatCleanResult({
      handoffMode: "github",
      runId: "run-1",
      dryRun: false,
      cleanedAttempts: [
        {
          attemptId: "run-1-codex",
          agent: "codex",
          artifactsDeleted: false,
          tokensRevoked: 0,
          worktreeRemoved: true,
          handoffSkipped: "Kept handoff branch farcast/run-1-codex",
        },
      ],
    });
    expect(real).toContain("GITHUB BRANCH");
    expect(real).not.toContain("ARTIFACTS");
    expect(real).toContain("NOTE codex (run-1-codex): Kept handoff branch farcast/run-1-codex");
  });
});

describe("run-scoped monitoring", () => {
  test("rejects invalid worker options before any launch", () => {
    for (const args of [
      ["start", "--agent", "all", "--notify", "desktop", "task"],
      ["start", "--agent", "all", "--background", "--notify", "mail", "task"],
      ["watch"], ["watch", "abc", "def"], ["watch", "abc", "--timeout", "0"],
      ["watch", "abc", "--notify", "email"], ["watch", "abc", "--timeout", "NaN"],
    ]) expect(() => parseCliArgs(args)).toThrow(FarcastError);
  });

  test("starts a single worker after launch and records flags without forwarding them to the agent", async () => {
    const invocations: RecordInvocationInput[] = [];
    const { service, calls } = createMockService({ recordInvocation: entry => invocations.push(entry) });
    const requests: unknown[] = [];
    let stdout = "";
    const worker = { runId: SAMPLE_RUN.id, pid: 4123 };
    const code = await runCli(["start", "--agent", "all", "--background", "--notify", "desktop", "--json", "task"], {
      service, stdout: s => { stdout += s; },
      startBackground: async (_, options) => { requests.push(options); return worker; },
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ id: SAMPLE_RUN.id, worker });
    expect(calls).toEqual([{ method: "start", args: [{ agent: "all", task: "task", repoLocalPath: process.cwd() }] }]);
    expect(requests).toEqual([{ runId: SAMPLE_RUN.id, notify: "desktop" }]);
    expect(invocations[0]?.argsSummary).toContain("--background --notify desktop");
    expect(invocations[0]?.runId).toBe(SAMPLE_RUN.id);
  });

  test("preserves a successful launch when the worker fails and gives a redacted recovery command", async () => {
    const { service, calls } = createMockService();
    let stdout = "";
    const code = await runCli(["start", "--agent", "codex", "task", "--background", "--json"], {
      service, stdout: s => { stdout += s; },
      startBackground: async () => { throw new Error("unable to start art_v1_supersecret123456"); },
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(stdout)).toMatchObject({
      id: SAMPLE_RUN.id,
      workerError: {
        message: "unable to start [REDACTED_ARTIFACTS_TOKEN]",
        resumeCommand: `farcast watch ${SAMPLE_RUN.id} --background`,
      },
    });
  });

  test("watch resumes by prefix in foreground or background and records the full run ID", async () => {
    const invocations: RecordInvocationInput[] = [];
    const { service, calls } = createMockService({ recordInvocation: entry => invocations.push(entry) });
    const requests: unknown[] = [];
    for (const background of [false, true]) {
      let stdout = "";
      const code = await runCli(["watch", "abc", "--timeout", "60", "--notify", "desktop", ...(background ? ["--background", "--json"] : [])], {
        service, stdout: s => { stdout += s; },
        watchRun: async (_, options) => {
          requests.push(options);
          return { runId: SAMPLE_RUN.id, outcomes: [{ agent: "claude", status: "done" }] };
        },
        startBackground: async (_, options) => {
          requests.push(options);
          return { runId: SAMPLE_RUN.id, pid: 4123 };
        },
      });
      expect(code).toBe(0);
      if (background) expect(JSON.parse(stdout)).toEqual({ runId: SAMPLE_RUN.id, pid: 4123 });
      else expect(stdout).toContain("claude: done");
    }
    expect(calls).toHaveLength(0);
    expect(requests).toEqual(Array(2).fill({ runId: "abc", timeoutSeconds: 60, notify: "desktop" }));
    expect(invocations.map(i => i.runId)).toEqual([SAMPLE_RUN.id, SAMPLE_RUN.id]);
    expect(invocations[1]?.argsSummary).toContain("farcast watch abc --background --notify desktop --timeout 60");
  });
});

describe("campaign commands", () => {
  test("intake defaults to preview and requires a single agent and author", () => {
    const args = ["campaign", "intake", "123", "--agent", "codex", "--author", "alice"];
    expect(parseCliArgs(args)).toMatchObject({ options: { action: "intake", campaignId: "123",
      author: "alice", agent: "codex", apply: false } });
    expect(parseCliArgs([...args, "--apply"])).toMatchObject({ options: { apply: true } });
    expect(() => parseCliArgs(args.slice(0, -2))).toThrow();
    expect(() => parseCliArgs(args.map(x => x === "codex" ? "all" : x))).toThrow();
    expect(() => parseCliArgs(["campaign", "takeover", "123"])).toThrow();
    expect(() => parseCliArgs(["campaign", "trial", "123", "--apply"])).toThrow();
    expect(parseCliArgs(["campaign", "takeover", "123", "--key", "api"])).toMatchObject({
      options: { action: "takeover", campaignId: "123", key: "api" },
    });
  });
  test("queue, resume, verify and sweep use the same service contract and reproduce commands", async () => {
    const inputs: unknown[] = [];
    const commands: string[] = [];
    const { service } = createMockService({
      campaign: async input => { inputs.push(input); return { status: input.action === "verify" ? "failed" : "ok" }; },
      recordInvocation: record => { commands.push(record.argsSummary); },
    });
    for (const argv of [
      ["campaign", "create", "--repo", "a/b", "--max-active", "2", "Fix bugs"],
      ["campaign", "add", "123", "--key", "x", "--agent", "codex", "Fix typo"],
      ["campaign", "wait", "123", "--subscriber", "thread", "--timeout", "1"],
      ["sweep", "123"],
      ["campaign", "trial", "123"],
    ]) expect((await execCli(argv, service)).exitCode).toBe(0);
    const verified = await execCli(["verify", "abc", "--approval", "digest", "--integrate", "xyz,def", "--json"], service);
    expect(verified.exitCode).toBe(1);
    expect(JSON.parse(verified.stdout).status).toBe("failed");
    expect(inputs).toEqual([
      { action: "create", repo: "a/b", maxActive: 2, objective: "Fix bugs" },
      { action: "add", campaignId: "123", key: "x", agent: "codex", task: "Fix typo" },
      { action: "wait", campaignId: "123", subscriber: "thread", timeoutSeconds: 1 },
      { action: "sweep", campaignId: "123" },
      { action: "trial", campaignId: "123" },
      { action: "verify", runId: "abc", approval: "digest", integrate: ["xyz", "def"] },
    ]);
    expect(commands[2]).toBe("farcast campaign wait 123 --subscriber thread --timeout 1");
    expect((await execCli(["verify","abc"], service)).exitCode).toBe(2);
    expect((await execCli(["campaign","tick","abc","--approval","digest"], service)).exitCode).toBe(2);
    let output = "";
    expect(await runCli(["campaign","resume","123","--background","--json"], {
      service, stdout: s => { output += s; }, startCampaignBackground: async campaignId => ({ campaignId, pid: 99 }),
    })).toBe(0);
    expect(JSON.parse(output).worker).toEqual({ campaignId: "123", pid: 99 });
  });
});
