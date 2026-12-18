import type { ArtifactCommit } from "@cloudflare/artifacts";
import { useCommitDiff, useCommits } from "@cloudflare/artifacts/react";
import { ArrowLeft, GitCommitHorizontal } from "lucide-react";
import * as React from "react";
import { LoadingLine } from "@/components/repo/ArtifactsScope";
import { DiffFileList, DiffLayoutToggle, DiffStats, type DiffLayout } from "@/components/repo/DiffView";
import { Button } from "@/components/ui/button";
import { formatAge } from "@/lib/format";

function firstLine(message: string): string {
  return message.split("\n", 1)[0] ?? "";
}

function CommitByline({ commit }: { commit: ArtifactCommit }): React.ReactElement {
  return (
    <span className="truncate text-xs text-muted-foreground">
      {commit.author.name} committed{" "}
      <time dateTime={commit.authoredAt} title={new Date(commit.authoredAt).toLocaleString()}>
        {formatAge(commit.authoredAt, Date.now())}
      </time>
    </span>
  );
}

/** A list of commits that opens one on click; used by both Commits and Compare. */
export function CommitList({
  commits,
  onOpen,
}: {
  commits: ReadonlyArray<ArtifactCommit>;
  onOpen: (hash: string) => void;
}): React.ReactElement {
  return (
    <ul className="divide-y divide-background overflow-hidden rounded-2xl bg-card">
      {commits.map((commit) => (
        <li key={commit.hash}>
          <button
            type="button"
            onClick={() => onOpen(commit.hash)}
            className="flex w-full items-center gap-3 px-4 py-2.5 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
          >
            <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium text-foreground">{firstLine(commit.message)}</span>
              <CommitByline commit={commit} />
            </span>
            <code className="shrink-0 rounded-sm bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {commit.hash.slice(0, 7)}
            </code>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function CommitDetail({ repo, hash, onBack }: { repo: string; hash: string; onBack: () => void }): React.ReactElement {
  const diff = useCommitDiff({ repo, hash, maxFiles: 100 });
  const [layout, setLayout] = React.useState<DiffLayout>("unified");
  return (
    <div className="flex flex-col gap-3">
      <div>
        <Button variant="ghost" size="xs" onClick={onBack}>
          <ArrowLeft />
          Back
        </Button>
      </div>
      {diff.error ? (
        <p className="text-sm text-muted-foreground">Could not load this commit: {diff.error.message}</p>
      ) : !diff.data ? (
        <LoadingLine label="Loading commit…" />
      ) : (
        <>
          <div className="rounded-2xl bg-card p-4">
            <p className="font-semibold text-sm">{firstLine(diff.data.commit.message)}</p>
            {diff.data.commit.message.includes("\n") && (
              <pre className="mt-2 font-sans text-xs whitespace-pre-wrap text-muted-foreground">
                {diff.data.commit.message.slice(diff.data.commit.message.indexOf("\n") + 1).trim()}
              </pre>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
              <CommitByline commit={diff.data.commit} />
              <code className="font-mono text-[11px] text-muted-foreground">{diff.data.commit.hash}</code>
              {diff.data.parent && (
                <span className="font-mono text-[11px] text-muted-foreground">parent {diff.data.parent.hash.slice(0, 7)}</span>
              )}
            </div>
          </div>
          {diff.data.parentMissing && (
            <p className="text-xs text-muted-foreground">The parent of this commit is not stored here (a shallow import), so every file shows as added.</p>
          )}
          <div className="flex items-center justify-between gap-3">
            <DiffStats files={diff.data.stats.filesChanged} additions={diff.data.stats.additions} deletions={diff.data.stats.deletions} />
            <DiffLayoutToggle value={layout} onChange={setLayout} />
          </div>
          <DiffFileList
            files={diff.data.files}
            truncated={diff.data.truncated}
            omittedFiles={diff.data.omittedFiles}
            layout={layout}
            defaultOpen
          />
        </>
      )}
    </div>
  );
}

function History({ repo, gitRef, onOpen }: { repo: string; gitRef: string; onOpen: (hash: string) => void }): React.ReactElement {
  const commits = useCommits({ repo, ref: gitRef, limit: 30 });
  if (commits.error && !commits.data) {
    return <p className="text-sm text-muted-foreground">Could not load history: {commits.error.message}</p>;
  }
  if (!commits.data) return <LoadingLine label="Loading commits…" />;
  if (commits.data.items.length === 0) return <p className="text-sm text-muted-foreground">No commits on this ref.</p>;
  return (
    <div className="flex flex-col gap-3">
      <CommitList commits={commits.data.items} onOpen={onOpen} />
      {commits.error && <p className="text-xs text-destructive-foreground">{commits.error.message}</p>}
      {commits.data.hasMore && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={commits.loadOlder} loading={commits.isFetching} disabled={commits.isPreviousData}>
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}

export function CommitsPane({ repo, gitRef }: { repo: string; gitRef: string }): React.ReactElement {
  const [open, setOpen] = React.useState<string | null>(null);
  React.useEffect(() => setOpen(null), [gitRef]);
  return open ? (
    <CommitDetail repo={repo} hash={open} onBack={() => setOpen(null)} />
  ) : (
    <History repo={repo} gitRef={gitRef} onOpen={setOpen} />
  );
}
