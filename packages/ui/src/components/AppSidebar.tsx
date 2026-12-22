import { Activity, FolderGit2, Inbox, LayoutDashboard, ListChecks, Moon, Play, Radio, Search, Sun, Trash2, Undo2 } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { AgentLogo, FarcastMark } from "@/components/AgentIcons";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { useTheme } from "@/hooks/use-theme";
import type { SseState } from "@/lib/live-feed";
import { STATUS_META, STATUS_ORDER, formatAge } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MonitorAgentItem, MonitorAgentStatus, MonitorRunSummary } from "@/types";

export type FeedMode = "live" | "demo";
export type MonitorView = "overview" | "activity" | "campaigns" | "inbox";

const FILTER_MIN_RUNS = 4;

export interface AppSidebarProps {
  runs: MonitorRunSummary[];
  activeRunId: string | null;
  nowMs: number;
  view: MonitorView;
  eventCount: number;
  browsingAgent: MonitorAgentItem | null;
  mode: FeedMode;
  sseState: SseState;
  onSelectRun: (runId: string) => void;
  onSelectView: (view: MonitorView) => void;
  onToggleMode: () => void;
}

// The most urgent status in a run, in the same order the summaries list them.
function leadStatus(run: MonitorRunSummary): MonitorAgentStatus | null {
  return STATUS_ORDER.find((status) => (run.counts[status] ?? 0) > 0) ?? null;
}

function runStatusLabel(run: MonitorRunSummary): string {
  const parts = STATUS_ORDER.flatMap((status) => {
    const count = run.counts[status] ?? 0;
    return count > 0 ? [`${count} ${STATUS_META[status].label.toLowerCase()}`] : [];
  });
  return parts.length > 0 ? parts.join(", ") : "no attempts";
}

function BrandButton({ onSelect }: { onSelect: () => void }): React.ReactElement {
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton size="lg" tooltip="Farcast overview" onClick={onSelect}>
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
            <FarcastMark mono className="size-4.5" />
          </span>
          <span className="grid min-w-0 flex-1 text-left leading-tight group-data-[collapsible=icon]:sr-only">
            <span className="truncate font-semibold text-sm tracking-tight">Farcast</span>
            <span className="truncate text-sidebar-foreground/70 text-xs">Remote agents monitor</span>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function MonitorNav({
  view,
  eventCount,
  browsingAgent,
  onSelectView,
}: Pick<AppSidebarProps, "view" | "eventCount" | "browsingAgent" | "onSelectView">): React.ReactElement {
  const items: Array<{ id: MonitorView; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: "overview", label: "Overview", icon: <LayoutDashboard aria-hidden="true" /> },
    { id: "inbox", label: "Inbox", icon: <Inbox aria-hidden="true" /> },
    { id: "campaigns", label: "Campaigns", icon: <ListChecks aria-hidden="true" /> },
    { id: "activity", label: "Activity", icon: <Activity aria-hidden="true" />, badge: eventCount },
  ];
  return (
    <SidebarGroup>
      <SidebarGroupLabel>Monitor</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => {
            const active = !browsingAgent && view === item.id;
            return (
              <SidebarMenuItem key={item.id}>
                <SidebarMenuButton
                  isActive={active}
                  aria-current={active ? "page" : undefined}
                  tooltip={item.label}
                  onClick={() => onSelectView(item.id)}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </SidebarMenuButton>
                {item.badge ? <SidebarMenuBadge>{item.badge}</SidebarMenuBadge> : null}
              </SidebarMenuItem>
            );
          })}
          {browsingAgent && (
            <SidebarMenuItem>
              <SidebarMenuButton isActive aria-current="page" tooltip={`Repository · ${browsingAgent.agent}`}>
                <FolderGit2 aria-hidden="true" />
                <span>Repository</span>
              </SidebarMenuButton>
              <SidebarMenuBadge>
                <AgentLogo agent={browsingAgent.agent} className="size-3.5" />
              </SidebarMenuBadge>
            </SidebarMenuItem>
          )}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

function RunFilter({ value, onChange }: { value: string; onChange: (value: string) => void }): React.ReactElement {
  return (
    <label className="mb-1 flex h-8 items-center gap-2 rounded-md bg-background px-2.5 focus-within:ring-2 focus-within:ring-sidebar-ring group-data-[collapsible=icon]:hidden">
      <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Filter by ID or task"
        aria-label="Filter runs"
        className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
      />
    </label>
  );
}

