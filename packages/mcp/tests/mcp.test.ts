import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import {
  EXIT_CODE,
  FarcastError,
  type AttemptRecord,
  type CleanResult,
  type CompareResult,
  type DoctorResult,
  type EventRecord,
  type LogsResult,
  type PullResult,
  type RecordInvocationInput,
  type RunRecord,
  type RunWithAttempts,
  type RunWithDetails,
  type ShipResult,
  type StatusResult,
} from "../../core/src/types.ts";
import { buildCliCommandForTool, createFarcastMcpServer } from "../src/server.ts";

const EXPECTED_TOOLS = [
  "farcast_start",
  "farcast_list",
  "farcast_status",
  "farcast_followup",
  "farcast_attach",
  "farcast_stop",
  "farcast_pull",
  "farcast_wait",
  "farcast_compare",
  "farcast_ship",
  "farcast_clean",
  "farcast_logs",
  "farcast_doctor",
] as const;

function makeSampleRun(id = "run-001"): RunRecord {
  return {
    id,
    task: "Add dark mode toggle",
    repo: "acme/webapp",
    baseBranch: "main",
    handoffMode: "artifacts",
    groupId: "grp-001",
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:05:00.000Z",
  };
}

function makeSampleAttempt(
  runId = "run-001",
  agent: AttemptRecord["agent"] = "claude",
): AttemptRecord {
  return {
    id: `${runId}-${agent}`,
    runId,
    agent,
    sessionId: `sess-${agent}-123`,
    link: `https://example.test/sessions/${agent}/123`,
    status: "running",
    lastReportedStatus: "queued",
    artifactsRepo: `farcast-${runId}-${agent}`,
    artifactsRemote: `https://artifacts.example.test/${runId}/${agent}.git`,
    artifactsTokenId: "tok-123",
    handoffBranch: `farcast/${runId}/${agent}`,
    resultSha: "abc1234",
    baseSha: "0001112",
    worktreePath: `/tmp/farcast/worktrees/${runId}/${agent}`,
    prUrl: null,
    tmuxSession: null,
    logPath: `/tmp/farcast/logs/${runId}-${agent}.log`,
    error: null,
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:05:00.000Z",
    startedAt: "2026-12-12T00:00:05.000Z",
    finishedAt: null,
  };
}

function makeSampleEvent(attemptId = "run-001-claude"): EventRecord {
  return {
    id: 1,
    attemptId,
    time: "2026-12-12T00:01:00.000Z",
    kind: "launched",
    message: "Session launched in cloud sandbox",
  };
}

interface RecordedCalls {
  start: unknown[];
  list: unknown[];
  getRunDetails: unknown[];
  status: unknown[];
  followup: unknown[];
  attach: unknown[];
  stop: unknown[];
  pull: unknown[];
  wait: unknown[];
  compare: unknown[];
  ship: unknown[];
  clean: unknown[];
  logs: unknown[];
  doctor: number;
}

