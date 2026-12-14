import {
  ChevronDown,
  ChevronUp,
  Network,
  Plug,
  Terminal,
} from "lucide-react";
import * as React from "react";
import { AgentLogo } from "@/components/AgentIcons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatClock, formatDurationMs } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MonitorEventItem } from "@/types";

type ActivityFilter = "all" | "agent" | "mcp" | "cli";

export interface ActivityFeedProps {
  events: MonitorEventItem[];
}

const KNOWN_AGENTS = new Set(["claude", "codex", "antigravity", "agy"]);

function EventIcon({ event }: { event: MonitorEventItem }): React.ReactElement {
  if (event.source === "mcp") {
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-md bg-brand-soft text-brand">
        <Plug className="size-3" />
      </span>
    );
  }
  if (event.source === "cli") {
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-md bg-info/12 text-info-foreground">
        <Terminal className="size-3" />
      </span>
    );
  }
  if (KNOWN_AGENTS.has(event.actor.toLowerCase())) {
    return <AgentLogo agent={event.actor} className="size-4.5 shrink-0" />;
  }
  return (
    <span className="grid size-5 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
      <Network className="size-3.5" />
    </span>
  );
}

export function ActivityFeed({ events }: ActivityFeedProps): React.ReactElement {
  const [filter, setFilter] = React.useState<ActivityFilter>("all");
  const [expanded, setExpanded] = React.useState(false);

  const counts = React.useMemo(() => {
    let agent = 0;
    let mcp = 0;
    let cli = 0;
    for (const ev of events) {
      if (ev.source === "mcp") mcp += 1;
      else if (ev.source === "cli") cli += 1;
      else agent += 1;
    }
    return { all: events.length, agent, mcp, cli };
  }, [events]);

  const filtered = React.useMemo(() => {
    if (filter === "all") return events;
    if (filter === "agent") {
      return events.filter((ev) => ev.source === "agent" || ev.source === "t3");
    }
    return events.filter((ev) => ev.source === filter);
  }, [events, filter]);

  const visible = expanded ? filtered : filtered.slice(0, 6);

  const filterButtons: Array<{ key: ActivityFilter; label: string; count: number }> = [
    { key: "all", label: "All", count: counts.all },
    { key: "agent", label: "Agents", count: counts.agent },
    { key: "mcp", label: "MCP", count: counts.mcp },
    { key: "cli", label: "CLI", count: counts.cli },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {filterButtons.map((item) => {
            const active = filter === item.key;
            return (
              <Button
                key={item.key}
                size="xs"
                variant={active ? "secondary" : "ghost"}
                onClick={() => setFilter(item.key)}
                className={cn(
                  "rounded-md",
                  active && "text-foreground font-medium",
                )}
              >
                {item.label}
                <Badge
                  variant={active ? "outline" : "secondary"}
                  size="sm"
                  className="ml-0.5 rounded-sm px-1 font-mono text-[10px]"
                >
                  {item.count}
                </Badge>
              </Button>
            );
          })}
        </div>

        {filtered.length > 6 && (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setExpanded((prev) => !prev)}
            className="text-muted-foreground hover:text-foreground"
          >
            {expanded ? "Show less" : `View all ${filtered.length}`}
            {expanded ? <ChevronUp /> : <ChevronDown />}
          </Button>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="rounded-xl border border-dashed py-10 text-center text-sm text-muted-foreground">
          No activity matching this filter yet.
        </div>
      ) : (
        <div className="divide-y divide-border/80 rounded-xl border bg-card/50">
          {visible.map((event) => (
            <div
              key={`${event.id}-${event.at}-${event.kind}-${event.text}`}
              className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 px-3.5 py-3 text-[13px] transition-colors hover:bg-muted/35 sm:flex-nowrap"
            >
              <time className="shrink-0 font-mono text-xs text-muted-foreground">
                {formatClock(event.at)}
              </time>

              <div className="flex min-w-[116px] shrink-0 items-center gap-2">
                <EventIcon event={event} />
                <span className="truncate font-medium text-foreground">
                  {event.actor}
                </span>
              </div>

              <p className="min-w-0 flex-1 text-foreground/80 break-words max-sm:basis-full">
                {(event.source === "mcp" || event.source === "cli") &&
                  event.kind &&
                  event.kind !== event.source && (
                    <span className="mr-1.5 font-mono text-xs font-medium text-foreground">
                      {event.kind}
                    </span>
                  )}
                {event.text}
              </p>

              <div className="ml-auto flex shrink-0 items-center gap-2">
                {event.status && (
                  <Badge
                    variant={
                      event.status === "ok"
                        ? "success"
                        : event.status === "error"
                          ? "error"
                          : "warning"
                    }
                    size="sm"
                    className="font-mono text-[10px]"
                  >
                    {event.status}
                  </Badge>
                )}
                {event.durationMs !== null && event.durationMs !== undefined && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {formatDurationMs(event.durationMs)}
                  </span>
                )}
                <code className="hidden rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-block">
                  {event.id}
                </code>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