function RunItem({
  run,
  active,
  nowMs,
  onSelect,
  onRemove,
}: {
  run: MonitorRunSummary;
  active: boolean;
  nowMs: number;
  onSelect: () => void;
  onRemove?: () => void;
}): React.ReactElement {
  const lead = leadStatus(run);
  const statusLabel = runStatusLabel(run);
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="lg"
        isActive={active}
        aria-current={active ? "true" : undefined}
        onClick={onSelect}
        className="h-auto min-h-12 py-2 group-data-[collapsible=icon]:min-h-0 group-data-[collapsible=icon]:p-2!"
        tooltip={{
          className: "flex-col items-start gap-0.5",
          children: (
            <>
              <span className="font-mono">{run.id}</span>
              <span className="line-clamp-3 opacity-80">{run.task}</span>
              <span className="opacity-60">{statusLabel}</span>
            </>
          ),
        }}
      >
        <span className="flex size-4 shrink-0 items-center justify-center self-start pt-1.5 group-data-[collapsible=icon]:self-center group-data-[collapsible=icon]:pt-0">
          <span
            className={cn("size-2 rounded-full", lead ? STATUS_META[lead].dotClass : "bg-muted-foreground/50")}
            aria-hidden="true"
          />
        </span>
        <span className="grid min-w-0 flex-1 gap-0.5 text-left leading-tight group-data-[collapsible=icon]:sr-only">
          <span className="truncate text-[13px]">{run.task}</span>
          <span className="flex min-w-0 items-center gap-2 font-mono text-[11px] text-sidebar-foreground/60">
            <span className="truncate">{run.id}</span>
            <time className="ml-auto shrink-0 tabular-nums" dateTime={run.updatedAt}>
              {formatAge(run.updatedAt, nowMs)}
            </time>
          </span>
          <span className="sr-only">{statusLabel}</span>
        </span>
      </SidebarMenuButton>
      {onRemove && (
        <SidebarMenuAction
          aria-label={`Remove or delete run ${run.id}`}
          title="Remove or delete run"
          className="right-1.5 size-6 cursor-pointer text-sidebar-foreground/55 hover:bg-destructive/10 hover:text-destructive-foreground"
          onClick={onRemove}
        >
          <Trash2 />
        </SidebarMenuAction>
      )}
    </SidebarMenuItem>
  );
}

