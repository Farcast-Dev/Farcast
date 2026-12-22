import type { CampaignInput } from "../../core/src/campaign-types.ts";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { redactSecrets } from "../../core/src/redact.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { EXIT_CODE, FarcastError, SUBSCRIBER_PATTERN } from "../../core/src/types.ts";
import type { ErrorCode, ExitCode, RecordInvocationInput } from "../../core/src/types.ts";

const MCP_SERVER_NAME = "farcast-mcp";
const MCP_SERVER_VERSION = "0.2.7";

const AgentNameSchema = z.enum(["claude", "codex", "agy", "kiro"]);
const AgentSelectionSchema = z.union([
  z.enum(["claude", "codex", "agy", "kiro", "all"]),
  z.array(AgentNameSchema).min(1),
]);
const NotifySchema = z.literal("desktop").optional().describe("Send local desktop notifications for this run.");
const HandoffModeSchema = z.enum(["artifacts", "github"]);
const SubscriberSchema = z.string().trim().regex(SUBSCRIBER_PATTERN).describe(
  "Stable consumer identifier, such as a thread ID. Use a different value for each independent reader.",
);
const AttemptStatusSchema = z.enum([
  "queued",
  "running",
  "done",
  "failed",
  "stale",
  "stopped",
]);

function shellQuote(value: string): string {
  if (value.length === 0) {
    return "''";
  }
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function pushFlag(parts: string[], flag: string, value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value === "boolean") {
    if (value) {
      parts.push(flag);
    }
    return;
  }
  parts.push(flag, shellQuote(String(value)));
}

function pushPositional(parts: string[], value: unknown): void {
  if (value === undefined || value === null || value === "") {
    return;
  }
  parts.push(shellQuote(String(value)));
}

/**
 * Builds the exact `farcast ...` CLI command that reproduces a given MCP tool call.
 */
export function buildCliCommandForTool(
  toolName: string,
  args: Record<string, unknown> = {},
): string {
  const parts: string[] = ["farcast"];

  if (toolName.startsWith("farcast_campaign_") || toolName === "farcast_review" || toolName === "farcast_sweep") {
    if (toolName.startsWith("farcast_campaign_")) parts.push("campaign", shellQuote(toolName.slice("farcast_campaign_".length)));
    else parts.push(toolName.slice("farcast_".length));
    pushPositional(parts, args.campaignId);
    for (const [key, value] of Object.entries(args)) {
      if (key === "campaignId") continue;
      const flag = key === "runId" ? "run" : key === "timeoutSeconds" ? "timeout" : key.replace(/[A-Z]/g, m => "-" + m.toLowerCase());
      pushFlag(parts, "--" + flag, value);
    }
    return redactSecrets(parts.join(" "));
  }
  switch (toolName) {
    case "farcast_start": {
      parts.push("start");
      pushFlag(parts, "--agent", args.agent);
      pushFlag(parts, "--repo", args.repo);
      pushFlag(parts, "--base", args.base);
      pushFlag(parts, "--task", args.task);
      pushFlag(parts, "--handoff", args.handoff);
      pushFlag(parts, "--env", args.env);
      pushFlag(parts, "--project", args.project);
      pushFlag(parts, "--agy-model", args.agyModel);
      pushFlag(parts, "--background", args.background);
      pushFlag(parts, "--notify", args.notify);
      break;
    }
    case "farcast_list": {
      parts.push("list");
      pushFlag(parts, "--agent", args.agent);
      pushFlag(parts, "--status", args.status);
      pushFlag(parts, "--limit", args.limit);
      break;
    }
    case "farcast_status": {
      parts.push("status");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--changed", args.changed);
      pushFlag(parts, "--subscriber", args.subscriber);
      pushFlag(parts, "--stale-timeout", args.staleTimeoutSeconds);
      break;
    }
    case "farcast_sync":
    case "farcast_links":
    case "farcast_notifications": {
      parts.push(toolName.slice("farcast_".length));
      pushPositional(parts, args.runId);
      if (toolName === "farcast_notifications") {
        pushFlag(parts, "--subscriber", args.subscriber);
        pushFlag(parts, "--ack", args.ack);
      }
      break;
    }
    case "farcast_followup": {
      parts.push("followup");
      pushPositional(parts, args.runId);
      pushPositional(parts, args.message);
      pushFlag(parts, "--agent", args.agent);
      break;
    }
    case "farcast_attach": {
      parts.push("attach");
      pushPositional(parts, args.runId);
      pushPositional(parts, args.session);
      pushFlag(parts, "--agent", args.agent);
      break;
    }
    case "farcast_stop": {
      parts.push("stop");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--agent", args.agent);
      break;
    }
    case "farcast_pull": {
      parts.push("pull");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--agent", args.agent);
      pushFlag(parts, "--force", args.force);
      break;
    }
    case "farcast_watch": {
      parts.push("watch");
      pushPositional(parts, args.runId);
      parts.push("--background");
      pushFlag(parts, "--notify", args.notify);
      pushFlag(parts, "--timeout", args.timeoutSeconds);
      break;
    }
    case "farcast_wait": {
      parts.push("wait");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--agent", args.agent);
      pushFlag(parts, "--timeout", args.timeoutSeconds);
      pushFlag(parts, "--interval", args.intervalSeconds);
      break;
    }
    case "farcast_compare": {
      parts.push("compare");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--file", args.file);
      break;
    }
    case "farcast_ship": {
      parts.push("ship");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--agent", args.agent);
      pushFlag(parts, "--title", args.title);
      pushFlag(parts, "--body", args.body);
      pushFlag(parts, "--branch", args.branch);
      if (args.draft === true) {
        parts.push("--draft");
      } else if (args.draft === false) {
        parts.push("--no-draft");
      }
      break;
    }
    case "farcast_clean": {
      parts.push("clean");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--agent", args.agent);
      pushFlag(parts, "--rotate-agy-secret", args.rotateAgySecret);
      pushFlag(parts, "--dry-run", args.dryRun);
      pushFlag(parts, "--force", args.force);
      pushFlag(parts, "--discard", args.discard);
      break;
    }
    case "farcast_logs": {
      parts.push("logs");
      pushPositional(parts, args.runId);
      pushFlag(parts, "--agent", args.agent);
      pushFlag(parts, "--limit", args.limit);
      break;
    }
    case "farcast_doctor": {
      parts.push("doctor");
      break;
    }
    default: {
      const subcommand = toolName.replace(/^farcast_/, "").replace(/_/g, "-");
      parts.push(shellQuote(subcommand));
      for (const [key, value] of Object.entries(args)) {
        const kebabKey = key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
        pushFlag(parts, `--${kebabKey}`, value);
      }
      break;
    }
  }

  return redactSecrets(parts.join(" "));
}

