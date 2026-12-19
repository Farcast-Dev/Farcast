import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatSafeCommand, type CommandResult, type CommandRunner } from "../exec.ts";
import { toGitHubOwnerRepo } from "../git.ts";
import { kiroSessionUrl } from "../session-links.ts";
import { redactSecrets } from "../redact.ts";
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

/** Kiro CLI version verified for `kiro-cli chat --v3 --no-interactive --cloud --output-format stream-json`. */
export const RECOMMENDED_KIRO_VERSION = "3.11.0";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 90_000;
const SESSION_ID_RE = /"sessionId"\s*:\s*"[^"\s]+"/;
const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface KiroAdapterOptions {
  binary?: string;
  commandTimeoutMs?: number;
  /** Hard limit for a launch or follow-up to report its cloud session ID before it is killed. */
  launchTimeoutMs?: number;
}

export interface ParsedKiroStreamJson {
  events: Array<Record<string, unknown>>;
  sessionId: string | null;
  state: AdapterStatusResult["state"];
  doneSha: string | null;
  messages: string[];
  finalText: string | null;
  error: string | null;
  /** The local CLI was ended by a signal; the cloud session keeps running. */
  interrupted: boolean;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function chunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(chunkText).join("");
  const obj = asObject(content);
  return obj && typeof obj.text === "string" ? obj.text : "";
}

/** Pure parser for the JSON Lines `{type, data}` events of `kiro-cli chat --output-format stream-json`. */
export function parseKiroStreamJson(raw: string): ParsedKiroStreamJson {
  const events: Array<Record<string, unknown>> = [];
  let sessionId: string | null = null;
  let state: AdapterStatusResult["state"] = "unknown";
  let doneSha: string | null = null;
  const messages: string[] = [];
  let finalText: string | null = null;
  let error: string | null = null;
  let interrupted = false;
  let pendingChunk = "";

  const flushChunk = () => {
    const text = pendingChunk.trim();
    pendingChunk = "";
    if (!text) return;
    messages.push(text);
    doneSha = extractDoneSha(text) ?? doneSha;
  };

  for (const rawLine of (raw ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let event: Record<string, unknown> | null;
    try {
      event = asObject(JSON.parse(line));
    } catch {
      doneSha = extractDoneSha(line) ?? doneSha;
      continue;
    }
    if (!event) continue;
    events.push(event);

    const type = asNonEmptyString(event.type) ?? "";
    const data = asObject(event.data) ?? {};
    sessionId = sessionId ?? asNonEmptyString(data.sessionId);

    const update = type === "sessionUpdate" ? asObject(data.update) : null;
    if (update?.sessionUpdate === "agent_message_chunk") {
      pendingChunk += chunkText(update.content);
      if (state === "unknown") state = "running";
      continue;
    }
    flushChunk();

    switch (type) {
      case "runStarted":
        state = "running";
        error = null;
        interrupted = false;
        finalText = null;
        break;
      case "sandboxStatus":
      case "sessionUpdate":
      case "metadata":
        if (state === "unknown") state = "running";
        break;
      case "runFinished": {
        const status = asNonEmptyString(data.status)?.toLowerCase() ?? "";
        const text = asNonEmptyString(data.finalText);
        if (text) {
          finalText = text;
          if (messages[messages.length - 1] !== text) messages.push(text);
          doneSha = extractDoneSha(text) ?? doneSha;
        }
        if (status === "success") {
          state = "done";
        } else if (status === "cancelled" || status === "canceled" || status === "stopped") {
          state = "stopped";
        } else {
          state = "failed";
          error = asNonEmptyString(data.message) ?? `Kiro run finished with status ${status || "unknown"}`;
        }
        break;
      }
      case "runError":
        if (asNonEmptyString(data.stage)?.toLowerCase() === "interrupted") {
          interrupted = true;
        } else {
          state = "failed";
          error = asNonEmptyString(data.message) ?? "Kiro run failed";
        }
        break;
    }
  }
  flushChunk();

  return { events, sessionId, state, doneSha, messages, finalText, error, interrupted };
}

function mapKiroSessionStatus(raw: unknown): AdapterStatusResult["state"] {
  const normalized = asNonEmptyString(raw)?.toLowerCase() ?? "";
  if (normalized === "running" || normalized === "active" || normalized === "busy") return "running";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (["completed", "done", "success"].includes(normalized)) return "done";
  if (["idle", "stopped", "cancelled", "canceled"].includes(normalized)) return "stopped";
  return "unknown";
}

/** Finds one session in `kiro-cli chat --cloud --list-sessions --format json` output (groups of sessions per cwd). */
export function findKiroSession(raw: string, sessionId: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const groups = Array.isArray(parsed) ? parsed : [parsed];
  for (const group of groups) {
    const sessions = asObject(group)?.sessions;
    if (!Array.isArray(sessions)) continue;
    for (const session of sessions) {
      const obj = asObject(session);
      if (obj && obj.sessionId === sessionId) return obj;
    }
  }
  return null;
}

function isAuthErrorText(text: string): boolean {
  return /\b(not logged in|log ?in|unauthori[sz]ed|unauthenticated|expired|401)\b/i.test(text);
}

function writeLogSafely(logPath: string, content: string): void {
  if (!logPath) return;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, content, "utf8");
  } catch {
    // Best-effort log persistence.
  }
}

