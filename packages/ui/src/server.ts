import crypto from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import {
  FarcastError,
  redactSecrets,
  type AgentName,
  type ArtifactsBrowseAccess,
  type AttemptRecord,
  type FarcastServiceApi,
} from "@farcast/core";
import { ARTIFACTS_BASE_PATH, createArtifactsProxy, type ArtifactsProxy } from "./artifacts-proxy.ts";
import builtHtml from "../dist/index.html" with { type: "text" };
import type {
  MonitorAgentItem,
  MonitorAgentStatus,
  MonitorEventItem,
  MonitorRunSummary,
  MonitorSnapshot,
} from "./types.ts";

export * from "./types.ts";

export interface StartFarcastUiServerOptions {
  service: FarcastServiceApi;
  port?: number;
  host?: string;
  html?: string;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  /** Per-session secret required on every data request. Defaults to a random token; `null` disables it. */
  accessToken?: string | null;
  /** Minimum time between `POST /api/refresh` calls for one run. Defaults to 10s. */
  refreshMinIntervalMs?: number;
  /** Read-only `/api/artifacts` proxy access. Defaults to `service.getArtifactsBrowseAccess()`; `null` turns it off. */
  artifacts?: ArtifactsBrowseAccess | null;
  /** Fetch for the proxy's Artifacts `/content` reads. Defaults to the global `fetch`. */
  artifactsFetch?: typeof fetch;
}

type ArtifactsProxyState = ArtifactsProxy | { namespace: null; reason: string };

async function resolveArtifactsProxy(
  service: FarcastServiceApi,
  options: StartFarcastUiServerOptions,
): Promise<ArtifactsProxyState> {
  if (options.artifacts === null) return { namespace: null, reason: "Artifacts browsing is turned off" };
  const access = options.artifacts ?? (await service.getArtifactsBrowseAccess?.());
  if (!access) {
    return {
      namespace: null,
      reason:
        "Browsing Artifacts repos needs Cloudflare Artifacts access: CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, or `cf auth login`",
    };
  }
  return createArtifactsProxy(access, options.artifactsFetch);
}

export interface FarcastUiServerHandle {
  url: string;
  /** URL to open in a browser: carries the access token, which the server swaps for a cookie. */
  openUrl: string;
  accessToken: string | null;
  port: number;
  host: string;
  server: ReturnType<typeof Bun.serve>;
  stop: () => Promise<void>;
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
} as const;

function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

