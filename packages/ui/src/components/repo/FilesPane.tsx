import type { ArtifactTreeEntry } from "@cloudflare/artifacts";
import { useFilePaths, useTree } from "@cloudflare/artifacts/react";
import { ChevronRight, File, FileCode, FileJson, FileText, Folder, FolderOpen, Search } from "lucide-react";
import * as React from "react";
import { LoadingLine } from "@/components/repo/ArtifactsScope";
import { FileMeta, FileModeToggle, FileView, isMarkdownPath, type FileMode } from "@/components/repo/FileView";
import { cn } from "@/lib/utils";

type Selection = { kind: "dir"; path: string; hash?: string } | { kind: "file"; path: string };

const README_RE = /^readme(\.(md|markdown))?$/i;
const CODE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift|c|h|cpp|cs|php|sh|css|html|vue|svelte|sql|toml|ya?ml)$/i;

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function parentDirs(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

function FileIcon({ name, className }: { name: string; className?: string }): React.ReactElement {
  const cls = cn("size-4 shrink-0 text-muted-foreground", className);
  if (isMarkdownPath(name)) return <FileText className={cls} />;
  if (/\.jsonc?$/i.test(name)) return <FileJson className={cls} />;
  if (CODE_RE.test(name)) return <FileCode className={cls} />;
  return <File className={cls} />;
}

interface TreeState {
  repo: string;
  gitRef: string;
  expanded: ReadonlySet<string>;
  selected: Selection;
  toggle: (path: string, open?: boolean) => void;
  select: (selection: Selection) => void;
}

function TreeRow({ entry, dir, depth, state }: { entry: ArtifactTreeEntry; dir: string; depth: number; state: TreeState }): React.ReactElement {
  const path = joinPath(dir, entry.name);
  const isDir = entry.type === "tree";
  const open = isDir && state.expanded.has(path);
  const selected = state.selected.path === path && (state.selected.kind === "dir") === isDir;
  const disabled = entry.type === "gitlink";
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!isDir) return;
    if (event.key === "ArrowRight" && !open) {
      event.preventDefault();
      state.toggle(path, true);
    } else if (event.key === "ArrowLeft" && open) {
      event.preventDefault();
      state.toggle(path, false);
    }
  };
  return (
    <li role="none">
      <button
        type="button"
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={isDir ? open : undefined}
        aria-selected={selected}
        data-tree-row=""
        disabled={disabled}
        title={disabled ? `${path} (submodule)` : path}
        onKeyDown={onKeyDown}
        onClick={() => {
          if (isDir) {
            state.toggle(path, state.selected.path === path ? !open : true);
            state.select({ kind: "dir", path, hash: entry.hash });
          } else {
            state.select({ kind: "file", path });
          }
        }}
        style={{ paddingLeft: `${depth * 14 + 6}px` }}
        className={cn(
          "flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-[13px] outline-none transition-colors",
          "hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
          selected ? "bg-accent font-medium text-foreground" : "text-foreground/85",
        )}
      >
        {isDir ? (
          <>
            <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
            {open ? <FolderOpen className="size-4 shrink-0 text-primary" /> : <Folder className="size-4 shrink-0 text-primary" />}
          </>
        ) : (
          <>
            <span className="w-3.5 shrink-0" />
            <FileIcon name={entry.name} />
          </>
        )}
        <span className="min-w-0 truncate">{entry.name}</span>
      </button>
      {open && <TreeLevel dir={path} hash={entry.hash} depth={depth + 1} state={state} />}
    </li>
  );
}

