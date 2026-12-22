import * as React from "react";
import { ArrowUpRight, GitBranch } from "lucide-react";
import { AgentLogo } from "@/components/AgentIcons";
import { ExpandableText } from "@/components/ExpandableText";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { demoTasks } from "@/demo";
import type { CampaignSummary, CampaignTask } from "@/types";

interface CampaignViewProps {
  campaigns: CampaignSummary[];
  live: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onSelectRun: (id: string) => void;
  warning: string | null;
}

const decisions: Record<string, string> = {
  ship: "Consider shipping", hold: "Hold", fix: "Request fixes", drop: "Consider dropping",
  review: "Request review", verify: "Run verification", pull: "Pull result",
};

function priority(task: CampaignTask): number {
  if (task.status.includes("uncertain")) return 0;
  if (["manual", "needs_input", "stale", "stopped", "failed"].includes(task.status)) return 1;
  if (task.error || task.decision === "fix") return 2;
  if (task.evidence && !task.evidence.eligible) return 3;
  if (task.overlaps.length) return 4;
  return task.decision === "ship" ? 6 : 5;
}

function Benchmark({ sample, current }: {
  sample: NonNullable<NonNullable<CampaignTask["evidence"]>["benchmark"]>;
  current: boolean;
}) {
  const fastestBefore = Math.min(...sample.before);
  const slowestBefore = Math.max(...sample.before);
  const fastestAfter = Math.min(...sample.after);
  const slowestAfter = Math.max(...sample.after);
  if (!sample.before.length || !sample.after.length) return null;
  return (
    <details className="text-xs tabular-nums">
      <summary className="cursor-pointer font-medium">
        Benchmark · {sample.direction}{!current && " · historical"}
        <span className="ml-2 font-normal text-muted-foreground">
          {fastestBefore}–{slowestBefore} ms → {fastestAfter}–{slowestAfter} ms
        </span>
      </summary>
      <p className="mt-2">Baseline {sample.before.join(", ")} ms · Candidate {sample.after.join(", ")} ms</p>
    </details>
  );
}

function TaskRow({ task, campaign, onSelectRun }: {
  task: CampaignTask;
  campaign: CampaignSummary;
  onSelectRun: CampaignViewProps["onSelectRun"];
}) {
  const evidence = task.evidence;
  const current = evidence?.eligible && evidence.headSha === task.headSha &&
    (!evidence.baseSha || evidence.baseSha === campaign.baseSha);
  const benchmark = evidence?.benchmark;
  const runId = task.runId;
  return (
    <li className="flex min-w-0 flex-col gap-2 p-4 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <AgentLogo agent={task.agent} className="size-4" />
        <span className="capitalize">{task.agent}</span>
        <code>{task.key}</code>
        <Badge variant={task.error ? "error" : "secondary"}>{task.status.replaceAll("_", " ")}</Badge>
        {task.headSha && <code title={task.headSha}>{task.headSha.slice(0, 8)}</code>}
        {runId && (
          <Button variant="ghost" size="xs" className="ml-auto" onClick={() => onSelectRun(runId)}>
            Run {runId.slice(0, 8)} <ArrowUpRight />
          </Button>
        )}
      </div>
      <div className="font-medium"><ExpandableText text={task.task} label="View full brief" /></div>
      {task.status === "manual" && <p>Start the prepared session in your terminal.</p>}
      {task.status === "needs_input" && <p>Open the agent session to provide input.</p>}
      {task.error && <div className="text-destructive-foreground"><ExpandableText text={task.error} /></div>}
      {task.overlaps.length > 0 && (
        <div className="text-warning-foreground"><ExpandableText text={`Overlaps with ${task.overlaps.join(", ")}`} /></div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {task.decision !== "pending" && (
          <Badge variant={task.decision === "ship" && current ? "success" : "info"}>
            {task.decision === "ship" && !current ? "Check evidence" : decisions[task.decision] ?? task.decision}
          </Badge>
        )}
        <span className="text-xs text-muted-foreground">
          {evidence ? `${evidence.profile} · ${evidence.status}${current ? " · eligible" : " · ineligible"}` : "No verification"}
        </span>
      </div>
      {benchmark && <Benchmark sample={benchmark} current={Boolean(current)} />}
      {evidence?.steps && evidence.steps.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer">Verification steps · {evidence.headSha.slice(0, 8)}</summary>
          <ol className="mt-2 list-inside list-decimal space-y-1 tabular-nums">
            {evidence.steps.map((step, index) => (
              <li key={index}>{step.platform ?? "Modal"} · Exit {step.exitCode} · {step.durationMs} ms</li>
            ))}
          </ol>
        </details>
      )}
      {task.history && task.history.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer">Recent checks ({task.history.length})</summary>
          <ul className="mt-2 space-y-1">
            {task.history.map((job, i) => (
              <li key={i}>{job.mode} · {job.profile} · {job.status} · {job.members.map(sha => sha.slice(0, 8)).join(" + ")} · {job.started}</li>
            ))}
          </ul>
        </details>
      )}
      {task.prUrl && <span className="text-xs">Drafted PR · {task.prUrl}</span>}
      {task.reviews.map((r, index) => (
        <details key={index} className="text-xs">
          <summary className="cursor-pointer font-medium">
            {r.reviewer} · {r.recommendation} · {r.win} benefit · {r.risk} risk
            {!r.complete && " · partial review"}
            {(r.headSha !== task.headSha || r.baseSha !== campaign.baseSha) && " · outdated"}
          </summary>
          <div className="mt-2 whitespace-pre-wrap text-muted-foreground">{r.findings}</div>
        </details>
      ))}
    </li>
  );
}

