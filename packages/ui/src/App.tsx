import { Activity, AlertTriangle, ArrowRight, ChevronRight, Eye, Layers, Plug, RefreshCw, Terminal } from "lucide-react";
import * as React from "react";
import { CampaignView } from "@/components/CampaignView";
import { InboxView } from "@/components/InboxView";
import { ActivityFeed } from "@/components/ActivityFeed";
import { AgentInspectorDialog } from "@/components/AgentInspectorDialog";
import { RepoBrowser } from "@/components/repo/RepoBrowser";
import { InvocationsTable } from "@/components/InvocationsTable";
import { AppSidebar, type FeedMode, type MonitorView } from "@/components/AppSidebar";
import { type Crumb, MonitorHeader } from "@/components/MonitorHeader";
import { NetworkStage } from "@/components/NetworkStage";
import { RunsTable } from "@/components/RunsTable";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { TooltipProvider } from "@/components/ui/tooltip";
import { buildDemoSnapshot } from "@/demo";
import { useLiveFeed } from "@/hooks/use-live-feed";
import { useNow } from "@/hooks/use-now";
import type { SseState } from "@/lib/live-feed";
import { STATUS_META, STATUS_ORDER, formatClock } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MonitorAgentItem, MonitorSnapshot } from "@/types";

const STALE_AFTER_MS = 60_000;

function detectInitialMode(): FeedMode {
  if (typeof window === "undefined") return "demo";
  const params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1" || params.get("mode") === "demo") return "demo";
  return window.location.protocol === "file:" ? "demo" : "live";
}

