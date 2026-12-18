import {
  AlertCircle,
  BookMarked,
  Check,
  Copy,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Package,
  Timer,
} from "lucide-react";
import * as React from "react";
import { AgentLogo } from "@/components/AgentIcons";
import { AttemptChanges } from "@/components/AttemptChanges";
import { attemptArtifactsRepo } from "@/components/repo/ArtifactsScope";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import {
  STATUS_META,
  attemptEndAt,
  formatClock,
  formatElapsed,
  resolveRemoteSessionUrl,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import type {
  MonitorAgentItem,
  MonitorEventItem,
  RunDetailsApiResponse,
} from "@/types";

export interface AgentInspectorDialogProps {
  agent: MonitorAgentItem | null;
  events: MonitorEventItem[];
  isLive: boolean;
  nowMs: number;
  updatedAt: number;
  paused: boolean;
  onClose: () => void;
  /** Opens the attempt's Artifacts repo in the full-width repository browser. */
  onBrowseRepo?: (agent: MonitorAgentItem) => void;
}

function CopyButton({ value, label }: { value: string; label: string }): React.ReactElement {
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Clipboard may be restricted in sandboxed previews.
    }
  };

  return (
    <Button
      variant="ghost"
      size="icon-xs"
      onClick={handleCopy}
      aria-label={`Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
    >
      {copied ? <Check className="text-success-foreground" /> : <Copy />}
    </Button>
  );
}

// One request per opened attempt; cleared when the dialog closes so reopening fetches a fresh tail.
const logTailCache = new Map<string, Promise<string | null>>();

function fetchLogTail(agent: MonitorAgentItem): Promise<string | null> {
  const key = `${agent.runId}:${agent.id}`;
  let pending = logTailCache.get(key);
  if (!pending) {
    pending = fetch(`/api/runs/${encodeURIComponent(agent.runId)}`, { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<RunDetailsApiResponse>) : null))
      .then((payload) => {
        const match = payload?.logs?.attempts?.find(
          (item) => item.attemptId === agent.id || item.agent === agent.agentKey,
        );
        return match?.lastOutput ?? null;
      })
      .catch(() => null);
    logTailCache.set(key, pending);
  }
  return pending;
}

function LogTailBody({ agent }: { agent: MonitorAgentItem }): React.ReactElement {
  const logTail = React.use(fetchLogTail(agent));
  if (!logTail) {
    return <p className="text-xs text-muted-foreground">No captured log output available yet.</p>;
  }
  return (
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-background p-3 font-mono text-[11px] text-foreground/90 leading-relaxed">
      {logTail}
    </pre>
  );
}

function LogTail({ agent }: { agent: MonitorAgentItem }): React.ReactElement {
  return (
    <div>
      <h4 className="mb-2 font-semibold text-sm tracking-tight">Redacted log tail</h4>
      <React.Suspense
        fallback={
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            Loading…
          </span>
        }
      >
        <LogTailBody agent={agent} />
      </React.Suspense>
    </div>
  );
}

function MetadataField({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div className="min-w-0">
      <div className="text-muted-foreground">{label}</div>
      <div className="mt-0.5 flex items-center gap-1 font-mono text-foreground">{children}</div>
    </div>
  );
}

function MetadataGrid({ agent }: { agent: MonitorAgentItem }): React.ReactElement {
  return (
    <div className="grid grid-cols-1 gap-3 rounded-xl bg-background p-4 text-xs sm:grid-cols-2">
      <MetadataField label="Session ID">
        <span className="truncate">{agent.sessionId ?? "—"}</span>
        {agent.sessionId && <CopyButton value={agent.sessionId} label="session ID" />}
      </MetadataField>
      {agent.awaitingAttach && (
        <MetadataField label="Optional attach">
          <span className="truncate">farcast attach {agent.runId} &lt;session-url&gt;</span>
        </MetadataField>
      )}
      <MetadataField label="Artifacts repo">
        <span className="truncate">{agent.artifactsRepo ?? "—"}</span>
      </MetadataField>
      <MetadataField label="Result SHA">
        <GitCommitHorizontal className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{agent.resultSha ? agent.resultSha.slice(0, 12) : "—"}</span>
        {agent.resultSha && <CopyButton value={agent.resultSha} label="result SHA" />}
      </MetadataField>
      <MetadataField label="Worktree path">
        <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">{agent.worktreePath ?? "Not pulled yet"}</span>
        {agent.worktreePath && <CopyButton value={agent.worktreePath} label="worktree path" />}
      </MetadataField>
    </div>
  );
}

function ExternalLinks({
  agent,
  onBrowseRepo,
}: {
  agent: MonitorAgentItem;
  onBrowseRepo?: (agent: MonitorAgentItem) => void;
}): React.ReactElement {
  const remoteUrl = resolveRemoteSessionUrl(agent);
  return (
    <div className="flex flex-wrap gap-2">
      {onBrowseRepo && attemptArtifactsRepo(agent) && (
        <Button variant="outline" size="sm" onClick={() => onBrowseRepo(agent)}>
          <FolderGit2 />
          Browse repository
        </Button>
      )}
      {remoteUrl && (
        <Button
          variant="outline"
          size="sm"
          render={<a href={remoteUrl} target="_blank" rel="noopener noreferrer" aria-label="Open remote session" />}
        >
          <ExternalLink />
          Open remote session
        </Button>
      )}
      {agent.prUrl && (
        <Button
          variant="outline"
          size="sm"
          render={<a href={agent.prUrl} target="_blank" rel="noopener noreferrer" aria-label="View pull request" />}
        >
          <GitPullRequest />
          View Pull Request
        </Button>
      )}
    </div>
  );
}

function SessionTimeline({ agent, events }: { agent: MonitorAgentItem; events: MonitorEventItem[] }): React.ReactElement {
  const sessionEvents = events.filter(
    (ev) => ev.id === agent.id || (ev.runId === agent.runId && ev.actor.toLowerCase() === agent.agent.toLowerCase()),
  );
  return (
    <div>
      <h4 className="mb-2.5 font-semibold text-sm tracking-tight">Session activity</h4>
      {sessionEvents.length === 0 ? (
        <p className="text-xs text-muted-foreground">No recorded events for this attempt yet.</p>
      ) : (
        <div className="divide-y overflow-hidden rounded-xl bg-background">
          {sessionEvents.map((ev) => (
            <div key={`${ev.id}-${ev.at}-${ev.kind}-${ev.text}`} className="flex items-start gap-3 px-3 py-2.5 text-xs">
              <time className="shrink-0 font-mono text-muted-foreground tabular-nums">{formatClock(ev.at)}</time>
              <p className="min-w-0 flex-1 text-foreground/90 break-words">{ev.text}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function InspectorHeader({ agent, elapsed }: { agent: MonitorAgentItem; elapsed: string }): React.ReactElement {
  const meta = STATUS_META[agent.status];
  return (
    <DialogHeader>
      <div className="flex flex-wrap items-center gap-2.5 pr-8">
        <AgentLogo agent={agent.agent} className="size-6 shrink-0" />
        <DialogTitle className="text-lg">
          {agent.agent}
          <span className="ml-2 font-mono font-normal text-sm text-muted-foreground">· {agent.id}</span>
        </DialogTitle>
        <Badge variant={meta.badgeVariant}>
          <span className={cn("size-1.5 rounded-full", meta.dotClass)} />
          {meta.label}
        </Badge>
      </div>
      <DialogDescription className="text-foreground/90">{agent.task}</DialogDescription>
      <div className="flex flex-wrap items-center gap-3 pt-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <BookMarked className="size-3.5" />
          {agent.repo}
        </span>
        <span className="inline-flex items-center gap-1">
          <GitBranch className="size-3.5" />
          {agent.branch}
        </span>
        <span className="inline-flex items-center gap-1 capitalize">
          <Package className="size-3.5" />
          {agent.handoffMode} handoff
        </span>
        <span className="inline-flex items-center gap-1 font-mono tabular-nums">
          <Timer className="size-3.5" />
          {elapsed}
        </span>
      </div>
    </DialogHeader>
  );
}

export function AgentInspectorDialog({
  agent,
  events,
  isLive,
  nowMs,
  updatedAt,
  paused,
  onClose,
  onBrowseRepo,
}: AgentInspectorDialogProps): React.ReactElement {
  const handleOpenChange = (open: boolean) => {
    if (open) return;
    logTailCache.clear();
    onClose();
  };

  return (
    <Dialog open={agent !== null} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-2xl">
        {agent && (
          <>
            <InspectorHeader
              agent={agent}
              elapsed={formatElapsed(agent.startedAt, attemptEndAt(agent, paused, nowMs, updatedAt))}
            />
            <DialogPanel className="flex flex-col gap-4">
              {agent.error && (
                <Alert variant="error">
                  <AlertCircle />
                  <AlertTitle>Attempt error</AlertTitle>
                  <AlertDescription className="font-mono text-xs break-words">{agent.error}</AlertDescription>
                </Alert>
              )}
              <MetadataGrid agent={agent} />
              <ExternalLinks agent={agent} onBrowseRepo={onBrowseRepo} />
              <AttemptChanges agent={agent} isLive={isLive} />
              <Separator />
              <SessionTimeline agent={agent} events={events} />
              {isLive && <LogTail agent={agent} />}
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" size="sm" />}>Close</DialogClose>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
