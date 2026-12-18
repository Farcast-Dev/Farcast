import { GitBranch, Layers } from "lucide-react";
import type * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Frame, FramePanel } from "@/components/ui/frame";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { STATUS_META, STATUS_ORDER, formatAge } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MonitorRunSummary } from "@/types";

export interface RunsTableProps {
  runs: MonitorRunSummary[];
  activeRunId: string | null;
  nowMs: number;
  onSelectRun: (runId: string) => void;
}

export function RunsTable({
  runs,
  activeRunId,
  nowMs,
  onSelectRun,
}: RunsTableProps): React.ReactElement {
  if (runs.length === 0) {
    return (
      <Frame>
        <FramePanel className="p-0">
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Layers />
              </EmptyMedia>
              <EmptyTitle className="text-base">No runs in database</EmptyTitle>
              <EmptyDescription>
                Runs started via CLI or MCP will be indexed here so you can switch the network
                stage between active and past sessions.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </FramePanel>
      </Frame>
    );
  }

  return (
    <Frame>
      <FramePanel className="overflow-hidden p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-[128px]">Run ID</TableHead>
              <TableHead>Task</TableHead>
              <TableHead>Repo @ Base</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-[90px]">Age</TableHead>
              <TableHead className="w-[96px] text-right">Stage</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.map((run) => {
              const isActive = run.id === activeRunId;
              return (
                <TableRow
                  key={run.id}
                  data-state={isActive ? "selected" : undefined}
                  className="cursor-pointer"
                  onClick={() => onSelectRun(run.id)}
                >
                  <TableCell className="font-mono text-xs text-foreground">
                    <span className="inline-block max-w-[120px] truncate">
                      {run.id}
                    </span>
                  </TableCell>
                  <TableCell className="whitespace-normal font-medium text-foreground">
                    <span
                      className="line-clamp-2 min-w-[180px] max-w-[420px] break-words leading-snug"
                      title={run.task}
                    >
                      {run.task}
                    </span>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="truncate max-w-[140px]">{run.repo}</span>
                      <span className="opacity-50">@</span>
                      <span className="inline-flex items-center gap-0.5 font-mono">
                        <GitBranch className="size-3" />
                        {run.baseBranch}
                      </span>
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      {STATUS_ORDER.map((status) => {
                        const count = run.counts[status] ?? 0;
                        if (count === 0) return null;
                        const meta = STATUS_META[status];
                        return (
                          <span
                            key={status}
                            className="inline-flex items-center gap-1 text-xs text-muted-foreground"
                          >
                            <span
                              className={cn(
                                "size-1.5 rounded-full",
                                meta.dotClass,
                              )}
                            />
                            <span className="font-mono text-foreground/90">
                              {count}
                            </span>
                            <span>{meta.label.toLowerCase()}</span>
                          </span>
                        );
                      })}
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {formatAge(run.updatedAt, nowMs)}
                  </TableCell>
                  <TableCell className="text-right">
                    {isActive ? (
                      <Badge variant="info">
                        Focused
                      </Badge>
                    ) : (
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectRun(run.id);
                        }}
                      >
                        Focus
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </FramePanel>
    </Frame>
  );
}
