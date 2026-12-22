import * as React from "react";
import { loadCampaignTasks } from "@/components/CampaignView";
import { ExpandableText } from "@/components/ExpandableText";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Frame, FramePanel } from "@/components/ui/frame";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { demoTasks } from "@/demo";
import { workflow, type WorkflowRow } from "@/lib/workflow";
import type { CampaignTask, MonitorSnapshot } from "@/types";

interface InboxProps {
  live: boolean;
  snapshot: MonitorSnapshot;
  warning: string | null;
  onSelectRun: (id: string) => void;
  onSelectCampaign: (id: string) => void;
}

type Result = { tasks: CampaignTask[]; error?: string };

function useCampaigns({ snapshot, live }: InboxProps) {
  const [results, setResults] = React.useState(new Map<string, Result & { key: string }>());
  const campaigns = snapshot.campaigns ?? [];
  const keys = campaigns.map(c => JSON.stringify([c.id, c.revision, c.updatedAt]));
  // Campaign status inspects local patches. Load one revision at a time while the inbox is open.
  const index = campaigns.findIndex((c, i) => results.get(c.id)?.key !== keys[i]);
  const id = campaigns[index]?.id;
  const key = keys[index];
  React.useEffect(() => {
    if (!live || !id || !key) return;
    const controller = new AbortController();
    function save(result: Result) {
      if (!controller.signal.aborted && key && id) setResults(prev => new Map(prev).set(id, { key, ...result }));
    }
    void loadCampaignTasks(id, controller.signal).then(
      tasks => save({ tasks }),
      error => save({ tasks: [], error: String(error) }),
    );
    return () => controller.abort();
  }, [id, key, live]);
  const data = campaigns.map((campaign, i) => {
    const stored = results.get(campaign.id);
    const result = stored?.key === keys[i] ? stored : undefined;
    return { campaign, tasks: live ? result?.tasks ?? [] : demoTasks, error: result?.error };
  });
  function retry() {
    setResults(prev => new Map([...prev].filter(([, result]) => !result.error)));
  }
  return { data, loading: live && (index >= 0 || !snapshot.updatedAt), retry };
}

function Row({ row, onSelectRun, onSelectCampaign }: Pick<InboxProps, "onSelectRun" | "onSelectCampaign"> & { row: WorkflowRow }) {
  const { campaignId, runId, at } = row;
  return (
    <li className="flex min-w-0 flex-col gap-2 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {at !== undefined && <time dateTime={new Date(at).toISOString()} className="tabular-nums">{new Date(at).toLocaleString()}</time>}
        <Badge variant={row.priority === 0 ? "error" : row.priority === 1 ? "warning" : "secondary"}>{row.label}</Badge>
        {row.agent && <span>{row.agent}</span>}
        {row.taskKey && <code>Task {row.taskKey}</code>}
        {campaignId && <Button variant="ghost" size="sm" onClick={() => onSelectCampaign(campaignId)}>Campaign {campaignId}</Button>}
        {runId && <Button variant="outline" size="sm" onClick={() => onSelectRun(runId)}>Run {runId}</Button>}
      </div>
      <div className="font-medium"><ExpandableText text={row.title} /></div>
      {row.detail && <div className="text-muted-foreground"><ExpandableText text={row.detail} /></div>}
    </li>
  );
}

export function InboxView(props: InboxProps) {
  const { data, loading, retry } = useCampaigns(props);
  const { inbox, timeline, healthy } = workflow(props.snapshot, data);
  const [query, setQuery] = React.useState("");
  const errors = data.filter(item => item.error);
  const incomplete = loading || errors.length > 0 || props.warning;
  const filter = query.trim().toLowerCase();
  const panels = [
    { title: "Next steps", rows: inbox, empty: "No pending actions in the current snapshot." },
    { title: "Workflow timeline", rows: timeline, empty: "No recent events or verification checks." },
  ].map(panel => ({ ...panel, rows: panel.rows.filter(row =>
    [row.campaignId, row.taskKey, row.runId, row.agent, row.title, row.label].some(value => value?.toLowerCase().includes(filter))) }));
  return (
    <div className="flex min-w-0 flex-col gap-4 text-sm [overflow-wrap:anywhere]">
      <header className="flex flex-col gap-1">
        <h1 className="font-heading text-2xl font-semibold tracking-tight">Inbox</h1>
        <p className="text-muted-foreground">Recent runs and campaign tasks. Open a run or campaign for details. Take action from the CLI.</p>
        {healthy > 0 && <p className="text-muted-foreground">Healthy post-merge checks: {healthy}</p>}
      </header>
      {props.warning && <p role="alert" className="text-warning-foreground">{props.warning}</p>}
      {loading && <p role="status">Loading workflow details…</p>}
      {errors.length > 0 && <div role="alert">
        {errors.map(({ campaign, error }) => <p key={campaign.id}>Campaign {campaign.id}: {error}</p>)}
        <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
      </div>}
      <input type="search" aria-label="Filter inbox and timeline" placeholder="Filter by task, run, campaign or agent"
        value={query} onChange={e => setQuery(e.target.value)} className="w-full rounded-lg border bg-background px-3 py-2 sm:max-w-sm" />
      <Tabs defaultValue="Next steps" className="gap-4">
        <TabsList aria-label="Inbox views">
          {panels.map(({ title, rows }) => <TabsTab key={title} value={title}>{title} ({rows.length})</TabsTab>)}
        </TabsList>
        {panels.map(({ title, rows, empty }) => (
          <TabsPanel key={title} value={title}>
            {rows.length ? <Frame><FramePanel>
              <ol aria-label={title} className="divide-y">
                {rows.map((row, i) => <Row key={`${row.runId}:${row.campaignId}:${row.taskKey}:${row.at}:${i}`}
                  row={row} onSelectCampaign={props.onSelectCampaign} onSelectRun={props.onSelectRun} />)}
              </ol>
            </FramePanel></Frame> : !incomplete && <p className="py-8 text-center text-muted-foreground">{filter ? "No matching entries." : empty}</p>}
          </TabsPanel>
        ))}
      </Tabs>
    </div>
  );
}
