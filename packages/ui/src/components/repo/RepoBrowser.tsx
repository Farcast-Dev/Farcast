import { useRefs } from "@cloudflare/artifacts/react";
import { ArrowLeft, FileCode, FolderGit2, GitCommitHorizontal, GitCompare } from "lucide-react";
import * as React from "react";
import { AgentLogo } from "@/components/AgentIcons";
import { ArtifactsScope, LoadingLine, attemptArtifactsRepo, attemptResultSha } from "@/components/repo/ArtifactsScope";
import { CommitsPane } from "@/components/repo/CommitsPane";
import { ComparePane } from "@/components/repo/ComparePane";
import { FilesPane } from "@/components/repo/FilesPane";
import { RefSelect, refOptions } from "@/components/repo/RefSelect";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import type { MonitorAgentItem } from "@/types";

type RepoTab = "files" | "compare" | "commits";

function BrowserHeader({ agent, repo, onBack }: { agent: MonitorAgentItem; repo: string | null; onBack: () => void }): React.ReactElement {
  return (
    <header className="flex items-start gap-3">
      <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="Back" title="Back">
        <ArrowLeft />
      </Button>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h2 className="flex min-w-0 items-center gap-2 font-semibold text-base tracking-tight">
          <AgentLogo agent={agent.agent} className="size-5 shrink-0" />
          <span className="shrink-0">{agent.agent}</span>
          <span className="text-muted-foreground">·</span>
          <span className="truncate font-mono text-sm">{repo ?? agent.repo}</span>
        </h2>
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="font-mono">{agent.id}</span>
          <span aria-hidden>·</span>
          <span className="font-mono">{agent.resultSha ? `result ${agent.resultSha.slice(0, 7)}` : "no result yet"}</span>
          <span aria-hidden>·</span>
          <span>
            base <span className="font-mono">{agent.branch}</span>
          </span>
          <span aria-hidden>·</span>
          <span className="line-clamp-1 min-w-0 max-w-[60ch] text-foreground/80" title={agent.task}>
            {agent.task}
          </span>
        </p>
      </div>
    </header>
  );
}

function Browser({ agent, repo, isLive }: { agent: MonitorAgentItem; repo: string; isLive: boolean }): React.ReactElement {
  const refs = useRefs({ repo });
  const resultSha = attemptResultSha(agent, isLive);
  const preferred = resultSha ?? "refs/heads/result";
  const [chosen, setChosen] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<RepoTab>("files");

  const noResultBranch = !resultSha && refs.data !== undefined && !refs.data.branches.some((branch) => branch.name === "result");
  const baseRef = refs.data?.defaultBranch ? `refs/heads/${refs.data.defaultBranch}` : "HEAD";
  const gitRef = chosen ?? (noResultBranch ? baseRef : preferred);
  const options = refOptions(refs.data, resultSha);

  if (refs.error) {
    return <p className="text-sm text-muted-foreground">Could not read this repository's branches: {refs.error.message}</p>;
  }
  if (!refs.data) return <LoadingLine label="Loading repository…" />;
  if (refs.data.defaultBranch === null && refs.data.branches.length === 0) {
    return <p className="text-sm text-muted-foreground">This repository has no commits yet.</p>;
  }

  return (
    <Tabs value={tab} onValueChange={(next) => setTab(next === "compare" || next === "commits" ? next : "files")} className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b">
        <TabsList variant="underline" className="-mb-px">
          <TabsTab value="files">
            <FileCode className="size-4" />
            Files
          </TabsTab>
          <TabsTab value="compare">
            <GitCompare className="size-4" />
            Compare
          </TabsTab>
          <TabsTab value="commits">
            <GitCommitHorizontal className="size-4" />
            Commits
          </TabsTab>
        </TabsList>
        <div className="flex items-center gap-2 pb-1.5">
          {noResultBranch && !chosen && (
            <span className="text-xs text-muted-foreground">No result pushed yet; showing the base branch.</span>
          )}
          <RefSelect value={gitRef} options={options} onChange={setChosen} ariaLabel="Branch or tag" />
        </div>
      </div>
      <TabsPanel value="files" keepMounted>
        <FilesPane repo={repo} gitRef={gitRef} />
      </TabsPanel>
      <TabsPanel value="compare">
        <ComparePane repo={repo} head={gitRef} defaultBase={baseRef} options={options} />
      </TabsPanel>
      <TabsPanel value="commits">
        <CommitsPane repo={repo} gitRef={gitRef} />
      </TabsPanel>
    </Tabs>
  );
}

function NeedsArtifacts({ agent }: { agent: MonitorAgentItem }): React.ReactElement {
  return (
    <Empty className="rounded-xl border border-dashed">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FolderGit2 />
        </EmptyMedia>
        <EmptyTitle className="text-base">No Artifacts repository to browse</EmptyTitle>
        <EmptyDescription>
          {agent.handoffMode === "github"
            ? "This attempt handed its work back on a GitHub branch, so open it on GitHub or pull it locally. "
            : "This attempt has no Artifacts repository yet. "}
          The repository browser reads the ephemeral Cloudflare Artifacts repo an attempt gets when its run is launched
          with <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">--handoff artifacts</code>.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

/** Full-width browser for one attempt's Artifacts repo: files, a compare against the base, and history. */
export function RepoBrowser({
  agent,
  isLive,
  onBack,
}: {
  agent: MonitorAgentItem;
  isLive: boolean;
  onBack: () => void;
}): React.ReactElement {
  const repo = attemptArtifactsRepo(agent);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <BrowserHeader agent={agent} repo={repo} onBack={onBack} />
      {repo ? (
        <ArtifactsScope isLive={isLive}>
          <Browser key={`${agent.id}:${repo}`} agent={agent} repo={repo} isLive={isLive} />
        </ArtifactsScope>
      ) : (
        <NeedsArtifacts agent={agent} />
      )}
    </div>
  );
}