function appendLogSafely(logPath: string | null, content: string): void {
  if (!logPath || !content) return;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `\n${content}\n`, "utf8");
  } catch {
    // Best-effort log append.
  }
}

function readLogSafely(logPath: string | null): string {
  if (!logPath || !existsSync(logPath)) return "";
  try {
    return redactSecrets(readFileSync(logPath, "utf8"));
  } catch {
    return "";
  }
}

export class KiroCloudAdapter implements AgentAdapter {
  readonly name = "kiro" as const;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly launchTimeoutMs: number;

  constructor(
    private readonly runner: CommandRunner,
    options: KiroAdapterOptions = {}
  ) {
    this.binary = options.binary ?? "kiro-cli";
    this.timeoutMs = options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  }

  private requireBinary(): void {
    if (!this.runner.which(this.binary)) {
      throw new FarcastError(
        "UNAVAILABLE",
        `Kiro CLI ('${this.binary}') is not installed or not on PATH. Install Kiro CLI (${RECOMMENDED_KIRO_VERSION}+).`,
        { exitCode: EXIT_CODE.UNAVAILABLE }
      );
    }
  }

  // The headless cloud run blocks until the remote turn ends, and a signal ends only the local
  // CLI (the cloud session keeps running), so detach as soon as the session ID is printed.
  private runDetached(cmd: string[], stdin: string, cwd?: string): Promise<CommandResult> {
    return this.runner.run(cmd, {
      cwd,
      stdin,
      timeoutMs: this.launchTimeoutMs,
      stopOnStdout: SESSION_ID_RE,
    });
  }

