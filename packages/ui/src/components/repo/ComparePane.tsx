import { useCompareBranches } from "@cloudflare/artifacts/react";
import { ArrowLeft } from "lucide-react";
import * as React from "react";
import { LoadingLine } from "@/components/repo/ArtifactsScope";
import { CommitDetail, CommitList } from "@/components/repo/CommitsPane";
import { DiffFileList, DiffLayoutToggle, DiffStats, type DiffLayout } from "@/components/repo/DiffView";
import { RefSelect, refLabel, type RefOption } from "@/components/repo/RefSelect";

/** Pull-request style compare: `head` against its merge base with `base` (the imported base branch by default). */
export function ComparePane({
  repo,
  head,
  defaultBase,
  options,
}: {
  repo: string;
  head: string;
  defaultBase: string;
  options: RefOption[];
}): React.ReactElement {
  const [base, setBase] = React.useState(defaultBase);
  const [layout, setLayout] = React.useState<DiffLayout>("unified");
  const [openCommit, setOpenCommit] = React.useState<string | null>(null);
  const compare = useCompareBranches({ repo, base, head, maxFiles: 100, maxCommits: 200 });
  React.useEffect(() => setOpenCommit(null), [base, head]);

  if (openCommit) return <CommitDetail repo={repo} hash={openCommit} onBack={() => setOpenCommit(null)} />;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <RefSelect value={base} options={options} onChange={setBase} ariaLabel="Base ref" />
        <ArrowLeft className="size-4 text-muted-foreground" aria-hidden />
        <span className="rounded-md bg-muted px-2.5 py-1 font-mono text-xs" title="Change the head with the ref picker above">
          {refLabel(head)}
        </span>
        {compare.data && (
          <span className="ml-auto">
            <DiffStats
              commits={compare.data.commits.length}
              files={compare.data.stats.filesChanged}
              additions={compare.data.stats.additions}
              deletions={compare.data.stats.deletions}
            />
          </span>
        )}
      </div>
      {compare.error ? (
        <p className="text-sm text-muted-foreground">
          {compare.error.isNotFound ? "Nothing to compare: one of these refs has no commits." : `Could not compare: ${compare.error.message}`}
        </p>
      ) : !compare.data ? (
        <LoadingLine label="Comparing…" />
      ) : (
        <>
          <section className="flex flex-col gap-2">
            <h3 className="font-semibold text-sm tracking-tight">Commits only on {refLabel(head)}</h3>
            {compare.data.commits.length === 0 ? (
              <p className="text-xs text-muted-foreground">None: {refLabel(head)} has nothing the base does not.</p>
            ) : (
              <CommitList commits={[...compare.data.commits].reverse()} onOpen={setOpenCommit} />
            )}
          </section>
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <h3 className="font-semibold text-sm tracking-tight">Files changed</h3>
              <DiffLayoutToggle value={layout} onChange={setLayout} />
            </div>
            <DiffFileList
              files={compare.data.files}
              truncated={compare.data.truncated}
              omittedFiles={compare.data.omittedFiles}
              layout={layout}
              defaultOpen
              emptyLabel="No file changes against the base."
            />
          </section>
        </>
      )}
    </div>
  );
}