export function CampaignTasks({ campaign, tasks, onSelectRun, refreshing }: {
  refreshing?: boolean;
  campaign: CampaignSummary;
  tasks: CampaignTask[];
  onSelectRun: CampaignViewProps["onSelectRun"];
}) {
  const inbox = tasks.filter((task) => task.decision !== "pending" || task.error || priority(task) < 2)
    .sort((a, b) => priority(a) - priority(b));
  const panels = [
    { title: "Inbox", rows: inbox, empty: "No decisions pending." },
    { title: "Tasks", rows: tasks, empty: "No tasks have been added." },
    { title: "Evidence", rows: tasks.filter((t) => t.evidence || t.history?.length || t.reviews.length), empty: "No checks or reviews recorded." },
    { title: "Impact", rows: tasks.filter((t) => t.evidence?.benchmark || t.reviews.some((r) => r.complete && r.headSha === t.headSha && r.baseSha === campaign.baseSha)),
      empty: "No benchmarks or current reviews yet." },
  ];
  return (
    <Tabs defaultValue={inbox.length ? "Inbox" : "Tasks"} className="gap-4" aria-busy={refreshing}>
      <TabsList aria-label="Campaign views" className="w-full">
        {panels.map(({ title, rows }) => (
          <TabsTab key={title} value={title} className="min-h-9 px-1 text-xs">
            {title} <span className="hidden sm:inline tabular-nums">{rows.length}</span>
          </TabsTab>
        ))}
      </TabsList>
      {panels.map(({ title, rows, empty }) => (
        <TabsPanel key={title} value={title}>
          {refreshing ? <p role="status" className="text-sm text-muted-foreground">Updating tasks…</p> : rows.length ? (
            <ul className="divide-y rounded-xl border">
              {rows.map((task) => <TaskRow key={task.key} task={task} campaign={campaign} onSelectRun={onSelectRun} />)}
            </ul>
          ) : <p className="py-8 text-center text-sm text-muted-foreground">{empty}</p>}
        </TabsPanel>
      ))}
    </Tabs>
  );
}