function RunsNav({
  runs,
  mode,
  activeRunId,
  nowMs,
  onSelectRun,
}: Pick<AppSidebarProps, "runs" | "mode" | "activeRunId" | "nowMs" | "onSelectRun">): React.ReactElement {
  const [query, setQuery] = React.useState("");
  const [target, setTarget] = React.useState<MonitorRunSummary | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const settled = target && target.agentCount > 0 && !target.counts.running && !target.counts.queued && !target.counts.stale;
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");
  const [hidden, setHidden] = React.useState<string[]>(() => {
    try {
      const ids: unknown = JSON.parse(localStorage.getItem("farcast.hiddenRuns") ?? "[]");
      return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [];
    } catch { return []; }
  });
  const saveHidden = (ids: string[]) => {
    setHidden(ids);
    try { localStorage.setItem("farcast.hiddenRuns", JSON.stringify(ids)); } catch { /* Session only */ }
  };
  const shown = mode === "live" ? runs.filter(run => !hidden.includes(run.id)) : runs;
  const remove = async (run: MonitorRunSummary, permanently: boolean) => {
    setPending(true);
    try {
      if (permanently) {
        const res = await fetch(`/api/history?run=${encodeURIComponent(run.id)}${run.canDeleteHistory ? "" : "&clean=1"}`, {
          method: "DELETE", headers: { "X-Farcast-Delete": run.id },
        });
        if (!res.ok) throw new Error((await res.json()).error || "Could not delete run history");
      } else {
        saveHidden([...hidden, run.id]);
      }
      setTarget(null);
      const next = shown.find(r => r.id !== run.id);
      if (activeRunId === run.id && next) onSelectRun(next.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete run history");
    } finally { setPending(false); }
  };
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? shown.filter((run) => run.id.toLowerCase().includes(needle) || run.task.toLowerCase().includes(needle))
    : shown;
  return (
    <SidebarGroup>
      <SidebarGroupLabel>
        Runs
        <span className="ml-auto font-mono tabular-nums">{shown.length}</span>
      </SidebarGroupLabel>
      <SidebarGroupContent>
        {shown.length >= FILTER_MIN_RUNS && <RunFilter value={query} onChange={setQuery} />}
        {shown.length < runs.length && (
          <Button variant="ghost" size="xs" className="w-full group-data-[collapsible=icon]:hidden" onClick={() => saveHidden([])}>
            <Undo2 /> Restore hidden runs ({runs.length - shown.length})
          </Button>
        )}
        {shown.length === 0 && runs.length > 0 ? null : runs.length === 0 ? (
          <p className="px-2 py-1.5 text-sidebar-foreground/70 text-xs leading-relaxed group-data-[collapsible=icon]:hidden">
            No runs yet. Runs started from the CLI or MCP show up here.
          </p>
        ) : visible.length === 0 ? (
          <p className="px-2 py-1.5 text-sidebar-foreground/70 text-xs group-data-[collapsible=icon]:hidden">
            No runs match “{query.trim()}”.
          </p>
        ) : (
          <SidebarMenu aria-label="Runs" className="gap-0.5">
            {visible.map((run) => (
              <RunItem
                key={run.id}
                run={run}
                active={run.id === activeRunId}
                nowMs={nowMs}
                onSelect={() => onSelectRun(run.id)}
                onRemove={mode === "live" ? () => { setError(""); setConfirmDelete(false); setTarget(run); } : undefined}
              />
            ))}
          </SidebarMenu>
        )}
      </SidebarGroupContent>
      <Dialog open={!!target} onOpenChange={open => { if (!open && !pending) setTarget(null); }}>
        {target && (
          <DialogPopup bottomStickOnMobile={false} showCloseButton={!pending} className="max-w-md overflow-y-auto">
            <DialogHeader className="items-center text-center">
              <DialogTitle>{confirmDelete ? "Permanently delete" : "Remove"} run {target.id}?</DialogTitle>
              <p className="line-clamp-2 max-w-full text-sm font-medium [overflow-wrap:anywhere]">{target.task}</p>
              <DialogDescription>
                {confirmDelete
                  ? "This erases the run, attempts, events and linked calls for all clients. Log files and cloud sessions remain. This cannot be undone."
                  : "Hide this run in this browser only. You can restore it from the sidebar."}
              </DialogDescription>
              {confirmDelete && !target.canDeleteHistory && (
                <p className="text-sm text-muted-foreground">
                  Farcast will first remove clean worktrees and {target.handoffMode === "github" ? "GitHub handoff branches" : "Artifacts repositories and tokens"}. Local changes and unpulled results block cleanup.
                </p>
              )}
              {!settled && <p className="text-sm text-muted-foreground">Finish or stop this run to delete it permanently.</p>}
              {error && <p role="alert" className="text-sm text-destructive-foreground [overflow-wrap:anywhere]">{error}</p>}
            </DialogHeader>
            <DialogFooter className="sm:justify-center">
              {confirmDelete ? (
                <>
                  <Button variant="outline" disabled={pending} onClick={() => { setConfirmDelete(false); setError(""); }}>Back</Button>
                  <Button variant="destructive" loading={pending} onClick={() => void remove(target, true)}>
                    {target.canDeleteHistory ? "Delete history" : "Clean and delete"}
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="ghost" onClick={() => setTarget(null)}>Cancel</Button>
                  {settled && <Button variant="ghost" className="text-destructive-foreground" onClick={() => setConfirmDelete(true)}>Delete permanently…</Button>}
                  <Button variant="outline" onClick={() => void remove(target, false)}>Hide from sidebar</Button>
                </>
              )}
            </DialogFooter>
          </DialogPopup>
        )}
      </Dialog>
    </SidebarGroup>
  );
}

function FeedButton({ mode, sseState, onToggleMode }: Pick<AppSidebarProps, "mode" | "sseState" | "onToggleMode">) {
  const isLive = mode === "live";
  const connected = sseState === "connected";
  const label = isLive ? (connected ? "Live feed" : "Connecting") : "Demo replay";
  const action = isLive ? "Switch to demo replay" : "Connect to live feed";
  const tone = isLive ? (connected ? "text-success-foreground" : "text-warning-foreground") : "text-muted-foreground";
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="lg"
        tooltip={`${label} · ${action}`}
        onClick={onToggleMode}
        className="h-11 group-data-[collapsible=icon]:p-2!"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {isLive ? <Radio className={tone} aria-hidden="true" /> : <Play className={tone} aria-hidden="true" />}
        </span>
        <span className="grid min-w-0 flex-1 text-left leading-tight">
          <span className="truncate font-medium text-sm">{label}</span>
          <span className="truncate text-sidebar-foreground/60 text-xs">{action}</span>
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ThemeButton(): React.ReactElement {
  const [theme, toggleTheme] = useTheme();
  const label = theme === "dark" ? "Light mode" : "Dark mode";
  return (
    <SidebarMenuItem>
      <SidebarMenuButton tooltip={label} onClick={toggleTheme}>
        {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
        <span>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

// Icon rail (ReUI c-sidebar-2): labels collapse to tooltips at 3rem; below md it opens as a sheet.
export function AppSidebar({
  runs,
  activeRunId,
  nowMs,
  view,
  eventCount,
  browsingAgent,
  mode,
  sseState,
  onSelectRun,
  onSelectView,
  onToggleMode,
}: AppSidebarProps): React.ReactElement {
  const { isMobile, setOpenMobile } = useSidebar();
  // On phones the sidebar is a sheet; close it once a destination is picked.
  const closeSheet = () => {
    if (isMobile) setOpenMobile(false);
  };
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <BrandButton
          onSelect={() => {
            onSelectView("overview");
            closeSheet();
          }}
        />
      </SidebarHeader>

      <SidebarContent role="navigation" aria-label="Monitor">
        <MonitorNav
          view={view}
          eventCount={eventCount}
          browsingAgent={browsingAgent}
          onSelectView={(next) => {
            onSelectView(next);
            closeSheet();
          }}
        />
        <RunsNav
          mode={mode}
          runs={runs}
          activeRunId={activeRunId}
          nowMs={nowMs}
          onSelectRun={(runId) => {
            onSelectRun(runId);
            closeSheet();
          }}
        />
      </SidebarContent>

      <SidebarFooter>
        <SidebarMenu>
          <FeedButton mode={mode} sseState={sseState} onToggleMode={onToggleMode} />
          <ThemeButton />
        </SidebarMenu>
      </SidebarFooter>

      <SidebarRail />
    </Sidebar>
  );
}
