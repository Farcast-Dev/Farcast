import type { ArtifactDiffFile } from "@cloudflare/artifacts";
import { ChevronRight } from "lucide-react";
import * as React from "react";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

export type DiffLayout = "unified" | "split";

type MarkRow = { kind: "hunk" | "meta"; text: string };
type LineRow = { kind: "context" | "add" | "del"; text: string; oldNo: number | null; newNo: number | null };
type DiffRow = MarkRow | LineRow;

const STATUS_CLASS: Record<ArtifactDiffFile["status"], string> = {
  added: "text-success-foreground",
  deleted: "text-destructive-foreground",
  modified: "text-warning-foreground",
  renamed: "text-info-foreground",
};

const ROW_CLASS: Record<DiffRow["kind"], string> = {
  hunk: "bg-info/8 text-info-foreground",
  meta: "text-muted-foreground",
  context: "text-foreground/80",
  add: "bg-success/10 text-success-foreground",
  del: "bg-destructive/10 text-destructive-foreground",
};

const SIGN: Record<LineRow["kind"], string> = { context: " ", add: "+", del: "-" };

export function parsePatch(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      rows.push({ kind: "hunk", text: line });
    } else if (!inHunk) {
      continue;
    } else if (line.startsWith("+")) {
      rows.push({ kind: "add", text: line.slice(1), oldNo: null, newNo: newNo++ });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", text: line.slice(1), oldNo: oldNo++, newNo: null });
    } else if (line.startsWith("\\")) {
      rows.push({ kind: "meta", text: line });
    } else if (line.startsWith(" ") || line === "") {
      rows.push({ kind: "context", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return rows;
}

type SplitRow = MarkRow | { kind: "pair"; left: LineRow | null; right: LineRow | null };

function toSplit(rows: DiffRow[]): SplitRow[] {
  const out: SplitRow[] = [];
  let dels: LineRow[] = [];
  let adds: LineRow[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      out.push({ kind: "pair", left: dels[i] ?? null, right: adds[i] ?? null });
    }
    dels = [];
    adds = [];
  };
  for (const row of rows) {
    if (!("oldNo" in row)) {
      flush();
      out.push(row);
    } else if (row.kind === "del") {
      if (adds.length) flush();
      dels.push(row);
    } else if (row.kind === "add") {
      adds.push(row);
    } else {
      flush();
      out.push({ kind: "pair", left: row, right: row });
    }
  }
  flush();
  return out;
}

const gutter = "w-10 select-none border-r border-border/60 px-2 text-right align-top text-muted-foreground/70";

function UnifiedTable({ rows }: { rows: DiffRow[] }): React.ReactElement {
  return (
    <table className="w-full border-collapse">
      <tbody>
        {rows.map((row, index) =>
          !("oldNo" in row) ? (
            <tr key={index} className={ROW_CLASS[row.kind]}>
              <td colSpan={3} className="px-3 py-0.5 whitespace-pre">
                {row.text}
              </td>
            </tr>
          ) : (
            <tr key={index} className={ROW_CLASS[row.kind]}>
              <td className={gutter}>{row.oldNo ?? ""}</td>
              <td className={gutter}>{row.newNo ?? ""}</td>
              <td className="px-3 whitespace-pre">
                <span className="mr-2 select-none opacity-60">{SIGN[row.kind]}</span>
                {row.text}
              </td>
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}

function SplitCell({ row, side }: { row: LineRow | null; side: "left" | "right" }): React.ReactElement {
  const no = row ? (side === "left" ? row.oldNo : row.newNo) : null;
  return (
    <>
      <td className={cn(gutter, !row && "bg-muted/40")}>{no ?? ""}</td>
      <td className={cn("px-3 break-all whitespace-pre-wrap", row ? ROW_CLASS[row.kind] : "bg-muted/40")}>{row?.text ?? ""}</td>
    </>
  );
}

function SplitTable({ rows }: { rows: DiffRow[] }): React.ReactElement {
  return (
    <table className="w-full table-fixed border-collapse">
      <colgroup>
        <col className="w-10" />
        <col />
        <col className="w-10" />
        <col />
      </colgroup>
      <tbody>
        {toSplit(rows).map((row, index) =>
          row.kind === "pair" ? (
            <tr key={index}>
              <SplitCell row={row.left} side="left" />
              <SplitCell row={row.right} side="right" />
            </tr>
          ) : (
            <tr key={index} className={ROW_CLASS[row.kind]}>
              <td colSpan={4} className="px-3 py-0.5 whitespace-pre">
                {row.text}
              </td>
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}

export function FilePatch({
  file,
  layout = "unified",
  defaultOpen = false,
}: {
  file: ArtifactDiffFile;
  layout?: DiffLayout;
  defaultOpen?: boolean;
}): React.ReactElement {
  const rows = React.useMemo(() => (file.kind === "text" ? parsePatch(file.patch) : []), [file]);
  return (
    <details open={defaultOpen} className="group overflow-hidden rounded-lg border bg-background">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 font-mono text-xs [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className={cn("w-16 shrink-0 capitalize", STATUS_CLASS[file.status])}>{file.status}</span>
        <span className="min-w-0 flex-1 truncate">
          {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
        </span>
        <span className="shrink-0 text-success-foreground">
          {file.approximate ? "≈" : ""}+{file.additions}
        </span>
        <span className="shrink-0 text-destructive-foreground">−{file.deletions}</span>
      </summary>
      {file.kind !== "text" ? (
        <p className="border-t px-3 py-2 text-xs text-muted-foreground">
          {file.kind === "binary" ? "Binary file changed." : "Too large to show."}
        </p>
      ) : rows.length === 0 ? (
        <p className="border-t px-3 py-2 text-xs text-muted-foreground">No content changes (mode or rename only).</p>
      ) : (
        <div className="max-h-[32rem] overflow-auto border-t font-mono text-[11px] leading-relaxed">
          {layout === "split" ? <SplitTable rows={rows} /> : <UnifiedTable rows={rows} />}
        </div>
      )}
    </details>
  );
}

export function DiffStats({
  files,
  additions,
  deletions,
  commits,
}: {
  files: number;
  additions: number;
  deletions: number;
  commits?: number;
}): React.ReactElement {
  return (
    <span className="text-xs text-muted-foreground">
      {commits !== undefined && (
        <>
          {commits} {commits === 1 ? "commit" : "commits"} ·{" "}
        </>
      )}
      {files} {files === 1 ? "file" : "files"} · <span className="text-success-foreground">+{additions}</span>{" "}
      <span className="text-destructive-foreground">−{deletions}</span>
    </span>
  );
}

export function DiffLayoutToggle({
  value,
  onChange,
}: {
  value: DiffLayout;
  onChange: (layout: DiffLayout) => void;
}): React.ReactElement {
  return (
    <Tabs value={value} onValueChange={(next) => onChange(next === "split" ? "split" : "unified")}>
      <TabsList size="sm" aria-label="Diff layout">
        <TabsTab value="unified">Unified</TabsTab>
        <TabsTab value="split">Split</TabsTab>
      </TabsList>
    </Tabs>
  );
}

export function DiffFileList({
  files,
  truncated,
  omittedFiles,
  layout,
  defaultOpen,
  emptyLabel = "No file changes.",
}: {
  files: ReadonlyArray<ArtifactDiffFile>;
  truncated: boolean;
  omittedFiles: number;
  layout?: DiffLayout;
  defaultOpen?: boolean;
  emptyLabel?: string;
}): React.ReactElement {
  return (
    <div className="flex flex-col gap-2">
      {files.length === 0 ? (
        <p className="text-xs text-muted-foreground">{emptyLabel}</p>
      ) : (
        files.map((file) => <FilePatch key={file.path} file={file} layout={layout} defaultOpen={defaultOpen} />)
      )}
      {truncated && <p className="text-xs text-muted-foreground">{omittedFiles} more files not shown.</p>}
    </div>
  );
}