function RunHeading({ snapshot, isLive, onOpenCalls }: {
  snapshot: MonitorSnapshot;
  isLive: boolean;
  onOpenCalls: () => void;
}): React.ReactElement {
  const mcpCount = snapshot.invocations.filter((i) => i.source === "mcp").length;
  const cliCount = snapshot.invocations.length - mcpCount;
  return (
    <header className="@container">
      <div className="flex flex-col gap-3 @[48rem]:flex-row @[48rem]:items-start @[48rem]:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="font-heading font-semibold text-2xl tracking-tight">Remote agents</h1>
            {snapshot.agents.length > 0 && (
              <ul aria-label="Agent status" className="flex flex-wrap items-center gap-x-4 gap-y-2">
                {STATUS_ORDER.map((status) => {
                  const count = snapshot.agents.filter((a) => a.status === status).length;
                  if (!count) return null;
                  const meta = STATUS_META[status];
                  return (
                    <li key={status} className="inline-flex items-center gap-1.5 text-[13px] text-foreground/80">
                      <span className={cn("size-2 rounded-full", meta.dotClass)} />
                      <span className="font-semibold text-foreground tabular-nums">{count}</span>
                      {meta.label.toLowerCase()}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {snapshot.agents.length > 0 && snapshot.thread && (
            <p title={snapshot.thread} className="mt-1.5 line-clamp-2 text-sm text-foreground/70 [overflow-wrap:anywhere]">
              {snapshot.thread}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 @[48rem]:max-w-[45%] @[48rem]:shrink-0 @[48rem]:justify-end">
          {snapshot.invocations.length > 0 && (
            <Button variant="outline" size="sm" onClick={onOpenCalls}
              aria-label={`View call history, ${mcpCount} MCP and ${cliCount} CLI calls`}
              className="gap-2.5 text-[13px] tabular-nums">
              <span className="inline-flex items-center gap-1.5">
                <Plug className="size-3.5 text-muted-foreground" />{mcpCount} MCP
              </span>
              <span className="h-3.5 w-px bg-input" />
              <span className="inline-flex items-center gap-1.5">
                <Terminal className="size-3.5 text-muted-foreground" />{cliCount} CLI
              </span>
              <ChevronRight className="size-3.5 text-muted-foreground" />
            </Button>
          )}
          {isLive && snapshot.activeRunId && (
            <RefreshRunButton key={snapshot.activeRunId} runId={snapshot.activeRunId} />
          )}
        </div>
      </div>
    </header>
  );
}

// One explicit sync; the SSE feed shows any change.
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
      {note && <span role="status">{note}</span>}
      <Button
        variant="outline"
        size="sm"
        loading={pending}
        onClick={() => void refresh()}
        title="Sync this run’s handoffs and provider status once"
      >
        <RefreshCw className="size-3" />
        Sync now
      </Button>
    </span>
  );
}

function CountBadge({ count }: { count: number }): React.ReactElement {
  return (
    <Badge variant="secondary" className="ml-1 px-1.5 font-mono tabular-nums">
      {count}
    </Badge>
  );
}

function ActivityView({
  initialTab,
  snapshot,
  nowMs,
  onSelectRun,
}: {
  snapshot: MonitorSnapshot;
  nowMs: number;
  initialTab: "activity" | "invocations";
  onSelectRun: (runId: string) => void;
}): React.ReactElement {
  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="font-heading font-semibold text-2xl tracking-tight">Activity</h1>
        <p className="text-muted-foreground text-sm">Review agent events, inspect tool calls, or reopen a previous run.</p>
      </header>
      <Tabs defaultValue={initialTab} className="gap-4">
        <div className="@container">
          <TabsList className="w-full gap-1 rounded-xl p-1 text-foreground/75" aria-label="Activity views">
            <TabsTab value="activity" className="min-h-9 flex-1 gap-1 px-1 text-xs sm:gap-2">
              <Activity className="hidden size-4 @md:block" />
              Events
              <CountBadge count={snapshot.events.length} />
            </TabsTab>
            <TabsTab value="invocations" className="min-h-9 flex-1 gap-1 px-1 text-xs sm:gap-2">
              <Plug className="hidden size-4 @md:block" />
              <span className="hidden @md:inline">MCP &amp; CLI</span><span className="@md:hidden">Calls</span>
              <CountBadge count={snapshot.invocations.length} />
            </TabsTab>
            <TabsTab value="runs" className="min-h-9 flex-1 gap-1 px-1 text-xs sm:gap-2">
              <Layers className="hidden size-4 @md:block" />
              Runs
              <CountBadge count={snapshot.runs.length} />
            </TabsTab>
          </TabsList>
        </div>
        <TabsPanel value="activity">
          <ActivityFeed events={snapshot.events} />
        </TabsPanel>
        <TabsPanel value="invocations">
          <InvocationsTable invocations={snapshot.invocations} />
        </TabsPanel>
        <TabsPanel value="runs">
          <RunsTable runs={snapshot.runs} activeRunId={snapshot.activeRunId} nowMs={nowMs} onSelectRun={onSelectRun} />
        </TabsPanel>
      </Tabs>
    </div>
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
    <footer className="mt-10 flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
      <Eye className="size-3.5 shrink-0 opacity-75" />
      {isLive ? (
        <span className="min-w-0 break-all tabular-nums">
          {sseState === "connected" ? "Live SSE connected" : "Polling fallback"} · {lastUpdate}
          {snapshot.dbPath ? ` · ${snapshot.dbPath}` : ""}
        </span>
      ) : (
        <span>
          Read only · Simulated activity repeats every 90 seconds. Farcast dispatches tasks via MCP/CLI and pulls results.
        </span>
      )}
    </footer>
  );
}

function RunView({
  snapshot,
  nowMs,
  compact,
  paused,
  isLive,
  warningMessage,
  onSelectAgent,
  onSwitchToDemo,
  onOpenActivity,
}: {
  snapshot: MonitorSnapshot;
  nowMs: number;
  compact: boolean;
  paused: boolean;
  isLive: boolean;
  warningMessage: string | null;
  onSelectAgent: (agent: MonitorAgentItem) => void;
  onSwitchToDemo: () => void;
  onOpenActivity: (tab: "activity" | "invocations") => void;
}): React.ReactElement {
  return (
    <div className="flex flex-col gap-6">
      <RunHeading snapshot={snapshot} isLive={isLive} onOpenCalls={() => onOpenActivity("invocations")} />

      {warningMessage && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertTitle>Feed notice</AlertTitle>
          <AlertDescription className="flex-row flex-wrap items-center justify-between gap-2">
            <span>{warningMessage}</span>
            <Button variant="outline" size="xs" onClick={onSwitchToDemo}>
              Open demo replay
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
        onSelectAgent={onSelectAgent}
        onSwitchToDemo={onSwitchToDemo}
      />

      <section aria-labelledby="recent-activity" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 id="recent-activity" className="font-semibold text-base tracking-tight">
            Recent activity
          </h2>
          <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => onOpenActivity("activity")}>
            All activity
            <ArrowRight />
          </Button>
        </div>
        <ActivityFeed events={snapshot.events} preview />
      </section>
    </div>
  );
}

export function App(): React.ReactElement {
  const [mode, setMode] = React.useState<FeedMode>(detectInitialMode);
  const [demoOrigin, setDemoOrigin] = React.useState(() => Date.now());
  const [compact, setCompact] = React.useState(false);
  const [activityTab, setActivityTab] = React.useState<"activity" | "invocations">("activity");
  const [view, setView] = React.useState<MonitorView>("overview");
  const [campaignId, setCampaignId] = React.useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = React.useState<string | null>(null);
  const [browsingAgentId, setBrowsingAgentId] = React.useState<string | null>(null);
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
  const browsingAgent = snapshot.agents.find((a) => a.id === browsingAgentId) ?? null;

  const switchToDemo = () => {
    setSelectedAgentId(null);
    setBrowsingAgentId(null);
    setDemoOrigin(Date.now());
    setMode("demo");
  };
  const toggleMode = () => {
    if (isLive) {
      switchToDemo();
    } else {
      setSelectedAgentId(null);
      setBrowsingAgentId(null);
      setMode("live");
    }
  };
  const selectRun = (runId: string) => {
    setSelectedRunId(runId);
    setSelectedAgentId(null);
    setBrowsingAgentId(null);
    setView("overview");
  };
  const selectView = (next: MonitorView, tab: "activity" | "invocations" = "activity") => {
    setActivityTab(tab);
    setBrowsingAgentId(null);
    setView(next);
  };

  const crumbs: Crumb[] = [{ label: "Runs" }];
  if (snapshot.activeRunId) {
    crumbs.push({ label: snapshot.activeRunId, mono: true, onSelect: () => selectView("overview") });
  }
  crumbs.push({
    label: browsingAgent ? `${browsingAgent.agent} repository` : view === "activity" ? "Activity" : "Overview",
  });

  return (
    <TooltipProvider delay={300}>
      <SidebarProvider className={cn(paused && "farcast-paused")}>
        <AppSidebar
          runs={snapshot.runs}
          activeRunId={snapshot.activeRunId}
          nowMs={nowMs}
          view={view}
          eventCount={snapshot.events.length}
          browsingAgent={browsingAgent}
          mode={mode}
          sseState={live.sseState}
          onSelectRun={selectRun}
          onSelectView={selectView}
          onToggleMode={toggleMode}
        />

        <SidebarInset className="min-w-0">
          <MonitorHeader
            crumbs={view === "inbox" ? [{ label: "Inbox" }] : view === "campaigns" ? [{ label: "Campaigns" }] : crumbs}
            compact={!browsingAgent && view === "overview" ? compact : null}
            onToggleCompact={() => setCompact((prev) => !prev)}
          />
          <div className="min-w-0 flex-1 px-4 pt-4 pb-8 sm:px-8 sm:pt-6">
            <div className="w-full min-w-0">
              {browsingAgent ? (
                <RepoBrowser agent={browsingAgent} isLive={isLive} onBack={() => setBrowsingAgentId(null)} />
              ) : view === "inbox" ? (
                <InboxView key={mode} snapshot={snapshot} live={isLive} warning={warningMessage}
                  onSelectRun={selectRun} onSelectCampaign={(id) => { setCampaignId(id); selectView("campaigns"); }} />
              ) : view === "campaigns" ? (
                <CampaignView campaigns={snapshot.campaigns ?? []} live={isLive} selectedId={campaignId}
                  onSelect={setCampaignId} onSelectRun={selectRun} warning={warningMessage} />
              ) : view === "activity" ? (
                <ActivityView initialTab={activityTab} snapshot={snapshot} nowMs={nowMs} onSelectRun={selectRun} />
              ) : (
                <RunView
                  snapshot={snapshot}
                  nowMs={nowMs}
                  compact={compact}
                  paused={paused}
                  isLive={isLive}
                  warningMessage={warningMessage}
                  onSelectAgent={(agent) => setSelectedAgentId(agent.id)}
                  onSwitchToDemo={switchToDemo}
                  onOpenActivity={(tab) => selectView("activity", tab)}
                />
              )}
              <MonitorFooter isLive={isLive} sseState={live.sseState} snapshot={snapshot} />
            </div>
          </div>
        </SidebarInset>

        <AgentInspectorDialog
          agent={selectedAgent}
          events={snapshot.events}
          isLive={isLive}
          nowMs={nowMs}
          updatedAt={snapshot.updatedAt}
          paused={paused}
          onClose={() => setSelectedAgentId(null)}
          onBrowseRepo={(agent) => {
            setSelectedAgentId(null);
            setBrowsingAgentId(agent.id);
          }}
        />
      </SidebarProvider>
    </TooltipProvider>
  );
}

export default App;