  async launch(ctx: AdapterLaunchContext): Promise<AdapterLaunchResult> {
    this.requireBinary();

    const extraSecrets = [ctx.handoff.writeToken];
    const slug = toGitHubOwnerRepo(ctx.run.repo);
    if (!GITHUB_SLUG_RE.test(slug)) {
      throw new FarcastError(
        "USAGE_ERROR",
        "Kiro cloud needs a GitHub repository. Pass --repo owner/name and grant Kiro access to it."
      );
    }
    const cmd = [
      this.binary,
      "chat",
      "--v3",
      "--no-interactive",
      "--cloud",
      "--output-format",
      "stream-json",
      "--repo",
      slug,
    ];

    // The prompt carries the Artifacts write token, so send it on stdin: argv is world-readable.
    const result = await this.runDetached(cmd, ctx.prompt, ctx.repoLocalPath);

    const maskedStdout = redactSecrets(result.stdout, extraSecrets);
    const maskedStderr = redactSecrets(result.stderr, extraSecrets);
    const combined = [maskedStdout, maskedStderr].filter(Boolean).join("\n").trim();
    const logContent = maskedStdout.trim() ? maskedStdout : combined;
    writeLogSafely(ctx.logPath, logContent);

    const parsed = parseKiroStreamJson(maskedStdout);
    const sessionId = parsed.sessionId;
    const reproducer = formatSafeCommand(cmd, extraSecrets);

    if (parsed.state === "failed") {
      throw new FarcastError(
        isAuthErrorText(parsed.error ?? "") ? "AUTH_ERROR" : "ADAPTER_ERROR",
        `Kiro cloud launch failed${sessionId ? ` (session ${sessionId})` : ""}: ${parsed.error ?? "unknown error"}`,
        { cliReproducer: reproducer }
      );
    }

    if (!sessionId) {
      if (result.timedOut) {
        throw new FarcastError("TIMEOUT", "Timed out waiting for the Kiro cloud session to start.", {
          cliReproducer: reproducer,
        });
      }
      if (isAuthErrorText(combined)) {
        throw new FarcastError(
          "AUTH_ERROR",
          `Kiro CLI authentication failed: ${combined || "run `kiro-cli login`"}. Run \`kiro-cli login\` (cloud sessions need Kiro Pro+).`,
          { exitCode: EXIT_CODE.UNAVAILABLE, cliReproducer: reproducer }
        );
      }
      if (/unexpected argument|unknown (?:option|argument)|unrecognized/i.test(combined) && /--(?:cloud|v3)\b/.test(combined)) {
        throw new FarcastError(
          "UNAVAILABLE",
          `Installed Kiro CLI does not support \`chat --v3 --cloud\` (verified ${RECOMMENDED_KIRO_VERSION}+).`,
          { exitCode: EXIT_CODE.UNAVAILABLE, cliReproducer: reproducer }
        );
      }
      throw new FarcastError(
        "ADAPTER_ERROR",
        `Kiro cloud launch did not report a session ID (exit ${result.exitCode}): ${maskedStderr.trim() || maskedStdout.trim() || "no output"}`,
        { cliReproducer: reproducer }
      );
    }

    return {
      sessionId,
      link: kiroSessionUrl(sessionId),
      logPath: ctx.logPath,
      initialOutput: logContent,
    };
  }

  async status(attempt: AttemptRecord): Promise<AdapterStatusResult> {
    this.requireBinary();

    const logText = readLogSafely(attempt.logPath);
    const logParsed = parseKiroStreamJson(logText);

    let state = logParsed.state;
    let message: string | undefined =
      logParsed.error ?? logParsed.messages[logParsed.messages.length - 1];
    let rawOutput = logText;
    let checkError: string | undefined;

    if (attempt.sessionId) {
      const res = await this.runner.run(
        [this.binary, "chat", "--cloud", "--list-sessions", "--format", "json"],
        { timeoutMs: this.timeoutMs }
      );
      const session = res.exitCode === 0 ? findKiroSession(res.stdout, attempt.sessionId) : null;
      if (!session) checkError = res.exitCode === 0
        ? "Kiro did not list this session; the handoff will still be checked."
        : `Kiro session lookup failed (exit ${res.exitCode}).`;
      if (session) {
        const remoteState = mapKiroSessionStatus(session.status);
        if (remoteState !== "unknown") state = remoteState;
        const status = asNonEmptyString(session.status);
        if (status?.toLowerCase() === "idle") {
          message = "Kiro is idle without a new handoff commit. Check Session setup and the last reply in Kiro before resuming.";
        } else if (status && !logParsed.error) message = `Kiro cloud session status: ${status}`;
        rawOutput = JSON.stringify(session);
      }
    }

    if (state === "unknown" && logParsed.doneSha) state = "done";

    return {
      state,
      message: message ? redactSecrets(message) : undefined,
      doneSha: logParsed.doneSha,
      checkError,
      link: this.link(attempt),
      rawOutput: rawOutput ? redactSecrets(rawOutput) : undefined,
    };
  }

