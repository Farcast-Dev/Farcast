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
import { AgentLogo } from "@/components/AgentIcons";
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
          {agent.step || "Waiting for T3 to pull"}
        </span>
      </>
    );
  }

  if (agent.status === "pulled") {
    return (
      <>
        <ArrowDownToLine className="size-3.5 shrink-0 text-info-foreground" />
        <span className="truncate text-foreground/85">
          {agent.step || "Pulled by T3"}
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

const GRID_COLS: Record<number, string> = {
  1: "grid-cols-1 max-w-md mx-auto w-full",
  2: "grid-cols-1 md:grid-cols-2 max-w-3xl mx-auto w-full",
  3: "grid-cols-1 md:grid-cols-3",
};

interface AgentCardProps {
  agent: MonitorAgentItem;
  elapsed: string;
  onInspect: () => void;
}

function AgentStatusBadge({ agent, className }: { agent: MonitorAgentItem; className?: string }): React.ReactElement {
  const meta = STATUS_META[agent.status];
  return (
    <Badge variant={meta.badgeVariant} size="sm" className={cn("ml-auto rounded-full px-2", className)}>
      <StatusDot className={meta.dotClass} />
      {meta.label}
    </Badge>
  );
}

// The agent's name links to its remote session; the link's ::after covers the whole card so the card is the target.
function SessionLink({ agent, className, iconClassName }: { agent: MonitorAgentItem; className: string; iconClassName: string }): React.ReactElement {
  const remoteUrl = resolveRemoteSessionUrl(agent);
  if (!remoteUrl) {
    return (
      <span className={cn("inline-flex min-w-0 items-center font-semibold tracking-tight text-foreground", className)}>
        <span className="truncate">{agent.agent}</span>
      </span>
    );
  }
  return (
    <a
      href={remoteUrl}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open ${agent.agent} remote session (${remoteUrl})`}
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 font-semibold tracking-tight text-foreground outline-none after:absolute after:inset-0 after:rounded-xl after:content-['']",
        className,
      )}
    >
      <span className="truncate">{agent.agent}</span>
      <ExternalLink className={cn("shrink-0 text-muted-foreground transition-opacity group-hover:opacity-100", iconClassName)} />
    </a>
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
        size="sm"
        className={cn("rounded-md px-1.5 font-sans text-muted-foreground", className)}
        title={`${outcome}, an older commit than the current result ${agent.resultSha?.slice(0, 8) ?? ""}; pull and rerun farcast exec --run`}
      >
        Checks stale
      </Badge>
    );
  }
  return (
    <Badge
      variant={verdict.passed ? "success" : "error"}
      size="sm"
      className={cn("rounded-md px-1.5 font-sans", className)}
      title={outcome}
    >
      {verdict.passed ? "Checks pass" : "Checks fail"}
    </Badge>
  );
}

function InspectButton({ agent, onInspect }: { agent: MonitorAgentItem; onInspect: () => void }): React.ReactElement {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className="relative z-10 text-muted-foreground hover:text-foreground"
      aria-label={`Inspect ${agent.agent} details`}
      title="Inspect local logs & metadata"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onInspect();
      }}
    >
      <Eye className="size-3.5" />
    </Button>
  );
}

function CompactAgentCard({ agent, elapsed, onInspect }: AgentCardProps): React.ReactElement {
  return (
    <Card className="group relative grid w-full grid-cols-1 items-center gap-2.5 rounded-xl px-4 py-3 text-left transition-colors hover:border-brand-border focus-within:ring-2 focus-within:ring-ring md:grid-cols-[230px_minmax(0,1fr)_220px_116px] md:gap-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <AgentLogo agent={agent.agent} className="size-5 shrink-0" />
        <SessionLink agent={agent} className="text-sm" iconClassName="size-3 opacity-55" />
        <AgentStatusBadge agent={agent} />
      </div>
      <div className="min-w-0 truncate font-medium text-sm text-foreground">{agent.task}</div>
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <AgentProgress agent={agent} />
        <VerdictBadge agent={agent} className="ml-auto" />
      </div>
      <div className="flex items-center justify-end gap-2 font-mono text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <Timer className="size-3.5 shrink-0 opacity-75" />
          <span>{elapsed}</span>
        </span>
        <InspectButton agent={agent} onInspect={onInspect} />
      </div>
    </Card>
  );
}

function AgentCard({ agent, elapsed, onInspect }: AgentCardProps): React.ReactElement {
  return (
    <Card
      className={cn(
        "group relative flex w-full min-w-0 flex-col rounded-xl p-4.5 text-left transition-colors hover:border-brand-border focus-within:ring-2 focus-within:ring-ring",
        "max-md:before:pointer-events-none max-md:before:absolute max-md:before:top-6 max-md:before:right-full max-md:before:h-px max-md:before:w-3.5 max-md:before:bg-brand-border",
      )}
    >
      <div className="flex items-center gap-2.5">
        <AgentLogo agent={agent.agent} className="size-6 shrink-0" />
        <SessionLink agent={agent} className="text-[15px]" iconClassName="size-3.5 opacity-50" />
        <AgentStatusBadge agent={agent} className="py-0.5 text-[11px]" />
      </div>

      <h3 className="mt-4 mb-2 line-clamp-2 font-medium text-[15px] leading-snug tracking-tight text-foreground break-words">
        {agent.task}
      </h3>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1">
          <BookMarked className="size-3.5 shrink-0 opacity-75" />
          <span className="truncate max-w-[130px]">{agent.repo}</span>
        </span>
        <span aria-hidden="true" className="opacity-50">
          ·
        </span>
        <span className="inline-flex min-w-0 items-center gap-1">
          <GitBranch className="size-3.5 shrink-0 opacity-75" />
          <span className="truncate max-w-[96px]">{agent.branch}</span>
        </span>
        <Badge
          variant="secondary"
          size="sm"
          className="ml-auto rounded-md px-1.5 font-normal text-[10px] capitalize text-muted-foreground"
        >
          {agent.handoffMode === "artifacts" ? "Artifacts" : "GitHub"}
        </Badge>
      </div>

      <div className="mt-4 flex items-center gap-2.5 border-t border-border/75 pt-3.5 pb-3 text-xs">
        <AgentProgress agent={agent} />
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 font-mono text-xs text-muted-foreground">
        <span className="truncate">{agent.id}</span>
        <div className="flex shrink-0 items-center gap-2">
          <VerdictBadge agent={agent} />
          <span className="inline-flex items-center gap-1">
            <Timer className="size-3.5 opacity-75" />
            <span>{elapsed}</span>
          </span>
          <InspectButton agent={agent} onInspect={onInspect} />
        </div>
      </div>
    </Card>
  );
}

function LatestInvocation({ invocation, icon }: { invocation: InvocationRecord; icon: React.ReactNode }): React.ReactElement {
  return (
    <span
      title={`Latest ${invocation.source.toUpperCase()}: ${invocation.action}`}
      className="inline-flex max-w-[220px] items-center gap-1.5 rounded-md bg-secondary/80 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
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
    <div className="farcast-hub mx-auto flex w-fit max-w-full flex-col gap-2.5 rounded-xl border px-4 py-3.5 sm:px-5">
      <div className="flex items-center gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-brand font-bold text-lg tracking-tighter text-white shadow-xs">
          T3
        </div>
        <div className="min-w-0">
          <div className="font-semibold text-[15px] leading-tight tracking-tight text-foreground">T3 orchestrator</div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground max-w-[320px] sm:max-w-[420px]">{thread}</div>
        </div>
        {!paused && (
          <span
            title="Orchestrator live"
            className="farcast-pulse-dot ml-2 size-2 shrink-0 rounded-full bg-success shadow-[0_0_10px_var(--success)]"
          />
        )}
      </div>

      {(latestMcp || latestCli) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
          {latestMcp && <LatestInvocation invocation={latestMcp} icon={<Plug className="size-3 shrink-0 text-brand" />} />}
          {latestCli && (
            <LatestInvocation invocation={latestCli} icon={<Terminal className="size-3 shrink-0 text-info-foreground" />} />
          )}
        </div>
      )}
    </div>
  );
}

function RouteLines({ agents }: { agents: MonitorAgentItem[] }): React.ReactElement {
  const colCount = Math.min(Math.max(agents.length, 1), 4);
  return (
    <div className="hidden md:block">
      <svg viewBox="0 0 900 78" preserveAspectRatio="none" aria-hidden="true" className="block h-[76px] w-full overflow-visible">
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
        <EmptyMedia variant="icon">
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
  const AgentCardView = compact ? CompactAgentCard : AgentCard;
  const cards = agents.map((agent) => (
    <AgentCardView
      key={agent.id}
      agent={agent}
      elapsed={formatElapsed(agent.startedAt, attemptEndAt(agent, paused, nowMs, updatedAt))}
      onInspect={() => onSelectAgent(agent)}
    />
  ));

  if (compact) {
    return (
      <section aria-label="Remote agents compact list" className="my-5">
        {agents.length === 0 ? (
          <div className="rounded-2xl border bg-card">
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
      className="farcast-stage relative my-5 overflow-hidden rounded-2xl border p-4 sm:p-6 md:p-7"
    >
      <OrchestratorHub thread={thread} invocations={invocations} paused={paused} />
      {agents.length > 0 ? (
        <>
          <RouteLines agents={agents} />
          <div
            className={cn(
              "grid gap-3.5 sm:gap-4.5 max-md:mt-4 max-md:ml-3 max-md:border-l max-md:border-brand-border max-md:pl-3.5",
              GRID_COLS[agents.length] ?? "grid-cols-1 md:grid-cols-2 lg:grid-cols-4",
            )}
          >
            {cards}
          </div>
        </>
      ) : (
        <StageEmpty title="No active remote agents" onSwitchToDemo={switchToDemo} className="py-12 md:py-14">
          Start a parallel cloud run via <code className="font-mono text-xs">farcast start</code> or an MCP tool call
          from T3 Code to watch agents stream in live.
        </StageEmpty>
      )}
    </section>
  );
}
