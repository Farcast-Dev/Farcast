import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FetchLike } from "../artifacts.ts";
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

/** Minimum Claude Code CLI version tested with `--cloud`, `-p --output-format json --cloud <id>` and `agents --json --all`. */
export const RECOMMENDED_CLAUDE_VERSION = "2.1.112";

const DEFAULT_TIMEOUT_MS = 60_000;
const CLAUDE_CODE_URL_RE = /https:\/\/claude\.ai\/code\/[A-Za-z0-9._:/?=&%-]+/i;
const SESSION_PREFIX_RE = /\b(session_[A-Za-z0-9_-]{4,})\b/;
const UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const DONE_SHA_RE = /\bFARCAST_DONE\s+([0-9a-fA-F]{7,40})\b/g;
const CLOUD_SESSION_ID_RE = /^(?:session|cse)_[A-Za-z0-9_-]{4,}$/;
const CLOUD_SESSION_URL_RE = /^https:\/\/claude\.ai\/code\/([A-Za-z0-9_-]{4,})\/?(?:[?#].*)?$/;
const ATTEMPT_ID_RE = /^[A-Za-z0-9_-]+$/;
const ROUTINE_ID_RE = /^trig_[A-Za-z0-9]+$/;
export const CLAUDE_ROUTINE_API_BASE_URL = "https://api.anthropic.com";
const ROUTINE_BETA = "experimental-cc-routine-2026-04-01";

export interface ClaudeAdapterOptions {
  binary?: string;
  commandTimeoutMs?: number;
  /** Directory for pending prompt files (0600). */
  pendingPromptDir?: string;
  fetch?: FetchLike;
  routineApiBaseUrl?: string;
}

function assertSafeAttemptId(id: string): string {
  if (!ATTEMPT_ID_RE.test(id)) {
    throw new FarcastError("USAGE_ERROR", `Invalid attempt ID "${id}"`);
  }
  return id;
}

/** POSIX single-quote one shell argument. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Accepts a `session_...`/`cse_...` ID or a `https://claude.ai/code/<id>` URL. */
export function parseClaudeAttachTarget(input: string): { sessionId: string; link: string } | null {
  const value = input.trim();
  if (CLOUD_SESSION_ID_RE.test(value)) {
    return { sessionId: value, link: `https://claude.ai/code/${value}` };
  }
  const match = value.match(CLOUD_SESSION_URL_RE);
  if (match?.[1]) {
    const { sessionId } = extractClaudeSession(value);
    if (sessionId === match[1]) return { sessionId, link: `https://claude.ai/code/${sessionId}` };
  }
  return null;
}

export function extractDoneSha(text: string): string | null {
  if (!text) return null;
  let lastSha: string | null = null;
  for (const match of text.matchAll(DONE_SHA_RE)) {
    if (match[1]) lastSha = match[1];
  }
  return lastSha;
}

/** Parses `claude -p --output-format json --cloud <id>`: `{ok, session_id, url}` or `{ok: false, session_id, error}`. */
export function parseFollowupJson(
  stdout: string
): { ok: boolean; sessionId: string | null; url: string | null; error: string | null } | null {
  const line = stdout
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"));
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (typeof parsed.ok !== "boolean") return null;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    return { ok: parsed.ok, sessionId: str(parsed.session_id), url: str(parsed.url), error: str(parsed.error) };
  } catch {
    return null;
  }
}

export function extractClaudeSession(text: string): {
  sessionId: string | null;
  link: string | null;
} {
  if (!text) return { sessionId: null, link: null };

  let sessionId: string | null = null;
  let link: string | null = null;

  // Try structured JSON if CLI output is a JSON object
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const rawId = parsed.session_id ?? parsed.sessionId ?? parsed.id;
      const rawUrl = parsed.url ?? parsed.link ?? parsed.web_url ?? parsed.webUrl;
      if (typeof rawId === "string" && rawId.trim()) sessionId = rawId.trim();
      if (typeof rawUrl === "string" && rawUrl.trim()) link = rawUrl.trim();
    } catch {
      // Fall through to regex extraction.
    }
  }

  if (!link) {
    const urlMatch = text.match(CLAUDE_CODE_URL_RE);
    if (urlMatch?.[0]) {
      link = urlMatch[0].replace(/[),.;'"\]]+$/, "");
    }
  }

  if (!sessionId && link) {
    const tail = link.split("/code/")[1]?.split(/[?#]/)[0]?.replace(/\/+$/, "");
    if (tail) sessionId = tail;
  }

  if (!sessionId) {
    const sessionMatch = text.match(SESSION_PREFIX_RE);
    if (sessionMatch?.[1]) {
      sessionId = sessionMatch[1];
    }
  }

  if (!sessionId) {
    const labeled = text.match(/\bsession[_\s-]*id\s*[:=]\s*([A-Za-z0-9_-]{4,})/i);
    if (labeled?.[1]) {
      sessionId = labeled[1];
    }
  }

  if (!sessionId) {
    const uuidMatch = text.match(UUID_RE);
    if (uuidMatch?.[1]) {
      sessionId = uuidMatch[1];
    }
  }

  if (!link && sessionId) {
    link = `https://claude.ai/code/${sessionId}`;
  }

  return { sessionId, link };
}

function isAuthErrorText(text: string): boolean {
  return /\b(not logged in|please login|unauthorized|authentication|auth required|401|invalid api key)\b/i.test(
    text
  );
}

function writeLogSafely(logPath: string | null, content: string): void {
  if (!logPath) return;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    writeFileSync(logPath, content, "utf8");
  } catch {
    // Best-effort log persistence.
  }
}

function appendLogSafely(logPath: string | null, content: string): void {
  if (!logPath || !content) return;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, `\n${content}\n`, "utf8");
  } catch {
    // Best-effort log append.
  }
}