function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v);
    }
    return out;
  }
  return value;
}

function toStructuredObject(result: unknown): Record<string, unknown> {
  if (result !== null && typeof result === "object" && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return { result };
}

/** Instructions for Claude attempts that wait for the user to start the session. */
function pendingCommandNotice(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const rec = result as Record<string, unknown>;
  if (typeof rec.id !== "string" || !Array.isArray(rec.attempts)) return null;
  const notes: string[] = [];
  for (const attempt of rec.attempts as Array<Record<string, unknown>>) {
    if (typeof attempt.pendingCommand !== "string") continue;
    notes.push(
      `${String(attempt.agent)} attempt ${String(attempt.id)} is awaiting launch. Ask the user to run this in a real terminal (from a checkout of the repo):\n\n  ${attempt.pendingCommand}\n\nCall farcast_wait to check the handoff branch for results. Optionally call farcast_attach with runId "${rec.id}" and the claude.ai/code session URL it prints to record the link and enable follow-ups (CLI: farcast attach ${rec.id} <session-url>).`,
    );
  }
  return notes.length > 0 ? notes.join("\n\n") : null;
}

function formatSuccessResult(result: unknown, notice: string | null = null): CallToolResult {
  const structuredContent = toStructuredObject(result);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(structuredContent, null, 2),
      },
      ...(notice ? [{ type: "text" as const, text: notice }] : []),
    ],
    structuredContent,
  };
}

function safeRecordInvocation(
  service: FarcastServiceApi,
  input: RecordInvocationInput,
): void {
  try {
    service.recordInvocation?.({
      ...input,
      argsSummary: redactSecrets(input.argsSummary),
      message: input.message != null ? redactSecrets(input.message) : null,
    });
  } catch {
    // Telemetry recording must never break MCP responses.
  }
}

function extractRunIdFromArgs(args: Record<string, unknown>): string | null {
  if (typeof args.runId === "string" && args.runId.trim().length > 0) {
    return args.runId.trim();
  }
  return null;
}

function extractRunIdFromResult(result: unknown): string | null {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.id === "string" && rec.id.trim().length > 0) {
      return rec.id.trim();
    }
    if (typeof rec.runId === "string" && rec.runId.trim().length > 0) {
      return rec.runId.trim();
    }
  }
  return null;
}

