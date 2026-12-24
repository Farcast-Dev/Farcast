import { startCampaignBackground, startBackground, watchRun } from "@farcast/runtime";
import { kiroSessionUrl } from "../../core/src/session-links.ts";
import { runGateway, type GatewayAssets } from "./gateway.ts";
import { intakeIssues } from "./intake.ts";
import { takeover } from "./takeover.ts";
import fs from "node:fs";
import {
  EXIT_CODE,
  FarcastError,
  type AgentName,
  type ExitCode,
  type RecordInvocationInput,
} from "../../core/src/types.ts";
import { redactSecrets } from "../../core/src/redact.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { startFarcastUiServer } from "../../ui/src/server.ts";
import {
  CLI_VERSION,
  HELP_TEXT,
  buildCliReproducer,
  hasJsonFlag,
  parseCliArgs,
  type ParsedCommand,
  type TaskSource,
} from "./args.ts";
import {
  attemptLinks,
  formatAttachResult,
  formatCleanResult,
  formatCampaign,
  formatCompareResult,
  formatDoctorResult,
  formatError,
  formatExecResult,
  formatExecRunResult,
  formatFollowupResult,
  formatGcResult,
  formatJson,
  formatLinks,
  formatListResult,
  formatLogsResult,
  formatNotifications,
  formatPullResult,
  formatShipResult,
  formatStartResult,
  formatStatusResult,
  formatStopResult,
  formatUiResult,
  formatWaitResult,
  neutralizeTerminalControls,
} from "./format.ts";

export interface UiServerHandle {
  url?: string;
  openUrl?: string;
  host?: string;
  port?: number;
  stop?: () => void | Promise<void>;
  waitUntilClosed?: () => Promise<void>;
}

export type StartUiServerFn = (options: {
  service: FarcastServiceApi;
  port: number;
  host: string;
}) => Promise<UiServerHandle | void> | UiServerHandle | void;

export interface CliDeps {
  service: FarcastServiceApi;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  now?: () => number;
  startUiServer?: StartUiServerFn;
  startCampaignBackground?: typeof startCampaignBackground;
  intakeIssues?: typeof intakeIssues;
  startBackground?: typeof startBackground;
  watchRun?: typeof watchRun;
  openUrl?: (url: string) => void;
  copyToClipboard?: (text: string) => Promise<boolean>;
  /** Reads all of stdin for `start --task -`. */
  readStdin?: () => Promise<string>;
  /** Reads a provider key for `gateway provider add` without echoing it. */
  readSecret?: (prompt: string) => Promise<string>;
  gatewayAssets?: GatewayAssets;
}

export type RunCliDeps = CliDeps;

function extractInitialRunId(parsed: ParsedCommand): string | null {
  const opts = parsed.options as Record<string, unknown>;
  if (typeof opts.runId === "string" && opts.runId.trim().length > 0) {
    return opts.runId.trim();
  }
  return null;
}

function safeRecordInvocation(
  service: FarcastServiceApi,
  input: RecordInvocationInput
): void {
  try {
    service.recordInvocation?.({
      ...input,
      argsSummary: redactSecrets(input.argsSummary),
      message: input.message != null ? redactSecrets(input.message) : null,
    });
  } catch {
    // Telemetry recording must never break CLI execution.
  }
}

function launchBrowser(url: string) {
  const cmd = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
    : ["xdg-open", url];
  return Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
}