// Rejects DNS-rebinding and Host-header cache-poisoning requests: a browser only
// sends a foreign domain name in Host, never an IP literal or localhost.
export function isAllowedHostHeader(hostHeader: string | null, boundHost: string): boolean {
  if (!hostHeader) return false;
  let hostname: string;
  try {
    hostname = normalizeHostname(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
  if (!hostname) return false;
  if (hostname === "localhost" || isIP(hostname) !== 0) return true;
  return hostname === normalizeHostname(boundHost);
}

function tokensEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function errorMessage(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

const FALLBACK_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="utf-8" />
    <title>Farcast · Remote agents</title>
  </head>
  <body style="font-family:system-ui,sans-serif;background:#0e0f13;color:#efeff4;padding:32px">
    <h1>Farcast Monitor</h1>
    <p>UI bundle has not been built yet. Run <code>bun run build:ui</code> and reload.</p>
  </body>
</html>`;

function resolveHtml(explicitHtml?: string): string {
  if (typeof explicitHtml === "string" && explicitHtml.length > 0) {
    return explicitHtml;
  }
  const bundled: unknown = builtHtml;
  if (typeof bundled === "string" && bundled.trim().length > 0) {
    return bundled;
  }
  try {
    const diskPath = path.resolve(import.meta.dir, "../dist/index.html");
    if (fs.existsSync(diskPath)) {
      return fs.readFileSync(diskPath, "utf8");
    }
  } catch {
    // Ignore disk fallback error (e.g. inside compiled single binary).
  }
  return FALLBACK_HTML;
}

function toDisplayAgent(agent: AgentName): MonitorAgentItem["agent"] {
  if (agent === "claude") return "Claude";
  if (agent === "codex") return "Codex";
  if (agent === "kiro") return "Kiro";
  return "Antigravity";
}

function toMonitorStatus(attempt: AttemptRecord): MonitorAgentStatus {
  if (attempt.status === "done") {
    return attempt.worktreePath ? "pulled" : "ready";
  }
  return attempt.status;
}

function emptyCounts(): Record<MonitorAgentStatus, number> {
  return {
    running: 0,
    ready: 0,
    pulled: 0,
    failed: 0,
    queued: 0,
    stale: 0,
    stopped: 0,
  };
}

function parseMs(iso: string | null | undefined, fallback: number): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function loadSnapshot(
  service: FarcastServiceApi,
  runId?: string,
): Promise<MonitorSnapshot> {
  if (typeof service.getMonitorSnapshot === "function") {
    return await service.getMonitorSnapshot(runId);
  }

  // Fallback for custom FarcastServiceApi mocks that do not implement getMonitorSnapshot
  const nowMs = Date.now();
  const listed = await service.list({ limit: 50 });
  const activeRun =
    (runId ? listed.find((r) => r.id === runId) : undefined) ?? listed[0] ?? null;

  const runs: MonitorRunSummary[] = listed.map((run) => {
    const counts = emptyCounts();
    for (const attempt of run.attempts) {
      counts[toMonitorStatus(attempt)] += 1;
    }
    return {
      id: run.id,
      task: run.task,
      repo: run.repo,
      baseBranch: run.baseBranch,
      handoffMode: run.handoffMode,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      counts,
      agentCount: run.attempts.length,
    };
  });

  const agents: MonitorAgentItem[] = [];
  const events: MonitorEventItem[] = [];

  if (activeRun) {
    const details = await service.getRunDetails(activeRun.id);
    const attemptMap = new Map(details.attempts.map((a) => [a.id, a]));

    for (const attempt of details.attempts) {
      const status = toMonitorStatus(attempt);
      const attemptEvents = details.events.filter((e) => e.attemptId === attempt.id);
      const lastEvent = attemptEvents[attemptEvents.length - 1];
      agents.push({
        sync: attempt.sync,
        links: attempt.links,
        id: attempt.id,
        runId: details.id,
        agent: toDisplayAgent(attempt.agent),
        agentKey: attempt.agent,
        task: details.task,
        repo: details.repo,
        branch: attempt.handoffBranch,
        handoffMode: details.handoffMode,
        status,
        rawStatus: attempt.status,
        awaitingAttach:
          attempt.agent === "claude" &&
          attempt.status === "queued" &&
          !attempt.sessionId,
        step: lastEvent?.message ?? status,
        startedAt: parseMs(attempt.startedAt ?? attempt.createdAt, nowMs),
        ...(attempt.finishedAt
          ? { finishedAt: parseMs(attempt.finishedAt, nowMs) }
          : {}),
        sessionId: attempt.sessionId,
        link: attempt.link,
        artifactsRepo: attempt.artifactsRepo,
        resultSha: attempt.resultSha,
        worktreePath: attempt.worktreePath,
        prUrl: attempt.prUrl,
        error: attempt.error,
        execVerdict: attempt.execVerdict ?? null,
      });
    }

    for (const ev of details.events) {
      const attempt = attemptMap.get(ev.attemptId);
      events.push({
        id: ev.attemptId,
        runId: details.id,
        at: parseMs(ev.time, nowMs),
        source: "agent",
        actor: attempt ? toDisplayAgent(attempt.agent) : "Farcast",
        kind: ev.kind,
        text: ev.message,
      });
    }
    events.sort((a, b) => b.at - a.at);
  }

  return {
    thread: activeRun ? activeRun.task : "No active runs",
    activeRunId: activeRun ? activeRun.id : null,
    runs,
    agents,
    events,
    invocations: [],
    updatedAt: nowMs,
    dbPath: "",
  };
}

function snapshotFingerprint(snapshot: MonitorSnapshot): string {
  return JSON.stringify({
    campaigns: snapshot.campaigns,
    thread: snapshot.thread,
    activeRunId: snapshot.activeRunId,
    runs: snapshot.runs,
    agents: snapshot.agents,
    events: snapshot.events,
    invocations: snapshot.invocations,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function startFarcastUiServer(
  options: StartFarcastUiServerOptions,
): FarcastUiServerHandle {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4319;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
  const refreshMinIntervalMs = options.refreshMinIntervalMs ?? 10_000;
  const lastRefreshAt = new Map<string, number>();
  const html = resolveHtml(options.html);
  const service = options.service;
  const accessToken =
    options.accessToken === undefined ? crypto.randomBytes(24).toString("base64url") : options.accessToken;
  // Cookies are shared across ports, so key the cookie by port to keep concurrent monitors apart.
  let cookieName = "farcast_ui";

  let artifactsProxy: Promise<ArtifactsProxyState> | null = null;
  const getArtifactsProxy = () => {
    artifactsProxy ??= resolveArtifactsProxy(service, options).catch((err: unknown) => {
      artifactsProxy = null;
      return { namespace: null, reason: errorMessage(err) };
    });
    return artifactsProxy;
  };

  const activeClosers = new Set<() => void>();
  const encoder = new TextEncoder();

  const server = Bun.serve({
    hostname: host,
    port: requestedPort,
    idleTimeout: 0,
    async fetch(req) {
      if (!isAllowedHostHeader(req.headers.get("host"), host)) {
        return jsonResponse({ error: "Host not allowed" }, 421);
      }

      const url = new URL(req.url);
      const pathname = url.pathname;

      const deleting = pathname === "/api/history";
      const isRefresh = pathname === "/api/refresh";
      if (deleting ? req.method !== "DELETE" : isRefresh ? req.method !== "POST" : req.method !== "GET" && req.method !== "HEAD") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      if (isRefresh || deleting) {
        if (accessToken === null) {
          return jsonResponse({ error: "This action requires the monitor's access token" }, 403);
        }
        const origin = req.headers.get("origin");
        if (origin !== null && origin !== `http://${req.headers.get("host")}`) {
          return jsonResponse({ error: "Cross-origin request rejected" }, 403);
        }
      }

      // Loopback is reachable by every local user, so data requires the per-session token.
      if (accessToken !== null && pathname !== "/favicon.ico" && pathname !== "/api/health") {
        // A state-changing request must not authenticate with a URL token.
        const queryToken = isRefresh || deleting ? null : url.searchParams.get("token");
        const isPage = pathname === "/" || pathname === "/index.html";
        if (isPage && queryToken !== null && (tokensEqual(queryToken, accessToken) ||
          (req.method === "GET" && host === "127.0.0.1" && service.consumeDashboardTicket?.(queryToken)))) {
          url.searchParams.delete("token");
          return new Response(null, {
            status: 303,
            headers: {
              ...SECURITY_HEADERS,
              Location: `${url.pathname}${url.search}`,
              "Set-Cookie": `${cookieName}=${accessToken}; Path=/; HttpOnly; SameSite=Strict`,
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
            },
          });
        }
        const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
        const presented = [bearer, queryToken, readCookie(req.headers.get("cookie"), cookieName)];
        if (!presented.some((token) => token && tokensEqual(token, accessToken))) {
          return jsonResponse(
            { error: "Unauthorized: open the URL printed by `farcast ui` (it carries the access token)" },
            401
          );
        }
      }

      if (pathname === "/" || pathname === "/index.html") {
        return new Response(req.method === "HEAD" ? null : html, {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      if (pathname === "/favicon.ico") {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M6 12H15.5L29.5 32L15.5 52H6L20 32Z" fill="#687E9C"/><path d="M23 12H58L52.4 20H28.6ZM34.2 28H54.6L49 36H34.2L37 32ZM28.6 44H49.6L44 52H23Z" fill="#3572F6"/></svg>`;
        return new Response(req.method === "HEAD" ? null : svg, {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": "image/svg+xml",
            "Cache-Control": "public, max-age=86400",
          },
        });
      }

      if (pathname === "/api/health") {
        return jsonResponse({ ok: true, updatedAt: Date.now() });
      }

      if (pathname === "/api/status" || pathname === "/status.json") {
        const runId = url.searchParams.get("runId") ?? undefined;
        try {
          const snapshot = await loadSnapshot(service, runId);
          return jsonResponse(snapshot);
        } catch (err) {
          return jsonResponse({ error: errorMessage(err) }, 500);
        }
      }

      if (pathname === "/api/campaign") {
        const campaignId = url.searchParams.get("id")?.trim();
        if (!campaignId) return jsonResponse({ error: "Missing campaign ID" }, 400);
        if (!service.campaign) return jsonResponse({ error: "Campaigns unavailable" }, 501);
        try {
          const { tasks } = await service.campaign({ action: "status", campaignId });
          return jsonResponse({
            tasks: tasks?.map(({ evidence, ...task }) => ({
              ...task,
              evidence: evidence && {
                status: evidence.status,
                eligible: evidence.eligible,
                headSha: evidence.headSha,
                profile: evidence.profile,
                baseSha: evidence.baseSha,
                steps: evidence.steps,
                benchmark: evidence.benchmark,
              },
            })),
          });
        } catch (err) {
          return jsonResponse({ error: errorMessage(err) }, err instanceof FarcastError && err.code === "NOT_FOUND" ? 404 : 500);
        }
      }

      if (deleting) {
        const id = url.searchParams.get("run");
        if (!id || req.headers.get("x-farcast-delete") !== id) return jsonResponse({ error: "Confirm the exact run ID" }, 400);
        if (!service.deleteRunHistory) return jsonResponse({ error: "History deletion unavailable" }, 501);
        try {
          await service.deleteRunHistory(id, { clean: url.searchParams.get("clean") === "1" });
          return jsonResponse({ deleted: id });
        } catch (err) {
          const status = err instanceof FarcastError ? (err.code === "NOT_FOUND" ? 404 : 409) : 500;
          return jsonResponse({ error: errorMessage(err) }, status);
        }
      }

      if (isRefresh) {
        const requestedRunId = url.searchParams.get("run")?.trim();
        if (!requestedRunId) {
          return jsonResponse({ error: "Missing run" }, 400);
        }
        // Key the limiter on the canonical run ID so prefixes cannot bypass it, and never store unknown IDs.
        let runId: string;
        try {
          runId = (await service.getRunDetails(requestedRunId)).id;
        } catch (err) {
          if (err instanceof FarcastError && (err.code === "NOT_FOUND" || err.code === "USAGE_ERROR")) {
            return jsonResponse({ error: redactSecrets(err.message) }, 404);
          }
          return jsonResponse({ error: errorMessage(err) }, 500);
        }
        const nowMs = Date.now();
        for (const [id, at] of lastRefreshAt) {
          if (nowMs - at >= refreshMinIntervalMs) lastRefreshAt.delete(id);
        }
        const last = lastRefreshAt.get(runId);
        if (last !== undefined && nowMs - last < refreshMinIntervalMs) {
          const retryAfterSeconds = Math.ceil((refreshMinIntervalMs - (nowMs - last)) / 1000);
          return new Response(JSON.stringify({ error: "Refresh rate limited", retryAfterSeconds }), {
            status: 429,
            headers: {
              ...SECURITY_HEADERS,
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "Retry-After": String(retryAfterSeconds),
            },
          });
        }
        lastRefreshAt.set(runId, nowMs);
        try {
          const result = service.sync
            ? await service.sync(runId)
            : await service.status({ runId, resultOnly: true });
          const run = result.runs[0];
          return jsonResponse({
            runId: run?.run.id ?? runId,
            attempts: (run?.attempts ?? []).map((a) => ({
              attemptId: a.attempt.id,
              agent: a.attempt.agent,
              status: a.attempt.status,
              changed: a.changed,
            })),
          });
        } catch (err) {
          if (err instanceof FarcastError && err.code === "NOT_FOUND") {
            return jsonResponse({ error: redactSecrets(err.message) }, 404);
          }
          return jsonResponse({ error: errorMessage(err) }, 500);
        }
      }

      if (pathname.startsWith("/api/runs/")) {
        const rawId = pathname.slice("/api/runs/".length);
        let runId: string;
        try {
          runId = decodeURIComponent(rawId);
        } catch {
          return jsonResponse({ error: "Invalid run ID" }, 400);
        }
        if (!runId || runId.includes("/")) {
          return jsonResponse({ error: "Run not found" }, 404);
        }
        try {
          const [run, logs] = await Promise.all([
            service.getRunDetails(runId),
            service.logs({ runId }),
          ]);
          return jsonResponse({ run, logs });
        } catch (err) {
          if (err instanceof FarcastError && err.code === "NOT_FOUND") {
            return jsonResponse({ error: redactSecrets(err.message) }, 404);
          }
          const message = errorMessage(err);
          if (message.toLowerCase().includes("not found")) {
            return jsonResponse({ error: message }, 404);
          }
          return jsonResponse({ error: message }, 500);
        }
      }

      if (pathname === "/api/artifacts-config") {
        const proxy = await getArtifactsProxy();
        return jsonResponse(
          proxy.namespace === null
            ? { available: false, reason: proxy.reason }
            : { available: true, namespace: proxy.namespace, basePath: ARTIFACTS_BASE_PATH },
        );
      }

      if (pathname === ARTIFACTS_BASE_PATH || pathname.startsWith(`${ARTIFACTS_BASE_PATH}/`)) {
        const proxy = await getArtifactsProxy();
        if (proxy.namespace === null) {
          return jsonResponse({ error: proxy.reason }, 503);
        }
        return proxy.handle(req);
      }

      if (pathname === "/api/stream") {
        const runId = url.searchParams.get("runId") ?? undefined;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
        let closed = false;
        let lastFingerprint = "";
        let cleanup = () => {};

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const safeEnqueue = (chunk: string) => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                cleanup();
              }
            };

            const pushIfChanged = async (force: boolean) => {
              if (closed) return;
              try {
                // The stream can close while the snapshot loads; this guard checks that, so it must follow the await.
                // react-doctor-disable-next-line react-doctor/async-defer-await
                const snapshot = await loadSnapshot(service, runId);
                if (closed) return;
                const fp = snapshotFingerprint(snapshot);
                if (force || fp !== lastFingerprint) {
                  lastFingerprint = fp;
                  safeEnqueue(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
                }
              } catch {
                // Keep SSE stream open across transient read errors.
              }
            };

            cleanup = () => {
              if (closed) return;
              closed = true;
              if (pollTimer) clearInterval(pollTimer);
              if (heartbeatTimer) clearInterval(heartbeatTimer);
              pollTimer = null;
              heartbeatTimer = null;
              activeClosers.delete(cleanup);
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            };

            activeClosers.add(cleanup);
            req.signal.addEventListener("abort", cleanup, { once: true });

            void pushIfChanged(true);
            pollTimer = setInterval(() => {
              void pushIfChanged(false);
            }, pollIntervalMs);
            heartbeatTimer = setInterval(() => {
              safeEnqueue(": ping\n\n");
            }, heartbeatIntervalMs);
          },
          cancel() {
            cleanup();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store, no-transform",
            Connection: "keep-alive",
          },
        });
      }

      return jsonResponse({ error: "Not found" }, 404);
    },
  });

  const actualPort = server.port ?? requestedPort;
  cookieName = `farcast_ui_${actualPort}`;
  const displayHost = host.includes(":") ? `[${host}]` : host;
  const url = `http://${displayHost}:${actualPort}`;

  return {
    url,
    openUrl: accessToken === null ? url : `${url}/?token=${accessToken}`,
    accessToken,
    port: actualPort,
    host,
    server,
    async stop() {
      for (const closeStream of Array.from(activeClosers)) {
        closeStream();
      }
      server.stop(true);
      const proxy = await artifactsProxy;
      if (proxy && proxy.namespace !== null) await proxy.close();
    },
  };
}
