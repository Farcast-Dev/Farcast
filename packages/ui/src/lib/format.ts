import type { BadgeProps } from "@/components/ui/badge";
import type { MonitorAgentStatus } from "@/types";

export interface StatusStyleMeta {
  label: string;
  badgeVariant: NonNullable<BadgeProps["variant"]>;
  dotClass: string;
  routeClass: string;
  textClass: string;
}

export const STATUS_ORDER: readonly MonitorAgentStatus[] = [
  "running",
  "ready",
  "pulled",
  "failed",
  "queued",
  "stale",
  "stopped",
];

export const STATUS_META: Record<MonitorAgentStatus, StatusStyleMeta> = {
  running: {
    label: "Running",
    badgeVariant: "success",
    dotClass: "bg-emerald-500 dark:bg-emerald-400",
    routeClass: "text-emerald-500 dark:text-emerald-400",
    textClass: "text-success-foreground",
  },
  ready: {
    label: "Ready",
    badgeVariant: "warning",
    dotClass: "bg-amber-500 dark:bg-amber-400",
    routeClass: "text-amber-500 dark:text-amber-400",
    textClass: "text-warning-foreground",
  },
  pulled: {
    label: "Pulled",
    badgeVariant: "info",
    dotClass: "bg-blue-500 dark:bg-blue-400",
    routeClass: "text-blue-500 dark:text-blue-400",
    textClass: "text-info-foreground",
  },
  failed: {
    label: "Failed",
    badgeVariant: "error",
    dotClass: "bg-red-500 dark:bg-red-400",
    routeClass: "text-red-500 dark:text-red-400",
    textClass: "text-destructive-foreground",
  },
  queued: {
    label: "Queued",
    badgeVariant: "secondary",
    dotClass: "bg-muted-foreground/70",
    routeClass: "text-muted-foreground",
    textClass: "text-muted-foreground",
  },
  stale: {
    label: "Stale",
    badgeVariant: "warning",
    dotClass: "bg-amber-500/80 dark:bg-amber-400/80",
    routeClass: "text-amber-500/70 dark:text-amber-400/70",
    textClass: "text-warning-foreground",
  },
  stopped: {
    label: "Stopped",
    badgeVariant: "secondary",
    dotClass: "bg-muted-foreground/60",
    routeClass: "text-muted-foreground/70",
    textClass: "text-muted-foreground",
  },
};

export function formatClock(msOrIso: number | string): string {
  const date = typeof msOrIso === "number" ? new Date(msOrIso) : new Date(msOrIso);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toLocaleTimeString("en-GB", { hour12: false });
}

export function formatElapsed(startedAt: number, endAt: number): string {
  const seconds = Math.max(0, Math.floor((endAt - startedAt) / 1000));
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, "0")}m`;
  }
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function formatAge(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "—";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
    return "—";
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 2 : 1)}s`;
}

export function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const VENDOR_HOSTS: Record<"claude" | "codex" | "agy", readonly string[]> = {
  claude: ["claude.ai"],
  codex: ["chatgpt.com"],
  agy: ["antigravity.google", "antigravity.google.com"],
};

// Stored links can come from agent-influenced output, so only open them on the agent's own vendor host.
function isVendorHost(raw: string, agentKey: "claude" | "codex" | "agy"): boolean {
  const { hostname, protocol } = new URL(raw);
  if (protocol !== "https:") return false;
  const host = hostname.toLowerCase();
  return VENDOR_HOSTS[agentKey].some((vendor) => host === vendor || host.endsWith(`.${vendor}`));
}

/**
 * Resolves the original cloud session URL for an agent attempt so clicking an
 * agent card opens its remote session directly on the vendor's website.
 */
export function resolveRemoteSessionUrl(agent: {
  link: string | null;
  sessionId: string | null;
  agentKey: "claude" | "codex" | "agy";
}): string | null {
  if (isSafeHttpUrl(agent.link) && isVendorHost(agent.link, agent.agentKey)) {
    // ChatGPT moved Codex task pages from /codex/tasks/<id> to /local/<id>; the old
    // path now redirects to the home page, so rewrite links stored by older runs.
    return agent.link.replace(/^https:\/\/chatgpt\.com\/codex\/tasks\//, "https://chatgpt.com/local/");
  }
  const sid = agent.sessionId?.trim();
  if (agent.agentKey === "claude") {
    return sid
      ? `https://claude.ai/code/${encodeURIComponent(sid)}`
      : "https://claude.ai/code";
  }
  if (agent.agentKey === "codex") {
    return sid
      ? `https://chatgpt.com/local/${encodeURIComponent(sid)}`
      : "https://chatgpt.com/codex";
  }
  // Antigravity remote conversations have no per-conversation page to open.
  return null;
}

// When an attempt's timer stops: now while it runs (frozen at the last snapshot when the feed is paused), else when it finished.
export function attemptEndAt(
  agent: { status: MonitorAgentStatus; finishedAt?: number },
  paused: boolean,
  nowMs: number,
  updatedAt: number,
): number {
  if (agent.status === "running") return paused ? updatedAt : nowMs;
  return agent.finishedAt ?? updatedAt;
}