function trustedSession(agent: AgentName, value: string | null): string | null {
  if (!value || !/^https:\/\//i.test(value) || /[\s\\\x00-\x1f\x7f]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port) return null;
  switch (agent) {
    case "claude":
      return url.hostname === "claude.ai" && /^\/code\/[^/]+/.test(url.pathname) ? url.href : null;
    case "codex":
      return url.hostname === "chatgpt.com" && /^\/(?:codex\/tasks|local)\/[^/]+/.test(url.pathname) ? url.href : null;
    case "agy":
      return /^(?:[a-z0-9-]+\.)*antigravity\.google(?:\.com)?$/.test(url.hostname) ? url.href : null;
    case "kiro":
      return value === kiroSessionUrl(url.pathname.slice("/session/".length)) ? value : null;
  }
}

const CLIPBOARD_COMMANDS: string[][] = [
  ["wl-copy"],
  ["xclip", "-selection", "clipboard"],
  ["xsel", "--clipboard", "--input"],
  ["pbcopy"],
];

async function copyToClipboardBestEffort(text: string): Promise<boolean> {
  for (const cmd of CLIPBOARD_COMMANDS) {
    if (cmd[0] === "wl-copy" && !process.env.WAYLAND_DISPLAY) continue;
    if ((cmd[0] === "xclip" || cmd[0] === "xsel") && !process.env.DISPLAY) continue;
    if (!Bun.which(cmd[0]!)) continue;
    try {
      const proc = Bun.spawn(cmd, { stdin: new Blob([text]), stdout: "ignore", stderr: "ignore" });
      const timer = setTimeout(() => proc.kill(), 3000);
      const code = await proc.exited;
      clearTimeout(timer);
      if (code === 0) return true;
    } catch {
      // Best-effort only; the command is printed either way.
    }
  }
  return false;
}

async function waitForShutdownSignal(): Promise<void> {
  await new Promise<void>((resolve) => {
    const onSignal = (): void => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}

async function readTaskSource(source: TaskSource, readStdin: () => Promise<string>): Promise<string> {
  let text: string;
  if (source === "stdin") {
    text = await readStdin();
  } else {
    try {
      text = await fs.promises.readFile(source.file, "utf8");
    } catch (err) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Cannot read --task-file "${source.file}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (!text.trim()) {
    throw new FarcastError(
      "USAGE_ERROR",
      source === "stdin" ? "The task read from stdin is empty" : `--task-file "${source.file}" is empty`
    );
  }
  return text;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<ExitCode> {
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(s));
  const clock = deps.now ?? (() => Date.now());
  const nowMs = clock();
  let jsonMode = hasJsonFlag(argv);

  const writeOut = (text: string): void => {
    const safe = neutralizeTerminalControls(text);
    stdout(safe.endsWith("\n") ? safe : `${safe}\n`);
  };

  const writeErr = (text: string): void => {
    const safe = neutralizeTerminalControls(text);
    stderr(safe.endsWith("\n") ? safe : `${safe}\n`);
  };

  let parsedCommand: ParsedCommand | null = null;
  let service: FarcastServiceApi | undefined;
  let commandStartedAtMs = nowMs;

  try {
    const parsed = parseCliArgs(argv);
    jsonMode = parsed.json;

    if (parsed.kind === "help") {
      const section = parsed.command && HELP_TEXT.split(/\n\n|Commands:\n/).find(block =>
        block.trimStart().startsWith(parsed.command + " "));
      writeOut(section ? section.trimStart() + "\n\nUse --json for machine-readable output." : HELP_TEXT);
      return EXIT_CODE.OK;
    }

    if (parsed.kind === "version") {
      if (parsed.json) {
        writeOut(formatJson({ name: "farcast", version: CLI_VERSION }));
      } else {
        writeOut(`farcast ${CLI_VERSION}`);
      }
      return EXIT_CODE.OK;
    }

    service = deps.service;
    if (parsed.command === "ui") {
      if (parsed.options.link) {
        const links = service.dashboardLinks?.();
        if (!links?.monitorSignInUrl) throw new FarcastError("UNAVAILABLE", "Unable to issue a dashboard sign-in link");
        writeOut(parsed.json ? formatJson(links) : `Dashboard sign-in (single use, 10 min): ${links.monitorSignInUrl}`);
        return 0;
      }
      const { host, port, open } = parsed.options;
      let handle: UiServerHandle | void;
      if (deps.startUiServer) {
        handle = await deps.startUiServer({
          service,
          port,
          host,
        });
      } else {
        handle = await startFarcastUiServer({
          service,
          port,
          host,
        });
      }

      const resolvedHost = handle?.host ?? host;
      const resolvedPort = handle?.port ?? port;
      const resolvedUrl = handle?.openUrl ?? handle?.url ?? `http://${resolvedHost}:${resolvedPort}`;

      writeOut(
        parsed.json
          ? formatJson({ url: resolvedUrl, host: resolvedHost, port: resolvedPort })
          : formatUiResult({ url: resolvedUrl, host: resolvedHost, port: resolvedPort })
      );

      if (open) {
        try {
          if (deps.openUrl) await deps.openUrl(resolvedUrl);
          else launchBrowser(resolvedUrl).unref();
        } catch {
          // Best-effort browser open should never fail the UI server.
        }
      }

      if (handle?.waitUntilClosed) {
        await handle.waitUntilClosed();
      } else if (!deps.startUiServer) {
        await waitForShutdownSignal();
        if (typeof handle?.stop === "function") {
          await handle.stop();
        }
      }

      return EXIT_CODE.OK;
    }

    parsedCommand = parsed;
    commandStartedAtMs = clock();
    let runId = extractInitialRunId(parsed);
    let exitCode: ExitCode = EXIT_CODE.OK;
    let summaryMessage: string | null = null;

    switch (parsed.command) {
      case "campaign":
      case "verify":
      case "review":
      case "sweep": {
        if (!service.campaign) throw new FarcastError("UNAVAILABLE", "Campaigns unavailable");
        const options = parsed.options;
        if (options.action === "intake" || options.action === "takeover") {
          if (options.action === "intake") {
            const report = await (deps.intakeIssues ?? intakeIssues)(service, options.campaignId, options);
            writeOut(parsed.json ? formatJson(report) : [
              report.apply ? `Queued ${report.queued} tasks` : `Preview: ${report.candidates.length} issues (use --apply to queue)`,
              ...report.candidates.map(item => `${item.key}  ${item.task}`),
            ].join("\n"));
          } else {
            const report = await takeover(service, options.campaignId, options.key);
            writeOut(parsed.json ? formatJson(report) : [
              `Campaign ${report.campaignId} paused. ${report.key} at ${report.headSha}`,
              report.worktreePath, report.objective, report.task, report.remoteLimits,
              formatJson({ evidence: report.evidence, findings: report.findings, uncertainty: report.uncertainty }),
            ].join("\n"));
          }
          summaryMessage = `Campaign ${options.action} ${options.campaignId}`;
          break;
        }
        const { background, ...input } = options;
        if (parsed.taskSource) input.task = await readTaskSource(parsed.taskSource, deps.readStdin ?? (() => Bun.stdin.text()));
        const result = await service.campaign(input);
        if (background && input.campaignId) {
          result.worker = await (deps.startCampaignBackground ?? startCampaignBackground)(input.campaignId);
        }
        if (input.action === "verify" && result.status === "failed") exitCode = EXIT_CODE.FAILED;
        summaryMessage = `Campaign ${input.action} ${input.campaignId ?? result.campaign?.id ?? input.runId ?? ""}`.trim();
        writeOut(parsed.json ? formatJson(result) : formatCampaign(result));
        break;
      }
      case "start": {
        if (parsed.taskSource) {
          parsed.options.task = await readTaskSource(
            parsed.taskSource,
            deps.readStdin ?? (() => Bun.stdin.text())
          );
        }
        // repoLocalPath lets a Claude pending command `cd` back here (the service keeps it
        // only if cwd's origin is --repo, or infers --repo from it when omitted); it stays out
        // of parsed.options so the reproducer is plain.
        const { background, notify, ...startOptions } = parsed.options;
        const result = await service.start({ ...startOptions, repoLocalPath: process.cwd() });
        runId = result.id;
        summaryMessage = `Started run ${result.id} (${result.attempts.length} attempt(s))`;
        let worker;
        let workerError;
        if (background) {
          const options = { runId, ...(notify ? { notify } : {}) };
          try {
            worker = await (deps.startBackground ?? startBackground)(service, options);
            summaryMessage += `; monitoring with PID ${worker.pid}`;
          } catch (err) {
            workerError = {
              message: redactSecrets(err instanceof Error ? err.message : String(err)),
              resumeCommand: buildCliReproducer("watch", { ...options, background: true }),
            };
            summaryMessage += "; background monitoring unavailable";
          }
        }
        if (parsed.json) {
          writeOut(formatJson({ ...result, worker, workerError }));
        } else {
          const pending = result.attempts.find((a) => a.pendingCommand)?.pendingCommand;
          const copied = pending ? await (deps.copyToClipboard ?? copyToClipboardBestEffort)(pending) : false;
          writeOut(formatStartResult(result, { copied, worker, workerError }));
        }
        break;
      }

      case "list": {
        const result = await service.list(parsed.options);
        summaryMessage = `Listed ${result.length} run(s)`;
        writeOut(parsed.json ? formatJson(result) : formatListResult(result, nowMs));
        break;
      }

      case "status": {
        const result = await service.status(parsed.options);
        summaryMessage = `Checked ${result.runs.length} run(s)`;
        writeOut(parsed.json ? formatJson(result) : formatStatusResult(result, nowMs));
        break;
      }

      case "sync": {
        if (!service.sync) throw new FarcastError("UNAVAILABLE", "Sync unavailable");
        const result = await service.sync(parsed.options.runId);
        summaryMessage = `Synced ${result.runs.length} run(s)`;
        writeOut(parsed.json ? formatJson(result) : formatStatusResult(result, nowMs));
        break;
      }

      case "notifications": {
        if (!service.notifications) throw new FarcastError("UNAVAILABLE", "Notifications unavailable");
        const events = await service.notifications(parsed.options);
        summaryMessage = `${events.length} pending notification(s)`;
        writeOut(parsed.json ? formatJson(events) : formatNotifications(events));
        break;
      }

      case "links":
      case "open": {
        const run = await service.getRunDetails(parsed.options.runId);
        runId = run.id;
        if (parsed.command === "links") {
          const attempts = run.attempts.map(a => ({ agent: a.agent, attemptId: a.id, links: attemptLinks(a) }));
          summaryMessage = `Listed links for ${attempts.length} attempt(s)`;
          const dashboard = service.dashboardLinks?.();
          writeOut(parsed.json ? formatJson({ runId, ...dashboard, attempts }) : [
            `Run ${runId}`,
            ...(dashboard?.monitorSignInUrl ? [`Dashboard sign-in (single use, 10 min): ${dashboard.monitorSignInUrl}`] : []),
            ...run.attempts.map(formatLinks),
          ].join("\n"));
          break;
        }
        const { agent } = parsed.options;
        const attempt = run.attempts.find(a => a.agent === agent);
        if (!attempt) throw new FarcastError("NOT_FOUND", `No ${agent} attempt for run ${runId}`);
        const links = attemptLinks(attempt);
        const url = trustedSession(agent, links.session);
        let opened = false;
        if (url) {
          try {
            if (deps.openUrl) {
              await deps.openUrl(url);
              opened = true;
            } else {
              opened = (await launchBrowser(url).exited) === 0;
            }
          } catch {
            // Keep the session URL available on headless machines.
          }
        }
        summaryMessage = opened ? `Opening ${agent} session` : url ? "Open the session manually" : `No trusted ${agent} session URL`;
        const result = { runId, agent, attemptId: attempt.id, opened, links: { ...links, session: url } };
        writeOut(parsed.json ? formatJson(result) : `${summaryMessage}\n${formatLinks({ ...attempt, links: result.links })}`);
        break;
      }

      case "followup": {
        const result = await service.followup(parsed.options);
        summaryMessage = `Sent follow-up to ${result.attempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatFollowupResult(result));
        break;
      }

      case "attach": {
        const result = await service.attach(parsed.options);
        summaryMessage = `Attached session to run ${result.id}`;
        writeOut(parsed.json ? formatJson(result) : formatAttachResult(result));
        break;
      }

      case "stop": {
        const result = await service.stop(parsed.options);
        summaryMessage = `Stopped ${result.attempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatStopResult(result));
        break;
      }

      case "pull": {
        const result = await service.pull(parsed.options);
        summaryMessage = `Pulled ${result.pulled.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatPullResult(result));
        break;
      }

      case "watch": {
        const { background, ...options } = parsed.options;
        if (background) {
          const worker = await (deps.startBackground ?? startBackground)(service, options);
          runId = worker.runId;
          summaryMessage = `Watching run ${runId} in the background (PID ${worker.pid})`;
          writeOut(parsed.json ? formatJson(worker) : summaryMessage);
        } else {
          const result = await (deps.watchRun ?? watchRun)(service, options);
          runId = result.runId;
          summaryMessage = `Finished watching run ${runId}`;
          writeOut(parsed.json ? formatJson(result) : [
            summaryMessage, ...result.outcomes.map(a => `  ${a.agent}: ${a.status}`),
          ].join("\n"));
        }
        break;
      }

      case "wait": {
        const result = await service.wait(parsed.options);
        summaryMessage = `Completed wait for ${result.runs.length} run(s)`;
        writeOut(parsed.json ? formatJson(result) : formatWaitResult(result, nowMs));
        break;
      }

      case "compare": {
        const { runId: compareRunId, ...compareOptions } = parsed.options;
        const result = await service.compare(compareRunId, compareOptions);
        summaryMessage = `Compared ${result.entries.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatCompareResult(result));
        break;
      }

      case "ship": {
        const result = await service.ship(parsed.options);
        summaryMessage = `Shipped PR ${result.prUrl}`;
        writeOut(parsed.json ? formatJson(result) : formatShipResult(result));
        break;
      }

      case "clean": {
        const result = await service.clean(parsed.options);
        summaryMessage = result.dryRun
          ? `Dry-run clean of ${result.cleanedAttempts.length} attempt(s)`
          : `Cleaned ${result.cleanedAttempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatCleanResult(result));
        break;
      }

      case "logs": {
        const result = await service.logs(parsed.options);
        summaryMessage = `Fetched logs for ${result.attempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatLogsResult(result));
        break;
      }

      case "exec": {
        if (!service.exec) throw new FarcastError("UNAVAILABLE", "Remote execution unavailable");
        const result = await service.exec(parsed.options, writeErr);
        if ("attempts" in result) {
          runId = result.runId;
          const count = (outcome: string) => result.attempts.filter(a => a.outcome === outcome).length;
          const provider = result.attempts.find(a => a.result)?.result?.plan.provider ?? parsed.options.provider ?? "exec";
          if (result.attempts.some(a => a.outcome === "failed" || a.outcome === "error")) exitCode = EXIT_CODE.FAILED;
          summaryMessage = parsed.options.dryRun
            ? `${provider} dry run: ${count("preview")} previewed, ${count("skipped")} skipped`
            : `${provider} checked run: ${count("passed")} passed, ${count("failed")} failed, ${count("error")} error, ${count("skipped")} skipped`;
          writeOut(redactSecrets(parsed.json ? formatJson(result) : formatExecRunResult(result)));
          break;
        }
        const failed = result.fetchError || result.steps.some(step => step.exitCode !== 0);
        if (failed) exitCode = EXIT_CODE.FAILED;
        summaryMessage = result.dryRun ? `${result.plan.provider} dry run` : `${result.plan.provider} ran ${result.steps.length} steps`;
        writeOut(redactSecrets(parsed.json ? formatJson(result) : formatExecResult(result)));
        break;
      }
      case "gateway": {
        const result = await runGateway(parsed.options, parsed.json, {
          service, log: writeErr, readSecret: deps.readSecret, assets: deps.gatewayAssets,
        });
        exitCode = result.exitCode;
        summaryMessage = result.summary;
        writeOut(result.output);
        break;
      }

      case "doctor": {
        const result = await service.doctor();
        summaryMessage = result.ok ? "Doctor checks passed" : "Doctor found issues";
        writeOut(parsed.json ? formatJson(result) : formatDoctorResult(result));
        break;
      }

      case "gc": {
        const result = await service.gc(parsed.options);
        summaryMessage = result.dryRun ? "GC dry-run complete" : "GC complete";
        writeOut(parsed.json ? formatJson(result) : formatGcResult(result));
        break;
      }
    }

    safeRecordInvocation(service, {
      source: "cli",
      action: parsed.command,
      runId,
      argsSummary: buildCliReproducer(
        parsed.command,
        parsed.options as Record<string, unknown>
      ),
      status: exitCode ? "error" : "ok",
      exitCode,
      durationMs: Math.max(0, clock() - commandStartedAtMs),
      message: summaryMessage,
    });

    return exitCode;
  } catch (err: unknown) {
    const formatted = formatError(err, jsonMode);
    if (parsedCommand && service) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      safeRecordInvocation(service, {
        source: "cli",
        action: parsedCommand.command,
        runId: extractInitialRunId(parsedCommand),
        argsSummary: buildCliReproducer(
          parsedCommand.command,
          parsedCommand.options as Record<string, unknown>
        ),
        status: "error",
        exitCode: formatted.exitCode,
        durationMs: Math.max(0, clock() - commandStartedAtMs),
        message: redactSecrets(rawMessage),
      });
    }
    writeErr(formatted.text);
    return formatted.exitCode;
  }
}
