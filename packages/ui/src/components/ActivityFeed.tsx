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

type ActivityFilter = "all" | "agent" | "sync" | "mcp" | "cli";

export interface ActivityFeedProps {
  events: MonitorEventItem[];
  /** A short, filterless list of the latest events (the overview's recent activity). */
  preview?: boolean;
}

const PREVIEW_COUNT = 5;
const COLLAPSED_COUNT = 8;

const KNOWN_AGENTS = new Set(["claude", "codex", "antigravity", "agy", "kiro"]);

function EventIcon({ event }: { event: MonitorEventItem }): React.ReactElement {
  if (event.source === "mcp") {
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-sm bg-primary/12 text-primary">
        <Plug className="size-3" />
      </span>
    );
  }
  if (event.source === "cli") {
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-sm bg-muted text-foreground/80">
        <Terminal className="size-3" />
      </span>
    );
  }
  if (KNOWN_AGENTS.has(event.actor.toLowerCase())) {
    return <AgentLogo agent={event.actor} className="size-4.5 shrink-0" />;
  }
  return (
    <span className="grid size-5 shrink-0 place-items-center rounded-sm bg-muted text-muted-foreground">
      <Network className="size-3.5" />
    </span>
  );
}

function EventText({ text }: { text: string }) {
  if (text.length <= 180) return text;
  return (
    <details className="group">
      <summary className="cursor-pointer list-none rounded-sm focus-visible:ring-2 focus-visible:ring-ring">
        <span className="line-clamp-2 group-open:hidden">{text.slice(0, 180)}…</span>
        <span className="text-xs font-medium text-muted-foreground hover:text-foreground">
          <span className="group-open:hidden">Show more</span>
          <span className="hidden group-open:inline">Show less</span>
        </span>
      </summary>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-background p-3 text-xs [overflow-wrap:anywhere]">{text}</pre>
    </details>
  );
}

function EventRow({ event }: { event: MonitorEventItem }): React.ReactElement {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-3 text-[13px] sm:flex-nowrap">
      <time className="shrink-0 font-mono text-muted-foreground text-xs tabular-nums">{formatClock(event.at)}</time>

      <div className="flex min-w-28 shrink-0 items-center gap-2">
        <EventIcon event={event} />
        <span className="truncate font-medium text-foreground">{event.actor}</span>
      </div>

      <div className="min-w-0 flex-1 text-foreground/80 [overflow-wrap:anywhere] max-sm:basis-full">
        {event.kind && event.kind !== event.source && event.source === "agent" && (
          <span className="mr-1.5 font-medium font-mono text-foreground text-xs">{event.kind.replaceAll("_", " ")}</span>
        )}
        {event.kind === "output" && event.text.trimStart().startsWith("{") ? "Session output recorded. See agent details." : <EventText text={event.text} />}
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        {event.status && (
          <Badge
            variant={event.status === "ok" ? "success" : event.status === "error" ? "error" : "warning"}
            className="font-mono"
          >
            {event.status}
          </Badge>
        )}
        {event.durationMs !== null && event.durationMs !== undefined && (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {formatDurationMs(event.durationMs)}
          </span>
        )}
        {event.source === "agent" && (
          <code className="hidden rounded-sm bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-block">
            {event.id}
          </code>
        )}
      </div>
    </li>
  );
}

function EventList({ events, emptyLabel }: { events: MonitorEventItem[]; emptyLabel: string }): React.ReactElement {
  if (events.length === 0) {
    return (
      <div className="rounded-2xl bg-card px-4 py-10 text-center text-muted-foreground text-sm">{emptyLabel}</div>
    );
  }
  return (
    <ul className="divide-y divide-background overflow-hidden rounded-2xl bg-card">
      {events.map((event) => (
        <EventRow key={`${event.id}-${event.at}-${event.kind}-${event.text.slice(0, 80)}`} event={event} />
      ))}
    </ul>
  );
}

export function ActivityFeed({ events, preview = false }: ActivityFeedProps): React.ReactElement {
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
    return { all: events.length, agent, mcp, cli, sync: events.filter((ev) => ev.kind === "sync").length };
  }, [events]);

  const filtered = React.useMemo(() => {
    if (filter === "all") return events;
    if (filter === "sync") return events.filter((ev) => ev.kind === "sync");
    if (filter === "agent") {
      return events.filter((ev) => ev.source === "agent" || ev.source === "t3");
    }
    return events.filter((ev) => ev.source === filter);
  }, [events, filter]);

  if (preview) {
    return <EventList events={events.slice(0, PREVIEW_COUNT)} emptyLabel="No orchestrator activity yet." />;
  }

  const visible = expanded ? filtered : filtered.slice(0, COLLAPSED_COUNT);

  const filterButtons: Array<{ key: ActivityFilter; label: string; count: number }> = [
    { key: "all", label: "All", count: counts.all },
    { key: "agent", label: "Agents", count: counts.agent },
    { key: "sync", label: "Sync", count: counts.sync },
    { key: "mcp", label: "MCP", count: counts.mcp },
    { key: "cli", label: "CLI", count: counts.cli },
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Filter activity" className="flex flex-wrap items-center gap-1">
          {filterButtons.map((item) => {
            const active = filter === item.key;
            return (
              <Button
                key={item.key}
                size="xs"
                variant={active ? "secondary" : "ghost"}
                aria-pressed={active}
                onClick={() => setFilter(item.key)}
                className={cn(!active && "text-muted-foreground")}
              >
                {item.label}
                <span className="font-mono text-[11px] tabular-nums opacity-70">{item.count}</span>
              </Button>
            );
          })}
        </div>

        {filtered.length > COLLAPSED_COUNT && (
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

      <EventList events={visible} emptyLabel="No activity matching this filter yet." />
    </div>
  );
}
