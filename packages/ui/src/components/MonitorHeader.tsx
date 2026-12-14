import { List, Moon, Network, Play, Radio, Sun } from "lucide-react";
import type * as React from "react";
import { FarcastMark } from "@/components/AgentIcons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTheme } from "@/hooks/use-theme";
import type { SseState } from "@/lib/live-feed";
import type { MonitorRunSummary } from "@/types";

export type FeedMode = "live" | "demo";

interface MonitorHeaderProps {
  mode: FeedMode;
  sseState: SseState;
  runs: MonitorRunSummary[];
  activeRunId: string | null;
  compact: boolean;
  onSelectRun: (runId: string) => void;
  onToggleMode: () => void;
  onToggleCompact: () => void;
}

function RunSelect({
  runs,
  activeRunId,
  onSelectRun,
}: Pick<MonitorHeaderProps, "runs" | "activeRunId" | "onSelectRun">): React.ReactElement {
  return (
    <Select
      aria-label="Active run"
      value={activeRunId}
      onValueChange={(value) => {
        if (typeof value === "string") onSelectRun(value);
      }}
      items={runs.map((run) => ({ value: run.id, label: `${run.id} · ${run.task}` }))}
    >
      <SelectTrigger size="sm" aria-label="Active run" className="hidden w-[220px] min-w-0 text-xs sm:inline-flex">
        <SelectValue placeholder="Select run" />
      </SelectTrigger>
      <SelectPopup>
        {runs.map((run) => (
          <SelectItem key={run.id} value={run.id} className="text-xs">
            <span className="font-mono">{run.id}</span>
            <span className="text-muted-foreground"> · {run.task}</span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function FeedBadge({ mode, sseState }: Pick<MonitorHeaderProps, "mode" | "sseState">): React.ReactElement {
  const connected = sseState === "connected";
  const variant = mode === "demo" ? "secondary" : connected ? "success" : "warning";
  const label = mode === "demo" ? "Demo replay" : connected ? "Live feed" : "Connecting";
  return (
    <Badge variant={variant} className="rounded-full px-2.5 py-0.5 text-xs">
      <Radio className="size-3" />
      {label}
    </Badge>
  );
}

// The sticky bar: brand, run picker, live/demo switch, compact view and theme toggles.
export function MonitorHeader({
  mode,
  sseState,
  runs,
  activeRunId,
  compact,
  onSelectRun,
  onToggleMode,
  onToggleCompact,
}: MonitorHeaderProps): React.ReactElement {
  const [theme, toggleTheme] = useTheme();
  const isLive = mode === "live";
  return (
    <header className="sticky top-0 z-30 border-b bg-background/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-2.5 px-5 sm:px-8">
        <div className="flex items-center gap-2 font-semibold text-base tracking-tight">
          <FarcastMark className="size-6" />
          <span>Farcast</span>
        </div>
        <span aria-hidden="true" className="hidden text-muted-foreground/50 sm:inline">
          /
        </span>
        <span className="hidden text-xs font-medium text-muted-foreground sm:inline">T3 Code</span>

        <div className="ml-auto flex items-center gap-2">
          {isLive && runs.length > 1 && <RunSelect runs={runs} activeRunId={activeRunId} onSelectRun={onSelectRun} />}

          <div className="flex items-center gap-1.5">
            <FeedBadge mode={mode} sseState={sseState} />
            <Button
              variant="outline"
              size="xs"
              onClick={onToggleMode}
              title={isLive ? "Switch to interactive 90s demo replay" : "Connect to live local SQLite SSE feed"}
            >
              {isLive ? <Play className="size-3" /> : <Radio className="size-3" />}
              <span className="hidden sm:inline">{isLive ? "Demo" : "Live"}</span>
            </Button>
          </div>

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onToggleCompact}
            aria-label={compact ? "Show network view" : "Switch to compact view"}
            title={compact ? "Show network view" : "Compact view"}
          >
            {compact ? <Network /> : <List />}
          </Button>

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            title={theme === "dark" ? "Light mode" : "Dark mode"}
          >
            {theme === "dark" ? <Sun /> : <Moon />}
          </Button>
        </div>
      </div>
    </header>
  );
}
