import {
  Activity,
  AlertCircle,
  ArrowDownToLine,
  BookMarked,
  ExternalLink,
  Eye,
  GitBranch,
  GitCommitHorizontal,
  Plug,
  Radio,
  Terminal,
  Timer,
} from "lucide-react";
import type * as React from "react";
import { CopyButton } from "@/components/CopyButton";
import { AgentLogo, FarcastMark } from "@/components/AgentIcons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  STATUS_META,
  attemptEndAt,
  formatAge,
  formatElapsed,
  resolveRemoteSessionUrl,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import type { InvocationRecord, MonitorAgentItem } from "@/types";

const WAVE_HEIGHTS = [5, 10, 7, 15, 9, 12, 5];

export interface NetworkStageProps {
  thread: string;
  agents: MonitorAgentItem[];
  invocations: InvocationRecord[];
  nowMs: number;
  updatedAt: number;
  compact: boolean;
  paused: boolean;
  isLive: boolean;
  onSelectAgent: (agent: MonitorAgentItem) => void;
  onSwitchToDemo?: () => void;
}

function buildRoutePath(targetX: number): string {
  const startX = 450;
  if (Math.abs(targetX - startX) < 4) {
    return `M${startX} 0 V78`;
  }
  const dir = targetX > startX ? 1 : -1;
  const r = 20;
  return `M${startX} 0 V18 Q${startX} 38 ${startX + dir * r} 38 H${targetX - dir * r} Q${targetX} 38 ${targetX} 58 V78`;
}

function StatusDot({ className }: { className: string }): React.ReactElement {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-1.5 shrink-0 rounded-full", className)}
    />
  );
}

function AgentProgress({ agent }: { agent: MonitorAgentItem }): React.ReactElement {
  const meta = STATUS_META[agent.status];

  if (agent.awaitingAttach) {
    return (
      <>
        <Terminal className="size-3.5 shrink-0 text-warning-foreground" />
        <span className="truncate text-foreground/85" title={`Run the printed claude --cloud command in a terminal; the result is picked up from the handoff branch. Optional: farcast attach ${agent.runId} <session-url>`}>
          Waiting for the cloud session's result
        </span>
      </>
    );
  }

  if (agent.status === "running") {
    return (
      <>
        <div className="farcast-wave" aria-hidden="true">
          {WAVE_HEIGHTS.map((height, idx) => (
            <i
              key={`${idx}-${height}`}
              style={{
                height: `${height}px`,
                animationDelay: `${-idx * 0.25}s`,
              }}
            />
          ))}
        </div>
        <span className="truncate text-foreground/85">
          {agent.step || "Working in cloud sandbox"}
        </span>
      </>
    );
  }

  if (agent.status === "ready") {
    return (
      <>
        <GitCommitHorizontal className="size-3.5 shrink-0 text-warning-foreground" />
        <span className="truncate text-foreground/85">
          {agent.step || "Ready to pull"}
        </span>
      </>
    );
  }

  if (agent.status === "pulled") {
    return (
      <>
        <ArrowDownToLine className="size-3.5 shrink-0 text-info-foreground" />
        <span className="truncate text-foreground/85">
          {agent.step || "Pulled into worktree"}
        </span>
      </>
    );
  }

  if (agent.status === "failed") {
    return (
      <>
        <AlertCircle className="size-3.5 shrink-0 text-destructive-foreground" />
        <span className="truncate text-destructive-foreground">
          {agent.error || agent.step || "Attempt failed"}
        </span>
      </>
    );
  }

  return (
    <>
      <Activity className={cn("size-3.5 shrink-0", meta.textClass)} />
      <span className="truncate text-muted-foreground">
        {agent.step || meta.label}
      </span>
    </>
  );
}

// Columns follow the stage's own width (container queries): the sidebar takes part of the viewport. Below the
// breakpoint the cards stack as a branch off the hub instead of drawing route lines.
interface StageLayout {
  grid: string;
  routes: string;
  branch: string;
  twig: string;
}