function summarizeToolSuccess(toolName: string, result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const rec = result as Record<string, unknown>;
  switch (toolName) {
    case "farcast_watch":
      return `Started background watcher for run ${String(rec.runId)}`;
    case "farcast_start":
      if (rec.workerError) return `Started run ${String(rec.id)}, but monitoring failed. Resume with farcast_watch.`;
      if (typeof rec.id === "string" && Array.isArray(rec.attempts)) {
        return `Started run ${rec.id} (${rec.attempts.length} attempt(s))`;
      }
      return null;
    case "farcast_list":
      if (Array.isArray(rec.runs)) {
        return `Listed ${rec.runs.length} run(s)`;
      }
      return null;
    case "farcast_notifications":
      return Array.isArray(rec.events) ? `Returned ${rec.events.length} pending event(s)` : null;
    case "farcast_links":
      return Array.isArray(rec.attempts) ? `Read links for ${rec.attempts.length} attempt(s)` : null;
    case "farcast_sync":
    case "farcast_status":
    case "farcast_wait":
      if (Array.isArray(rec.runs)) {
        return `Returned status for ${rec.runs.length} run(s)`;
      }
      return null;
    case "farcast_followup":
      if (Array.isArray(rec.attempts)) {
        return `Sent follow-up to ${rec.attempts.length} attempt(s)`;
      }
      return null;
    case "farcast_attach":
      if (typeof rec.id === "string") {
        return `Attached session to run ${rec.id}`;
      }
      return null;
    case "farcast_stop":
      if (Array.isArray(rec.attempts)) {
        return `Stopped ${rec.attempts.length} attempt(s)`;
      }
      return null;
    case "farcast_pull":
      if (Array.isArray(rec.pulled)) {
        return `Pulled ${rec.pulled.length} attempt(s)`;
      }
      return null;
    case "farcast_compare":
      if (Array.isArray(rec.entries)) {
        return `Compared ${rec.entries.length} attempt(s)`;
      }
      return null;
    case "farcast_ship":
      if (typeof rec.prUrl === "string") {
        return `Shipped PR ${rec.prUrl}`;
      }
      return null;
    case "farcast_clean":
      if (Array.isArray(rec.cleanedAttempts)) {
        return rec.dryRun === true
          ? `Dry-run clean of ${rec.cleanedAttempts.length} attempt(s)`
          : `Cleaned ${rec.cleanedAttempts.length} attempt(s)`;
      }
      return null;
    case "farcast_logs":
      if (Array.isArray(rec.attempts)) {
        return `Fetched logs for ${rec.attempts.length} attempt(s)`;
      }
      return null;
    case "farcast_doctor":
      if (typeof rec.ok === "boolean") {
        return rec.ok ? "Doctor checks passed" : "Doctor found issues";
      }
      return null;
    default:
      return null;
  }
}

function buildErrorInfo(
  toolName: string,
  args: Record<string, unknown>,
  error: unknown,
): {
  toolResult: CallToolResult;
  exitCode: ExitCode;
  message: string;
} {
  let code: ErrorCode = "INTERNAL_ERROR";
  let exitCode: ExitCode = EXIT_CODE.FAILED;
  let message: string;
  let details: Record<string, unknown> | undefined;
  let cliCommand = buildCliCommandForTool(toolName, args);

  if (error instanceof FarcastError) {
    code = error.code;
    exitCode = error.exitCode;
    message = redactSecrets(error.message);
    details = error.details
      ? (redactUnknown(error.details) as Record<string, unknown>)
      : undefined;
    if (error.cliReproducer) {
      cliCommand = redactSecrets(error.cliReproducer);
    }
  } else if (error instanceof Error) {
    message = redactSecrets(error.message);
  } else {
    message = redactSecrets(String(error));
  }

  const payload = {
    error: {
      code,
      exitCode,
      message,
      cliCommand,
      ...(details ? { details } : {}),
    },
  };

  return {
    exitCode,
    message,
    toolResult: {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(payload, null, 2),
        },
      ],
    },
  };
}

