import { useCompareBranches } from "@cloudflare/artifacts/react";
import type * as React from "react";
import { ArtifactsScope, LoadingLine, attemptArtifactsRepo, attemptHeadRef } from "@/components/repo/ArtifactsScope";
import { DiffFileList, DiffStats } from "@/components/repo/DiffView";
import type { MonitorAgentItem } from "@/types";

function ChangesBody({ repo, head }: { repo: string; head: string }): React.ReactElement {
  // `HEAD` is the imported base branch; `head` is what the agent pushed to `result`.
  const compare = useCompareBranches({ repo, base: "HEAD", head, maxFiles: 100, maxCommits: 200 });
  if (compare.error) {
    return <p className="text-xs text-muted-foreground">Could not load changes: {compare.error.message}</p>;
  }
  if (!compare.data) return <LoadingLine label="Loading changes…" />;
  const { stats, files, commits, truncated, omittedFiles } = compare.data;
  return (
    <div className="flex flex-col gap-2">
      <DiffStats
        commits={commits.length}
        files={stats.filesChanged}
        additions={stats.additions}
        deletions={stats.deletions}
      />
      <DiffFileList
        files={files}
        truncated={truncated}
        omittedFiles={omittedFiles}
        emptyLabel="No file changes against the base branch."
      />
    </div>
  );
}

/** What an Artifacts-handoff attempt pushed, diffed against its base branch. */
export function AttemptChanges({ agent, isLive }: { agent: MonitorAgentItem; isLive: boolean }): React.ReactElement | null {
  const repo = attemptArtifactsRepo(agent);
  if (!repo || !agent.resultSha) return null;
  return (
    <div>
      <h4 className="mb-2 font-semibold text-sm tracking-tight">Changes</h4>
      <ArtifactsScope isLive={isLive}>
        <ChangesBody repo={repo} head={attemptHeadRef(agent, isLive)} />
      </ArtifactsScope>
    </div>
  );
}