export class ClaudeCloudAdapter implements AgentAdapter {
  readonly name = "claude" as const;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly pendingPromptDir: string;
  private readonly fetchImpl: FetchLike;
  private readonly routineApiBaseUrl: string;

  constructor(
    private readonly runner: CommandRunner,
    options: ClaudeAdapterOptions = {}
  ) {
    this.binary = options.binary ?? "claude";
    this.timeoutMs = options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pendingPromptDir =
      options.pendingPromptDir ?? path.join(os.homedir(), ".farcast", "pending");
    this.fetchImpl = options.fetch ?? fetch;
    this.routineApiBaseUrl = (options.routineApiBaseUrl ?? CLAUDE_ROUTINE_API_BASE_URL).replace(/\/+$/, "");
  }

  private requireBinary(): void {
    if (!this.runner.which(this.binary)) {
      throw new FarcastError(
        "UNAVAILABLE",
        `Claude CLI ('${this.binary}') is not installed or not on PATH. Install Claude Code CLI (${RECOMMENDED_CLAUDE_VERSION}+).`,
        { exitCode: EXIT_CODE.UNAVAILABLE }
      );
    }
  }

  /** Path of the prompt file an attempt waits on until its session is started. */
  pendingPromptPath(attemptId: string): string {
    return path.join(this.pendingPromptDir, `${assertSafeAttemptId(attemptId)}.prompt.txt`);
  }

  /**
   * New Claude CLIs only create cloud sessions from an interactive terminal, and Farcast does not
   * fake one. With a configured scheduled task (API trigger), Farcast fires it with the prompt;
   * otherwise it writes the prompt to a 0600 file and hands the user the command to run themselves.
   */
  async launch(ctx: AdapterLaunchContext): Promise<AdapterLaunchResult> {
    if (ctx.claudeRoutine) return this.fireRoutine(ctx, ctx.claudeRoutine);
    this.requireBinary();
    const promptPath = this.pendingPromptPath(ctx.attempt.id);
    mkdirSync(this.pendingPromptDir, { recursive: true, mode: 0o700 });
    writeFileSync(promptPath, ctx.prompt, { encoding: "utf8", mode: 0o600 });
    chmodSync(promptPath, 0o600);

    const launch = `${this.binary} --cloud "$(cat ${shQuote(promptPath)})"`;
    const pendingCommand = ctx.repoLocalPath ? `cd ${shQuote(ctx.repoLocalPath)} && ${launch}` : launch;
    const message = [
      `Claude cloud sessions must be started from an interactive terminal. Run${ctx.repoLocalPath ? "" : ` from a checkout of ${ctx.run.repo}`}:`,
      `  ${pendingCommand}`,
      "Farcast picks up the result from the handoff branch; `farcast attach " + ctx.run.id + " <session-url>` is optional (link and follow-ups).",
    ].join("\n");
    writeLogSafely(ctx.logPath, `${message}\n`);
    return { sessionId: null, link: null, logPath: ctx.logPath, initialOutput: message, pendingCommand };
  }