  async followup(attempt: AttemptRecord, message: string): Promise<{ message: string; link?: string | null }> {
    this.requireBinary();

    if (!attempt.sessionId) {
      throw new FarcastError("USAGE_ERROR", "Cannot send follow-up: attempt has no Kiro session ID.");
    }

    const cmd = [
      this.binary,
      "chat",
      "--v3",
      "--no-interactive",
      "--resume-id",
      attempt.sessionId,
      "--output-format",
      "stream-json",
    ];
    const result = await this.runDetached(cmd, message);

    const maskedStdout = redactSecrets(result.stdout.trim());
    const maskedStderr = redactSecrets(result.stderr.trim());
    const combined = [maskedStdout, maskedStderr].filter(Boolean).join("\n").trim();
    appendLogSafely(attempt.logPath, maskedStdout || combined);

    const parsed = parseKiroStreamJson(maskedStdout);
    if (parsed.state === "failed" || (!parsed.sessionId && !result.stoppedEarly && result.exitCode !== 0)) {
      throw new FarcastError(
        isAuthErrorText(parsed.error ?? combined) ? "AUTH_ERROR" : "ADAPTER_ERROR",
        `Kiro follow-up failed (exit ${result.exitCode}): ${parsed.error ?? (combined || "no output")}`,
        { cliReproducer: formatSafeCommand(cmd) }
      );
    }

    const summary =
      parsed.finalText ??
      parsed.messages[parsed.messages.length - 1] ??
      `Follow-up sent to Kiro session ${attempt.sessionId}`;
    return { message: redactSecrets(summary), link: this.link(attempt) };
  }

  async stop(attempt: AttemptRecord): Promise<{ stopped: boolean; message: string }> {
    return {
      stopped: false,
      message: `Kiro CLI cannot cancel a cloud session; stop or delete${attempt.sessionId ? ` session ${attempt.sessionId}` : " it"} in Kiro (web or IDE). Marked stopped locally`,
    };
  }

  link(attempt: AttemptRecord): string | null {
    return kiroSessionUrl(attempt.sessionId);
  }

  async doctor(): Promise<AdapterDoctorCheck> {
    const notes: string[] = [];
    if (!this.runner.which(this.binary)) {
      return {
        agent: "kiro",
        installed: false,
        version: null,
        authenticated: null,
        cloudSupported: null,
        notes: [`'${this.binary}' CLI not found on PATH (verified with Kiro CLI ${RECOMMENDED_KIRO_VERSION}+).`],
      };
    }

    let version: string | null = null;
    const versionRes = await this.runner.run([this.binary, "--version"], { timeoutMs: 10_000 });
    if (versionRes.exitCode === 0) {
      version = redactSecrets(versionRes.stdout.trim().split("\n")[0] ?? "") || null;
    } else {
      notes.push("Failed to read `kiro-cli --version`.");
    }

    let cloudSupported: boolean | null = null;
    const helpRes = await this.runner.run([this.binary, "chat", "--help"], { timeoutMs: 10_000 });
    if (helpRes.exitCode === 0) {
      cloudSupported = /--cloud\b/.test(`${helpRes.stdout}\n${helpRes.stderr}`);
      if (!cloudSupported) {
        notes.push(`\`--cloud\` flag not detected in \`kiro-cli chat --help\` (verified ${RECOMMENDED_KIRO_VERSION}+).`);
      }
    } else {
      notes.push("Failed to inspect `kiro-cli chat --help`.");
    }

    // `whoami` prints the account email; only its exit code is used.
    const authRes = await this.runner.run([this.binary, "whoami"], { timeoutMs: 10_000 });
    const authenticated = authRes.exitCode === 0;
    notes.push(authenticated ? "Kiro CLI is logged in." : "Kiro CLI is not logged in; run `kiro-cli login`.");
    notes.push("Kiro cloud sessions need a Kiro Pro+ plan. Kiro CLI cannot cancel cloud sessions; stop them in Kiro.");
    notes.push(`Verified Kiro CLI version: ${RECOMMENDED_KIRO_VERSION}+.`);

    return { agent: "kiro", installed: true, version, authenticated, cloudSupported, notes };
  }
}