const STAGE_LAYOUTS: Record<number, StageLayout> = {
  1: {
    grid: "w-full grid-cols-1",
    routes: "block",
    branch: "",
    twig: "",
  },
  2: {
    grid: "w-full grid-cols-1 @xl:grid-cols-2",
    routes: "hidden @xl:block",
    branch: "@max-xl:mt-4 @max-xl:ml-3 @max-xl:border-input @max-xl:border-l @max-xl:pl-3.5",
    twig: "@max-xl:before:pointer-events-none @max-xl:before:absolute @max-xl:before:top-6 @max-xl:before:right-full @max-xl:before:h-px @max-xl:before:w-3.5 @max-xl:before:bg-input",
  },
  3: {
    grid: "grid-cols-1 @3xl:grid-cols-3",
    routes: "hidden @3xl:block",
    branch: "@max-3xl:mt-4 @max-3xl:ml-3 @max-3xl:border-input @max-3xl:border-l @max-3xl:pl-3.5",
    twig: "@max-3xl:before:pointer-events-none @max-3xl:before:absolute @max-3xl:before:top-6 @max-3xl:before:right-full @max-3xl:before:h-px @max-3xl:before:w-3.5 @max-3xl:before:bg-input",
  },
  4: {
    grid: "grid-cols-1 @5xl:grid-cols-4",
    routes: "hidden @5xl:block",
    branch: "@max-5xl:mt-4 @max-5xl:ml-3 @max-5xl:border-input @max-5xl:border-l @max-5xl:pl-3.5",
    twig: "@max-5xl:before:pointer-events-none @max-5xl:before:absolute @max-5xl:before:top-6 @max-5xl:before:right-full @max-5xl:before:h-px @max-5xl:before:w-3.5 @max-5xl:before:bg-input",
  },
};

interface AgentCardProps {
  single: boolean;
  agent: MonitorAgentItem;
  nowMs: number;
  elapsed: string;
  onInspect: () => void;
  /** Connector drawn to the branch line when the stage stacks its cards. */
  twig?: string;
}

function AgentStatusBadge({ agent, className }: { agent: MonitorAgentItem; className?: string }): React.ReactElement {
  const meta = STATUS_META[agent.status];
  return (
    <Badge variant={meta.badgeVariant} className={cn("ml-auto", className)}>
      <StatusDot className={meta.dotClass} />
      {meta.label}
    </Badge>
  );
}

