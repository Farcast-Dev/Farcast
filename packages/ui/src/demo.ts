import type {
  CampaignTask,
  CampaignSummary,
  InvocationRecord,
  MonitorAgentItem,
  MonitorAgentStatus,
  MonitorEventItem,
  MonitorRunSummary,
  MonitorSnapshot,
} from "@/types";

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

/**
 * 90-second interactive demo replay matching the Farcast Monitor reference
 * plus realistic simulated `farcast-mcp` and `farcast` CLI observability.
 */
export function buildDemoSnapshot(originMs: number, nowMs: number = Date.now()): MonitorSnapshot {
  const sec = Math.floor(Math.max(0, nowMs - originMs) / 1000) % 90;
  const base = nowMs - sec * 1000;
  const runId = "run-sign-in-01";

  const claudeStatus: MonitorAgentStatus =
    sec < 48 ? "running" : sec < 68 ? "ready" : "pulled";
  const agyStatus: MonitorAgentStatus = sec < 20 ? "ready" : "pulled";

  const agents: MonitorAgentItem[] = [
    {
      id: "FC-248",
      runId,
      agent: "Claude",
      agentKey: "claude",
      task: "Refactor authentication middleware",
      repo: "relay-api",
      branch: "main",
      handoffMode: "artifacts",
      status: claudeStatus,
      rawStatus: claudeStatus === "running" ? "running" : "done",
      awaitingAttach: false,
      step:
        sec < 24
          ? "Running integration tests"
          : sec < 48
            ? "Checking token expiry cases"
            : sec < 68
              ? "Ready to pull"
              : "Pulled into worktree",
      startedAt: base - 502_000,
      finishedAt: claudeStatus === "running" ? undefined : base + 48_000,
      sessionId: "sess_claude_9b30ad27",
      link: "https://claude.ai/code/sess_claude_9b30ad27",
      artifactsRepo: "farcast-run-sign-in-01-claude",
      resultSha: sec >= 48 ? "b30ad27c4e18f2b1" : null,
      worktreePath: sec >= 68 ? "~/.farcast/worktrees/run-sign-in-01/claude" : null,
      prUrl: null,
      error: null,
    },
    {
      id: "FC-247",
      runId,
      agent: "Codex",
      agentKey: "codex",
      task: "Add session recovery to dashboard",
      repo: "orbit-web",
      branch: "main",
      handoffMode: "artifacts",
      status: "running",
      rawStatus: "running",
      awaitingAttach: false,
      step:
        sec < 30
          ? "Updating session provider"
          : sec < 65
            ? "Writing recovery tests"
            : "Running browser tests",
      startedAt: base - 314_000,
      finishedAt: undefined,
      sessionId: "task_codex_4f81e20a",
      link: "https://chatgpt.com/local/task_codex_4f81e20a",
      artifactsRepo: "farcast-run-sign-in-01-codex",
      resultSha: null,
      worktreePath: null,
      prUrl: null,
      error: null,
    },
    {
      id: "FC-246",
      runId,
      agent: "Antigravity",
      agentKey: "agy",
      task: "Fix mobile sign-in redirect",
      repo: "orbit-web",
      branch: "main",
      handoffMode: "artifacts",
      status: agyStatus,
      rawStatus: "done",
      awaitingAttach: false,
      step: agyStatus === "ready" ? "Ready to pull" : "Pulled into worktree",
      startedAt: base - 417_000,
      finishedAt: base - 18_000,
      sessionId: "agy_remote_8c79f24",
      link: null,
      artifactsRepo: "farcast-run-sign-in-01-agy",
      resultSha: "8c79f24a119d0e42",
      worktreePath: sec >= 20 ? "~/.farcast/worktrees/run-sign-in-01/agy" : null,
      prUrl: null,
      error: null,
      execVerdict:
        sec >= 40
          ? {
              passed: true,
              exitCode: 0,
              durationMs: 48_200,
              headSha: "8c79f24a119d0e42",
              checkedAt: new Date(base - 6_000).toISOString(),
            }
          : null,
    },
    {
      id: "FC-245",
      runId,
      agent: "Kiro",
      agentKey: "kiro",
      task: "Harden sign-in rate limiting",
      repo: "orbit-web",
      branch: "main",
      handoffMode: "artifacts",
      status: "running",
      rawStatus: "running",
      awaitingAttach: false,
      step: sec < 45 ? "Writing the spec for rate limits" : "Adding limiter middleware",
      startedAt: base - 280_000,
      finishedAt: undefined,
      sessionId: "00000000-0000-4000-8000-0000051d7c3e",
      link: null,
      artifactsRepo: "farcast-run-sign-in-01-kiro",
      resultSha: null,
      worktreePath: null,
      prUrl: null,
      error: null,
    },
  ];

  const counts = emptyCounts();
  for (const agent of agents) {
    counts[agent.status] += 1;
    const checked = agent.finishedAt ?? base - 5_000;
    const failed = agent.agentKey === "kiro";
    agent.sync = {
      phase: failed ? "sync_error" : agent.status,
      lastCheckedAt: new Date(checked).toISOString(),
      lastProgressAt: new Date(agent.finishedAt ?? agent.startedAt).toISOString(),
      nextCheckAt: agent.finishedAt ? null : new Date(checked + 120_000).toISOString(),
      consecutiveFailures: failed ? 1 : 0,
      error: failed ? "Provider status request timed out." : null,
      providerState: agent.finishedAt ? "done" : "running",
      lastProviderCheckAt: new Date(checked).toISOString(),
    };
    agent.links = {
      session: agent.link,
      sessionId: agent.sessionId,
      branch: null,
      commit: null,
      pr: agent.prUrl,
      worktree: agent.worktreePath,
      instructions: agent.link ? null : `Open ${agent.agent} and select session ${agent.sessionId}.`,
    };
  }

  const runs: MonitorRunSummary[] = [
    {
      id: runId,
      task: "Improve sign-in reliability",
      repo: "orbit-web",
      baseBranch: "main",
      handoffMode: "artifacts",
      createdAt: new Date(base - 502_000).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      counts,
      agentCount: agents.length,
    },
  ];

  interface RawDemoEvent {
    t: number;
    id: string;
    source: MonitorEventItem["source"];
    actor: string;
    kind: string;
    text: string;
    status?: MonitorEventItem["status"];
    durationMs?: number;
  }

  const rawEvents: RawDemoEvent[] = [
    {
      t: 72,
      id: "cli-compare-1",
      source: "cli",
      actor: "farcast CLI",
      kind: "cli",
      text: "farcast compare run-sign-in-01 — 2 pulled worktrees ready for diff",
      status: "ok",
      durationMs: 142,
    },
    {
      t: 68,
      id: "FC-248",
      source: "t3",
      actor: "Claude",
      kind: "pulled",
      text: "Farcast pulled the middleware changes into a review worktree",
    },
    {
      t: 67,
      id: "mcp-pull-2",
      source: "mcp",
      actor: "farcast-mcp",
      kind: "mcp",
      text: "farcast_pull(runId=run-sign-in-01, agent=claude) → worktree checked out",
      status: "ok",
      durationMs: 840,
    },
    {
      t: 52,
      id: "cli-status-2",
      source: "cli",
      actor: "farcast CLI",
      kind: "cli",
      text: "farcast status --changed — Claude transitioned running → done",
      status: "ok",
      durationMs: 218,
    },
    {
      t: 48,
      id: "FC-248",
      source: "agent",
      actor: "Claude",
      kind: "status",
      text: "Pushed result · b30ad27",
    },
    {
      t: 36,
      id: "mcp-status-2",
      source: "mcp",
      actor: "farcast-mcp",
      kind: "mcp",
      text: "farcast_status(changed=true) — polling active remote attempts",
      status: "ok",
      durationMs: 194,
    },
    {
      t: 30,
      id: "FC-247",
      source: "agent",
      actor: "Codex",
      kind: "status",
      text: "Started testing session recovery",
    },
    {
      t: 20,
      id: "FC-246",
      source: "t3",
      actor: "Antigravity",
      kind: "pulled",
      text: "Farcast pulled the redirect fix into a review worktree",
    },
    {
      t: 19,
      id: "mcp-pull-1",
      source: "mcp",
      actor: "farcast-mcp",
      kind: "mcp",
      text: "farcast_pull(runId=run-sign-in-01, agent=agy) → worktree checked out",
      status: "ok",
      durationMs: 790,
    },
    {
      t: 8,
      id: "mcp-res-1",
      source: "mcp",
      actor: "farcast-mcp",
      kind: "mcp",
      text: "resource:farcast://runs — streamed active run snapshot to Farcast",
      status: "ok",
      durationMs: 14,
    },
    {
      t: -5,
      id: "FC-245",
      source: "agent",
      actor: "Kiro",
      kind: "sync",
      text: "Provider status request timed out. Last known state: running.",
    },
    {
      t: -18,
      id: "FC-246",
      source: "agent",
      actor: "Antigravity",
      kind: "status",
      text: "Pushed result · 8c79f24",
    },
    {
      t: -42,
      id: "FC-248",
      source: "agent",
      actor: "Claude",
      kind: "status",
      text: "Started integration tests",
    },
    {
      t: -77,
      id: "FC-247",
      source: "agent",
      actor: "Codex",
      kind: "status",
      text: "Updated the session provider",
    },
    {
      t: -280,
      id: "FC-245",
      source: "t3",
      actor: "Kiro",
      kind: "launched",
      text: "Farcast dispatched rate limit hardening",
    },
    {
      t: -314,
      id: "FC-247",
      source: "t3",
      actor: "Codex",
      kind: "launched",
      text: "Farcast dispatched session recovery",
    },
    {
      t: -417,
      id: "FC-246",
      source: "t3",
      actor: "Antigravity",
      kind: "launched",
      text: "Farcast dispatched the redirect fix",
    },
    {
      t: -500,
      id: "mcp-start-1",
      source: "mcp",
      actor: "farcast-mcp",
      kind: "mcp",
      text: "farcast_start(agent=[claude,codex,agy,kiro], repo=orbit-web, handoff=artifacts)",
      status: "ok",
      durationMs: 1280,
    },
    {
      t: -502,
      id: "FC-248",
      source: "t3",
      actor: "Claude",
      kind: "launched",
      text: "Farcast dispatched the middleware refactor",
    },
  ];

  const events: MonitorEventItem[] = rawEvents
    .filter((item) => sec >= item.t)
    .map((item) => ({
      id: item.id,
      runId,
      at: base + item.t * 1000,
      source: item.source,
      actor: item.actor,
      kind: item.kind,
      text: item.text,
      status: item.status,
      durationMs: item.durationMs ?? null,
    }));

  const rawInvocations: Array<{
    t: number;
    id: number;
    source: InvocationRecord["source"];
    action: string;
    argsSummary: string;
    status: InvocationRecord["status"];
    exitCode: number | null;
    durationMs: number | null;
    message: string | null;
  }> = [
    {
      t: 72,
      id: 108,
      source: "cli",
      action: "farcast compare",
      argsSummary: "run-sign-in-01 --json",
      status: "ok",
      exitCode: 0,
      durationMs: 142,
      message: "Compared 2 pulled worktrees",
    },
    {
      t: 67,
      id: 107,
      source: "mcp",
      action: "farcast_pull",
      argsSummary: '{"runId":"run-sign-in-01","agent":"claude"}',
      status: "ok",
      exitCode: 0,
      durationMs: 840,
      message: "Checked out b30ad27 into review worktree",
    },
    {
      t: 52,
      id: 106,
      source: "cli",
      action: "farcast status",
      argsSummary: "--changed --run run-sign-in-01",
      status: "ok",
      exitCode: 0,
      durationMs: 218,
      message: "1 status transition detected",
    },
    {
      t: 36,
      id: 105,
      source: "mcp",
      action: "farcast_status",
      argsSummary: '{"runId":"run-sign-in-01","changed":true}',
      status: "ok",
      exitCode: 0,
      durationMs: 194,
      message: "3 running, 1 pulled",
    },
    {
      t: 19,
      id: 104,
      source: "mcp",
      action: "farcast_pull",
      argsSummary: '{"runId":"run-sign-in-01","agent":"agy"}',
      status: "ok",
      exitCode: 0,
      durationMs: 790,
      message: "Checked out 8c79f24 into review worktree",
    },
    {
      t: 8,
      id: 103,
      source: "mcp",
      action: "resource:farcast://runs",
      argsSummary: "farcast://runs",
      status: "ok",
      exitCode: 0,
      durationMs: 14,
      message: "Returned 1 active run",
    },
    {
      t: -60,
      id: 102,
      source: "cli",
      action: "farcast ui",
      argsSummary: "--port 4319",
      status: "ok",
      exitCode: 0,
      durationMs: 38,
      message: "Monitor server listening on 127.0.0.1:4319",
    },
    {
      t: -500,
      id: 101,
      source: "mcp",
      action: "farcast_start",
      argsSummary: '{"agent":["claude","codex","agy","kiro"],"repo":"orbit-web","handoff":"artifacts"}',
      status: "ok",
      exitCode: 0,
      durationMs: 1280,
      message: "Dispatched Claude, Codex, Antigravity, and Kiro",
    },
  ];

  const invocations: InvocationRecord[] = rawInvocations
    .filter((item) => sec >= item.t)
    .map((item) => ({
      id: item.id,
      time: new Date(base + item.t * 1000).toISOString(),
      source: item.source,
      action: item.action,
      runId,
      argsSummary: item.argsSummary,
      status: item.status,
      exitCode: item.exitCode,
      durationMs: item.durationMs,
      message: item.message,
    }));

  return {
    thread: "Improve sign-in reliability",
    campaigns: [demoCampaign],
    activeRunId: runId,
    runs,
    agents,
    events,
    invocations,
    updatedAt: nowMs,
    dbPath: "~/.farcast/farcast.db (demo)",
  };
}

