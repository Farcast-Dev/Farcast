import { AlertTriangle, Eye, Layers, Plug, RefreshCw, Terminal } from "lucide-react";
import * as React from "react";
import { ActivityFeed } from "@/components/ActivityFeed";
import { AgentInspectorDialog } from "@/components/AgentInspectorDialog";
import { InvocationsTable } from "@/components/InvocationsTable";
import { type FeedMode, MonitorHeader } from "@/components/MonitorHeader";
import { NetworkStage } from "@/components/NetworkStage";
import { RunsTable } from "@/components/RunsTable";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { buildDemoSnapshot } from "@/demo";
import { useLiveFeed } from "@/hooks/use-live-feed";
import { useNow } from "@/hooks/use-now";
import type { SseState } from "@/lib/live-feed";
import { STATUS_META, STATUS_ORDER, formatClock } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MonitorSnapshot } from "@/types";

const STALE_AFTER_MS = 60_000;

function detectInitialMode(): FeedMode {
  if (typeof window === "undefined") return "demo";
  const params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1" || params.get("mode") === "demo") return "demo";
  return window.location.protocol === "file:" ? "demo" : "live";
}

function StatusSummary({ snapshot }: { snapshot: MonitorSnapshot }): React.ReactElement {
  const mcpCount = snapshot.invocations.filter((i) => i.source === "mcp").length;
  const cliCount = snapshot.invocations.length - mcpCount;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
      {STATUS_ORDER.map((status) => {
        const count = snapshot.agents.filter((a) => a.status === status).length;
        if (count === 0) return null;
        const meta = STATUS_META[status];
        return (
          <span key={status} className="inline-flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", meta.dotClass)} />
            <span className="font-medium text-foreground">{count}</span>
            <span>{meta.label.toLowerCase()}</span>
          </span>
        );
      })}
      {snapshot.invocations.length > 0 && (
        <span className="inline-flex items-center gap-2.5 border-l border-border pl-3.5 font-mono text-[11px]">
          <span className="inline-flex items-center gap-1">
            <Plug className="size-3 text-brand" />
            {mcpCount} MCP
          </span>
          <span className="inline-flex items-center gap-1">
            <Terminal className="size-3 text-info-foreground" />
            {cliCount} CLI
          </span>
        </span>
      )}
    </div>
  );
}

