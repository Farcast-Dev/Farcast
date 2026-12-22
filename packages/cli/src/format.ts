import {
  EXIT_CODE,
  FarcastError,
  type AdapterStatusResult,
  type AttemptLinks,
  type AttemptRecord,
  type AttemptStatus,
  type CleanResult,
  type CompareResult,
  type DoctorResult,
  type EventRecord,
  type ExecVerdict,
  type ExitCode,
  type GcResult,
  type LogsResult,
  type PullResult,
  type RunWithAttempts,
  type ShipResult,
  type StatusResult,
} from "../../core/src/types.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { redactSecrets } from "../../core/src/redact.ts";

export type FollowupResult = Awaited<ReturnType<FarcastServiceApi["followup"]>>;
export type StopResult = Awaited<ReturnType<FarcastServiceApi["stop"]>>;

export function formatJson(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

/**
 * Formats an ISO timestamp as a compact relative age like `12s`, `5m`, `2h`, `3d`.
 */
export function formatRelativeAge(isoTimestamp: string | null | undefined, nowMs: number = Date.now()): string {
  if (!isoTimestamp) return "-";
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return "-";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}

export function formatStatusBadge(status: AttemptStatus | AdapterStatusResult["state"]): string {
  switch (status) {
    case "done":
      return "[DONE]";
    case "running":
      return "[RUNNING]";
    case "queued":
      return "[QUEUED]";
    case "failed":
      return "[FAILED]";
    case "stale":
      return "[STALE]";
    case "stopped":
      return "[STOPPED]";
    case "unknown":
      return "[UNKNOWN]";
  }
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return "-";
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

// Agent- and vendor-supplied text must not reach the terminal as control sequences
// (CSI/OSC can rewrite lines, retitle the window or write the clipboard via OSC 52).
const TERMINAL_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function neutralizeTerminalControls(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(
    TERMINAL_CONTROL_RE,
    // \uXXXX is also a valid JSON escape, so --json output stays parseable.
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

export function truncate(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  if (maxLen <= 3) return singleLine.slice(0, maxLen);
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

export function formatTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, col) => {
    let max = h.length;
    for (const row of rows) {
      const cell = row[col] ?? "";
      if (cell.length > max) max = cell.length;
    }
    return max;
  });

  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, col) => {
        const w = widths[col] ?? cell.length;
        return col === cells.length - 1 ? cell : cell.padEnd(w);
      })
      .join("  ");

  const lines: string[] = [
    formatRow(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
  ];
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return lines.join("\n");
}

export function attemptLinks(a: AttemptRecord): AttemptLinks {
  return a.links ?? {
    session: a.link, sessionId: a.sessionId, branch: null, commit: null,
    pr: a.prUrl, worktree: a.worktreePath, instructions: null,
  };
}

export function formatLinks(a: AttemptRecord): string {
  const links = attemptLinks(a);
  const lines = [`  ${a.agent} (${a.id})`];
  if (links.session) lines.push(`    Session: ${links.session}`);
  if (links.sessionId) lines.push(`    Session ID: ${links.sessionId}`);
  if (links.instructions) lines.push(`    ${links.instructions}`);
  if (!links.session && !links.instructions) lines.push("    No session URL available.");
  if (links.branch) lines.push(`    Branch: ${links.branch}`);
  if (links.commit) lines.push(`    Commit: ${links.commit}`);
  if (links.pr) lines.push(`    PR: ${links.pr}`);
  if (links.worktree) lines.push(`    Worktree: ${links.worktree}`);
  return lines.join("\n");
}

function formatAttemptDetails(a: AttemptRecord): string {
  const lines = [formatLinks(a)];
  const s = a.sync;
  if (s) {
    lines.push(
      `    Sync: ${s.phase} | last check: ${s.lastCheckedAt} | last progress: ${s.lastProgressAt} | next check: ${s.nextCheckAt ?? "-"}`,
      `    Provider: ${s.providerState} | last check: ${s.lastProviderCheckAt ?? "-"} | consecutive failures: ${s.consecutiveFailures}`
    );
    if (s.error) lines.push(`    Sync error: ${redactSecrets(s.error)}`);
  }
  return lines.join("\n");
}

export function formatNotifications(events: EventRecord[]): string {
  if (!events.length) return "No pending notifications.";
  return formatTable(["ID", "TIME", "ATTEMPT", "KIND", "MESSAGE"],
    events.map(e => [String(e.id), e.time, e.attemptId, e.kind, redactSecrets(e.message)]));
}

export function formatStartResult(run: RunWithAttempts, options: {
  copied?: boolean;
  worker?: { pid: number };
  workerError?: { message: string; resumeCommand: string };
} = {}): string {
  const lines: string[] = [
    `Started run ${run.id}`,
    ...(run.monitorUrl ? [`  Monitor: ${run.monitorUrl} (start with farcast ui --open if needed)`] : []),
    ...(run.monitorSignInUrl ? [`  Dashboard sign-in (single use, 10 min): ${run.monitorSignInUrl}`] : []),
    `  Repo:    ${run.repo} (base: ${run.baseBranch})`,
    `  Handoff: ${run.handoffMode}`,
    `  Task:    ${truncate(run.task, 100)}`,
    "",
  ];

  const rows = run.attempts.map((a) => [
    a.id,
    a.agent,
    formatStatusBadge(a.status),
    a.handoffBranch,
  ]);

  lines.push(formatTable(["ATTEMPT", "AGENT", "STATUS", "BRANCH"], rows), ...run.attempts.map(formatAttemptDetails));

  const waits = run.attempts.flatMap((a) => a.waitCommand ? [`  ${a.waitCommand}`] : []);
  if (options.worker) {
    lines.push("", `Watching in the background (PID ${options.worker.pid})`);
  } else if (options.workerError) {
    lines.push("", `Monitoring unavailable: ${options.workerError.message}`,
      `The run already started. Resume monitoring with ${options.workerError.resumeCommand}`);
  } else if (waits.length) {
    lines.push("", "Run each wait in its own shell:", ...waits);
  }

  for (const a of run.attempts) {
    if (!a.pendingCommand) continue;
    lines.push(
      "",
      `${a.agent} cloud session is waiting for you to start the session${options.copied ? " (command copied to your clipboard)" : ""}:`,
      "",
      `  ${a.pendingCommand}`,
      "",
      `Run it in a terminal. Check the handoff branch with \`farcast status ${run.id}\`.`,
      `\`farcast attach ${run.id} <session-url>\` is optional and adds the link and follow-ups.`
    );
  }
  return lines.join("\n");
}

export function formatAttachResult(run: RunWithAttempts): string {
  const attached = run.attempts.filter((a) => a.agent === "claude" && a.sessionId);
  const lines: string[] = [`Attached run ${run.id}`];
  for (const a of attached) {
    lines.push(`  ${a.agent} ${a.id}: ${formatStatusBadge(a.status)} session ${a.sessionId}${a.link ? ` (${a.link})` : ""}`);
  }
  lines.push("", `Follow progress with: farcast status ${run.id}`);
  return lines.join("\n");
}

export function formatListResult(runs: readonly RunWithAttempts[], nowMs: number = Date.now()): string {
  if (runs.length === 0) {
    return "No runs found.";
  }

  const rows = runs.map((run) => {
    const attemptSummary =
      run.attempts.length === 0
        ? "-"
        : run.attempts.map((a) => `${a.agent}:${formatStatusBadge(a.status)}`).join(" ");
    return [
      run.id,
      formatRelativeAge(run.createdAt, nowMs),
      run.repo,
      attemptSummary,
      truncate(run.task, 50),
    ];
  });

  return formatTable(["RUN", "CREATED AGO", "REPO", "ATTEMPTS", "TASK"], rows);
}

export function formatStatusResult(result: StatusResult, nowMs: number = Date.now()): string {
  if (result.runs.length === 0) {
    return "No matching runs.";
  }

  const sections: string[] = [];

  for (const entry of result.runs) {
    const header = `Run ${entry.run.id}  ${entry.run.repo}@${entry.run.baseBranch}  (${formatRelativeAge(entry.run.createdAt, nowMs)} ago)`;
    const taskLine = `  Task: ${truncate(entry.run.task, 100)}`;

    const rows = entry.attempts.map((report) => {
      const a = report.attempt;
      const changedLabel = report.changed ? `${report.previousStatus} -> ${a.status}` : "-";
      const detail = report.message ?? a.error ?? "-";
      return [
        a.agent,
        a.id,
        formatStatusBadge(a.status),
        changedLabel,
        formatRelativeAge(a.updatedAt, nowMs),
        shortSha(report.resultSha ?? a.resultSha),
        truncate(detail, 60),
      ];
    });

    const table =
      rows.length === 0
        ? "  (no attempts)"
        : formatTable(["AGENT", "ATTEMPT", "STATUS", "CHANGED", "UPDATED AGO", "SHA", "DETAIL"], rows);

    sections.push([header, taskLine, table, ...entry.attempts.map(r => formatAttemptDetails(r.attempt))].join("\n"));
  }

  return sections.join("\n\n");
}

export function formatFollowupResult(result: FollowupResult): string {
  const lines: string[] = [`Follow-up sent for run ${result.runId}:`];
  if (result.attempts.length === 0) {
    lines.push("  (no attempts updated)");
    return lines.join("\n");
  }

  const rows = result.attempts.map((a) => [a.agent, a.attemptId, a.message, a.link ?? "-"]);
  lines.push(formatTable(["AGENT", "ATTEMPT", "MESSAGE", "LINK"], rows));
  return lines.join("\n");
}

export function formatStopResult(result: StopResult): string {
  const lines: string[] = [`Stop requested for run ${result.runId}:`];
  if (result.attempts.length === 0) {
    lines.push("  (no attempts stopped)");
    return lines.join("\n");
  }

  const rows = result.attempts.map((a) => [
    a.agent,
    a.attemptId,
    a.stopped ? "[STOPPED]" : "[FAILED]",
    a.message,
  ]);
  lines.push(formatTable(["AGENT", "ATTEMPT", "RESULT", "MESSAGE"], rows));
  return lines.join("\n");
}

export function formatPullResult(result: PullResult): string {
  if (result.pulled.length === 0) {
    return `No attempts pulled for run ${result.runId}.`;
  }

  const lines: string[] = [`Pulled ${result.pulled.length} attempt(s) for run ${result.runId}:`];
  const rows = result.pulled.map((item) => [
    item.agent,
    item.attemptId,
    shortSha(item.resultSha),
    item.branch,
    item.worktreePath,
  ]);
  lines.push(formatTable(["AGENT", "ATTEMPT", "SHA", "BRANCH", "WORKTREE"], rows));
  return lines.join("\n");
}

export function formatWaitResult(result: StatusResult, nowMs: number = Date.now()): string {
  return formatStatusResult(result, nowMs);
}

function formatVerdict(verdict: ExecVerdict | null, resultSha: string | null): string {
  if (!verdict) return "-";
  const label = `${verdict.passed ? "pass" : `fail(${verdict.exitCode})`}${verdict.dirty ? "+dirty" : ""}`;
  return isVerdictStale(verdict, resultSha) ? `${label}*` : label;
}

/** The verdict was recorded for a checkout HEAD other than the attempt's current result (same rule as the monitor). */
function isVerdictStale(verdict: ExecVerdict, resultSha: string | null): boolean {
  const head = verdict.headSha?.toLowerCase();
  const result = resultSha?.toLowerCase();
  return Boolean(head && result && !head.startsWith(result) && !result.startsWith(head));
}

export function formatCompareResult(result: CompareResult): string {
  const lines: string[] = [
    `Compare run ${result.run.id} (${result.run.repo}@${result.run.baseBranch})`,
    `  Task: ${truncate(result.run.task, 100)}`,
    "",
  ];

  if (result.entries.length === 0) {
    lines.push("No attempts available to compare.");
    return lines.join("\n");
  }

  const summaryRows = result.entries.map((entry) => [
    entry.agent,
    formatStatusBadge(entry.status),
    shortSha(entry.resultSha),
    String(entry.commitCount),
    String(entry.filesChanged),
    `+${entry.insertions}`,
    `-${entry.deletions}`,
    formatVerdict(entry.execVerdict, entry.resultSha),
    entry.worktreePath ?? "-",
  ]);

  lines.push(
    formatTable(
      ["AGENT", "STATUS", "SHA", "COMMITS", "FILES", "+INS", "-DEL", "EXEC", "WORKTREE"],
      summaryRows
    )
  );
  if (result.entries.some((e) => e.execVerdict && isVerdictStale(e.execVerdict, e.resultSha))) {
    lines.push("  * exec verdict was recorded for an older checkout");
  }
  if (result.entries.some((e) => e.execVerdict?.dirty)) {
    lines.push("  +dirty: exec ran on a checkout with uncommitted changes");
  }
  if (result.sharedFiles.length > 0) {
    lines.push("");
    lines.push(`Changed by every attempt (${result.sharedFiles.length}):`);
    for (const f of result.sharedFiles) lines.push(`    ${f}`);
  }

  for (const entry of result.entries) {
    lines.push("");
    lines.push(`--- ${entry.agent} (${entry.attemptId}) ${formatStatusBadge(entry.status)} ---`);
    if (entry.error) {
      lines.push(`  Error: ${entry.error}`);
    }
    if (entry.link) {
      lines.push(`  Link:  ${entry.link}`);
    }
    if (entry.statSummary) {
      lines.push(`  Stat:  ${entry.statSummary}`);
    }
    if (entry.files.length > 0) {
      for (const f of entry.files) {
        lines.push(`    ${f.path} (+${f.insertions}/-${f.deletions})`);
      }
    }
    if (entry.uniqueFiles.length > 0) {
      lines.push(`  Only this attempt: ${entry.uniqueFiles.join(", ")}`);
    }
    if (result.file !== undefined) {
      if (!entry.filePatch) {
        lines.push(`  ${result.file}: no diff available`);
      } else if (!entry.filePatch.patch) {
        lines.push(`  ${result.file}: unchanged`);
      } else {
        lines.push(entry.filePatch.patch.replace(/\n$/, ""));
        if (entry.filePatch.truncated) lines.push(`  [patch truncated at 64 KiB]`);
      }
    }
  }

  return lines.join("\n");
}

export function formatShipResult(result: ShipResult): string {
  return [
    `Shipped run ${result.runId}`,
    `  Agent:   ${result.agent} (${result.attemptId})`,
    `  Branch:  ${result.branch}`,
    `  Draft:   ${result.draft ? "yes" : "no"}`,
    `  PR URL:  ${result.prUrl}`,
  ].join("\n");
}

export function formatCleanResult(result: CleanResult): string {
  if (result.dryRun) {
    const lines: string[] = [`Dry run: clean ${result.runId} would delete:`];
    for (const item of result.cleanedAttempts) {
      const targets = item.wouldDelete ?? [];
      lines.push(`  ${item.agent} (${item.attemptId}): ${targets.length ? targets.join(", ") : "nothing"}`);
      if (item.handoffSkipped) lines.push(`    ${item.handoffSkipped}`);
      if (item.warning) lines.push(`    WARNING ${item.warning}`);
    }
    if (result.cleanedAttempts.length === 0) lines.push("  (no attempts)");
    if (result.manualAction) lines.push(`ACTION REQUIRED: ${result.manualAction}`);
    return lines.join("\n");
  }

  const lines: string[] = [`Cleaned run ${result.runId}:`];
  if (result.cleanedAttempts.length === 0) {
    lines.push("  (no attempts cleaned)");
    return lines.join("\n");
  }

  const rows = result.cleanedAttempts.map((item) => [
    item.agent,
    item.attemptId,
    item.artifactsDeleted ? "deleted" : "skipped",
    String(item.tokensRevoked),
    item.worktreeRemoved ? "removed" : "skipped",
  ]);
  lines.push(formatTable(["AGENT", "ATTEMPT", result.handoffMode === "github" ? "GITHUB BRANCH" : "ARTIFACTS", "TOKENS REVOKED", "WORKTREE"], rows));
  for (const item of result.cleanedAttempts) {
    if (item.handoffSkipped) lines.push(`NOTE ${item.agent} (${item.attemptId}): ${item.handoffSkipped}`);
    if (item.warning) lines.push(`WARNING ${item.agent} (${item.attemptId}): ${item.warning}`);
  }
  if (result.manualAction) lines.push(`ACTION REQUIRED: ${result.manualAction}`);
  return lines.join("\n");
}

export function formatLogsResult(result: LogsResult): string {
  const lines: string[] = [
    `Logs for run ${result.run.id} (${result.run.repo}@${result.run.baseBranch})`,
    `  Task: ${truncate(result.run.task, 100)}`,
  ];

  if (result.attempts.length === 0) {
    lines.push("", "No attempts found.");
    return lines.join("\n");
  }

  for (const attempt of result.attempts) {
    lines.push("");
    lines.push(`=== ${attempt.agent} (${attempt.attemptId}) ${formatStatusBadge(attempt.status)} ===`);
    if (attempt.events.length === 0) {
      lines.push("  (no events)");
    } else {
      for (const ev of attempt.events) {
        lines.push(`  ${ev.time} [${ev.kind}] ${ev.message}`);
      }
    }
    if (attempt.lastOutput) {
      lines.push("  Last output:");
      for (const outLine of attempt.lastOutput.split("\n")) {
        lines.push(`    ${outLine}`);
      }
    }
  }

  return lines.join("\n");
}

function formatBoolCheck(value: boolean | null | undefined): string {
  if (value === true) return "yes";
  if (value === false) return "no";
  return "n/a";
}

export function formatDoctorResult(result: DoctorResult): string {
  const lines: string[] = [
    `Farcast Doctor: ${result.ok ? "[OK]" : "[ISSUES FOUND]"}`,
    `  Checked at: ${result.checkedAt}`,
    `  Bun:        ${result.environment.bunVersion} (${result.environment.platform})`,
    `  Home:       ${result.environment.farcastHome}`,
    `  Worktrees:  ${result.environment.worktreesDir}`,
    `  DB:         ${result.environment.dbPath}`,
    "",
    "Checks:",
  ];

  for (const check of result.checks) {
    const badge = check.ok ? "[PASS]" : check.required ? "[FAIL]" : "[WARN]";
    lines.push(`  ${badge} ${check.name}: ${check.detail}`);
  }

  lines.push("", "Adapters:");
  if (result.adapters.length === 0) {
    lines.push("  (none configured)");
  } else {
    const adapterRows = result.adapters.map((a) => [
      a.agent,
      a.installed ? "yes" : "no",
      a.version ?? "-",
      formatBoolCheck(a.authenticated),
      formatBoolCheck(a.cloudSupported),
      a.notes.length > 0 ? a.notes.join("; ") : "-",
    ]);
    lines.push(formatTable(["AGENT", "INSTALLED", "VERSION", "AUTH", "CLOUD", "NOTES"], adapterRows));
  }

  return lines.join("\n");
}

export function formatGcResult(result: GcResult): string {
  const modeLabel = result.dryRun ? "GC dry-run" : "GC complete";
  const lines: string[] = [
    `${modeLabel} (max-age-days: ${result.maxAgeDays})`,
    `  Artifacts repos deleted: ${result.deletedArtifactsRepos.length}`,
    `  Worktrees removed:       ${result.removedWorktrees.length}`,
    `  Attempts marked stale:   ${result.markedStaleAttempts.length}`,
    `  Branches deleted:        ${result.deletedHandoffBranches.length}`,
    `  Branches kept:           ${result.skippedHandoffBranches.length}`,
    `  Pending prompts removed: ${result.removedPendingPrompts.length}`,
    `  Errors:                  ${result.errors.length}`,
  ];

  if (result.deletedArtifactsRepos.length > 0) {
    lines.push("", "  Deleted artifacts repos:");
    for (const repo of result.deletedArtifactsRepos) {
      lines.push(`    - ${repo}`);
    }
  }

  if (result.removedWorktrees.length > 0) {
    lines.push("", "  Removed worktrees:");
    for (const wt of result.removedWorktrees) {
      lines.push(`    - ${wt}`);
    }
  }

  if (result.markedStaleAttempts.length > 0) {
    lines.push("", "  Marked stale attempts:");
    for (const id of result.markedStaleAttempts) {
      lines.push(`    - ${id}`);
    }
  }

  if (result.deletedHandoffBranches.length > 0) {
    lines.push("", "  Deleted handoff branches:");
    for (const branch of result.deletedHandoffBranches) {
      lines.push(`    - ${branch}`);
    }
  }

  if (result.skippedHandoffBranches.length > 0) {
    lines.push("", "  Kept handoff branches:");
    for (const branch of result.skippedHandoffBranches) {
      lines.push(`    - ${branch}`);
    }
  }

  if (result.removedPendingPrompts.length > 0) {
    lines.push("", "  Removed pending prompts:");
    for (const file of result.removedPendingPrompts) {
      lines.push(`    - ${file}`);
    }
  }

  if (result.errors.length > 0) {
    lines.push("", "  Errors:");
    for (const err of result.errors) {
      lines.push(`    - ${redactSecrets(err)}`);
    }
  }

  return lines.join("\n");
}

export interface UiStartResult {
  url: string;
  host: string;
  port: number;
}

export function formatUiResult(result: UiStartResult): string {
  return `Farcast Monitor UI running at ${result.url}\nPress Ctrl+C to stop.`;
}

export interface FormattedError {
  text: string;
  exitCode: ExitCode;
}

export function formatError(err: unknown, json: boolean): FormattedError {
  if (err instanceof FarcastError) {
    const message = redactSecrets(err.message);
    const cliCommand = err.cliReproducer ? redactSecrets(err.cliReproducer) : undefined;

    if (json) {
      const payload = {
        error: {
          code: err.code,
          exitCode: err.exitCode,
          message,
          ...(cliCommand ? { cliCommand } : {}),
          ...(err.details ? { details: err.details } : {}),
        },
      };
      return {
        text: formatJson(payload),
        exitCode: err.exitCode,
      };
    }

    const lines = [`Error [${err.code}]: ${message}`];
    if (cliCommand) {
      lines.push(`Reproduce: ${cliCommand}`);
    }
    return {
      text: lines.join("\n"),
      exitCode: err.exitCode,
    };
  }

  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = redactSecrets(rawMessage);

  if (json) {
    return {
      text: formatJson({
        error: {
          code: "INTERNAL_ERROR",
          exitCode: EXIT_CODE.FAILED,
          message,
        },
      }),
      exitCode: EXIT_CODE.FAILED,
    };
  }

  return {
    text: `Error [INTERNAL_ERROR]: ${message}`,
    exitCode: EXIT_CODE.FAILED,
  };
}

export function formatExecResult({ plan, steps, dryRun, fetched, fetchError }: import("../../core/src/compute.ts").ExecResult): string {
  const envKeys = plan.envKeys ?? [];
  const range = ({ min, max }: typeof plan.cpu) => min === max ? String(max) : `${min}–${max}`;
  return [
    `${plan.provider === "sail" ? "Sail" : "Modal"} ${dryRun ? "preview" : "execution"} · ${plan.image} · ${range(plan.cpu)} vCPU · ${range(plan.memoryGiB)} GiB · ${plan.timeoutSeconds}s`,
    ...(plan.setup ? [`Image setup: ${plan.setup}`] : []),
    ...(envKeys.length > 0 ? [`Env: ${envKeys.join(", ")}`] : []),
    ...(plan.fetch?.length ? [`Fetch: ${plan.fetch.join(", ")}`] : []),
    `HTTPS: ${plan.domains.join(", ") || "blocked"}${plan.sailApiReachable ? " (Sail API also reachable)" : ""}`,
    `Excluded (${plan.excluded.length}): ${plan.excluded.join(", ") || "none"}`,
    `Files: ${plan.files.length}`,
    ...(dryRun ? plan.files : steps.map((s, i) => `Step ${i + 1}: exit ${s.exitCode} (${s.durationMs} ms)`)),
    ...(fetched ?? []).map(file => `Fetched: ${file}`),
    ...(fetchError ? [`Fetch failed: ${fetchError}`] : []),
  ].join("\n");
}

export function formatExecRunResult(result: import("../../core/src/compute.ts").ExecRunResult): string {
  const lines = [`Exec run ${result.runId}`];
  const rows = result.attempts.map((a) => [
    a.agent,
    a.outcome,
    a.verdict ? String(a.verdict.exitCode) : "-",
    a.verdict ? `${(a.verdict.durationMs / 1000).toFixed(1)}s` : "-",
    `${shortSha(a.verdict?.headSha ?? null)}${a.verdict?.dirty ? "+dirty" : ""}`,
    a.reason ?? a.worktreePath ?? "-",
  ]);
  lines.push(formatTable(["AGENT", "RESULT", "EXIT", "TIME", "HEAD", "DETAIL"], rows));
  for (const a of result.attempts) {
    if (!a.result) continue;
    lines.push("", `--- ${a.agent} (${a.attemptId}) ---`, formatExecResult(a.result));
  }
  return lines.join("\n");
}

export function formatCampaign(result: import("../../core/src/campaign-types.ts").CampaignResult): string {
  if (result.trial) {
    const { campaignId, capacity, verification, delivery, nextActions, tasks } = result.trial;
    return [
      `Trial ${campaignId} (local state only)`,
      `Available: ${capacity.activeSlots} active slots, ${capacity.taskSlots} tasks, ${capacity.remainingCalls ?? "uncapped"} submissions`,
      `Recent verification: ${verification.passed} passed, ${verification.failed} failed, ${verification.running} running`,
      ...tasks.map(t => `${t.key}  ${t.status}  ${t.decision}  repairs left: ${t.repairs.remaining ?? "unknown"}/${t.repairs.max}`),
      ...delivery.blockers.map(reason => `Delivery blocked: ${reason}`),
      ...nextActions.map(action => `Next: ${action}`),
    ].join("\n");
  }
  const { campaign, campaigns, tasks, events, ...details } = result;
  const rows = (campaigns ?? (campaign ? [campaign] : [])).map(c =>
    `${c.id}  ${c.repo}@${c.base}  ${c.objective}\n  ${c.cancelled ? "cancelled" : c.paused ? "paused" : "active"}${c.sealed ? ", sealed" : ""}  ${c.active}/${c.maxActive} running  ${c.queued} queued  ${c.blocked} blocked  ${c.done}/${c.total} done  limit ${c.maxTasks}${c.maxCalls ? "  submissions "+c.calls+"/"+c.maxCalls : ""}`
  );
  if (campaigns && !campaigns.length) rows.push("No campaigns.");
  for (const t of tasks ?? []) {
    rows.push(`${t.key}  ${t.agent}  ${t.runId ?? "-"}  ${t.status}  ${t.evidence?.status ?? "unchecked"}  ${t.decision}`);
    if (t.instructions) rows.push(t.instructions);
    if (t.prUrl) rows.push(t.prUrl);
    if (t.error) rows.push(`  ${t.error}`);
    if (t.overlaps.length) rows.push(`  Overlaps ${t.overlaps.join(", ")}`);
  }
  if (events && !events.length) rows.push("No pending events.");
  for (const e of events ?? []) rows.push(`#${e.id}  ${e.kind}  ${e.message}`);
  if (Object.keys(details).length) rows.push(formatJson(details));
  return rows.join("\n");
}
