import type { ArtifactsClient } from "@cloudflare/artifacts";
import { ArtifactsProvider } from "@cloudflare/artifacts/react";
import * as React from "react";
import { Spinner } from "@/components/ui/spinner";
import { DEMO_ARTIFACTS_NAMESPACE, createDemoArtifactsClient } from "@/lib/demo-artifacts";
import { cn } from "@/lib/utils";
import type { MonitorAgentItem } from "@/types";

type ArtifactsConfig = { available: true; namespace: string } | { available: false; reason: string };

let configRequest: Promise<ArtifactsConfig> | null = null;

function fetchArtifactsConfig(): Promise<ArtifactsConfig> {
  configRequest ??= fetch("/api/artifacts-config", { cache: "no-store" })
    .then((res) => (res.ok ? (res.json() as Promise<ArtifactsConfig>) : { available: false as const, reason: `HTTP ${res.status}` }))
    .catch((err: unknown) => {
      configRequest = null;
      return { available: false as const, reason: err instanceof Error ? err.message : String(err) };
    });
  return configRequest;
}

let demoClient: ArtifactsClient | null = null;

/** The attempt repo's browsable repo name, or null when the attempt did not hand off through Artifacts. */
export function attemptArtifactsRepo(agent: MonitorAgentItem): string | null {
  return agent.handoffMode === "artifacts" && agent.artifactsRepo ? agent.artifactsRepo : null;
}

/** The recorded result commit, when live (the demo attempts' SHAs are made up). */
export function attemptResultSha(agent: MonitorAgentItem, isLive: boolean): string | null {
  return isLive && agent.resultSha && /^[0-9a-f]{40}$/i.test(agent.resultSha) ? agent.resultSha : null;
}

/** What the agent pushed: the recorded result commit, else the `result` branch. */
export function attemptHeadRef(agent: MonitorAgentItem, isLive: boolean): string {
  return attemptResultSha(agent, isLive) ?? "result";
}

export function LoadingLine({ label, className }: { label: string; className?: string }): React.ReactElement {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
      <Spinner className="size-3.5" />
      {label}
    </span>
  );
}

function LiveScope({ children }: { children: React.ReactNode }): React.ReactElement {
  const config = React.use(fetchArtifactsConfig());
  if (!config.available) {
    return <p className="text-xs text-muted-foreground">{config.reason}</p>;
  }
  return (
    <ArtifactsProvider baseUrl="/api/artifacts" namespace={config.namespace}>
      {children}
    </ArtifactsProvider>
  );
}

function DemoScope({ children }: { children: React.ReactNode }): React.ReactElement {
  demoClient ??= createDemoArtifactsClient();
  return (
    <ArtifactsProvider client={demoClient} namespace={DEMO_ARTIFACTS_NAMESPACE}>
      {children}
    </ArtifactsProvider>
  );
}

/** Artifacts hooks for the monitor: the read-only `/api/artifacts` proxy when live, the in-memory demo repos otherwise. */
export function ArtifactsScope({ isLive, children }: { isLive: boolean; children: React.ReactNode }): React.ReactElement {
  return (
    <React.Suspense fallback={<LoadingLine label="Loading…" />}>
      {isLive ? <LiveScope>{children}</LiveScope> : <DemoScope>{children}</DemoScope>}
    </React.Suspense>
  );
}