async function runToolWithService(
  service: FarcastServiceApi,
  toolName: string,
  args: Record<string, unknown>,
  fn: () => Promise<unknown>,
): Promise<CallToolResult> {
  const startedAt = Date.now();
  const argsSummary = buildCliCommandForTool(toolName, args);
  const initialRunId = extractRunIdFromArgs(args);

  try {
    const result = await fn();
    const runId = extractRunIdFromResult(result) ?? initialRunId;
    safeRecordInvocation(service, {
      source: "mcp",
      action: toolName,
      runId,
      argsSummary,
      status: "ok",
      exitCode: EXIT_CODE.OK,
      durationMs: Math.max(0, Date.now() - startedAt),
      message: summarizeToolSuccess(toolName, result),
    });
    return formatSuccessResult(
      result,
      toolName === "farcast_start" ? pendingCommandNotice(result) : null,
    );
  } catch (error) {
    const errorInfo = buildErrorInfo(toolName, args, error);
    safeRecordInvocation(service, {
      source: "mcp",
      action: toolName,
      runId: initialRunId,
      argsSummary,
      status: "error",
      exitCode: errorInfo.exitCode,
      durationMs: Math.max(0, Date.now() - startedAt),
      message: errorInfo.message,
    });
    return errorInfo.toolResult;
  }
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as Partial<T>;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

interface McpOptions {
  startCampaignBackground?: typeof import("@farcast/runtime").startCampaignBackground;
  startBackground?: (
    service: FarcastServiceApi,
    options: { runId: string; notify?: "desktop"; timeoutSeconds?: number },
  ) => Promise<{ pid: number; runId: string }>;
}

export function createFarcastMcpServer(service: FarcastServiceApi, { startBackground, startCampaignBackground }: McpOptions = {}): McpServer {
  function requireWatcher() {
    if (!startBackground) throw new FarcastError("UNAVAILABLE", "Background watcher unavailable in this MCP host.");
    return startBackground;
  }

  const runTool = (
    toolName: string,
    args: Record<string, unknown>,
    fn: () => Promise<unknown>,
  ): Promise<CallToolResult> => runToolWithService(service, toolName, args, fn);

  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  const text = z.string().trim().min(1);
  const id = { campaignId: text };
  const target = { ...id, key: text.optional(), runId: text.optional() };
  const count = z.number().int().positive();
  const rating = z.enum(["low", "medium", "high"]);
  function campaignTool(action: CampaignInput["action"], description: string, inputSchema: z.ZodRawShape) {
    const name = action === "review" || action === "sweep" ? `farcast_${action}` : `farcast_campaign_${action}`;
    const schema = z.object(inputSchema).strict();
    server.registerTool(name, { description, inputSchema: schema }, async (args) =>
      runTool(name, args, async () => {
        if (!service.campaign) throw new FarcastError("UNAVAILABLE", "Campaigns unavailable");
        const { background, ...options } = schema.parse(args);
        if (background && !startCampaignBackground) throw new FarcastError("UNAVAILABLE", "Campaign worker unavailable");
        const result = await service.campaign({ ...options, action });
        if (background && startCampaignBackground) {
          result.worker = await startCampaignBackground(id.campaignId.parse(options.campaignId));
        }
        return result;
      }),
    );
  }
  campaignTool("create", "Create a paused campaign. No work launches until resumed and dispatched.", {
    repo: text, objective: text, base: text.optional(), handoff: HandoffModeSchema.optional(),
    maxActive: count.max(32).optional(), maxTasks: count.max(1000).optional(), maxCalls:count.max(100000).optional(),
  });
  campaignTool("add", "Queue one independent task. Reuse its unique key on retry.", {
    ...id, key: text, task: text, agent: AgentNameSchema,
  });
  campaignTool("list", "List local campaign summaries.", {});
  campaignTool("status", "Inspect campaign tasks, evidence and blockers.", id);
  campaignTool("trial", "Preview campaign decisions and remaining limits without dispatching or publishing.", id);
  campaignTool("cancel","Permanently halt intake and request cancellation. Check each remote outcome.",id);
  campaignTool("pause", "Pause dispatch. Existing remote sessions continue.", id);
  campaignTool("resume", "Enable dispatch. Set background to start a detached campaign worker.", {
    ...id, background: z.boolean().optional(),
  });
  campaignTool("tick", "Run one scheduling pass. Can launch cloud agents on an active campaign.", id);
  campaignTool("seal", "Stop accepting additional tasks while allowing queued work to drain.", id);
  campaignTool("wait", "Wait for pending campaign events. Acknowledge each only after handling it.", {
    ...id, subscriber: SubscriberSchema, timeoutSeconds: z.number().int().min(0).max(3600).optional(),
  });
  campaignTool("ack", "Acknowledge a single campaign event for one subscriber.", {
    ...id, subscriber: SubscriberSchema, event: count,
  });
  campaignTool("resolve", "Abandon an uncertain task by key. Does not cancel a remote session.", { ...id, key: text });
  campaignTool("packet", "Get review material for one result by key or runId. Check for incomplete coverage.", target);
  campaignTool("review", "Record one independent review by key or runId. Mark complete only for full coverage.", {
    ...target, headSha: text, baseSha: text, reviewer: text, win: rating, risk: rating,
    recommendation: z.enum(["ship", "fix", "hold", "drop"]), findings: text, complete: z.boolean().optional(),
  });
  campaignTool("sweep", "Rank campaign results and flag overlap without publishing or closing changes.", id);

  // 1. farcast_start
  server.registerTool(
    "farcast_start",
    {
      title: "Start Farcast Run",
      description:
        "Launch cloud coding agents (claude, codex, agy, kiro). Share the returned run ID, monitorSignInUrl (single-use local dashboard link valid for 10 minutes, fallback monitorUrl), and available session links. The monitor needs farcast ui running. If Claude returns a pendingCommand, the user must run it in their terminal. Set background=true to monitor the run in a detached worker. If workerError is returned, resume with farcast_watch without relaunching. Otherwise use farcast_wait per agent when background is off.",
      inputSchema: {
        background: z.boolean().optional().describe("Start a temporary watcher after launching. Defaults to false."),
        notify: NotifySchema,
        agent: AgentSelectionSchema.describe(
          "Agent(s) to launch: 'claude', 'codex', 'agy', 'kiro', 'all' for parallel fan-out across claude and codex (agy and kiro are opt-in), or an array of names for a subset (e.g. ['codex', 'kiro']).",
        ),
        repo: z
          .string()
          .min(1)
          .describe("Target repository (e.g. 'owner/repo' or git URL)."),
        base: z
          .string()
          .min(1)
          .default("main")
          .optional()
          .describe("Base branch to branch from (defaults to 'main')."),
        task: z
          .string()
          .min(1)
          .describe("Task prompt describing the work for the cloud agent(s)."),
        handoff: HandoffModeSchema.optional().describe(
          "Handoff mode: 'github' (default; agents push a handoff branch to the GitHub repo) or 'artifacts' (stricter isolation: each agent gets a token for one throwaway Cloudflare Artifacts repo).",
        ),
        env: z
          .string()
          .min(1)
          .optional()
          .describe("Codex cloud environment ID/name (optional)."),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Antigravity (agy) project identifier (optional)."),
        agyModel: z
          .string()
          .min(1)
          .optional()
          .describe("Antigravity (agy) model ID from `agy models`, e.g. 'gemini-4-neon-low' (optional; the effort level is part of the ID)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_start", args, async () => {
        const options = {
          agent: args.agent,
          repo: args.repo,
          base: args.base ?? "main",
          task: args.task,
          ...omitUndefined({
            handoff: args.handoff,
            env: args.env,
            project: args.project,
            agyModel: args.agyModel,
          }),
        };
        if (args.notify && !args.background) {
          throw new FarcastError("USAGE_ERROR", "Desktop notifications require background=true.");
        }
        const launch = args.background ? requireWatcher() : undefined;
        const run = await service.start(options);
        if (!launch) return run;
        const watch = { runId: run.id, ...omitUndefined({ notify: args.notify }) };
        try {
          return { ...run, worker: await launch(service, watch) };
        } catch (error) {
          const detail = redactSecrets(error instanceof Error ? error.message : String(error));
          return {
            ...run,
            workerError: {
              message: `Run started. Resume monitoring with farcast_watch without relaunching. ${detail}`,
              resumeCommand: buildCliCommandForTool("farcast_watch", watch),
            },
          };
        }
      }),
  );

  // 2. farcast_list
  server.registerTool(
    "farcast_list",
    {
      title: "List Farcast Runs",
      description:
        "List recorded Farcast orchestration runs and their attempts, optionally filtered by agent, status, and limit.",
      inputSchema: {
        agent: AgentNameSchema.optional().describe(
          "Filter by agent ('claude', 'codex', 'agy', or 'kiro').",
        ),
        status: AttemptStatusSchema.optional().describe(
          "Filter by attempt status ('queued', 'running', 'done', 'failed', 'stale', 'stopped').",
        ),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of runs to return."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("farcast_list", args, async () => {
        const runs = await service.list(
          omitUndefined({
            agent: args.agent,
            status: args.status,
            limit: args.limit,
          }),
        );
        return { runs };
      }),
  );

  // 3. farcast_status
  server.registerTool(
    "farcast_status",
    {
      title: "Check Farcast Run Status",
      description:
        "Poll remote agent sessions and handoff artifacts to report current status for a specific run or all active runs. Without runId, attempts stale for longer than the stale timeout are listed but not re-checked; pass runId to check them.",
      inputSchema: {
        runId: z
          .string()
          .min(1)
          .optional()
          .describe("Specific run ID to inspect (omit to check all runs)."),
        changed: z
          .boolean()
          .optional()
          .describe("When true, return only attempts whose status changed since last check."),
        subscriber: SubscriberSchema.optional().describe("Stable reader ID for independent change tracking. Requires changed: true."),
        staleTimeoutSeconds: z
          .number()
          .positive()
          .optional()
          .describe("Seconds without activity before marking an attempt as stale."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_status", args, async () => {
        if (args.subscriber && !args.changed) {
          throw new FarcastError("USAGE_ERROR", "subscriber requires changed: true.");
        }
        return service.status(
          omitUndefined({
            runId: args.runId,
            changed: args.changed,
            subscriber: args.subscriber,
            staleTimeoutSeconds: args.staleTimeoutSeconds,
          }),
        );
      }),
  );

  // 4. farcast_followup
  server.registerTool(
    "farcast_followup",
    {
      title: "Send Follow-up to Agent",
      description:
        "Send a follow-up instruction message to an existing Farcast run (all attempts or a specific agent).",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        message: z.string().min(1).describe("Follow-up prompt/message to send."),
        agent: AgentNameSchema.optional().describe(
          "Optional agent name when targeting a single attempt in a multi-agent run.",
        ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_followup", args, async () =>
        service.followup({
          runId: args.runId,
          message: args.message,
          ...omitUndefined({ agent: args.agent }),
        }),
      ),
  );

  // 5. farcast_attach
  server.registerTool(
    "farcast_attach",
    {
      title: "Attach Claude Cloud Session",
      description:
        "Optional: attach the Claude cloud session the user started (from farcast_start's pendingCommand) to its attempt (queued, or done/stale with no session yet; a done result is kept), to record its link and enable farcast_followup. Not needed for completion: results are picked up from the handoff branch.",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        session: z
          .string()
          .min(1)
          .describe("Claude session ID (session_... / cse_...) or https://claude.ai/code/... URL."),
        agent: AgentNameSchema.optional().describe(
          "Agent whose attempt to attach (defaults to 'claude', the only agent that supports attach).",
        ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("farcast_attach", args, async () =>
        service.attach({
          runId: args.runId,
          session: args.session,
          ...omitUndefined({ agent: args.agent }),
        }),
      ),
  );

  // 6. farcast_stop
  server.registerTool(
    "farcast_stop",
    {
      title: "Stop Farcast Run",
      description:
        "Stop running cloud agent session(s) for a Farcast run (all attempts or a specific agent). Kiro cloud sessions cannot be cancelled remotely: the result says to stop the session in Kiro web or the IDE.",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        agent: AgentNameSchema.optional().describe(
          "Optional agent name to stop only that attempt.",
        ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_stop", args, async () =>
        service.stop({
          runId: args.runId,
          ...omitUndefined({ agent: args.agent }),
        }),
      ),
  );

  // 7. farcast_pull
  server.registerTool(
    "farcast_pull",
    {
      title: "Pull Run Results into Local Worktree",
      description:
        "Fetch completed commit(s) from handoff storage (Cloudflare Artifacts or GitHub) into local git worktree(s) for review. Refuses to replace a checkout that has uncommitted changes or local commits unless force is true.",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        agent: AgentNameSchema.optional().describe(
          "Optional agent name to pull only that attempt.",
        ),
        force: z
          .boolean()
          .optional()
          .describe("When true, replace an existing checkout even if it has local work (discards it)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_pull", args, async () =>
        service.pull({
          runId: args.runId,
          ...omitUndefined({ agent: args.agent, force: args.force }),
        }),
      ),
  );

  server.registerTool(
    "farcast_watch",
    {
      title: "Watch an Existing Farcast Run",
      description: "Start or resume a detached, bounded watcher without launching cloud agents. Returns the run ID and worker PID. Read changes with farcast_notifications.",
      inputSchema: {
        runId: z.string().trim().min(1).describe("Existing run ID or unique prefix."),
        notify: NotifySchema,
        timeoutSeconds: z.number().finite().positive().optional().describe("Maximum watcher lifetime in seconds."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => runTool("farcast_watch", args, () => requireWatcher()(service, args)),
  );

  // 8. farcast_wait
  server.registerTool(
    "farcast_wait",
    {
      title: "Wait for Farcast Run Completion",
      description:
        "Block and poll until the target Farcast run (or specified agent attempt) reaches a terminal state or times out.",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        timeoutSeconds: z
          .number()
          .positive()
          .optional()
          .describe("Maximum time to wait in seconds."),
        intervalSeconds: z
          .number()
          .positive()
          .optional()
          .describe("Fixed polling interval in seconds. Omit to back off from 15s to 2 minutes, which keeps vendor CLI calls low."),
        agent: AgentNameSchema.optional().describe(
          "Optional agent name to wait only for that attempt.",
        ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_wait", args, async () =>
        service.wait({
          runId: args.runId,
          ...omitUndefined({
            timeoutSeconds: args.timeoutSeconds,
            intervalSeconds: args.intervalSeconds,
            agent: args.agent,
          }),
        }),
      ),
  );

  // 9. farcast_compare
  server.registerTool(
    "farcast_compare",
    {
      title: "Compare Farcast Attempts",
      description:
        "Compare diff statistics, commit counts, shared and unique changed files, and the latest `farcast exec --run` verdict across all attempts in a Farcast run. Diffs are against the merge-base with the base. Pass `file` to also get each attempt's patch for that one file (capped at 64 KiB per attempt).",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        file: z
          .string()
          .min(1)
          .optional()
          .describe("Repo-relative file path; returns each attempt's patch for it."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("farcast_compare", args, async () =>
        service.compare(args.runId, omitUndefined({ file: args.file })),
      ),
  );

  // 10. farcast_ship
  server.registerTool(
    "farcast_ship",
    {
      title: "Ship Farcast Attempt as Pull Request",
      description:
        "Push a selected attempt's checkout HEAD to a new branch (default farcast-pr/<run>-<agent>) on the upstream repository and open a GitHub pull request. Refuses when the checkout has uncommitted changes.",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        agent: AgentNameSchema.optional().describe(
          "Agent attempt to ship (required when a run has multiple attempts).",
        ),
        title: z.string().min(1).optional().describe("Pull request title."),
        body: z.string().optional().describe("Pull request description body."),
        branch: z
          .string()
          .min(1)
          .optional()
          .describe("Target branch name to push to origin."),
        draft: z
          .boolean()
          .optional()
          .describe("When true, open the pull request as a draft."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_ship", args, async () =>
        service.ship({
          runId: args.runId,
          ...omitUndefined({
            agent: args.agent,
            title: args.title,
            body: args.body,
            branch: args.branch,
            draft: args.draft,
          }),
        }),
      ),
  );

  // 11. farcast_clean
  server.registerTool(
    "farcast_clean",
    {
      title: "Clean Farcast Run Resources",
      description:
        "Delete GitHub handoff branches or ephemeral Artifacts repositories, revoke scoped tokens, and remove local worktrees for a run. Refuses checkouts with local work and keeps a handoff branch that a shipped PR uses, unless force is true. Refuses unpulled results unless discard is true. Use dryRun to preview.",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        agent: AgentNameSchema.optional().describe(
          "Optional agent name to clean only that attempt.",
        ),
        rotateAgySecret: z
          .boolean()
          .optional()
          .describe("When true, record a reminder to rotate the agy ARTIFACTS_TOKEN network secret. Farcast cannot rotate it: the user must rotate it manually in their Antigravity project (the result's manualAction says so)."),
        dryRun: z
          .boolean()
          .optional()
          .describe("When true, report what would be deleted without deleting anything."),
        discard: z.boolean().optional().describe("Allow deleting unpulled results only with explicit user approval."),
        force: z
          .boolean()
          .optional()
          .describe("When true, remove checkouts with local work and delete handoff branches a PR still uses."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      runTool("farcast_clean", args, async () =>
        service.clean({
          runId: args.runId,
          ...omitUndefined({
            agent: args.agent,
            rotateAgySecret: args.rotateAgySecret,
            dryRun: args.dryRun,
            force: args.force,
            discard: args.discard,
          }),
        }),
      ),
  );

  // 12. farcast_logs
  server.registerTool(
    "farcast_logs",
    {
      title: "Fetch Farcast Run Logs",
      description:
        "Retrieve recorded lifecycle events and recent log output for a Farcast run.",
      inputSchema: {
        runId: z.string().min(1).describe("Target run ID."),
        agent: AgentNameSchema.optional().describe(
          "Optional agent name to filter logs to a single attempt.",
        ),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of events to return per attempt."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      runTool("farcast_logs", args, async () =>
        service.logs({
          runId: args.runId,
          ...omitUndefined({
            agent: args.agent,
            limit: args.limit,
          }),
        }),
      ),
  );

  // 13. farcast_doctor
  server.registerTool(
    "farcast_doctor",
    {
      title: "Run Farcast Diagnostics",
      description:
        "Check local environment prerequisites, database paths, Cloudflare Artifacts connectivity, and agent CLI readiness.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => runTool("farcast_doctor", {}, async () => service.doctor()),
  );

  server.registerTool(
    "farcast_sync",
    {
      title: "Sync Farcast Runs Once",
      description: "Check attempts once, including stale attempts, and return status. Omit runId to sync across runs.",
      inputSchema: { runId: z.string().trim().min(1).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => runTool("farcast_sync", args, async () => {
      if (!service.sync) throw new FarcastError("UNAVAILABLE", "Sync is unavailable.");
      return service.sync(args.runId);
    }),
  );

  server.registerTool(
    "farcast_notifications",
    {
      title: "Read or Acknowledge Farcast Notifications",
      description: "Read up to 100 pending events for one run and subscriber. After delivering an event, pass its ID as ack to acknowledge only that event and read the next batch.",
      inputSchema: {
        runId: z.string().trim().min(1),
        subscriber: SubscriberSchema,
        ack: z.number().int().positive().safe().optional().describe("One delivered event ID."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => runTool("farcast_notifications", args, async () => {
      if (!service.notifications) throw new FarcastError("UNAVAILABLE", "Notifications are unavailable.");
      return { events: await service.notifications(args) };
    }),
  );

  server.registerTool(
    "farcast_links",
    {
      title: "Get Farcast Run Links",
      description: "Issue a single-use dashboard sign-in link valid for 10 minutes and read recorded session, branch, commit, PR and worktree links and provider instructions for each attempt. Use farcast_sync first to refresh status.",
      inputSchema: { runId: z.string().trim().min(1) },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => runTool("farcast_links", args, async () => {
      const run = await service.getRunDetails(args.runId);
      return {
        runId: run.id,
        ...service.dashboardLinks?.(),
        attempts: run.attempts.map(({ id, agent, links }) => ({ attemptId: id, agent, links })),
      };
    }),
  );

  async function campaignResource(uri: URL, campaignId?: string) {
    const started = Date.now();
    const invocation = {
      source: "mcp" as const, runId: null, argsSummary: uri.href,
      action: campaignId ? "resource:farcast://campaigns/{id}" : "resource:farcast://campaigns",
    };
    try {
      if (!service.campaign) throw new FarcastError("UNAVAILABLE", "Campaigns unavailable");
      const result = await service.campaign(campaignId ? { action: "status", campaignId } : { action: "list" });
      const text = JSON.stringify(redactUnknown(result), null, 2);
      safeRecordInvocation(service, {
        ...invocation, status: "ok", exitCode: EXIT_CODE.OK, durationMs: Date.now() - started, message: "Read campaigns",
      });
      return { contents: [{ uri: uri.href, mimeType: "application/json", text }] };
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      safeRecordInvocation(service, {
        ...invocation, status: "error", durationMs: Date.now() - started, message,
        exitCode: error instanceof FarcastError ? error.exitCode : EXIT_CODE.FAILED,
      });
      throw new Error(message);
    }
  }
  server.registerResource("farcast-campaigns", "farcast://campaigns",
    { title: "Campaign summaries", mimeType: "application/json" }, uri => campaignResource(uri));
  server.registerResource("farcast-campaign", new ResourceTemplate("farcast://campaigns/{id}", { list: undefined }),
    { title: "Campaign tasks and evidence", mimeType: "application/json" }, (uri, variables) =>
      campaignResource(uri, safeDecodeURIComponent(String(variables.id))));

  // Resource 1: farcast://runs
  server.registerResource(
    "farcast-runs",
    "farcast://runs",
    {
      title: "Farcast Runs",
      description:
        "Recorded Farcast runs and attempts, including available links and sync health.",
      mimeType: "application/json",
    },
    async (uri) => {
      const startedAt = Date.now();
      try {
        const runs = await service.list();
        safeRecordInvocation(service, {
          source: "mcp",
          action: "resource:farcast://runs",
          runId: null,
          argsSummary: uri.href,
          status: "ok",
          exitCode: EXIT_CODE.OK,
          durationMs: Math.max(0, Date.now() - startedAt),
          message: `Read ${runs.length} run(s)`,
        });
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(runs, null, 2),
            },
          ],
        };
      } catch (error) {
        const exitCode =
          error instanceof FarcastError ? error.exitCode : EXIT_CODE.FAILED;
        const message =
          error instanceof Error ? error.message : String(error);
        safeRecordInvocation(service, {
          source: "mcp",
          action: "resource:farcast://runs",
          runId: null,
          argsSummary: uri.href,
          status: "error",
          exitCode,
          durationMs: Math.max(0, Date.now() - startedAt),
          message,
        });
        throw error;
      }
    },
  );

  // Resource 2: farcast://runs/{id}
  const runDetailsTemplate = new ResourceTemplate("farcast://runs/{id}", {
    list: async () => {
      const runs = await service.list();
      return {
        resources: runs.map((run) => ({
          uri: `farcast://runs/${encodeURIComponent(run.id)}`,
          name: run.id,
          title: `Farcast Run ${run.id}`,
          description: `${run.repo}@${run.baseBranch}: ${run.task}`,
          mimeType: "application/json",
        })),
      };
    },
    complete: {
      id: async (value) => {
        const runs = await service.list();
        return runs
          .map((run) => run.id)
          .filter((id) => id.startsWith(value));
      },
    },
  });

  server.registerResource(
    "farcast-run-details",
    runDetailsTemplate,
    {
      title: "Farcast Run Details",
      description:
        "Recorded attempts, links, sync health and event history for a single Farcast run.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const startedAt = Date.now();
      const rawId = variables.id;
      const id = Array.isArray(rawId) ? rawId[0] : rawId;
      const decodedId = id ? safeDecodeURIComponent(id) : null;
      try {
        if (!decodedId) {
          throw new FarcastError("USAGE_ERROR", "Missing run id in resource URI.");
        }
        const details = await service.getRunDetails(decodedId);
        safeRecordInvocation(service, {
          source: "mcp",
          action: "resource:farcast://runs/{id}",
          runId: details.id,
          argsSummary: uri.href,
          status: "ok",
          exitCode: EXIT_CODE.OK,
          durationMs: Math.max(0, Date.now() - startedAt),
          message: `Read run ${details.id} (${details.attempts.length} attempt(s))`,
        });
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(details, null, 2),
            },
          ],
        };
      } catch (error) {
        const exitCode =
          error instanceof FarcastError ? error.exitCode : EXIT_CODE.FAILED;
        const message =
          error instanceof Error ? error.message : String(error);
        safeRecordInvocation(service, {
          source: "mcp",
          action: "resource:farcast://runs/{id}",
          runId: decodedId,
          argsSummary: uri.href,
          status: "error",
          exitCode,
          durationMs: Math.max(0, Date.now() - startedAt),
          message,
        });
        throw error;
      }
    },
  );

  return server;
}
