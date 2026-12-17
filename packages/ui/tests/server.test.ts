import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FarcastError, FarcastService, type StatusOptions } from "@farcast/core";
import { startFarcastUiServer, type FarcastUiServerHandle } from "../src/server.ts";
import type { MonitorSnapshot } from "../src/types.ts";

const tempDirs: string[] = [];
const handles: FarcastUiServerHandle[] = [];
const services: FarcastService[] = [];

function createTestService(): FarcastService {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-ui-test-"));
  tempDirs.push(dir);
  const service = new FarcastService({
    config: {
      farcastHome: dir,
      dbPath: path.join(dir, "farcast.db"),
      worktreesDir: path.join(dir, "worktrees"),
      logsDir: path.join(dir, "logs"),
    },
  });
  services.push(service);
  return service;
}

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.stop();
  }
  for (const service of services.splice(0)) {
    service.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("startFarcastUiServer", () => {
  test("serves built HTML, status snapshots, run details, 404s, and live SSE updates", async () => {
    const service = createTestService();

    // Seed a run, attempt, event, log file, and invocation directly into SQLite
    const nowIso = new Date().toISOString();
    const startedIso = new Date(Date.now() - 45_000).toISOString();

    const run = service.db.createRun({
      id: "run-ui-001",
      task: "Refactor sign-in middleware",
      repo: "acme/relay-api",
      baseBranch: "main",
      handoffMode: "artifacts",
      groupId: "grp-ui-001",
      createdAt: startedIso,
      updatedAt: nowIso,
    });

    const logPath = path.join(service.config.logsDir, "att-ui-1.log");
    fs.writeFileSync(logPath, "Running integration tests...\nAll 14 suites passed.\n");

    const attempt = service.db.createAttempt({
      id: "att-ui-1",
      runId: run.id,
      agent: "claude",
      sessionId: "sess_claude_ui_1",
      link: "https://claude.ai/code/session/sess_claude_ui_1",
      status: "running",
      lastReportedStatus: null,
      artifactsRepo: "farcast-run-ui-001-claude",
      artifactsRemote: null,
      artifactsTokenId: null,
      handoffBranch: "farcast/run-ui-001/claude",
      resultSha: null,
      baseSha: null,
      worktreePath: null,
      prUrl: null,
      tmuxSession: null,
      logPath,
      error: null,
      createdAt: startedIso,
      updatedAt: nowIso,
      startedAt: startedIso,
      finishedAt: null,
    });
    service.db.addEvent(attempt.id, "launched", "Launched Claude remote session");
    service.db.addEvent(attempt.id, "status", "Running integration tests");
    service.db.updateAttempt(attempt.id, {
      execVerdict: { passed: true, exitCode: 0, durationMs: 900, headSha: null, checkedAt: nowIso },
    });

    service.recordInvocation({
      source: "mcp",
      action: "farcast_start",
      runId: run.id,
      argsSummary: '{"agent":"claude","repo":"acme/relay-api"}',
      status: "ok",
      exitCode: 0,
      durationMs: 420,
      message: "Dispatched 1 attempt",
    });

    const handle = startFarcastUiServer({
      service,
      port: 0,
      pollIntervalMs: 120,
    });
    handles.push(handle);
    const headers = { Authorization: `Bearer ${handle.accessToken}` };

    expect(handle.host).toBe("127.0.0.1");
    expect(handle.port).toBeGreaterThan(0);

    // 1. GET / returns HTML containing Farcast
    const htmlRes = await fetch(`${handle.url}/`, { headers });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    const htmlText = await htmlRes.text();
    expect(htmlText).toContain("Farcast");

    // 2. GET /api/status and /status.json return valid MonitorSnapshot
    const statusRes = await fetch(`${handle.url}/api/status`, { headers });
    expect(statusRes.status).toBe(200);
    const snapshot = (await statusRes.json()) as MonitorSnapshot;
    expect(snapshot.activeRunId).toBe("run-ui-001");
    expect(snapshot.thread).toBe("Refactor sign-in middleware");
    expect(snapshot.runs.length).toBe(1);
    expect(snapshot.agents.length).toBe(1);
    expect(snapshot.agents[0]?.agent).toBe("Claude");
    expect(snapshot.agents[0]?.status).toBe("running");
    expect(snapshot.agents[0]?.awaitingAttach).toBe(false);
    expect(snapshot.agents[0]?.execVerdict).toMatchObject({ passed: true, exitCode: 0 });
    expect(snapshot.invocations.length).toBe(1);
    expect(snapshot.invocations[0]?.action).toBe("farcast_start");

    const aliasRes = await fetch(`${handle.url}/status.json`, { headers });
    expect(aliasRes.status).toBe(200);
    const aliasSnapshot = (await aliasRes.json()) as MonitorSnapshot;
    expect(aliasSnapshot.activeRunId).toBe("run-ui-001");

    // 3. GET /api/runs/:id returns details + logs, and 404 for unknown run
    const runRes = await fetch(`${handle.url}/api/runs/${run.id}`, { headers });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as {
      run: { id: string; attempts: Array<{ id: string }> };
      logs: { attempts: Array<{ attemptId: string; lastOutput: string | null }> };
    };
    expect(runBody.run.id).toBe(run.id);
    expect(runBody.run.attempts[0]?.id).toBe(attempt.id);
    expect(runBody.logs.attempts[0]?.lastOutput).toContain("All 14 suites passed.");

    const missingRes = await fetch(`${handle.url}/api/runs/does-not-exist`, { headers });
    expect(missingRes.status).toBe(404);

    // 4. GET /api/stream emits initial SSE snapshot and pushes a new snapshot on invocation
    const controller = new AbortController();
    const sseRes = await fetch(`${handle.url}/api/stream`, {
      headers,
      signal: controller.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const snapshots: MonitorSnapshot[] = [];

    const readNextSnapshot = async (): Promise<MonitorSnapshot> => {
      while (true) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = frame
            .split("\n")
            .find((line) => line.startsWith("data: "));
          if (frame.includes("event: snapshot") && dataLine) {
            const parsed = JSON.parse(dataLine.slice("data: ".length)) as MonitorSnapshot;
            snapshots.push(parsed);
            return parsed;
          }
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("SSE stream closed unexpectedly");
        buffer += decoder.decode(value, { stream: true });
      }
    };

    const first = await readNextSnapshot();
    expect(first.invocations.length).toBe(1);

    // Trigger a new CLI invocation and verify SSE pushes updated snapshot
    service.recordInvocation({
      source: "cli",
      action: "farcast status",
      runId: run.id,
      argsSummary: "--changed",
      status: "ok",
      exitCode: 0,
      durationMs: 55,
      message: "Checked 1 active attempt",
    });

    const second = await readNextSnapshot();
    expect(second.invocations.length).toBe(2);
    expect(second.invocations[0]?.source).toBe("cli");
    expect(second.invocations[0]?.action).toBe("farcast status");

    controller.abort();
    await reader.cancel().catch(() => {});

    // Verify /favicon.ico returns 200 SVG
    const favRes = await fetch(`${handle.url}/favicon.ico`);
    expect(favRes.status).toBe(200);
    expect(favRes.headers.get("content-type")).toContain("image/svg+xml");
  });

  test("marks queued Claude host=cloud attempts without a session as awaiting attach", async () => {
    const service = createTestService();
    const nowIso = new Date().toISOString();
    const run = service.db.createRun({
      id: "run-ui-cloud",
      task: "Cloud task",
      repo: "acme/relay-api",
      baseBranch: "main",
      handoffMode: "artifacts",
      groupId: "grp-ui-cloud",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    service.db.createAttempt({
      id: "att-ui-cloud",
      runId: run.id,
      agent: "claude",
      sessionId: null,
      link: null,
      status: "queued",
      lastReportedStatus: null,
      artifactsRepo: null,
      artifactsRemote: null,
      artifactsTokenId: null,
      handoffBranch: "result",
      resultSha: null,
      baseSha: null,
      worktreePath: null,
      prUrl: null,
      tmuxSession: null,
      logPath: null,
      error: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      startedAt: null,
      finishedAt: null,
    });

    const handle = startFarcastUiServer({ service, port: 0, pollIntervalMs: 120 });
    handles.push(handle);
    const res = await fetch(`${handle.url}/api/status`, {
      headers: { Authorization: `Bearer ${handle.accessToken}` },
    });
    const snapshot = (await res.json()) as MonitorSnapshot;
    expect(snapshot.agents[0]?.awaitingAttach).toBe(true);
    expect(snapshot.agents[0]?.status).toBe("queued");
  });

  test("resolveRemoteSessionUrl resolves original session URLs and safe vendor fallbacks", async () => {
    const { resolveRemoteSessionUrl } = await import("../src/lib/format.ts");

    expect(
      resolveRemoteSessionUrl({
        link: "https://claude.ai/code/session_abc123",
        sessionId: "session_abc123",
        agentKey: "claude",
      }),
    ).toBe("https://claude.ai/code/session_abc123");

    expect(
      resolveRemoteSessionUrl({
        link: null,
        sessionId: "session_xyz",
        agentKey: "claude",
      }),
    ).toBe("https://claude.ai/code/session_xyz");


    expect(
      resolveRemoteSessionUrl({
        link: null,
        sessionId: "task_codex_1",
        agentKey: "codex",
      }),
    ).toBe("https://chatgpt.com/local/task_codex_1");

    expect(
      resolveRemoteSessionUrl({
        link: null,
        sessionId: "conv-agy-1",
        agentKey: "agy",
      }),
    ).toBeNull();

    // Rejects unsafe non-http(s) schemes
    expect(
      resolveRemoteSessionUrl({
        link: "javascript:alert(1)",
        sessionId: "session_safe",
        agentKey: "claude",
      }),
    ).toBe("https://claude.ai/code/session_safe");

    // Ignores links on hosts other than the agent's vendor
    expect(
      resolveRemoteSessionUrl({
        link: "https://antigravity.google.evil.example/session",
        sessionId: "conv-agy-2",
        agentKey: "agy",
      }),
    ).toBeNull();
    expect(
      resolveRemoteSessionUrl({
        link: "https://app.antigravity.google/conv/1",
        sessionId: "conv-agy-3",
        agentKey: "agy",
      }),
    ).toBe("https://app.antigravity.google/conv/1");
  });
});

describe("access token", () => {
  test("requires the per-session token and swaps the URL token for a cookie", async () => {
    const service = createTestService();
    const handle = startFarcastUiServer({ service, port: 0, html: "<html>ok</html>" });
    handles.push(handle);
    expect(handle.accessToken).toBeTruthy();
    expect(handle.openUrl).toBe(`${handle.url}/?token=${handle.accessToken}`);

    for (const pathname of ["/", "/api/status", "/status.json", "/api/stream", "/api/runs/x"]) {
      expect((await fetch(`${handle.url}${pathname}`)).status).toBe(401);
    }
    expect((await fetch(`${handle.url}/api/status?token=wrong`)).status).toBe(401);
    expect((await fetch(`${handle.url}/api/health`)).status).toBe(200);
    expect((await fetch(`${handle.url}/favicon.ico`)).status).toBe(200);

    const redirect = await fetch(handle.openUrl, { redirect: "manual" });
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get("location")).toBe("/");
    const setCookie = redirect.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");

    const cookie = setCookie.split(";")[0]!;
    const page = await fetch(`${handle.url}/`, { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    const status = await fetch(`${handle.url}/api/status`, { headers: { Cookie: cookie } });
    expect(status.status).toBe(200);

    // Data endpoints accept the query token directly (no redirect), even next to a stale cookie
    const json = await fetch(`${handle.url}/status.json?token=${handle.accessToken}`, { redirect: "manual" });
    expect(json.status).toBe(200);
    const stale = await fetch(`${handle.url}/api/status?token=${handle.accessToken}`, {
      headers: { Cookie: `farcast_ui_${handle.port}=old-token` },
    });
    expect(stale.status).toBe(200);
  });
});

describe("POST /api/refresh", () => {
  function seedRun(service: FarcastService, id: string): void {
    const nowIso = new Date().toISOString();
    service.db.createRun({
      id,
      task: "t",
      repo: "acme/demo",
      baseBranch: "main",
      handoffMode: "github",
      groupId: `grp-${id}`,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  test("is token-protected, POST-only, checks one run with resultOnly, and is rate limited per run", async () => {
    const service = createTestService();
    seedRun(service, "r1");
    seedRun(service, "r2");
    const calls: StatusOptions[] = [];
    const fake = Object.create(service) as FarcastService;
    fake.status = async (options: StatusOptions = {}) => {
      calls.push(options);
      return { runs: [] };
    };
    const handle = startFarcastUiServer({ service: fake, port: 0, html: "<html>ok</html>" });
    handles.push(handle);
    const auth = { Authorization: `Bearer ${handle.accessToken}` };

    expect((await fetch(`${handle.url}/api/refresh?run=r1`, { method: "POST" })).status).toBe(401);
    expect(
      (await fetch(`${handle.url}/api/refresh?run=r1`, { method: "POST", headers: { Authorization: "Bearer wrong" } })).status
    ).toBe(401);
    // A URL token does not authorize a state-changing request.
    expect((await fetch(`${handle.url}/api/refresh?run=r1&token=${handle.accessToken}`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${handle.url}/api/refresh?run=r1`, { headers: auth })).status).toBe(405);
    expect((await fetch(`${handle.url}/api/status`, { method: "POST", headers: auth })).status).toBe(405);
    expect(
      (await fetch(`${handle.url}/api/refresh?run=r1`, { method: "POST", headers: { ...auth, Origin: "http://evil.example" } })).status
    ).toBe(403);
    expect((await fetch(`${handle.url}/api/refresh`, { method: "POST", headers: auth })).status).toBe(400);
    expect(calls).toEqual([]);

    const ok = await fetch(`${handle.url}/api/refresh?run=r1`, { method: "POST", headers: auth });
    expect(ok.status).toBe(200);
    expect(calls).toEqual([{ runId: "r1", resultOnly: true }]);

    const limited = await fetch(`${handle.url}/api/refresh?run=r1`, { method: "POST", headers: auth });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);

    // Unknown and ambiguous IDs are 404 without reaching status.
    expect((await fetch(`${handle.url}/api/refresh?run=missing`, { method: "POST", headers: auth })).status).toBe(404);
    expect((await fetch(`${handle.url}/api/refresh?run=r`, { method: "POST", headers: auth })).status).toBe(404);
    expect(calls).toHaveLength(1);

    // Other runs have their own limit.
    expect((await fetch(`${handle.url}/api/refresh?run=r2`, { method: "POST", headers: auth })).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test("keys the rate limit on the canonical run ID, prunes old entries, and accepts the session cookie", async () => {
    const service = createTestService();
    seedRun(service, "abc123def");
    const calls: StatusOptions[] = [];
    const fake = Object.create(service) as FarcastService;
    fake.status = async (options: StatusOptions = {}) => {
      calls.push(options);
      return { runs: [] };
    };
    const handle = startFarcastUiServer({ service: fake, port: 0, html: "<html>ok</html>", refreshMinIntervalMs: 200 });
    handles.push(handle);
    const redirect = await fetch(handle.openUrl, { redirect: "manual" });
    const cookie = (redirect.headers.get("set-cookie") ?? "").split(";")[0]!;
    const headers = { Cookie: cookie };

    expect((await fetch(`${handle.url}/api/refresh?run=abc`, { method: "POST", headers })).status).toBe(200);
    expect(calls).toEqual([{ runId: "abc123def", resultOnly: true }]);
    for (const alias of ["abc1", "abc123", "abc123def"]) {
      expect((await fetch(`${handle.url}/api/refresh?run=${alias}`, { method: "POST", headers })).status).toBe(429);
    }
    expect(calls).toHaveLength(1);

    await Bun.sleep(250);
    expect((await fetch(`${handle.url}/api/refresh?run=abc12`, { method: "POST", headers })).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test("is refused when the monitor runs without an access token", async () => {
    const service = createTestService();
    const handle = startFarcastUiServer({ service, port: 0, html: "<html>ok</html>", accessToken: null });
    handles.push(handle);
    expect((await fetch(`${handle.url}/api/refresh?run=r1`, { method: "POST" })).status).toBe(403);
  });
});

describe("host header allowlist", () => {
  test("isAllowedHostHeader accepts loopback/IP literals and the bound host only", async () => {
    const { isAllowedHostHeader } = await import("../src/server.ts");
    for (const ok of ["127.0.0.1:4319", "localhost:4319", "LOCALHOST", "[::1]:4319", "192.168.1.5:4319"]) {
      expect(isAllowedHostHeader(ok, "127.0.0.1")).toBe(true);
    }
    expect(isAllowedHostHeader("farcast.box:4319", "farcast.box")).toBe(true);
    for (const bad of [null, "", "evil.example", "evil.example:4319", "127.0.0.1.evil.example", "localhost.evil.example", "a b"]) {
      expect(isAllowedHostHeader(bad, "127.0.0.1")).toBe(false);
    }
  });

  test("rejects requests with a foreign Host header and never caches API responses", async () => {
    const service = createTestService();
    const handle = startFarcastUiServer({ service, port: 0, html: "<html>ok</html>", accessToken: null });
    handles.push(handle);

    for (const pathname of ["/", "/api/status", "/api/stream"]) {
      const res = await fetch(`${handle.url}${pathname}`, {
        headers: { Host: "attacker.example", "X-Forwarded-Host": "attacker.example" },
      });
      expect(res.status).toBe(421);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toContain("attacker.example");
    }

    const ok = await fetch(`${handle.url}/`, { headers: { "X-Forwarded-Host": "attacker.example" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.text()).not.toContain("attacker.example");
  });
});