const demoCampaign: CampaignSummary = {
  id: "demo", objective: "Reduce sign-in latency", repo: "orbit/relay-api", base: "main",
  baseSha: "10a411b", paused: false, sealed: true, maxActive: 2, maxTasks: 5,
  total: 3, active: 1, blocked: 1, queued: 0, done: 1, updatedAt: "2026-01-01T00:00:00Z",
};

export const demoTasks: CampaignTask[] = [
  {
    key: "sessions", task: "Reduce duplicate session reads", agent: "codex", runId: null,
    status: "done", headSha: "704f783", error: null,
    evidence: { status: "passed", eligible: true, headSha: "704f783", profile: "default",
      steps: [{ exitCode: 0, durationMs: 312 }, { exitCode: 0, durationMs: 840 }],
      benchmark: { before: [150, 159, 157], after: [104, 109, 102], direction: "faster" } },
    reviews: [{
      reviewer: "Claude", headSha: "704f783", baseSha: demoCampaign.baseSha, win: "high", risk: "low",
      recommendation: "ship", complete: true, findings: "One fewer lookup per sign-in. Expired sessions still require authentication.",
    }],
    decision: "ship", overlaps: [],
  },
  {
    key: "redirects", task: "Remove redundant redirect checks", agent: "claude", runId: null,
    status: "failed", headSha: null, error: "The cloud session ended without a result. Inspect the handoff before retrying.",
    evidence: null, reviews: [], decision: "hold", overlaps: [],
  },
  {
    key: "middleware", task: "Refactor authentication middleware", agent: "claude", runId: null,
    status: "running", headSha: null, error: null, evidence: null, reviews: [], decision: "pending", overlaps: [],
  },
];