  /**
   * Starts a cloud session through a scheduled task's documented `/fire` endpoint. The token can only
   * fire that one task; it is not a Claude login. The prompt arrives as `<routine-fire-payload>` text,
   * so the task's saved instructions must tell Claude to carry out that payload.
   */
  private async fireRoutine(
    ctx: AdapterLaunchContext,
    routine: { id: string; token: string }
  ): Promise<AdapterLaunchResult> {
    if (!ROUTINE_ID_RE.test(routine.id)) {
      throw new FarcastError("USAGE_ERROR", `Invalid Claude scheduled task ID "${redactSecrets(routine.id)}": expected trig_...`);
    }
    const url = `${this.routineApiBaseUrl}/v1/claude_code/routines/${routine.id}/fire`;
    const reproducer = `curl -X POST ${url} -H "Authorization: Bearer [REDACTED]" -H "anthropic-beta: ${ROUTINE_BETA}"`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${routine.token}`,
          "anthropic-beta": ROUTINE_BETA,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: ctx.prompt }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new FarcastError(
        "ADAPTER_ERROR",
        `Could not fire Claude scheduled task ${routine.id}: ${redactSecrets(err instanceof Error ? err.message : String(err), [routine.token])}`,
        { cliReproducer: reproducer }
      );
    }

    const body = redactSecrets(await response.text().catch(() => ""), [routine.token]);
    if (!response.ok) {
      const auth = response.status === 401 || response.status === 403;
      throw new FarcastError(
        auth ? "AUTH_ERROR" : "ADAPTER_ERROR",
        `Claude scheduled task ${routine.id} fire failed (HTTP ${response.status})${auth ? "; regenerate its API token at https://claude.ai/code/routines and store it as claude_routine_token" : ""}: ${body.slice(0, 500) || "no body"}`,
        { cliReproducer: reproducer }
      );
    }

    let sessionId: string | null = null;
    let link: string | null = null;
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (typeof parsed.claude_code_session_id === "string") sessionId = parsed.claude_code_session_id;
      if (typeof parsed.claude_code_session_url === "string") link = parsed.claude_code_session_url;
    } catch {
      // Fall through to text extraction.
    }
    if (!sessionId) {
      const extracted = extractClaudeSession(body);
      sessionId = extracted.sessionId;
      link ??= extracted.link;
    }
    if (!sessionId) {
      throw new FarcastError(
        "ADAPTER_ERROR",
        `Claude scheduled task ${routine.id} fired but returned no session: ${body.slice(0, 500) || "no body"}`,
        { cliReproducer: reproducer }
      );
    }
    link ??= `https://claude.ai/code/${sessionId}`;
    const message = `Started Claude cloud session ${sessionId} via scheduled task ${routine.id} (${link})`;
    writeLogSafely(ctx.logPath, `${message}\n`);
    return { sessionId, link, logPath: ctx.logPath, initialOutput: message };
  }

  // `claude agents` lists only this machine's sessions, never cloud ones, so there is no CLI to ask.
  // Completion of a cloud session is detected from its handoff branch by the service.
  async status(attempt: AttemptRecord): Promise<AdapterStatusResult> {
    const link = this.link(attempt);
    return {
      state: "running",
      message: `Claude cloud session ${attempt.sessionId ?? "(not attached)"} is running; Farcast watches the handoff branch for its result${link ? ` (${link})` : ""}`,
      link,
    };
  }

  async followup(
    attempt: AttemptRecord,
    message: string
  ): Promise<{ message: string; link?: string | null }> {
    this.requireBinary();

    const target = attempt.sessionId ?? attempt.link;
    if (!target) {
      throw new FarcastError(
        "USAGE_ERROR",
        "Cannot send follow-up: attempt has no Claude session ID or link (run `farcast attach` first)."
      );
    }

    // `--cloud <session>` without `-p` is rejected; the message goes on stdin.
    const cmd = [this.binary, "-p", "--output-format", "json", "--cloud", target];
    const result = await this.runner.run(cmd, { stdin: message, timeoutMs: this.timeoutMs });
    const combined = redactSecrets([result.stdout, result.stderr].filter(Boolean).join("\n").trim());
    const reply = parseFollowupJson(result.stdout);

    if (result.exitCode !== 0 || reply?.ok === false) {
      const reason = reply?.error ? redactSecrets(reply.error) : combined;
      throw new FarcastError(
        "ADAPTER_ERROR",
        `Claude follow-up failed (exit ${result.exitCode}): ${reason || "no output"}`,
        { cliReproducer: formatSafeCommand(cmd) }
      );
    }

    appendLogSafely(attempt.logPath, combined);
    return {
      message: `Follow-up queued on Claude session ${reply?.sessionId ?? target}`,
      link: reply?.url ?? extractClaudeSession(combined).link ?? this.link(attempt),
    };
  }

  async stop(attempt: AttemptRecord): Promise<{ stopped: boolean; message: string }> {
    // No Claude CLI command stops a cloud session; the user stops it on claude.ai.
    const link = this.link(attempt);
    return {
      stopped: false,
      message: link
        ? `Marked stopped locally. Farcast cannot stop Claude cloud sessions; stop it at ${link}`
        : "Marked stopped locally (no Claude cloud session was attached)",
    };
  }