function SessionActions({ agent, onInspect }: Pick<AgentCardProps, "agent" | "onInspect">): React.ReactElement {
  const url = resolveRemoteSessionUrl(agent);
  const id = agent.links ? agent.links.sessionId : agent.sessionId;
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
      {url ? (
        <div className="flex min-w-0 items-center gap-1">
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${agent.agent} remote session in a new tab`}
            title={url}
            className="inline-flex min-w-0 items-center gap-1.5 rounded-sm py-1 font-medium text-info-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            Open remote session
            <ExternalLink className="size-3.5 shrink-0" />
          </a>
          <CopyButton value={url} label={`${agent.agent} session link`} />
        </div>
      ) : id ? (
        <div className="flex min-w-0 items-center gap-1">
          <span className="shrink-0 text-muted-foreground">Session ID</span>
          <code className="truncate" title={id}>{id}</code>
          <CopyButton value={id} label={`${agent.agent} session ID`} />
        </div>
      ) : (
        <span className="text-muted-foreground">{agent.awaitingAttach ? "Session not linked" : "No session link"}</span>
      )}
      <Button variant="outline" size="xs" onClick={onInspect} aria-label={`Inspect ${agent.agent} details`}>
        <Eye className="size-3.5" /> Details
      </Button>
    </div>
  );
}

// Shown only for pulled attempts that `farcast exec --run` has checked.
function VerdictBadge({ agent, className }: { agent: MonitorAgentItem; className?: string }): React.ReactElement | null {
  const verdict = agent.execVerdict;
  if (!verdict || !agent.worktreePath) return null;
  const head = verdict.headSha ? ` at ${verdict.headSha.slice(0, 8)}` : "";
  const dirty = verdict.dirty ? " with uncommitted changes" : "";
  const outcome = `farcast exec ${verdict.passed ? "passed" : `failed (exit ${verdict.exitCode})`}${head}${dirty}`;
  // Same rule as the CLI: the verdict covers the checkout HEAD, not a newer result.
  const verdictHead = verdict.headSha?.toLowerCase();
  const result = agent.resultSha?.toLowerCase();
  const stale = Boolean(verdictHead && result && !verdictHead.startsWith(result) && !result.startsWith(verdictHead));
  if (stale) {
    return (
      <Badge
        variant="outline"
        className={cn("font-sans text-muted-foreground", className)}
        title={`${outcome}, an older commit than the current result ${agent.resultSha?.slice(0, 8) ?? ""}; pull and rerun farcast exec --run`}
      >
        Checks stale
      </Badge>
    );
  }
  return (
    <Badge
      variant={verdict.passed ? "success" : "error"}
      className={cn("font-sans", className)}
      title={outcome}
    >
      {verdict.passed ? "Checks pass" : "Checks fail"}
    </Badge>
  );
}

function SyncSummary({ agent, nowMs }: Pick<AgentCardProps, "agent" | "nowMs">) {
  const { sync } = agent;
  if (!sync) return null;
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      {sync.error || sync.consecutiveFailures > 0
        ? <Badge variant="warning" title={sync.error ?? undefined}>Sync failed</Badge>
        : <span className="truncate">{sync.phase.replaceAll("_", " ")}</span>}
      <time className="shrink-0" dateTime={sync.lastCheckedAt} title={new Date(sync.lastCheckedAt).toLocaleString()}>
        Checked {formatAge(sync.lastCheckedAt, nowMs)}
      </time>
    </div>
  );
}

function CompactAgentCard({ agent, elapsed, nowMs, onInspect }: AgentCardProps): React.ReactElement {
  return (
    <Card className="group relative grid w-full grid-cols-1 items-center gap-2.5 rounded-xl px-4 py-3 text-left transition-colors focus-within:ring-2 focus-within:ring-ring hover:border-input @3xl:grid-cols-[210px_minmax(0,1fr)_180px_90px] @3xl:gap-x-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <AgentLogo agent={agent.agent} className="size-5 shrink-0" />
        <span className="truncate font-semibold text-sm">{agent.agent}</span>
        <AgentStatusBadge agent={agent} />
      </div>
      <div className="min-w-0">
        <div className="truncate font-medium text-sm text-foreground">{agent.task}</div>
        <SyncSummary agent={agent} nowMs={nowMs} />
      </div>
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <AgentProgress agent={agent} />
        <VerdictBadge agent={agent} className="ml-auto" />
      </div>
      <div className="flex items-center justify-end gap-2 font-mono text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1 tabular-nums">
          <Timer className="size-3.5 shrink-0 opacity-75" />
          <span>{elapsed}</span>
        </span>
      </div>
      <div className="min-w-0 border-t pt-2 @3xl:col-span-full">
        <SessionActions agent={agent} onInspect={onInspect} />
      </div>
    </Card>
  );
}

function AgentCard({ agent, elapsed, nowMs, onInspect, twig, single }: AgentCardProps): React.ReactElement {
  return (
    <Card
      className={cn(
        "group relative flex w-full min-w-0 flex-col gap-4 rounded-xl bg-background p-4 text-left transition-colors focus-within:ring-2 focus-within:ring-ring hover:border-input",
        single && "@4xl:grid @4xl:grid-cols-2 @4xl:gap-x-8",
        twig,
      )}
    >
      <div className={cn("flex items-center gap-2.5", single && "@4xl:col-span-full")}>
        <AgentLogo agent={agent.agent} className="size-6 shrink-0" />
        <span className="truncate font-semibold text-[15px] tracking-tight">{agent.agent}</span>
        <AgentStatusBadge agent={agent} />
      </div>

      <div className="flex flex-col gap-2">
      <h3 className="line-clamp-2 font-medium text-[15px] leading-snug tracking-tight text-foreground break-words">
        {agent.task}
      </h3>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1">
          <BookMarked className="size-3.5 shrink-0 opacity-75" />
          <span className="truncate max-w-full">{agent.repo}</span>
        </span>
        <span aria-hidden="true" className="opacity-50">
          ·
        </span>
        <span className="inline-flex min-w-0 items-center gap-1">
          <GitBranch className="size-3.5 shrink-0 opacity-75" />
          <span className="truncate max-w-full">{agent.branch}</span>
        </span>
        <Badge variant="secondary" className="ml-auto font-normal text-muted-foreground">
          {agent.handoffMode === "artifacts" ? "Artifacts" : "GitHub"}
        </Badge>
      </div>
      </div>

      <div className={cn("flex min-w-0 flex-col gap-2 border-t pt-3.5 text-xs", single && "@4xl:border-t-0 @4xl:pt-0")}>
        <div className="flex min-h-5 items-center gap-2.5">
          <AgentProgress agent={agent} />
        </div>
        <SyncSummary agent={agent} nowMs={nowMs} />
      </div>

      <div className={cn("mt-auto flex items-center justify-between gap-2 font-mono text-xs text-muted-foreground", single && "@4xl:mt-0 @4xl:border-t @4xl:pt-3")}>
        <span className="truncate">{agent.id}</span>
        <div className="flex shrink-0 items-center gap-2">
          <VerdictBadge agent={agent} />
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Timer className="size-3.5 opacity-75" />
            <span>{elapsed}</span>
          </span>
        </div>
      </div>
      <div className="border-t pt-3">
        <SessionActions agent={agent} onInspect={onInspect} />
      </div>
    </Card>
  );
}

function LatestInvocation({ invocation, icon }: { invocation: InvocationRecord; icon: React.ReactNode }): React.ReactElement {
  return (
    <span
      title={`Latest ${invocation.source.toUpperCase()}: ${invocation.action}`}
      className="inline-flex max-w-[220px] items-center gap-1.5 rounded-sm bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
    >
      {icon}
      <span className="truncate">{invocation.action}</span>
    </span>
  );
}

function OrchestratorHub({
  thread,
  invocations,
  paused,
}: Pick<NetworkStageProps, "thread" | "invocations" | "paused">): React.ReactElement {
  const latestMcp = invocations.find((inv) => inv.source === "mcp");
  const latestCli = invocations.find((inv) => inv.source === "cli");
  return (
    <div className="mx-auto flex w-fit max-w-full flex-col gap-3 rounded-xl bg-background px-4 py-3.5 sm:px-5">
      <div className="flex items-center gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary font-semibold text-base tracking-tight text-primary-foreground">
          <FarcastMark mono className="size-5" />
        </div>
        <div className="min-w-0">
          <div className="font-semibold text-[15px] leading-tight tracking-tight text-foreground">Farcast orchestrator</div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground max-w-[320px] sm:max-w-[420px]">{thread}</div>
        </div>
        {!paused && (
          <span
            title="Orchestrator live"
            className="farcast-pulse-dot ml-2 size-2 shrink-0 rounded-full bg-success"
          />
        )}
      </div>

      {(latestMcp || latestCli) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
          {latestMcp && <LatestInvocation invocation={latestMcp} icon={<Plug className="size-3 shrink-0 text-primary" />} />}
          {latestCli && (
            <LatestInvocation invocation={latestCli} icon={<Terminal className="size-3 shrink-0" />} />
          )}
        </div>
      )}
    </div>
  );
}

function RouteLines({ agents, className }: { agents: MonitorAgentItem[]; className: string }): React.ReactElement {
  const colCount = Math.min(Math.max(agents.length, 1), 4);
  return (
    <div className={className}>
      <svg viewBox="0 0 900 78" preserveAspectRatio="none" aria-hidden="true" className={cn("block w-full overflow-visible", colCount === 1 ? "h-10" : "h-[76px]")}>
        {agents.slice(0, colCount).map((agent, idx) => {
          const targetX = colCount === 1 ? 450 : Math.round(((idx + 0.5) / colCount) * 900);
          const d = buildRoutePath(targetX);
          const animateSignal = agent.status === "running" || agent.status === "ready";
          return (
            <g key={agent.id} className={STATUS_META[agent.status].routeClass}>
              <path d={d} className="farcast-route" />
              {animateSignal && (
                <path
                  d={d}
                  pathLength={100}
                  className={cn("farcast-route farcast-signal", agent.status === "ready" && "farcast-inbound")}
                />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function StageEmpty({
  title,
  children,
  onSwitchToDemo,
  className,
}: {
  title: string;
  children: React.ReactNode;
  onSwitchToDemo?: () => void;
  className?: string;
}): React.ReactElement {
  return (
    <Empty className={className}>
      <EmptyHeader>
        <EmptyMedia variant="icon" className="bg-background">
          <Radio />
        </EmptyMedia>
        <EmptyTitle className="text-base">{title}</EmptyTitle>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
      {onSwitchToDemo && (
        <EmptyContent>
          <Button variant="outline" size="sm" onClick={onSwitchToDemo}>
            Preview demo replay
          </Button>
        </EmptyContent>
      )}
    </Empty>
  );
}

export function NetworkStage({
  thread,
  agents,
  invocations,
  nowMs,
  updatedAt,
  compact,
  paused,
  isLive,
  onSelectAgent,
  onSwitchToDemo,
}: NetworkStageProps): React.ReactElement {
  const switchToDemo = isLive ? onSwitchToDemo : undefined;
  const layout = STAGE_LAYOUTS[Math.min(Math.max(agents.length, 1), 4)] ?? STAGE_LAYOUTS[1];
  const AgentCardView = compact ? CompactAgentCard : AgentCard;
  const cards = agents.map((agent) => (
    <AgentCardView
      nowMs={paused ? updatedAt : nowMs}
      key={agent.id}
      agent={agent}
      elapsed={formatElapsed(agent.startedAt, attemptEndAt(agent, paused, nowMs, updatedAt))}
      onInspect={() => onSelectAgent(agent)}
      single={agents.length === 1}
      twig={layout?.twig}
    />
  ));

  if (compact) {
    return (
      <section className="@container" aria-label="Remote agents compact list">
        {agents.length === 0 ? (
          <div className="rounded-2xl bg-card">
            <StageEmpty title="No remote agents yet" onSwitchToDemo={switchToDemo} className="py-12">
              Dispatch a run with <code className="font-mono text-xs">farcast start</code> or preview simulated traffic.
            </StageEmpty>
          </div>
        ) : (
          <div className="flex flex-col gap-2">{cards}</div>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label="Orchestrator network stage"
      className="farcast-stage @container relative overflow-hidden rounded-2xl p-4 sm:p-6 md:p-7"
    >
      <OrchestratorHub thread={thread} invocations={invocations} paused={paused} />
      {agents.length > 0 ? (
        <>
          <RouteLines agents={agents} className={layout?.routes ?? "block"} />
          <div className={cn("grid gap-3 sm:gap-4", layout?.grid, layout?.branch)}>
            {cards}
          </div>
        </>
      ) : (
        <StageEmpty title="No active remote agents" onSwitchToDemo={switchToDemo} className="py-12 md:py-14">
          Start a parallel cloud run via <code className="font-mono text-xs">farcast start</code> or an MCP tool call
          to watch agents stream in live.
        </StageEmpty>
      )}
    </section>
  );
}
