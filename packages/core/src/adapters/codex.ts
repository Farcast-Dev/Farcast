import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatSafeCommand, type CommandRunner } from "../exec.ts";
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

/** Codex CLI version verified for `codex exec --cloud --json`. */
export const RECOMMENDED_CODEX_VERSION = "0.177.4";

const DEFAULT_TIMEOUT_MS = 60_000;
const CODEX_TASK_URL_RE = /https:\/\/chatgpt\.com\/codex\/tasks\/[A-Za-z0-9._:/?=&%-]+/i;

export interface CodexAdapterOptions {
  binary?: string;
  commandTimeoutMs?: number;
}

export interface ParsedCodexJsonl {
  events: Array<Record<string, unknown>>;
  sessionId: string | null;
  link: string | null;
  state: AdapterStatusResult["state"];
  doneSha: string | null;
  messages: string[];
  error: string | null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function extractTextFromContent(content: unknown): string[] {
  if (typeof content === "string") {
    return content.trim() ? [content] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string" && block.trim()) {
      parts.push(block);
    } else if (block && typeof block === "object") {
      const obj = block as Record<string, unknown>;
      const text = asNonEmptyString(obj.text ?? obj.output_text ?? obj.content ?? obj.message);
      if (text) parts.push(text);
    }
  }
  return parts;
}

function extractMessageText(event: Record<string, unknown>): string[] {
  const texts: string[] = [];
  const direct = asNonEmptyString(event.text ?? event.message ?? event.output_text);
  if (direct) texts.push(direct);
  texts.push(...extractTextFromContent(event.content));

  const item = event.item;
  if (item && typeof item === "object") {
    const itemObj = item as Record<string, unknown>;
    const itemText = asNonEmptyString(itemObj.text ?? itemObj.message ?? itemObj.output_text);
    if (itemText) texts.push(itemText);
    texts.push(...extractTextFromContent(itemObj.content));
  }
  return texts;
}

function extractErrorText(event: Record<string, unknown>): string | null {
  const err = event.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    const msg = asNonEmptyString((err as Record<string, unknown>).message);
    if (msg) return msg;
  }
  return asNonEmptyString(event.message ?? event.detail);
}

function mapCodexRemoteState(raw: unknown): AdapterStatusResult["state"] {
  if (typeof raw !== "string") return "unknown";
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "running" ||
    normalized === "in_progress" ||
    normalized === "in-progress" ||
    normalized === "queued" ||
    normalized === "pending" ||
    normalized === "active" ||
    normalized === "starting"
  ) {
    return "running";
  }
  if (
    normalized === "completed" ||
    normalized === "complete" ||
    normalized === "done" ||
    normalized === "succeeded" ||
    normalized === "ready" ||
    normalized === "finished"
  ) {
    return "done";
  }
  if (
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "errored" ||
    normalized === "timed_out" ||
    normalized === "timeout"
  ) {
    return "failed";
  }
  if (
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "stopped" ||
    normalized === "aborted"
  ) {
    return "stopped";
  }
  return "unknown";
}