  /** Validates a cloud session the user started themselves and drops the pending prompt file. */
  async attach(attempt: AttemptRecord, session: string): Promise<{ sessionId: string; link: string }> {
    const target = parseClaudeAttachTarget(session);
    if (!target) {
      throw new FarcastError(
        "USAGE_ERROR",
        `Invalid Claude session "${redactSecrets(session.trim())}": pass a session_.../cse_... ID or a https://claude.ai/code/... URL`
      );
    }
    rmSync(this.pendingPromptPath(attempt.id), { force: true });
    return target;
  }

  async cleanup(attempt: AttemptRecord): Promise<{ message: string }> {
    const promptPath = this.pendingPromptPath(attempt.id);
    if (!existsSync(promptPath)) return { message: "No pending Claude prompt file" };
    rmSync(promptPath, { force: true });
    return { message: `Removed pending Claude prompt file ${promptPath}` };
  }

  link(attempt: AttemptRecord): string | null {
    if (attempt.link) return attempt.link;
    if (attempt.sessionId) return `https://claude.ai/code/${attempt.sessionId}`;
    return null;
  }

  /**
   * Optional fallback to pull a cloud session into a local Claude workspace
   * using `claude --teleport <sessionId>`.
   */
  async teleport(attempt: AttemptRecord, cwd: string): Promise<{ output: string }> {
    this.requireBinary();
    if (!attempt.sessionId) {
      throw new FarcastError(
        "USAGE_ERROR",
        "Cannot teleport Claude session: attempt has no sessionId."
      );
    }

    const cmd = [this.binary, "--teleport", attempt.sessionId];
    const result = await this.runner.run(cmd, { cwd, timeoutMs: this.timeoutMs });
    const output = redactSecrets([result.stdout, result.stderr].filter(Boolean).join("\n").trim());
    if (result.exitCode !== 0) {
      throw new FarcastError(
        "ADAPTER_ERROR",
        `Claude teleport failed (exit ${result.exitCode}): ${output || "no output"}`,
        { cliReproducer: formatSafeCommand(cmd) }
      );
    }
    return { output };
  }

  async doctor(): Promise<AdapterDoctorCheck> {
    const notes: string[] = [];
    if (!this.runner.which(this.binary)) {
      return {
        agent: "claude",
        installed: false,
        version: null,
        authenticated: null,
        cloudSupported: null,
        notes: [
          ...notes,
          `'${this.binary}' CLI not found on PATH (tested with Claude Code ${RECOMMENDED_CLAUDE_VERSION}+).`,
        ],
      };
    }

    let version: string | null = null;
    const versionRes = await this.runner.run([this.binary, "--version"], { timeoutMs: 10_000 });
    if (versionRes.exitCode === 0) {
      const cleaned = redactSecrets(versionRes.stdout.trim().split("\n")[0] ?? "");
      version = cleaned || null;
    } else {
      notes.push("Failed to read `claude --version`.");
    }

    let cloudSupported: boolean | null = null;
    const helpRes = await this.runner.run([this.binary, "--help"], { timeoutMs: 10_000 });
    if (helpRes.exitCode === 0) {
      const helpText = `${helpRes.stdout}\n${helpRes.stderr}`;
      cloudSupported = /--cloud\b/.test(helpText);
      if (!cloudSupported) {
        notes.push(
          `\`--cloud\` flag not detected in \`claude --help\` (recommended ${RECOMMENDED_CLAUDE_VERSION}+).`
        );
      }
    }

    let authenticated: boolean | null = null;
    const agentsRes = await this.runner.run([this.binary, "agents", "--json", "--all"], {
      timeoutMs: 15_000,
    });
    const agentsCombined = redactSecrets(`${agentsRes.stdout}\n${agentsRes.stderr}`.trim());
    if (agentsRes.exitCode === 0) {
      authenticated = true;
      if (cloudSupported === null) cloudSupported = true;
    } else if (isAuthErrorText(agentsCombined)) {
      authenticated = false;
      notes.push("Claude CLI is not authenticated; run `claude login`.");
    } else if (agentsCombined) {
      notes.push(`\`claude agents --json --all\` returned exit ${agentsRes.exitCode}: ${agentsCombined}`);
    }

    notes.push(`Recommended Claude Code version: ${RECOMMENDED_CLAUDE_VERSION}+.`);

    return {
      agent: "claude",
      installed: true,
      version,
      authenticated,
      cloudSupported,
      notes,
    };
  }
}
