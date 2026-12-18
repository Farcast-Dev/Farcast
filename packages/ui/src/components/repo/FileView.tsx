import { useFile } from "@cloudflare/artifacts/react";
import * as React from "react";
import { LoadingLine } from "@/components/repo/ArtifactsScope";
import { Markdown } from "@/components/repo/Markdown";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";

const MAX_PREVIEW_BYTES = 1024 * 1024;

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function CodeLines({ text }: { text: string }): React.ReactElement {
  const lines = React.useMemo(() => text.replace(/\n$/, "").split("\n"), [text]);
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse font-mono text-xs leading-5">
        <tbody>
          {lines.map((line, index) => (
            <tr key={index} className="hover:bg-muted/40">
              <td className="w-12 select-none px-3 text-right align-top text-muted-foreground/60">{index + 1}</td>
              <td className="pr-4 whitespace-pre text-foreground/90">{line || " "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }): React.ReactElement {
  return <p className="px-4 py-6 text-center text-sm text-muted-foreground">{children}</p>;
}

export type FileMode = "preview" | "code";

export function FileModeToggle({ value, onChange }: { value: FileMode; onChange: (mode: FileMode) => void }): React.ReactElement {
  return (
    <Tabs value={value} onValueChange={(next) => onChange(next === "code" ? "code" : "preview")}>
      <TabsList size="sm" aria-label="File view">
        <TabsTab value="preview">Preview</TabsTab>
        <TabsTab value="code">Code</TabsTab>
      </TabsList>
    </Tabs>
  );
}

/** One file at a ref: Markdown rendered safely, text with line numbers, binary and oversized files as a note. */
export function FileView({
  repo,
  gitRef,
  path,
  mode,
  onOpenPath,
}: {
  repo: string;
  gitRef: string;
  path: string;
  mode: FileMode;
  onOpenPath: (path: string, isDir: boolean) => void;
}): React.ReactElement {
  const file = useFile({ repo, ref: gitRef, path, maxBytes: MAX_PREVIEW_BYTES });
  if (file.error?.status === 413) {
    return <Notice>This file is larger than {formatBytes(MAX_PREVIEW_BYTES)}, too large to show here.</Notice>;
  }
  if (file.error) {
    return (
      <Notice>
        Could not load {path}: {file.error.message}
        {(file.error.isNotFound || file.error.status === 400) && (
          <>
            {" "}
            <button type="button" className="text-info-foreground underline" onClick={() => onOpenPath(path, true)}>
              Open as folder
            </button>
          </>
        )}
      </Notice>
    );
  }
  if (!file.data) return <LoadingLine label="Loading file…" className="m-4" />;
  if (file.data.isBinary) return <Notice>Binary file ({formatBytes(file.data.size)}), not shown.</Notice>;
  if (file.data.size === 0) return <Notice>This file is empty.</Notice>;
  if (mode === "preview" && isMarkdownPath(path)) {
    return <Markdown source={file.data.file.contents} path={path} onOpenPath={onOpenPath} className="max-w-3xl p-6" />;
  }
  return <CodeLines text={file.data.file.contents} />;
}

export function FileMeta({ repo, gitRef, path }: { repo: string; gitRef: string; path: string }): React.ReactElement | null {
  const file = useFile({ repo, ref: gitRef, path, maxBytes: MAX_PREVIEW_BYTES });
  if (!file.data || file.data.isBinary) return null;
  return (
    <span className="hidden font-mono text-[11px] text-muted-foreground md:inline">
      {file.data.lineCount} lines · {formatBytes(file.data.size)}
    </span>
  );
}