function TreeLevel({ dir, hash, depth, state }: { dir: string; hash?: string; depth: number; state: TreeState }): React.ReactElement {
  const tree = useTree(hash ? { repo: state.repo, hash } : { repo: state.repo, ref: state.gitRef, path: dir });
  const pad = { paddingLeft: `${depth * 14 + 26}px` };
  if (tree.error) {
    return (
      <p role="none" className="py-1 text-xs text-destructive-foreground" style={pad}>
        {tree.error.message}
      </p>
    );
  }
  if (!tree.data) {
    return (
      <div role="none" className="py-1" style={pad}>
        <LoadingLine label="Loading…" />
      </div>
    );
  }
  if (tree.data.length === 0) {
    return (
      <p role="none" className="py-1 text-xs text-muted-foreground" style={pad}>
        Empty folder
      </p>
    );
  }
  return (
    <ul role={depth === 0 ? "tree" : "group"} aria-label={depth === 0 ? "Files" : undefined} className="flex flex-col">
      {tree.data.map((entry) => (
        <TreeRow key={entry.name} entry={entry} dir={dir} depth={depth} state={state} />
      ))}
    </ul>
  );
}

function FilteredPaths({
  repo,
  gitRef,
  query,
  onPick,
}: {
  repo: string;
  gitRef: string;
  query: string;
  onPick: (path: string) => void;
}): React.ReactElement {
  const paths = useFilePaths({ repo, ref: gitRef, maxEntries: 20_000 });
  if (paths.error) return <p className="px-2 py-1 text-xs text-muted-foreground">{paths.error.message}</p>;
  if (!paths.data) return <LoadingLine label="Listing files…" className="px-2 py-1" />;
  const needle = query.toLowerCase();
  const matches = paths.data.filter((path) => path.toLowerCase().includes(needle)).slice(0, 200);
  if (matches.length === 0) return <p className="px-2 py-1 text-xs text-muted-foreground">No files match.</p>;
  return (
    <ul className="flex flex-col">
      {matches.map((path) => (
        <li key={path}>
          <button
            type="button"
            data-tree-row=""
            onClick={() => onPick(path)}
            title={path}
            className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-[13px] outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          >
            <FileIcon name={path} />
            <span className="min-w-0 truncate">
              <span className="text-muted-foreground">{path.split("/").slice(0, -1).join("/") && `${path.split("/").slice(0, -1).join("/")}/`}</span>
              {path.split("/").pop()}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function moveFocus(event: React.KeyboardEvent<HTMLElement>): void {
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-tree-row]:not(:disabled)")];
  if (rows.length === 0) return;
  const current = rows.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? rows.length - 1
        : Math.min(rows.length - 1, Math.max(0, current + (event.key === "ArrowDown" ? 1 : -1)));
  event.preventDefault();
  rows[next]?.focus();
}

function Breadcrumbs({ repo, path, onSelectDir }: { repo: string; path: string; onSelectDir: (path: string) => void }): React.ReactElement {
  const parts = path ? path.split("/") : [];
  return (
    <nav aria-label="Path" className="flex min-w-0 items-center gap-1 font-mono text-xs">
      <button type="button" onClick={() => onSelectDir("")} className="shrink-0 text-info-foreground hover:underline">
        {repo}
      </button>
      {parts.map((part, index) => {
        const last = index === parts.length - 1;
        const target = parts.slice(0, index + 1).join("/");
        return (
          <React.Fragment key={target}>
            <span className="text-muted-foreground">/</span>
            {last ? (
              <span className="truncate font-medium text-foreground" aria-current="page">
                {part}
              </span>
            ) : (
              <button type="button" onClick={() => onSelectDir(target)} className="shrink-0 text-info-foreground hover:underline">
                {part}
              </button>
            )}
          </React.Fragment>
        );
      })}
    </nav>
  );
}

function DirView({
  repo,
  gitRef,
  selection,
  onSelect,
  onOpenPath,
}: {
  repo: string;
  gitRef: string;
  selection: Extract<Selection, { kind: "dir" }>;
  onSelect: (selection: Selection) => void;
  onOpenPath: (path: string, isDir: boolean) => void;
}): React.ReactElement {
  const tree = useTree(selection.hash ? { repo, hash: selection.hash } : { repo, ref: gitRef, path: selection.path });
  if (tree.error) return <p className="p-6 text-sm text-muted-foreground">Could not list this folder: {tree.error.message}</p>;
  if (!tree.data) return <LoadingLine label="Loading folder…" className="m-4" />;
  const readme = tree.data.find((entry) => entry.type !== "tree" && README_RE.test(entry.name));
  if (readme) {
    const readmePath = joinPath(selection.path, readme.name);
    return <FileView repo={repo} gitRef={gitRef} path={readmePath} mode="preview" onOpenPath={onOpenPath} />;
  }
  if (tree.data.length === 0) return <p className="p-6 text-sm text-muted-foreground">This folder is empty.</p>;
  return (
    <ul className="divide-y">
      {tree.data.map((entry) => {
        const path = joinPath(selection.path, entry.name);
        return (
          <li key={entry.name}>
            <button
              type="button"
              disabled={entry.type === "gitlink"}
              onClick={() => onSelect(entry.type === "tree" ? { kind: "dir", path, hash: entry.hash } : { kind: "file", path })}
              className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-accent/60 disabled:opacity-60"
            >
              {entry.type === "tree" ? <Folder className="size-4 shrink-0 text-primary" /> : <FileIcon name={entry.name} />}
              <span className="truncate">{entry.name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Folder tree on the left (read one folder at a time), file or folder README on the right. */
export function FilesPane({ repo, gitRef }: { repo: string; gitRef: string }): React.ReactElement {
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set());
  const [selected, setSelected] = React.useState<Selection>({ kind: "dir", path: "" });
  const [query, setQuery] = React.useState("");
  const [mode, setMode] = React.useState<FileMode>("preview");

  const toggle = React.useCallback((path: string, open?: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open ?? !prev.has(path)) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  const reveal = React.useCallback((path: string, kind: Selection["kind"]) => {
    setExpanded((prev) => new Set([...prev, ...parentDirs(path), ...(kind === "dir" && path ? [path] : [])]));
    setSelected({ kind, path });
    setMode("preview");
  }, []);

  const select = React.useCallback((selection: Selection) => {
    setSelected(selection);
    setMode("preview");
  }, []);

  const state: TreeState = { repo, gitRef, expanded, selected, toggle, select };
  const isFile = selected.kind === "file";
  const openLink = (path: string, isDir: boolean) => reveal(path, isDir ? "dir" : "file");

  return (
    <div className="flex h-[max(30rem,calc(100svh-15rem))] min-h-0 gap-1 overflow-hidden rounded-2xl bg-card p-1">
      <aside className="flex w-64 shrink-0 flex-col lg:w-72">
        <div className="p-1.5">
          <label className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter files"
              aria-label="Filter files by name"
              className="h-8 w-full rounded-lg border border-input bg-background pr-2 pl-8 text-sm outline-none placeholder:text-muted-foreground/72 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 dark:bg-input/32"
            />
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-1.5" onKeyDown={moveFocus}>
          {query.trim() ? (
            <FilteredPaths repo={repo} gitRef={gitRef} query={query.trim()} onPick={(path) => reveal(path, "file")} />
          ) : (
            <TreeLevel dir="" depth={0} state={state} />
          )}
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-background">
        <div className="flex h-11 shrink-0 items-center gap-3 border-b px-4">
          <Breadcrumbs repo={repo} path={selected.path} onSelectDir={(path) => reveal(path, "dir")} />
          <div className="ml-auto flex items-center gap-3">
            {isFile && <FileMeta repo={repo} gitRef={gitRef} path={selected.path} />}
            {isFile && isMarkdownPath(selected.path) && <FileModeToggle value={mode} onChange={setMode} />}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {selected.kind === "file" ? (
            <FileView
              key={selected.path}
              repo={repo}
              gitRef={gitRef}
              path={selected.path}
              mode={mode}
              onOpenPath={openLink}
            />
          ) : (
            <DirView
              repo={repo}
              gitRef={gitRef}
              selection={selected}
              onSelect={(next) => reveal(next.path, next.kind)}
              onOpenPath={openLink}
            />
          )}
        </div>
      </section>
    </div>
  );
}