function createMockService(overrides: Partial<FarcastServiceApi> = {}): {
  service: FarcastServiceApi;
  calls: RecordedCalls;
} {
  const run = makeSampleRun();
  const attempt = makeSampleAttempt(run.id, "claude");
  const event = makeSampleEvent(attempt.id);
  const runWithAttempts: RunWithAttempts = { ...run, attempts: [attempt] };
  const runWithDetails: RunWithDetails = {
    ...runWithAttempts,
    events: [event],
  };

  const calls: RecordedCalls = {
    start: [],
    list: [],
    getRunDetails: [],
    status: [],
    followup: [],
    attach: [],
    stop: [],
    pull: [],
    wait: [],
    compare: [],
    ship: [],
    clean: [],
    logs: [],
    doctor: 0,
  };

  const baseService: FarcastServiceApi = {
    async start(options) {
      calls.start.push(options);
      return {
        ...runWithAttempts,
        repo: options.repo ?? runWithAttempts.repo,
        baseBranch: options.base ?? "main",
        task: options.task,
      };
    },
    async list(options) {
      calls.list.push(options);
      return [runWithAttempts];
    },
    async getRunDetails(runId) {
      calls.getRunDetails.push(runId);
      return {
        ...runWithDetails,
        id: runId,
      };
    },
    async status(options) {
      calls.status.push(options);
      const res: StatusResult = {
        runs: [
          {
            run,
            attempts: [
              {
                attempt,
                previousStatus: "queued",
                changed: true,
                adapterState: "running",
                resultSha: attempt.resultSha,
                message: "In progress",
              },
            ],
          },
        ],
      };
      return res;
    },
    async followup(options) {
      calls.followup.push(options);
      return {
        runId: options.runId,
        attempts: [
          {
            attemptId: attempt.id,
            agent: options.agent ?? "claude",
            message: `Sent: ${options.message}`,
            link: attempt.link,
          },
        ],
      };
    },
    async attach(options) {
      calls.attach.push(options);
      return {
        ...runWithAttempts,
        attempts: [{ ...attempt, status: "running", sessionId: "session_01abc" }],
      };
    },
    async stop(options) {
      calls.stop.push(options);
      return {
        runId: options.runId,
        attempts: [
          {
            attemptId: attempt.id,
            agent: options.agent ?? "claude",
            stopped: true,
            message: "Stopped cleanly",
          },
        ],
      };
    },
    async pull(options) {
      calls.pull.push(options);
      const res: PullResult = {
        runId: options.runId,
        pulled: [
          {
            attemptId: attempt.id,
            agent: options.agent ?? "claude",
            worktreePath: attempt.worktreePath!,
            branch: attempt.handoffBranch,
            resultSha: attempt.resultSha!,
          },
        ],
      };
      return res;
    },
    async wait(options) {
      calls.wait.push(options);
      const res: StatusResult = {
        runs: [
          {
            run,
            attempts: [
              {
                attempt: { ...attempt, status: "done" },
                previousStatus: "running",
                changed: true,
                adapterState: "done",
                resultSha: attempt.resultSha,
              },
            ],
          },
        ],
      };
      return res;
    },
    async compare(runId, options) {
      calls.compare.push(options?.file ? { runId, ...options } : runId);
      const res: CompareResult = {
        run: { ...run, id: runId },
        entries: [
          {
            attemptId: attempt.id,
            agent: "claude",
            status: "done",
            resultSha: attempt.resultSha,
            worktreePath: attempt.worktreePath,
            filesChanged: 2,
            insertions: 45,
            deletions: 7,
            statSummary: "2 files changed, 45 insertions(+), 7 deletions(-)",
            files: [
              { path: "src/theme.ts", insertions: 35, deletions: 5 },
              { path: "src/App.tsx", insertions: 10, deletions: 2 },
            ],
            commitCount: 1,
            uniqueFiles: [],
            execVerdict: null,
            link: attempt.link,
          },
        ],
        sharedFiles: [],
      };
      return res;
    },
    async ship(options) {
      calls.ship.push(options);
      const res: ShipResult = {
        runId: options.runId,
        attemptId: attempt.id,
        agent: options.agent ?? "claude",
        branch: options.branch ?? "feat/dark-mode",
        prUrl: "https://github.com/acme/webapp/pull/42",
        draft: options.draft ?? false,
      };
      return res;
    },
    async clean(options) {
      calls.clean.push(options);
      const res: CleanResult = {
        runId: options.runId,
        cleanedAttempts: [
          {
            attemptId: attempt.id,
            agent: options.agent ?? "claude",
            artifactsDeleted: true,
            tokensRevoked: 2,
            worktreeRemoved: true,
          },
        ],
      };
      return res;
    },
    async logs(options) {
      calls.logs.push(options);
      const res: LogsResult = {
        run: { ...run, id: options.runId },
        attempts: [
          {
            attemptId: attempt.id,
            agent: options.agent ?? "claude",
            status: attempt.status,
            events: [event],
            lastOutput: "Tests passing",
          },
        ],
      };
      return res;
    },
    async doctor() {
      calls.doctor += 1;
      const res: DoctorResult = {
        ok: true,
        checkedAt: "2026-12-12T00:05:00.000Z",
        environment: {
          bunVersion: "1.2.0",
          platform: "linux",
          farcastHome: "/home/antigravity/.farcast",
          worktreesDir: "/home/antigravity/.farcast/worktrees",
          dbPath: "/home/antigravity/.farcast/farcast.db",
        },
        checks: [
          { name: "git", ok: true, detail: "git 2.43.0", required: true },
        ],
        adapters: [
          {
            agent: "claude",
            installed: true,
            version: "1.0.0",
            authenticated: true,
            cloudSupported: true,
            notes: [],
          },
        ],
      };
      return res;
    },
    async gc() {
      throw new Error("gc should not be exposed via MCP");
    },
    close() {},
  };

  return {
    service: { ...baseService, ...overrides },
    calls,
  };
}