// Asks the server for one handoff-branch check of the run; the SSE feed shows any change.
function RefreshRunButton({ runId }: { runId: string }): React.ReactElement {
  const [pending, setPending] = React.useState(false);
  const [note, setNote] = React.useState<string | null>(null);
  const refresh = async () => {
    setPending(true);
    setNote(null);
    try {
      const res = await fetch(`/api/refresh?run=${encodeURIComponent(runId)}`, {
        method: "POST",
        cache: "no-store",
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; retryAfterSeconds?: number };
      if (res.status === 429) setNote(`Try again in ${body.retryAfterSeconds ?? 10}s`);
      else if (!res.ok) setNote(body.error ?? `Refresh failed (${res.status})`);
    } catch {
      setNote("Refresh failed");
    } finally {
      setPending(false);
    }
  };
  return (
    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
      {note && <span>{note}</span>}
      <Button
        variant="outline"
        size="xs"
        disabled={pending}
        onClick={() => void refresh()}
        title="Check this run's handoff branches for pushed results"
      >
        <RefreshCw className="size-3" />
        Refresh
      </Button>
    </span>
  );
}

function CountBadge({ count }: { count: number }): React.ReactElement {
  return (
    <Badge variant="secondary" size="sm" className="ml-1 rounded-sm px-1.5 font-mono text-[10px]">
      {count}
    </Badge>
  );
}

function ObservabilityTabs({
  snapshot,
  nowMs,
  onSelectRun,
}: {
  snapshot: MonitorSnapshot;
  nowMs: number;
  onSelectRun: (runId: string) => void;
}): React.ReactElement {
  return (
    <Tabs defaultValue="activity" className="mt-7">
      <div className="border-b border-border/80">
        <TabsList variant="underline" className="gap-1">
          <TabsTab value="activity">
            Orchestrator activity
            <CountBadge count={snapshot.events.length} />
          </TabsTab>
          <TabsTab value="invocations">
            <Plug className="size-3.5" />
            MCP &amp; CLI
            <CountBadge count={snapshot.invocations.length} />
          </TabsTab>
          <TabsTab value="runs">
            <Layers className="size-3.5" />
            Runs
            <CountBadge count={snapshot.runs.length} />
          </TabsTab>
        </TabsList>
      </div>
      <TabsPanel value="activity" className="pt-4">
        <ActivityFeed events={snapshot.events} />
      </TabsPanel>
      <TabsPanel value="invocations" className="pt-4">
        <InvocationsTable invocations={snapshot.invocations} />
      </TabsPanel>
      <TabsPanel value="runs" className="pt-4">
        <RunsTable runs={snapshot.runs} activeRunId={snapshot.activeRunId} nowMs={nowMs} onSelectRun={onSelectRun} />
      </TabsPanel>
    </Tabs>
  );
}

function MonitorFooter({
  isLive,
  sseState,
  snapshot,
}: {
  isLive: boolean;
  sseState: SseState;
  snapshot: MonitorSnapshot;
}): React.ReactElement {
  const lastUpdate = snapshot.updatedAt > 0 ? `Last update ${formatClock(snapshot.updatedAt)}` : "Waiting for snapshot";
  return (
    <footer className="mt-7 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Eye className="size-3.5 shrink-0 opacity-75" />
      {isLive ? (
        <span>
          Read only · {sseState === "connected" ? "Live SSE connected" : "Polling fallback"} · {lastUpdate}
          {snapshot.dbPath ? ` · ${snapshot.dbPath}` : ""}
        </span>
      ) : (
        <span>
          Read only · Simulated activity repeats every 90 seconds. T3 dispatches tasks via MCP/CLI and pulls results.
        </span>
      )}
    </footer>
  );
}

export function App(): React.ReactElement {
  const [mode, setMode] = React.useState<FeedMode>(detectInitialMode);
  const [demoOrigin, setDemoOrigin] = React.useState(() => Date.now());
  const [compact, setCompact] = React.useState(false);
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = React.useState<string | null>(null);
  const nowMs = useNow();
  const live = useLiveFeed(mode === "live", selectedRunId);

  const isLive = mode === "live";
  const snapshot = isLive ? live.snapshot : buildDemoSnapshot(demoOrigin, nowMs);
  const isStale = isLive && snapshot.updatedAt > 0 && nowMs - snapshot.updatedAt > STALE_AFTER_MS;
  const warningMessage = !isLive
    ? null
    : (live.error ?? (isStale ? "Snapshot is over a minute old. Status may have changed." : null));
  const paused = warningMessage !== null;
  const selectedAgent = snapshot.agents.find((a) => a.id === selectedAgentId) ?? null;

  const switchToDemo = () => {
    setSelectedAgentId(null);
    setDemoOrigin(Date.now());
    setMode("demo");
  };
  const toggleMode = () => {
    if (isLive) {
      switchToDemo();
    } else {
      setSelectedAgentId(null);
      setMode("live");
    }
  };
  const selectRun = (runId: string) => {
    setSelectedRunId(runId);
    setSelectedAgentId(null);
  };

  return (
    <div className={cn("flex min-h-svh flex-col bg-background text-foreground", paused && "farcast-paused")}>
      <MonitorHeader
        mode={mode}
        sseState={live.sseState}
        runs={snapshot.runs}
        activeRunId={snapshot.activeRunId}
        compact={compact}
        onSelectRun={selectRun}
        onToggleMode={toggleMode}
        onToggleCompact={() => setCompact((prev) => !prev)}
      />

      <main className="mx-auto w-full max-w-7xl flex-1 px-5 py-6 sm:px-8 sm:py-8">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <h1 className="font-semibold font-heading text-3xl tracking-tight">Remote agents</h1>
          <div className="flex flex-wrap items-center gap-3">
            <StatusSummary snapshot={snapshot} />
            {isLive && snapshot.activeRunId && (
              <RefreshRunButton key={snapshot.activeRunId} runId={snapshot.activeRunId} />
            )}
          </div>
        </div>

        {warningMessage && (
          <Alert variant="warning" className="mt-4">
            <AlertTriangle />
            <AlertTitle>Feed notice</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{warningMessage}</span>
              <Button variant="outline" size="xs" onClick={switchToDemo}>
                Open Demo replay
              </Button>
            </AlertDescription>
          </Alert>
        )}

        <NetworkStage
          thread={snapshot.thread}
          agents={snapshot.agents}
          invocations={snapshot.invocations}
          nowMs={nowMs}
          updatedAt={snapshot.updatedAt}
          compact={compact}
          paused={paused}
          isLive={isLive}
          onSelectAgent={(agent) => setSelectedAgentId(agent.id)}
          onSwitchToDemo={switchToDemo}
        />

        <ObservabilityTabs snapshot={snapshot} nowMs={nowMs} onSelectRun={selectRun} />
        <MonitorFooter isLive={isLive} sseState={live.sseState} snapshot={snapshot} />
      </main>

      <AgentInspectorDialog
        agent={selectedAgent}
        events={snapshot.events}
        isLive={isLive}
        nowMs={nowMs}
        updatedAt={snapshot.updatedAt}
        paused={paused}
        onClose={() => setSelectedAgentId(null)}
      />
    </div>
  );
}

export default App;
