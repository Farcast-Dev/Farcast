import { Plug, Terminal } from "lucide-react";
import type * as React from "react";
import { Badge } from "@/components/ui/badge";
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
import { formatClock, formatDurationMs } from "@/lib/format";
import type { InvocationRecord } from "@/types";

export interface InvocationsTableProps {
  invocations: InvocationRecord[];
}

export function InvocationsTable({
  invocations,
}: InvocationsTableProps): React.ReactElement {
  if (invocations.length === 0) {
    return (
      <Frame>
        <FramePanel className="p-0">
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Terminal />
              </EmptyMedia>
              <EmptyTitle className="text-base">No MCP or CLI calls recorded</EmptyTitle>
              <EmptyDescription>
                Every <code className="font-mono text-xs">farcast</code> CLI command and{" "}
                <code className="font-mono text-xs">farcast-mcp</code> tool/resource request
                appears here in real time.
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
              <TableHead className="w-[84px]">Time</TableHead>
              <TableHead className="w-[82px]">Channel</TableHead>
              <TableHead>Command / Tool</TableHead>
              <TableHead>Args</TableHead>
              <TableHead className="w-[86px]">Status</TableHead>
              <TableHead className="w-[62px]">Exit</TableHead>
              <TableHead className="w-[84px] text-right">Duration</TableHead>
              <TableHead className="w-[120px]">Run</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invocations.map((inv) => {
              const statusVariant =
                inv.status === "ok"
                  ? "success"
                  : inv.status === "error"
                    ? "error"
                    : "warning";

              return (
                <TableRow key={inv.id}>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {formatClock(inv.time)}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={inv.source === "mcp" ? "secondary" : "outline"}
                      size="sm"
                      className="gap-1 font-mono uppercase"
                    >
                      {inv.source === "mcp" ? (
                        <Plug className="size-3 text-brand" />
                      ) : (
                        <Terminal className="size-3 text-info-foreground" />
                      )}
                      {inv.source}
                    </Badge>
                  </TableCell>
                  <TableCell className="font-mono text-xs font-medium text-foreground">
                    <div>{inv.action}</div>
                    {inv.message && (
                      <div className="mt-0.5 max-w-[260px] truncate font-sans text-[11px] font-normal text-muted-foreground">
                        {inv.message}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="max-w-[260px] truncate font-mono text-xs text-muted-foreground">
                    <span title={inv.argsSummary || "—"}>
                      {inv.argsSummary || "—"}
                    </span>
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={statusVariant}
                      size="sm"
                      className="font-mono text-[10px]"
                    >
                      {inv.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {inv.exitCode === null ? "—" : inv.exitCode}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs text-muted-foreground">
                    {formatDurationMs(inv.durationMs)}
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {inv.runId ? (
                      <span className="inline-block max-w-[116px] truncate">
                        {inv.runId}
                      </span>
                    ) : (
                      "—"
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