export async function loadCampaignTasks(id: string, signal: AbortSignal) {
  const res = await fetch(`/api/campaign?id=${encodeURIComponent(id)}`, {
    cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  const body = await res.json() as { tasks?: CampaignTask[]; error?: string };
  if (!res.ok || !Array.isArray(body.tasks)) throw new Error(body.error ?? "Unable to load campaign.");
  return body.tasks;
}

function CampaignDetails({ campaign, live, onSelectRun }: {
  campaign: CampaignSummary;
  live: boolean;
  onSelectRun: CampaignViewProps["onSelectRun"];
}) {
  const [result, setResult] = React.useState<{ revision: string; tasks?: CampaignTask[]; error?: string }>();
  const [retry, setRetry] = React.useState(0);
  const revision = JSON.stringify(campaign);
  React.useEffect(() => {
    if (!live) return;
    const controller = new AbortController();
    async function load() {
      try {
        const tasks = await loadCampaignTasks(campaign.id, controller.signal);
        if (!controller.signal.aborted) setResult({ revision, tasks });
      } catch (err) {
        if (!controller.signal.aborted) setResult({ revision, error: String(err) });
      }
    }
    void load();
    return () => controller.abort();
  }, [live, campaign.id, revision, retry]);

  if (live && result?.revision === revision && result.error) {
    return <div role="alert" className="text-sm">{result.error} <Button size="xs" variant="outline"
      onClick={() => { setResult(undefined); setRetry(retry + 1); }}>Retry</Button></div>;
  }
  const tasks = live ? result?.tasks : demoTasks;
  return tasks ? <CampaignTasks refreshing={live && result?.revision !== revision} campaign={campaign} tasks={tasks} onSelectRun={onSelectRun} /> :
    <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>;
}

export function CampaignView({ campaigns, selectedId, live, onSelect, onSelectRun, warning }: CampaignViewProps) {
  const campaign = campaigns.find((c) => c.id === selectedId) ?? campaigns[0];
  const activeId = campaign?.id;
  React.useEffect(() => {
    if (live && activeId && selectedId !== activeId) onSelect(activeId);
  }, [activeId, live, onSelect, selectedId]);
  return (
    <div className="flex min-w-0 flex-col gap-6 [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-heading font-semibold text-2xl tracking-tight">Campaigns</h1>
        {campaign && (
          <select aria-label="Select campaign" className="max-w-full truncate rounded-lg border bg-background px-3 py-2 text-sm"
            value={campaign.id} onChange={(event) => onSelect(event.target.value)}>
            {campaigns.map((item) => <option key={item.id} value={item.id}>{item.id} · {item.objective}</option>)}
          </select>
        )}
      </header>
      {warning && <p role="alert" className="text-sm text-warning-foreground">{warning}</p>}
      {campaign ? (
        <>
          <section className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <GitBranch className="size-4" /> {campaign.repo} · {campaign.base} {campaign.profile && <Badge variant="outline">{campaign.profile}</Badge>}
              <code title={campaign.baseSha}>{campaign.baseSha.slice(0, 8)}</code>
              <Badge variant={campaign.paused ? "warning" : "secondary"}>{campaign.cancelled ? "Cancelled" : campaign.paused ? "Paused" : campaign.active ? "Active" : "Idle"}</Badge>
              {campaign.automation && <Badge variant="outline">{campaign.automation}</Badge>}
              {campaign.maxCalls && <span>{campaign.calls}/{campaign.maxCalls} submissions</span>}
              {campaign.sealed && <Badge variant="outline">Sealed</Badge>}
            </div>
            {campaign.baseChanged && <p role="alert" className="text-sm">Base branch changed. Start a new campaign to verify against the current base.</p>}
            <h2 className="font-semibold text-lg">{campaign.objective}</h2>
            <p className="text-sm text-muted-foreground tabular-nums">
              {campaign.total}/{campaign.maxTasks} tasks · {campaign.active}/{campaign.maxActive} active · {campaign.queued} queued · {campaign.blocked} blocked · {campaign.done} done
            </p>
          </section>
          <CampaignDetails key={`${live}-${campaign.id}`} campaign={campaign} live={live} onSelectRun={onSelectRun} />
        </>
      ) : <p className="text-sm text-muted-foreground">Create a campaign with the Farcast CLI or MCP to track independent tasks here.</p>}
    </div>
  );
}
