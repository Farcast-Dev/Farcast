import fs from "node:fs";
import {
  EXIT_CODE,
  FarcastError,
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
  formatAttachResult,
  formatCleanResult,
  formatCompareResult,
  formatDoctorResult,
  formatError,
  formatExecResult,
  formatExecRunResult,
  formatFollowupResult,
  formatGcResult,
  formatJson,
  formatListResult,
  formatLogsResult,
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
  openUrl?: (url: string) => void;
  copyToClipboard?: (text: string) => Promise<boolean>;
  /** Reads all of stdin for `start --task -`. */
  readStdin?: () => Promise<string>;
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

function openBrowserBestEffort(url: string): void {
  try {
    let cmd: string[];
    if (process.platform === "darwin") {
      cmd = ["open", url];
    } else if (process.platform === "win32") {
      cmd = ["cmd", "/c", "start", "", url];
    } else {
      cmd = ["xdg-open", url];
    }
    const proc = Bun.spawn(cmd, {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
    proc.unref?.();
  } catch {
    // Best-effort only; never fail `farcast ui` if browser opener is unavailable.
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
  let commandStartedAtMs = nowMs;

  try {
    const parsed = parseCliArgs(argv);
    jsonMode = parsed.json;

    if (parsed.kind === "help") {
      writeOut(HELP_TEXT);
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

    if (parsed.command === "ui") {
      const { host, port, open } = parsed.options;
      let handle: UiServerHandle | void;
      if (deps.startUiServer) {
        handle = await deps.startUiServer({
          service: deps.service,
          port,
          host,
        });
      } else {
        handle = await startFarcastUiServer({
          service: deps.service,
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
          (deps.openUrl ?? openBrowserBestEffort)(resolvedUrl);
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
        const result = await deps.service.start({ ...parsed.options, repoLocalPath: process.cwd() });
        runId = result.id;
        summaryMessage = `Started run ${result.id} (${result.attempts.length} attempt(s))`;
        if (parsed.json) {
          writeOut(formatJson(result));
        } else {
          const pending = result.attempts.find((a) => a.pendingCommand)?.pendingCommand;
          const copied = pending ? await (deps.copyToClipboard ?? copyToClipboardBestEffort)(pending) : false;
          writeOut(formatStartResult(result, { copied }));
        }
        break;
      }

      case "list": {
        const result = await deps.service.list(parsed.options);
        summaryMessage = `Listed ${result.length} run(s)`;
        writeOut(parsed.json ? formatJson(result) : formatListResult(result, nowMs));
        break;
      }

      case "status": {
        const result = await deps.service.status(parsed.options);
        summaryMessage = `Checked ${result.runs.length} run(s)`;
        writeOut(parsed.json ? formatJson(result) : formatStatusResult(result, nowMs));
        break;
      }

      case "followup": {
        const result = await deps.service.followup(parsed.options);
        summaryMessage = `Sent follow-up to ${result.attempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatFollowupResult(result));
        break;
      }

      case "attach": {
        const result = await deps.service.attach(parsed.options);
        summaryMessage = `Attached session to run ${result.id}`;
        writeOut(parsed.json ? formatJson(result) : formatAttachResult(result));
        break;
      }

      case "stop": {
        const result = await deps.service.stop(parsed.options);
        summaryMessage = `Stopped ${result.attempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatStopResult(result));
        break;
      }

      case "pull": {
        const result = await deps.service.pull(parsed.options);
        summaryMessage = `Pulled ${result.pulled.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatPullResult(result));
        break;
      }

      case "wait": {
        const result = await deps.service.wait(parsed.options);
        summaryMessage = `Completed wait for ${result.runs.length} run(s)`;
        writeOut(parsed.json ? formatJson(result) : formatWaitResult(result, nowMs));
        break;
      }

      case "compare": {
        const { runId: compareRunId, ...compareOptions } = parsed.options;
        const result = await deps.service.compare(compareRunId, compareOptions);
        summaryMessage = `Compared ${result.entries.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatCompareResult(result));
        break;
      }

      case "ship": {
        const result = await deps.service.ship(parsed.options);
        summaryMessage = `Shipped PR ${result.prUrl}`;
        writeOut(parsed.json ? formatJson(result) : formatShipResult(result));
        break;
      }

      case "clean": {
        const result = await deps.service.clean(parsed.options);
        summaryMessage = result.dryRun
          ? `Dry-run clean of ${result.cleanedAttempts.length} attempt(s)`
          : `Cleaned ${result.cleanedAttempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatCleanResult(result));
        break;
      }

      case "logs": {
        const result = await deps.service.logs(parsed.options);
        summaryMessage = `Fetched logs for ${result.attempts.length} attempt(s)`;
        writeOut(parsed.json ? formatJson(result) : formatLogsResult(result));
        break;
      }

      case "exec": {
        if (!deps.service.exec) throw new FarcastError("UNAVAILABLE", "Remote execution unavailable");
        const result = await deps.service.exec(parsed.options, writeErr);
        if ("attempts" in result) {
          runId = result.runId;
          const count = (outcome: string) => result.attempts.filter(a => a.outcome === outcome).length;
          if (result.attempts.some(a => a.outcome === "failed" || a.outcome === "error")) exitCode = EXIT_CODE.FAILED;
          summaryMessage = parsed.options.dryRun
            ? `Modal dry run: ${count("preview")} previewed, ${count("skipped")} skipped`
            : `Modal checked run: ${count("passed")} passed, ${count("failed")} failed, ${count("error")} error, ${count("skipped")} skipped`;
          writeOut(redactSecrets(parsed.json ? formatJson(result) : formatExecRunResult(result)));
          break;
        }
        const failed = result.steps.some(step => step.exitCode !== 0);
        if (failed) exitCode = EXIT_CODE.FAILED;
        summaryMessage = result.dryRun ? "Modal dry run" : `Modal ran ${result.steps.length} steps`;
        writeOut(redactSecrets(parsed.json ? formatJson(result) : formatExecResult(result)));
        break;
      }
      case "doctor": {
        const result = await deps.service.doctor();
        summaryMessage = result.ok ? "Doctor checks passed" : "Doctor found issues";
        writeOut(parsed.json ? formatJson(result) : formatDoctorResult(result));
        break;
      }

      case "gc": {
        const result = await deps.service.gc(parsed.options);
        summaryMessage = result.dryRun ? "GC dry-run complete" : "GC complete";
        writeOut(parsed.json ? formatJson(result) : formatGcResult(result));
        break;
      }
    }

    safeRecordInvocation(deps.service, {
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
    if (parsedCommand) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      safeRecordInvocation(deps.service, {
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