function getTextContent(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  expect(first).toBeDefined();
  expect(first?.type).toBe("text");
  return first?.text ?? "";
}

describe("farcast-mcp server", () => {
  let client: Client;
  let closeAll: () => Promise<void>;
  let calls: RecordedCalls;

  async function setup(overrides: Partial<FarcastServiceApi> = {}) {
    const mock = createMockService(overrides);
    calls = mock.calls;
    const server = createFarcastMcpServer(mock.service);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "farcast-mcp-test-client", version: "0.1.0" });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    closeAll = async () => {
      await client.close();
      await server.close();
    };
  }

  beforeEach(async () => {
    await setup();
  });

  afterEach(async () => {
    await closeAll();
  });

  test("listTools() returns exactly the 13 planned tools and excludes farcast_gc", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    expect(names).toHaveLength(13);
    for (const expected of EXPECTED_TOOLS) {
      expect(names).toContain(expected);
    }
    expect(names).not.toContain("farcast_gc");
    expect(names).not.toContain("gc");
  });

  test("farcast_clean describes rotateAgySecret as a reminder the user acts on manually", async () => {
    const { tools } = await client.listTools();
    const clean = tools.find((t) => t.name === "farcast_clean")!;
    const prop = (clean.inputSchema.properties as Record<string, { description?: string }>).rotateAgySecret!;
    expect(prop.description).toContain("cannot rotate");
    expect(prop.description).toContain("manually");
  });

  test("farcast_start forwards arguments (with default base='main') and returns JSON + structuredContent", async () => {
    const res = await client.callTool({
      name: "farcast_start",
      arguments: {
        agent: "all",
        repo: "acme/webapp",
        task: "Implement OAuth login",
        handoff: "artifacts",
        env: "prod-env",
        project: "proj-1",
        agyModel: "gemini-4-neon-low",
      },
    });

    expect(res.isError).toBeFalsy();
    expect(calls.start).toEqual([
      {
        agent: "all",
        repo: "acme/webapp",
        base: "main",
        task: "Implement OAuth login",
        handoff: "artifacts",
        env: "prod-env",
        project: "proj-1",
        agyModel: "gemini-4-neon-low",
      },
    ]);

    const parsed = JSON.parse(getTextContent(res as never));
    expect(parsed.id).toBe("run-001");
    expect(parsed.baseBranch).toBe("main");
    expect(parsed.attempts).toHaveLength(1);
    expect(res.structuredContent).toEqual(parsed);
  });

  test("farcast_start accepts an array of agents and rejects an empty or unknown one", async () => {
    const res = await client.callTool({
      name: "farcast_start",
      arguments: { agent: ["claude", "codex"], repo: "acme/webapp", task: "Subset" },
    });
    expect(res.isError).toBeFalsy();
    expect(calls.start.at(-1)).toMatchObject({ agent: ["claude", "codex"] });

    const kiro = await client.callTool({
      name: "farcast_start",
      arguments: { agent: ["codex", "kiro"], repo: "acme/webapp", task: "Subset" },
    });
    expect(kiro.isError).toBeFalsy();
    expect(calls.start.at(-1)).toMatchObject({ agent: ["codex", "kiro"] });

    for (const agent of [[], ["claude", "all"], "bogus"]) {
      const bad = await client
        .callTool({ name: "farcast_start", arguments: { agent, repo: "acme/webapp", task: "x" } })
        .catch((e: unknown) => ({ isError: true, error: e }));
      expect(bad.isError).toBe(true);
    }
    expect(buildCliCommandForTool("farcast_start", { agent: ["claude", "codex"], repo: "a/b", task: "t" })).toBe(
      "farcast start --agent 'claude,codex' --repo a/b --task t"
    );
    expect(buildCliCommandForTool("farcast_stop", { runId: "run-1", agent: "kiro" })).toBe(
      "farcast stop run-1 --agent kiro"
    );
  });

  test("farcast_start surfaces pendingCommand in a second text block", async () => {
    const pendingCommand = `claude --cloud "$(cat '/tmp/fc/pending/run-001-claude.prompt.txt')"`;
    await closeAll();
    await setup({
      async start(options) {
        calls.start.push(options);
        const run = makeSampleRun();
        return {
          ...run,
          attempts: [
            { ...makeSampleAttempt(run.id, "claude"), status: "queued", sessionId: null, pendingCommand },
          ],
        };
      },
    });

    const res = await client.callTool({
      name: "farcast_start",
      arguments: { agent: "claude", repo: "acme/webapp", task: "Do it" },
    });

    expect(res.isError).toBeFalsy();
    expect(calls.start).toEqual([
      { agent: "claude", repo: "acme/webapp", base: "main", task: "Do it" },
    ]);
    const content = res.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(2);
    expect(JSON.parse(content[0]!.text).attempts[0].pendingCommand).toBe(pendingCommand);
    expect(content[1]!.text).toContain(pendingCommand);
    expect(content[1]!.text).toContain("farcast_attach");
    expect(content[1]!.text).toContain("farcast attach run-001 <session-url>");
    expect((res.structuredContent as { attempts: Array<{ pendingCommand?: string }> }).attempts[0]?.pendingCommand).toBe(
      pendingCommand,
    );
  });

  test("farcast_start without a pending command returns a single text block", async () => {
    const res = await client.callTool({
      name: "farcast_start",
      arguments: { agent: "claude", repo: "acme/webapp", task: "Do it" },
    });
    expect((res.content as unknown[]).length).toBe(1);
  });

  test("farcast_attach forwards arguments and returns the attached run", async () => {
    const res = await client.callTool({
      name: "farcast_attach",
      arguments: { runId: "run-001", session: "https://claude.ai/code/session_01abc" },
    });

    expect(res.isError).toBeFalsy();
    expect(calls.attach).toEqual([{ runId: "run-001", session: "https://claude.ai/code/session_01abc" }]);
    const parsed = JSON.parse(getTextContent(res as never));
    expect(parsed.attempts[0].sessionId).toBe("session_01abc");
    expect(parsed.attempts[0].status).toBe("running");
    expect(res.structuredContent).toEqual(parsed);
  });

  test("farcast_attach returns the error envelope with a CLI reproducer", async () => {
    await closeAll();
    await setup({
      async attach() {
        throw new FarcastError("USAGE_ERROR", "Invalid Claude session \"nope\"");
      },
    });

    const res = await client.callTool({
      name: "farcast_attach",
      arguments: { runId: "run-001", session: "nope", agent: "claude" },
    });

    expect(res.isError).toBe(true);
    expect(JSON.parse(getTextContent(res as never))).toEqual({
      error: {
        code: "USAGE_ERROR",
        exitCode: EXIT_CODE.USAGE,
        message: 'Invalid Claude session "nope"',
        cliCommand: "farcast attach run-001 nope --agent claude",
      },
    });
  });

  test("farcast_list forwards filters and wraps runs in structured JSON", async () => {
    const res = await client.callTool({
      name: "farcast_list",
      arguments: { agent: "claude", status: "running", limit: 5 },
    });

    expect(res.isError).toBeFalsy();
    expect(calls.list).toEqual([
      { agent: "claude", status: "running", limit: 5 },
    ]);

    const parsed = JSON.parse(getTextContent(res as never));
    expect(Array.isArray(parsed.runs)).toBe(true);
    expect(parsed.runs[0].id).toBe("run-001");
    expect(res.structuredContent).toEqual(parsed);
  });

  test("farcast_status, farcast_followup, farcast_stop, farcast_pull, farcast_wait forward arguments", async () => {
    const statusRes = await client.callTool({
      name: "farcast_status",
      arguments: { runId: "run-001", changed: true, staleTimeoutSeconds: 1800 },
    });
    expect(statusRes.isError).toBeFalsy();
    expect(calls.status).toEqual([
      { runId: "run-001", changed: true, staleTimeoutSeconds: 1800 },
    ]);
    expect(JSON.parse(getTextContent(statusRes as never)).runs).toHaveLength(1);

    const followupRes = await client.callTool({
      name: "farcast_followup",
      arguments: {
        runId: "run-001",
        message: "Please add unit tests",
        agent: "claude",
      },
    });
    expect(followupRes.isError).toBeFalsy();
    expect(calls.followup).toEqual([
      {
        runId: "run-001",
        message: "Please add unit tests",
        agent: "claude",
      },
    ]);
    expect(JSON.parse(getTextContent(followupRes as never)).runId).toBe("run-001");

    const stopRes = await client.callTool({
      name: "farcast_stop",
      arguments: { runId: "run-001", agent: "codex" },
    });
    expect(stopRes.isError).toBeFalsy();
    expect(calls.stop).toEqual([{ runId: "run-001", agent: "codex" }]);

    const pullRes = await client.callTool({
      name: "farcast_pull",
      arguments: { runId: "run-001", agent: "claude", force: true },
    });
    expect(pullRes.isError).toBeFalsy();
    expect(calls.pull).toEqual([{ runId: "run-001", agent: "claude", force: true }]);
    expect(JSON.parse(getTextContent(pullRes as never)).pulled).toHaveLength(1);

    const waitRes = await client.callTool({
      name: "farcast_wait",
      arguments: {
        runId: "run-001",
        timeoutSeconds: 300,
        intervalSeconds: 10,
        agent: "claude",
      },
    });
    expect(waitRes.isError).toBeFalsy();
    expect(calls.wait).toEqual([
      {
        runId: "run-001",
        timeoutSeconds: 300,
        intervalSeconds: 10,
        agent: "claude",
      },
    ]);
  });

  test("farcast_compare, farcast_ship, farcast_clean, farcast_logs, farcast_doctor forward arguments", async () => {
    const compareRes = await client.callTool({
      name: "farcast_compare",
      arguments: { runId: "run-001" },
    });
    expect(compareRes.isError).toBeFalsy();
    expect(calls.compare).toEqual(["run-001"]);
    expect(JSON.parse(getTextContent(compareRes as never)).entries).toHaveLength(1);
    const fileRes = await client.callTool({
      name: "farcast_compare",
      arguments: { runId: "run-001", file: "src/theme.ts" },
    });
    expect(fileRes.isError).toBeFalsy();
    expect(calls.compare).toEqual(["run-001", { runId: "run-001", file: "src/theme.ts" }]);

    const shipRes = await client.callTool({
      name: "farcast_ship",
      arguments: {
        runId: "run-001",
        agent: "claude",
        title: "Add dark mode",
        body: "Implements dark mode toggle.",
        branch: "feat/dark-mode",
        draft: true,
      },
    });
    expect(shipRes.isError).toBeFalsy();
    expect(calls.ship).toEqual([
      {
        runId: "run-001",
        agent: "claude",
        title: "Add dark mode",
        body: "Implements dark mode toggle.",
        branch: "feat/dark-mode",
        draft: true,
      },
    ]);
    expect(JSON.parse(getTextContent(shipRes as never)).prUrl).toBe(
      "https://github.com/acme/webapp/pull/42",
    );

    const cleanRes = await client.callTool({
      name: "farcast_clean",
      arguments: {
        runId: "run-001",
        agent: "agy",
        rotateAgySecret: true,
        dryRun: true,
        force: true,
      },
    });
    expect(cleanRes.isError).toBeFalsy();
    expect(calls.clean).toEqual([
      { runId: "run-001", agent: "agy", rotateAgySecret: true, dryRun: true, force: true },
    ]);

    const logsRes = await client.callTool({
      name: "farcast_logs",
      arguments: { runId: "run-001", agent: "claude", limit: 25 },
    });
    expect(logsRes.isError).toBeFalsy();
    expect(calls.logs).toEqual([
      { runId: "run-001", agent: "claude", limit: 25 },
    ]);

    const doctorRes = await client.callTool({
      name: "farcast_doctor",
      arguments: {},
    });
    expect(doctorRes.isError).toBeFalsy();
    expect(calls.doctor).toBe(1);
    const doctorPayload = JSON.parse(getTextContent(doctorRes as never));
    expect(doctorPayload.ok).toBe(true);
    expect(doctorRes.structuredContent).toEqual(doctorPayload);
  });

  test("FarcastError returns isError=true with code, exitCode, message, and exact cliCommand reproducer", async () => {
    await closeAll();
    await setup({
      async pull() {
        throw new FarcastError("NOT_FOUND", "Run 'run-404' does not exist", {
          details: { runId: "run-404" },
        });
      },
    });

    const res = await client.callTool({
      name: "farcast_pull",
      arguments: { runId: "run-404", agent: "claude" },
    });

    expect(res.isError).toBe(true);
    const parsed = JSON.parse(getTextContent(res as never));
    expect(parsed).toEqual({
      error: {
        code: "NOT_FOUND",
        exitCode: EXIT_CODE.NOT_FOUND,
        message: "Run 'run-404' does not exist",
        cliCommand: "farcast pull run-404 --agent claude",
        details: { runId: "run-404" },
      },
    });
  });

  test("generic unexpected error returns isError=true with INTERNAL_ERROR and exact cliCommand", async () => {
    await closeAll();
    await setup({
      async start() {
        throw new Error("Cloudflare API unreachable");
      },
    });

    const res = await client.callTool({
      name: "farcast_start",
      arguments: {
        agent: "codex",
        repo: "acme/webapp",
        base: "develop",
        task: "Fix auth bug & add tests",
      },
    });

    expect(res.isError).toBe(true);
    const parsed = JSON.parse(getTextContent(res as never));
    expect(parsed).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        exitCode: EXIT_CODE.FAILED,
        message: "Cloudflare API unreachable",
        cliCommand:
          "farcast start --agent codex --repo acme/webapp --base develop --task 'Fix auth bug & add tests'",
      },
    });
  });

  test("readResource() serves farcast://runs and farcast://runs/{id} as JSON", async () => {
    const listRes = await client.listResources();
    const uris = listRes.resources.map((r) => r.uri);
    expect(uris).toContain("farcast://runs");
    expect(uris).toContain("farcast://runs/run-001");

    const templatesRes = await client.listResourceTemplates();
    expect(
      templatesRes.resourceTemplates.map((t) => t.uriTemplate),
    ).toContain("farcast://runs/{id}");

    const allRunsRes = await client.readResource({ uri: "farcast://runs" });
    expect(allRunsRes.contents).toHaveLength(1);
    const allRunsContent = allRunsRes.contents[0] as {
      uri: string;
      mimeType?: string;
      text: string;
    };
    expect(allRunsContent.uri).toBe("farcast://runs");
    expect(allRunsContent.mimeType).toBe("application/json");
    const parsedAllRuns = JSON.parse(allRunsContent.text);
    expect(Array.isArray(parsedAllRuns)).toBe(true);
    expect(parsedAllRuns[0].id).toBe("run-001");

    const oneRunRes = await client.readResource({
      uri: "farcast://runs/run-001",
    });
    expect(oneRunRes.contents).toHaveLength(1);
    const oneRunContent = oneRunRes.contents[0] as {
      uri: string;
      mimeType?: string;
      text: string;
    };
    expect(oneRunContent.uri).toBe("farcast://runs/run-001");
    expect(oneRunContent.mimeType).toBe("application/json");
    const parsedOneRun = JSON.parse(oneRunContent.text);
    expect(parsedOneRun.id).toBe("run-001");
    expect(parsedOneRun.attempts).toHaveLength(1);
    expect(parsedOneRun.events).toHaveLength(1);
    expect(calls.getRunDetails).toEqual(["run-001"]);
  });

  test("buildCliCommandForTool formats all 13 tools cleanly", () => {
    expect(
      buildCliCommandForTool("farcast_start", {
        agent: "claude",
        repo: "acme/app",
        task: "Fix it",
      }),
    ).toBe("farcast start --agent claude --repo acme/app --task 'Fix it'");

    expect(
      buildCliCommandForTool("farcast_attach", {
        runId: "run-1",
        session: "https://claude.ai/code/session_01abc",
        agent: "claude",
      }),
    ).toBe("farcast attach run-1 https://claude.ai/code/session_01abc --agent claude");

    expect(
      buildCliCommandForTool("farcast_start", {
        agent: "all",
        repo: "acme/app",
        base: "main",
        task: "Fix 'quote' issue",
        handoff: "github",
        env: "env-1",
        project: "proj-1",
        agyModel: "gemini-4-neon-low",
      }),
    ).toBe(
      "farcast start --agent all --repo acme/app --base main --task 'Fix '\\''quote'\\'' issue' --handoff github --env env-1 --project proj-1 --agy-model gemini-4-neon-low",
    );

    expect(
      buildCliCommandForTool("farcast_status", {
        runId: "run-1",
        changed: true,
        staleTimeoutSeconds: 600,
      }),
    ).toBe("farcast status run-1 --changed --stale-timeout 600");

    expect(
      buildCliCommandForTool("farcast_followup", {
        runId: "run-1",
        message: "Run tests too",
        agent: "claude",
      }),
    ).toBe("farcast followup run-1 'Run tests too' --agent claude");

    expect(
      buildCliCommandForTool("farcast_ship", {
        runId: "run-1",
        agent: "codex",
        title: "My PR",
        draft: true,
      }),
    ).toBe("farcast ship run-1 --agent codex --title 'My PR' --draft");

    expect(
      buildCliCommandForTool("farcast_ship", {
        runId: "run-1",
        draft: false,
      }),
    ).toBe("farcast ship run-1 --no-draft");

    expect(
      buildCliCommandForTool("farcast_clean", {
        runId: "run-1",
        rotateAgySecret: true,
      }),
    ).toBe("farcast clean run-1 --rotate-agy-secret");

    expect(
      buildCliCommandForTool("farcast_clean", {
        runId: "run-1",
        dryRun: true,
        force: true,
      }),
    ).toBe("farcast clean run-1 --dry-run --force");

    expect(
      buildCliCommandForTool("farcast_pull", { runId: "run-1", force: true }),
    ).toBe("farcast pull run-1 --force");

    expect(buildCliCommandForTool("farcast_doctor", {})).toBe("farcast doctor");
    expect(buildCliCommandForTool("farcast_compare", { runId: "run-1", file: "src/a.ts" })).toBe(
      "farcast compare run-1 --file src/a.ts",
    );
  });

  test("records MCP invocations on tool calls (ok & error) and resource reads with secret redaction", async () => {
    const invocations: RecordInvocationInput[] = [];
    const leakedToken =
      "art_v2_x_deadbeef0123456789abcdef0123456789abcdef?expires=1770000000";

    await closeAll();
    await setup({
      recordInvocation(input) {
        invocations.push(input);
      },
      async stop() {
        throw new FarcastError("ARTIFACTS_ERROR", `Stop failed with ${leakedToken}`);
      },
    });

    const startRes = await client.callTool({
      name: "farcast_start",
      arguments: {
        agent: "claude",
        repo: "acme/webapp",
        task: `Test with ${leakedToken}`,
      },
    });
    expect(startRes.isError).toBeFalsy();

    const stopRes = await client.callTool({
      name: "farcast_stop",
      arguments: { runId: "run-001", agent: "claude" },
    });
    expect(stopRes.isError).toBe(true);

    await client.readResource({ uri: "farcast://runs" });
    await client.readResource({ uri: "farcast://runs/run-001" });

    expect(invocations).toHaveLength(4);

    // 1. farcast_start (ok)
    expect(invocations[0]?.source).toBe("mcp");
    expect(invocations[0]?.action).toBe("farcast_start");
    expect(invocations[0]?.runId).toBe("run-001");
    expect(invocations[0]?.status).toBe("ok");
    expect(invocations[0]?.exitCode).toBe(EXIT_CODE.OK);
    expect(typeof invocations[0]?.durationMs).toBe("number");
    expect(invocations[0]?.argsSummary).not.toContain("deadbeef0123456789");
    expect(invocations[0]?.argsSummary).toContain("[REDACTED_ARTIFACTS_TOKEN]");

    // 2. farcast_stop (error)
    expect(invocations[1]?.source).toBe("mcp");
    expect(invocations[1]?.action).toBe("farcast_stop");
    expect(invocations[1]?.runId).toBe("run-001");
    expect(invocations[1]?.status).toBe("error");
    expect(invocations[1]?.exitCode).toBe(EXIT_CODE.FAILED);
    expect(invocations[1]?.message).not.toContain("deadbeef0123456789");
    expect(invocations[1]?.message).toContain("[REDACTED_ARTIFACTS_TOKEN]");

    // 3. resource:farcast://runs
    expect(invocations[2]?.source).toBe("mcp");
    expect(invocations[2]?.action).toBe("resource:farcast://runs");
    expect(invocations[2]?.runId).toBeNull();
    expect(invocations[2]?.status).toBe("ok");

    // 4. resource:farcast://runs/{id}
    expect(invocations[3]?.source).toBe("mcp");
    expect(invocations[3]?.action).toBe("resource:farcast://runs/{id}");
    expect(invocations[3]?.runId).toBe("run-001");
    expect(invocations[3]?.status).toBe("ok");
  });
});