function extractCodexUrl(text: string): string | null {
  const match = text.match(CODEX_TASK_URL_RE);
  return match?.[0] ? match[0].replace(/[),.;'"\]]+$/, "") : null;
}

/**
 * Pure parser for newline-delimited JSON (JSONL) emitted by `codex exec --cloud --json`.
 */
export function parseCodexJsonl(raw: string): ParsedCodexJsonl {
  const events: Array<Record<string, unknown>> = [];
  let sessionId: string | null = null;
  let link: string | null = null;
  let state: AdapterStatusResult["state"] = "unknown";
  let doneSha: string | null = null;
  const messages: string[] = [];
  let error: string | null = null;

  if (!raw) {
    return { events, sessionId, link, state, doneSha, messages, error };
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const fallbackUrl = extractCodexUrl(line);
      if (fallbackUrl && !link) link = fallbackUrl;
      const fallbackSha = extractDoneSha(line);
      if (fallbackSha) doneSha = fallbackSha;
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const event = parsed as Record<string, unknown>;
    events.push(event);

    const type = asNonEmptyString(event.type)?.toLowerCase() ?? "";

    // Session / thread / task identifiers
    const nestedThread =
      event.thread && typeof event.thread === "object"
        ? (event.thread as Record<string, unknown>)
        : null;
    const nestedTask =
      event.task && typeof event.task === "object"
        ? (event.task as Record<string, unknown>)
        : null;
    const nestedSession =
      event.session && typeof event.session === "object"
        ? (event.session as Record<string, unknown>)
        : null;

    const candidateId =
      asNonEmptyString(
        event.thread_id ??
          event.threadId ??
          event.session_id ??
          event.sessionId ??
          event.task_id ??
          event.taskId ??
          nestedThread?.id ??
          nestedTask?.id ??
          nestedSession?.id
      ) ??
      (type === "thread.started" || type === "session.started" || type === "task.created"
        ? asNonEmptyString(event.id)
        : null);
    if (candidateId && !sessionId) {
      sessionId = candidateId;
    }

    const candidateLink = asNonEmptyString(
      event.url ??
        event.link ??
        event.task_url ??
        event.taskUrl ??
        event.web_url ??
        event.webUrl ??
        nestedTask?.url ??
        nestedTask?.link ??
        nestedSession?.url
    );
    if (candidateLink && !link) {
      link = candidateLink;
    }

    // Lifecycle state transitions
    if (type === "thread.started" || type === "turn.started" || type === "item.started") {
      if (state === "unknown") state = "running";
    } else if (type === "turn.completed" || type === "task.completed" || type === "completed") {
      state = "done";
    } else if (type === "turn.failed" || type === "task.failed" || type === "error") {
      state = "failed";
      const errMsg = extractErrorText(event);
      if (errMsg) error = errMsg;
    } else if (type === "turn.cancelled" || type === "task.cancelled" || type === "cancelled") {
      state = "stopped";
    } else if (event.status !== undefined) {
      const mapped = mapCodexRemoteState(event.status);
      if (mapped !== "unknown") state = mapped;
    }

    // Assistant / item messages
    const isMessageEvent =
      type === "item.completed" ||
      type === "item.updated" ||
      type === "message" ||
      type === "assistant.message" ||
      type === "response.output_text.done" ||
      event.item !== undefined;

    if (isMessageEvent) {
      const extractedTexts = extractMessageText(event);
      for (const text of extractedTexts) {
        messages.push(text);
        const sha = extractDoneSha(text);
        if (sha) doneSha = sha;
        const urlInText = extractCodexUrl(text);
        if (urlInText && !link) link = urlInText;
      }
    }
  }

  if (!sessionId && link) {
    const tail = link.split("/tasks/")[1]?.split(/[?#]/)[0]?.replace(/\/+$/, "");
    if (tail) sessionId = tail;
  }

  return { events, sessionId, link, state, doneSha, messages, error };
}

function isAuthErrorText(text: string): boolean {
  return /\b(not logged in|please login|unauthorized|authentication|401|invalid api key|codex login)\b/i.test(
    text
  );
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

export class CodexCloudAdapter implements AgentAdapter {
  readonly name = "codex" as const;
  private readonly binary: string;
  private statusUnsupported = false;
  private readonly timeoutMs: number;

  constructor(
    private readonly runner: CommandRunner,
    options: CodexAdapterOptions = {}
  ) {
    this.binary = options.binary ?? "codex";
    this.timeoutMs = options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private requireBinary(): void {
    if (!this.runner.which(this.binary)) {
      throw new FarcastError(
        "UNAVAILABLE",
        `Codex CLI ('${this.binary}') is not installed or not on PATH. Install Codex CLI (${RECOMMENDED_CODEX_VERSION}+).`,
        { exitCode: EXIT_CODE.UNAVAILABLE }
      );
    }
  }

  async launch(ctx: AdapterLaunchContext): Promise<AdapterLaunchResult> {
    this.requireBinary();

    const extraSecrets = [ctx.handoff.writeToken];
    const cmd = [
      this.binary,
      "exec",
      "--cloud",
      "--json",
      ...(ctx.codexEnv ? ["--env", ctx.codexEnv] : []),
      "-",
    ];

    // The prompt carries the Artifacts write token, so send it on stdin: argv is world-readable.
    const result = await this.runner.run(cmd, {
      cwd: ctx.repoLocalPath,
      stdin: ctx.prompt,
      timeoutMs: this.timeoutMs,
    });

    const maskedStdout = redactSecrets(result.stdout, extraSecrets);
    const maskedStderr = redactSecrets(result.stderr, extraSecrets);
    const logContent = maskedStdout.trim()
      ? maskedStdout
      : [maskedStdout, maskedStderr].filter(Boolean).join("\n").trim();

    writeLogSafely(ctx.logPath, logContent);

    const parsed = parseCodexJsonl(maskedStdout);
    let sessionId = parsed.sessionId;
    let link = parsed.link;

    if (!link) {
      link = extractCodexUrl(`${maskedStdout}\n${maskedStderr}`);
    }
    if (!sessionId && link) {
      const tail = link.split("/tasks/")[1]?.split(/[?#]/)[0]?.replace(/\/+$/, "");
      if (tail) sessionId = tail;
    }

    const combined = [maskedStdout, maskedStderr].filter(Boolean).join("\n").trim();

    if (result.timedOut && !sessionId && !link) {
      throw new FarcastError("TIMEOUT", "Timed out waiting for Codex cloud task launch.", {
        cliReproducer: formatSafeCommand(cmd, extraSecrets),
      });
    }

    if (result.exitCode !== 0 && !sessionId) {
      if (isAuthErrorText(combined)) {
        throw new FarcastError(
          "AUTH_ERROR",
          `Codex CLI authentication failed: ${parsed.error ?? (combined || "run `codex login`")}`,
          { exitCode: EXIT_CODE.UNAVAILABLE, cliReproducer: formatSafeCommand(cmd, extraSecrets) }
        );
      }
      if (/unexpected argument.*--cloud|unknown option.*--cloud/i.test(combined)) {
        throw new FarcastError(
          "UNAVAILABLE",
          `Installed Codex CLI does not support \`exec --cloud\` (verified ${RECOMMENDED_CODEX_VERSION}+).`,
          { exitCode: EXIT_CODE.UNAVAILABLE, cliReproducer: formatSafeCommand(cmd, extraSecrets) }
        );
      }
      // Codex reports an unknown or short-form environment ID only as gRPC INVALID_ARGUMENT.
      const envHint =
        ctx.codexEnv && /RpcStatus \{ code: 3\b/.test(combined)
          ? ` Codex rejected environment '${ctx.codexEnv}'. Use the full '<workspace-id>~asenvcfg_<hex>' ID from the environment-configs response, from the ChatGPT workspace \`codex login\` uses.`
          : "";
      throw new FarcastError(
        "ADAPTER_ERROR",
        `Codex cloud launch failed (exit ${result.exitCode}): ${parsed.error ?? (maskedStderr.trim() || maskedStdout.trim() || "no output")}${envHint}`,
        { cliReproducer: formatSafeCommand(cmd, extraSecrets) }
      );
    }

    if (!link && sessionId) {
      link = `https://chatgpt.com/local/${sessionId}`;
    }

    return {
      sessionId,
      link,
      logPath: ctx.logPath,
      initialOutput: logContent,
    };
  }

  async status(attempt: AttemptRecord): Promise<AdapterStatusResult> {
    this.requireBinary();

    const logText = readLogSafely(attempt.logPath);
    const logParsed = parseCodexJsonl(logText);

    let state: AdapterStatusResult["state"] = logParsed.state;
    let doneSha: string | null = logParsed.doneSha;
    let link: string | null = logParsed.link ?? this.link(attempt);
    let message: string | undefined =
      logParsed.error ?? logParsed.messages[logParsed.messages.length - 1];
    let rawOutput: string = logText;
    let checkError: string | undefined;

    if (attempt.sessionId && !this.statusUnsupported) {
      const remoteRes = await this.runner.run(
        [this.binary, "cloud", "status", attempt.sessionId, "--json"],
        { timeoutMs: this.timeoutMs }
      );

      if (remoteRes.exitCode === 0 && remoteRes.stdout.trim()) {
        const maskedRemote = redactSecrets(remoteRes.stdout.trim());
        rawOutput = maskedRemote;

        let handledSingleJson = false;
        try {
          const obj = JSON.parse(maskedRemote) as Record<string, unknown>;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            handledSingleJson = true;
            const remoteState = mapCodexRemoteState(obj.status ?? obj.state);
            if (remoteState !== "unknown") state = remoteState;

            const remoteUrl = asNonEmptyString(
              obj.url ?? obj.link ?? obj.task_url ?? obj.web_url
            );
            if (remoteUrl) link = remoteUrl;

            const remoteTexts = [
              ...extractMessageText(obj),
              asNonEmptyString(obj.summary ?? obj.output ?? obj.result) ?? "",
            ].filter(Boolean);
            for (const t of remoteTexts) {
              const sha = extractDoneSha(t);
              if (sha) doneSha = sha;
            }
            const errMsg = extractErrorText(obj);
            if (errMsg) {
              message = errMsg;
            } else if (remoteTexts.length > 0) {
              message = remoteTexts[remoteTexts.length - 1];
            } else if (typeof obj.status === "string") {
              message = `Codex cloud status: ${obj.status}`;
            }
          }
        } catch {
          // May be JSONL output instead of a single JSON object.
        }

        if (!handledSingleJson) {
          const remoteParsed = parseCodexJsonl(maskedRemote);
          if (remoteParsed.state !== "unknown") state = remoteParsed.state;
          if (remoteParsed.doneSha) doneSha = remoteParsed.doneSha;
          if (remoteParsed.link) link = remoteParsed.link;
          if (remoteParsed.error) {
            message = remoteParsed.error;
          } else if (remoteParsed.messages.length > 0) {
            message = remoteParsed.messages[remoteParsed.messages.length - 1];
          }
        }
      } else if (/(?:unrecognized|unknown) (?:sub)?command[: ]+['"]?(?:cloud|status)\b/i.test(remoteRes.stderr)) {
        this.statusUnsupported = true;
      } else {
        checkError = `Codex cloud status unavailable (exit ${remoteRes.exitCode}); the handoff will still be checked.`;
      }
    }

    if (this.statusUnsupported && (state === "running" || state === "unknown")) {
      state = "unknown";
      message = "No remote status command in this Codex CLI. Watching the handoff branch.";
    }
    if (state === "unknown" && doneSha) {
      state = "done";
    }

    return {
      state,
      message: message ? redactSecrets(message) : undefined,
      doneSha,
      checkError,
      link,
      rawOutput: rawOutput ? redactSecrets(rawOutput) : undefined,
    };
  }

  async followup(
    attempt: AttemptRecord,
    message: string
  ): Promise<{ message: string; link?: string | null }> {
    this.requireBinary();

    if (!attempt.sessionId) {
      throw new FarcastError(
        "USAGE_ERROR",
        "Cannot send follow-up: attempt has no Codex session/thread ID."
      );
    }

    const cmd = [this.binary, "exec", "resume", "--cloud", "--json", attempt.sessionId, "-"];
    const result = await this.runner.run(cmd, { stdin: message, timeoutMs: this.timeoutMs });
    if (result.timedOut) {
      throw new FarcastError("TIMEOUT", "Codex follow-up timed out. Check the session before retrying.", {
        cliReproducer: formatSafeCommand(cmd),
      });
    }
    if (result.exitCode !== 0) {
      const output = redactSecrets([result.stdout, result.stderr].filter(Boolean).join("\n").trim());
      throw new FarcastError(
        "ADAPTER_ERROR",
        `Codex follow-up failed (exit ${result.exitCode}): ${output || "no output"}`,
        { cliReproducer: formatSafeCommand(cmd) }
      );
    }

    const maskedStdout = redactSecrets(result.stdout.trim());
    const maskedStderr = redactSecrets(result.stderr.trim());
    const combined = [maskedStdout, maskedStderr].filter(Boolean).join("\n").trim();

    appendLogSafely(attempt.logPath, maskedStdout || combined);

    const parsed = parseCodexJsonl(maskedStdout);
    const summary =
      parsed.messages[parsed.messages.length - 1] ??
      (combined || `Follow-up sent to Codex session ${attempt.sessionId}`);

    return {
      message: redactSecrets(summary),
      link: parsed.link ?? this.link(attempt),
    };
  }

  async stop(attempt: AttemptRecord): Promise<{ stopped: boolean; message: string }> {
    this.requireBinary();

    if (!attempt.sessionId) {
      return {
        stopped: false,
        message: "No Codex session ID recorded; marked stopped locally",
      };
    }

    const result = await this.runner.run([this.binary, "cloud", "cancel", attempt.sessionId], {
      timeoutMs: this.timeoutMs,
    });

    if (result.exitCode === 0) {
      const out = redactSecrets(result.stdout.trim());
      return {
        stopped: true,
        message: out || `Cancelled Codex cloud task ${attempt.sessionId}`,
      };
    }

    return {
      stopped: false,
      message: "Codex cloud CLI does not support remote cancel; marked stopped locally",
    };
  }

  link(attempt: AttemptRecord): string | null {
    if (attempt.link) return attempt.link;
    if (attempt.sessionId) return `https://chatgpt.com/local/${attempt.sessionId}`;
    return null;
  }

  async doctor(): Promise<AdapterDoctorCheck> {
    const notes: string[] = [];
    if (!this.runner.which(this.binary)) {
      return {
        agent: "codex",
        installed: false,
        version: null,
        authenticated: null,
        cloudSupported: null,
        notes: [
          `'${this.binary}' CLI not found on PATH (verified with Codex CLI ${RECOMMENDED_CODEX_VERSION}+).`,
        ],
      };
    }

    let version: string | null = null;
    const versionRes = await this.runner.run([this.binary, "--version"], { timeoutMs: 10_000 });
    if (versionRes.exitCode === 0) {
      version = redactSecrets(versionRes.stdout.trim().split("\n")[0] ?? "") || null;
    } else {
      notes.push("Failed to read `codex --version`.");
    }

    let cloudSupported: boolean | null = null;
    const helpRes = await this.runner.run([this.binary, "exec", "--help"], { timeoutMs: 10_000 });
    if (helpRes.exitCode === 0) {
      const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
      cloudSupported = /--cloud\b/.test(helpText);
      if (!cloudSupported) {
        notes.push(
          `\`--cloud\` flag not detected in \`codex exec --help\` (verified ${RECOMMENDED_CODEX_VERSION}+).`
        );
      }
    } else {
      notes.push("Failed to inspect `codex exec --help`.");
    }

    let authenticated: boolean | null = null;
    const authRes = await this.runner.run([this.binary, "login", "status"], { timeoutMs: 10_000 });
    const authText = redactSecrets(`${authRes.stdout}\n${authRes.stderr}`.trim());
    if (authRes.exitCode === 0) {
      authenticated = !/\bnot logged in\b/i.test(authText);
    } else if (isAuthErrorText(authText)) {
      authenticated = false;
      notes.push("Codex CLI is not authenticated; run `codex login`.");
    }

    notes.push(`Verified Codex CLI version: ${RECOMMENDED_CODEX_VERSION}+.`);

    return {
      agent: "codex",
      installed: true,
      version,
      authenticated,
      cloudSupported,
      notes,
    };
  }
}
