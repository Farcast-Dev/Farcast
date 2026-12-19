import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatSafeCommand, type CommandRunner } from "../exec.ts";
import { redactSecrets } from "../redact.ts";
import { poll } from "../retry.ts";
import {
  EXIT_CODE,
  FarcastError,
  type AdapterDoctorCheck,
  type AdapterLaunchContext,
  type AdapterLaunchResult,
  type AdapterStatusResult,
  type AgentAdapter,
  type AttemptRecord,
} from "../types.ts";
import { extractDoneSha } from "./claude.ts";
import { sameSha } from "../git.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
// agy 1.5 takes 6-8s to log `Created conversation`; launch waits up to ~18s for it.
const DEFAULT_POLL_ATTEMPTS = 60;
const DEFAULT_POLL_INTERVAL_MS = 300;
const FOLLOWUP_CHECK_ATTEMPTS = 10;
const CONVERSATION_CREATED_RE = /Created conversation\s+([A-Za-z0-9_.:/-]+)/i;
const TRUST_PROMPT_RE =
  /(?:trust\s+(?:this\s+)?(?:folder|directory|workspace|project|repo|the\s+authors)|do\s+you\s+trust\b|workspace\s+trust|folder\s+trust)/i;
const FATAL_LOG_ERROR_RE = /^\s*(?:\[?(?:ERROR|FATAL)\]?:?|\bError:)\s+(.+)$/im;
// Only Antigravity hosts: agent-written text in the log/pane must not become the session link.
const AGY_URL_RE = /https:\/\/(?:[a-z0-9-]+\.)*antigravity\.google(?:\.com)?(?:[/?#][^\s"'<>]*)?(?=$|[\s"'<>])/i;

export interface ParsedAgyLog {
  conversationId: string | null;
  link: string | null;
  doneSha: string | null;
  error: string | null;
}

export interface AgyDriver {
  readonly kind: "tmux";
  launch(ctx: AdapterLaunchContext): Promise<AdapterLaunchResult>;
  status(attempt: AttemptRecord): Promise<AdapterStatusResult>;
  followup(attempt: AttemptRecord, message: string): Promise<{ message: string; link?: string | null; sessionId?: string | null }>;
  stop(attempt: AttemptRecord): Promise<{ stopped: boolean; message: string }>;
}

export interface AgyAdapterOptions {
  driver?: "tmux" | AgyDriver;
  agyBinary?: string;
  tmuxBinary?: string;
  tmuxSocket?: string;
  pollAttempts?: number;
  pollIntervalMs?: number;
  commandTimeoutMs?: number;
}

/** True only for a recognizable tmux 3.0+ (`tmux 3.4`, `tmux next-3.5`, `tmux master`). */
export function isSafeTmuxVersion(versionOutput: string): boolean {
  if (/^tmux\s+master\b/i.test(versionOutput.trim())) return true;
  const major = Number(/tmux\s+(?:next-)?(\d+)/i.exec(versionOutput)?.[1]);
  return Number.isFinite(major) && major >= 3;
}

export function parseAgyLog(logText: string): ParsedAgyLog {
  if (!logText) {
    return { conversationId: null, link: null, doneSha: null, error: null };
  }
  const masked = redactSecrets(logText);
  const convMatch = masked.match(CONVERSATION_CREATED_RE);
  const conversationId = convMatch?.[1]?.replace(/[),.;'"\]]+$/, "") ?? null;
  const doneSha = extractDoneSha(masked);
  const urlMatch = masked.match(AGY_URL_RE);
  const link = urlMatch?.[0]?.replace(/[),.;'"\]]+$/, "") ?? null;
  const errMatch = masked.match(FATAL_LOG_ERROR_RE);
  const error = errMatch?.[1]?.trim() ?? null;
  return { conversationId, link, doneSha, error };
}

export function detectTrustPrompt(paneText: string): boolean {
  if (!paneText) return false;
  return TRUST_PROMPT_RE.test(paneText);
}

function readLogMasked(logPath: string | null, extraSecrets: readonly (string | null | undefined)[] = []): string {
  if (!logPath || !existsSync(logPath)) return "";
  try {
    return redactSecrets(readFileSync(logPath, "utf8"), extraSecrets);
  } catch {
    return "";
  }
}

function shortAttemptSlug(attemptId: string): string {
  const cleaned = attemptId.replace(/[^a-zA-Z0-9_-]/g, "");
  return (cleaned || "run").slice(0, 12);
}

function sessionNameFor(attempt: AttemptRecord): string {
  return attempt.tmuxSession ?? `farcast-agy-${shortAttemptSlug(attempt.id)}`;
}

function logTail(text: string, lines = 8): string {
  return text.trim().split("\n").slice(-lines).join("\n");
}

/**
 * Runs Antigravity (`agy --remote-agent -i`) in a detached tmux session.
 * agy has no headless mode for remote agents (`-p` is unsupported with `--remote-agent`),
 * so the interactive CLI is the only documented way to start one. Farcast never types
 * into it: a folder-trust prompt is reported, not answered.
 */
export class AgyTmuxDriver implements AgyDriver {
  readonly kind = "tmux" as const;
  private readonly agyBinary: string;
  private readonly tmuxBinary: string;
  private readonly tmuxSocket?: string;
  private readonly pollAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly runner: CommandRunner, options: AgyAdapterOptions = {}) {
    this.agyBinary = options.agyBinary ?? "agy";
    this.tmuxBinary = options.tmuxBinary ?? "tmux";
    this.tmuxSocket = options.tmuxSocket;
    this.pollAttempts = Math.max(1, options.pollAttempts ?? DEFAULT_POLL_ATTEMPTS);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.timeoutMs = options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private requireBinaries(): void {
    if (!this.runner.which(this.agyBinary)) {
      throw new FarcastError("UNAVAILABLE", `Antigravity CLI ('${this.agyBinary}') is not installed or not on PATH.`, {
        exitCode: EXIT_CODE.UNAVAILABLE,
      });
    }
    if (!this.runner.which(this.tmuxBinary)) {
      throw new FarcastError("UNAVAILABLE", `tmux ('${this.tmuxBinary}') is required by the agy tmux driver.`, {
        exitCode: EXIT_CODE.UNAVAILABLE,
      });
    }
  }

  private tmuxVersionChecked = false;

  // tmux < 3.0 joins a multi-argument new-session command with spaces and runs it
  // through `sh -c`, which would make task and follow-up text shell syntax.
  private async requireSafeTmux(): Promise<void> {
    if (this.tmuxVersionChecked) return;
    const res = await this.runner.run(this.tmuxCmd(["-V"]), { timeoutMs: 5_000 });
    if (res.exitCode !== 0 || !isSafeTmuxVersion(res.stdout)) {
      throw new FarcastError(
        "UNAVAILABLE",
        `The agy tmux driver requires tmux 3.0 or newer (found '${res.stdout.trim() || "unknown"}').`,
        { exitCode: EXIT_CODE.UNAVAILABLE }
      );
    }
    this.tmuxVersionChecked = true;
  }

  // Targets are written `=name` (exact match): a bare `-t name` also matches any session starting with name.
  private tmuxCmd(args: string[]): string[] {
    return this.tmuxSocket ? [this.tmuxBinary, "-S", this.tmuxSocket, ...args] : [this.tmuxBinary, ...args];
  }

  private async capturePaneMasked(
    session: string,
    extraSecrets: readonly (string | null | undefined)[] = []
  ): Promise<{ alive: boolean; output: string }> {
    const res = await this.runner.run(this.tmuxCmd(["capture-pane", "-p", "-t", `=${session}:`]), { timeoutMs: 10_000 });
    return res.exitCode === 0
      ? { alive: true, output: redactSecrets(res.stdout, extraSecrets) }
      : { alive: false, output: "" };
  }

  async launch(ctx: AdapterLaunchContext): Promise<AdapterLaunchResult> {
    this.requireBinaries();
    await this.requireSafeTmux();
    if (ctx.logPath) mkdirSync(dirname(ctx.logPath), { recursive: true });

    const sessionName = sessionNameFor({ ...ctx.attempt, tmuxSession: null });
    const extraSecrets = [ctx.handoff.writeToken];
    const agyArgs = [
      this.agyBinary,
      "--remote-agent",
      ...(ctx.agyProject ? ["--project", ctx.agyProject] : []),
      // agy has no working --effort: the effort is part of the model ID (e.g. gemini-4-neon-low).
      ...(ctx.agyModel ? ["--model", ctx.agyModel] : []),
      "--log-file",
      ctx.logPath,
      "-i",
      ctx.prompt,
    ];
    const launchCmd = this.tmuxCmd([
      "new-session",
      "-d",
      "-s",
      sessionName,
      ...(ctx.repoLocalPath ? ["-c", ctx.repoLocalPath] : []),
      ...agyArgs,
    ]);

    const spawnRes = await this.runner.run(launchCmd, { cwd: ctx.repoLocalPath, timeoutMs: this.timeoutMs });
    if (spawnRes.exitCode !== 0) {
      const detail = redactSecrets([spawnRes.stdout, spawnRes.stderr].filter(Boolean).join("\n").trim(), extraSecrets);
      throw new FarcastError("ADAPTER_ERROR", `Failed to launch agy tmux session '${sessionName}': ${detail || "no output"}`, {
        cliReproducer: formatSafeCommand(launchCmd, extraSecrets),
      });
    }

    let lastOutput = "";
    // Only the log names the conversation: pane text wraps at the terminal width and echoes the task.
    const found = await poll(async () => {
      const pane = await this.capturePaneMasked(sessionName, extraSecrets);
      const logText = readLogMasked(ctx.logPath, extraSecrets);
      if (pane.output) lastOutput = pane.output;
      const parsed = parseAgyLog(logText);
      if (parsed.conversationId) return parsed;
      if (!pane.alive) return { exited: true as const, logText };
      return undefined;
    }, { attempts: this.pollAttempts, delayMs: this.pollIntervalMs });

    if (found && "exited" in found) {
      const detail = redactSecrets(logTail(found.logText || lastOutput), extraSecrets);
      throw new FarcastError("ADAPTER_ERROR", `agy exited before starting a remote conversation:\n${detail || "no output"}`, {
        cliReproducer: formatSafeCommand(launchCmd, extraSecrets),
      });
    }

    return {
      sessionId: found?.conversationId ?? null,
      link: found?.link ?? null,
      tmuxSession: sessionName,
      logPath: ctx.logPath,
      initialOutput: redactSecrets(lastOutput, extraSecrets) || undefined,
    };
  }

  async status(attempt: AttemptRecord): Promise<AdapterStatusResult> {
    this.requireBinaries();
    const logText = readLogMasked(attempt.logPath);
    const parsedLog = parseAgyLog(logText);
    const pane = attempt.tmuxSession
      ? await this.capturePaneMasked(attempt.tmuxSession)
      : { alive: false, output: "" };
    const parsedPane = parseAgyLog(pane.output);
    const conversationId = attempt.sessionId ?? parsedLog.conversationId;
    // After a follow-up the log still holds the previous turn's marker; it is not a new result.
    const fresh = (sha: string | null) => (sha && !sameSha(sha, attempt.resultSha) ? sha : null);
    const doneSha = fresh(parsedLog.doneSha) ?? fresh(parsedPane.doneSha);
    const link = attempt.link ?? parsedLog.link ?? parsedPane.link;
    const rawOutput = redactSecrets([logText, pane.output].filter(Boolean).join("\n").trim());

    // Launch can return before agy logs the conversation; report it so the service saves it.
    const sessionId = attempt.sessionId ? undefined : conversationId;
    const base = { doneSha: null, link, sessionId, rawOutput };

    if (doneSha) return { ...base, state: "done", message: `FARCAST_DONE ${doneSha}`, doneSha };
    if (parsedLog.error && !pane.alive && !conversationId) {
      return { ...base, state: "failed", message: parsedLog.error };
    }
    if (pane.alive) {
      const conv = conversationId ? ` for remote conversation ${conversationId}` : "";
      const active = `agy tmux session '${attempt.tmuxSession}' is active${conv}`;
      const needsInput = detectTrustPrompt(pane.output);
      const message = needsInput
        ? `Needs input: tmux attach -t ${attempt.tmuxSession}. ${active}`
        : active;
      return { ...base, state: "running", message, needsInput };
    }
    // Remote agy conversations survive local tmux teardown, so tmux exiting after
    // conversation creation is NOT a failure — the handoff branch is the done signal.
    if (conversationId) {
      return { ...base, state: "running", message: `Local tmux session exited; remote agy conversation ${conversationId} continues in cloud` };
    }
    return { ...base, state: "unknown", message: "No active agy tmux session or conversation ID found" };
  }

  async followup(
    attempt: AttemptRecord,
    message: string
  ): Promise<{ message: string; link?: string | null; sessionId?: string | null }> {
    this.requireBinaries();
    const conversationId = attempt.sessionId ?? parseAgyLog(readLogMasked(attempt.logPath)).conversationId;
    if (!conversationId) {
      throw new FarcastError("USAGE_ERROR", "Cannot send follow-up: attempt has no agy conversation ID.");
    }
    await this.requireSafeTmux();
    // The remote conversation outlives the local CLI, so the previous TUI is replaced under the
    // attempt's own session name, which `stop` and `clean` already remove.
    const sessionName = sessionNameFor(attempt);
    await this.runner.run(this.tmuxCmd(["kill-session", "-t", `=${sessionName}`]), { timeoutMs: 10_000 });
    const cmd = this.tmuxCmd([
      "new-session",
      "-d",
      "-s",
      sessionName,
      this.agyBinary,
      "--remote-agent",
      "-r",
      conversationId,
      ...(attempt.logPath ? ["--log-file", attempt.logPath] : []),
      "-i",
      message,
    ]);
    const res = await this.runner.run(cmd, { timeoutMs: this.timeoutMs });
    if (res.exitCode !== 0) {
      const detail = redactSecrets([res.stdout, res.stderr].filter(Boolean).join("\n").trim());
      throw new FarcastError("ADAPTER_ERROR", `Failed to send agy follow-up: ${detail || "no output"}`, {
        cliReproducer: formatSafeCommand(cmd),
      });
    }
    // agy exits within seconds when it cannot resume (bad ID, signed out); report that instead of success.
    const exited = await poll(async () => {
      const pane = await this.capturePaneMasked(sessionName);
      return pane.alive ? undefined : true;
    }, { attempts: Math.min(this.pollAttempts, FOLLOWUP_CHECK_ATTEMPTS), delayMs: this.pollIntervalMs });
    if (exited) {
      const detail = logTail(readLogMasked(attempt.logPath));
      throw new FarcastError("ADAPTER_ERROR", `agy exited instead of resuming conversation ${conversationId}:\n${detail || "no output"}`, {
        cliReproducer: formatSafeCommand(cmd),
      });
    }
    return {
      message: `Follow-up sent to agy remote conversation ${conversationId} via tmux session '${sessionName}'`,
      link: attempt.link,
      sessionId: attempt.sessionId ? undefined : conversationId,
    };
  }

  async stop(attempt: AttemptRecord): Promise<{ stopped: boolean; message: string }> {
    this.requireBinaries();
    let killedLocal = false;
    if (attempt.tmuxSession) {
      const killRes = await this.runner.run(this.tmuxCmd(["kill-session", "-t", `=${attempt.tmuxSession}`]), { timeoutMs: 10_000 });
      killedLocal = killRes.exitCode === 0;
    }
    return {
      stopped: false,
      message: killedLocal
        ? `Killed local tmux session '${attempt.tmuxSession}'; remote agy session cannot be forcefully cancelled via CLI and was marked stopped locally`
        : "Remote agy session cannot be forcefully cancelled via CLI; marked stopped locally",
    };
  }
}

export class AgyRemoteAdapter implements AgentAdapter {
  readonly name = "agy" as const;
  readonly driver: AgyDriver;
  private readonly agyBinary: string;
  private readonly tmuxBinary: string;

  constructor(
    private readonly runner: CommandRunner,
    options: AgyAdapterOptions = {}
  ) {
    this.agyBinary = options.agyBinary ?? "agy";
    this.tmuxBinary = options.tmuxBinary ?? "tmux";
    if (options.driver && typeof options.driver === "object") {
      this.driver = options.driver;
    } else {
      this.driver = new AgyTmuxDriver(runner, options);
    }
  }

  launch(ctx: AdapterLaunchContext): Promise<AdapterLaunchResult> {
    return this.driver.launch(ctx);
  }

  status(attempt: AttemptRecord): Promise<AdapterStatusResult> {
    return this.driver.status(attempt);
  }

  followup(
    attempt: AttemptRecord,
    message: string
  ): Promise<{ message: string; link?: string | null; sessionId?: string | null }> {
    return this.driver.followup(attempt, message);
  }

  stop(attempt: AttemptRecord): Promise<{ stopped: boolean; message: string }> {
    return this.driver.stop(attempt);
  }

  // Remote agy conversations have no documented per-conversation URL; never invent one.
  link(attempt: AttemptRecord): string | null {
    return attempt.link;
  }

  async doctor(): Promise<AdapterDoctorCheck> {
    const notes: string[] = [];
    const agyInstalled = Boolean(this.runner.which(this.agyBinary));
    const tmuxInstalled = Boolean(this.runner.which(this.tmuxBinary));

    if (!agyInstalled) {
      notes.push(`'${this.agyBinary}' CLI not found on PATH.`);
      if (!tmuxInstalled) {
        notes.push(`'${this.tmuxBinary}' not found on PATH (required for agy tmux driver).`);
      }
      return {
        agent: "agy",
        installed: false,
        version: null,
        authenticated: null,
        cloudSupported: false,
        quota: null,
        notes,
      };
    }

    let version: string | null = null;
    const versionRes = await this.runner.run([this.agyBinary, "--version"], { timeoutMs: 10_000 });
    if (versionRes.exitCode === 0) {
      version = redactSecrets(versionRes.stdout.trim().split("\n")[0] ?? "") || null;
    } else {
      notes.push("Failed to read `agy --version`.");
    }

    let quota: string | null = null;
    let authenticated: boolean | null = null;
    const usageRes = await this.runner.run([this.agyBinary, "usage"], { timeoutMs: 10_000 });
    const usageText = redactSecrets(`${usageRes.stdout}\n${usageRes.stderr}`.trim());
    if (usageRes.exitCode === 0) {
      authenticated = true;
      quota = usageText.split("\n").slice(0, 3).join(" | ") || null;
    } else if (/\b(not logged in|login|unauthorized|auth|401)\b/i.test(usageText)) {
      authenticated = false;
      notes.push("agy CLI is not authenticated; sign in before running remote agents.");
    } else if (usageText) {
      notes.push(`\`agy usage\` exited ${usageRes.exitCode}: ${usageText}`);
    }

    let tmuxUsable = tmuxInstalled;
    if (!tmuxInstalled) {
      notes.push(`'${this.tmuxBinary}' not found on PATH (required for agy tmux driver).`);
    } else {
      const tmuxVer = await this.runner.run([this.tmuxBinary, "-V"], { timeoutMs: 5_000 });
      if (tmuxVer.exitCode !== 0 || !isSafeTmuxVersion(tmuxVer.stdout)) {
        tmuxUsable = false;
        notes.push(`agy tmux driver requires tmux 3.0+ (found '${tmuxVer.stdout.trim() || "unknown"}').`);
      }
    }

    return {
      agent: "agy",
      installed: true,
      version,
      authenticated,
      cloudSupported: tmuxUsable,
      quota,
      notes,
    };
  }
}
