import { campaignActions, type CampaignInput } from "../../core/src/campaign-types.ts";
import pkg from "../package.json";
import {
  EXIT_CODE,
  FarcastError,
  SUBSCRIBER_PATTERN,
  type AgentName,
  type AgentSelection,
  type AttachOptions,
  type AttemptStatus,
  type CleanOptions,
  type FollowupOptions,
  type GcOptions,
  type HandoffMode,
  type ListOptions,
  type LogsOptions,
  type PullOptions,
  type ShipOptions,
  type StartOptions,
  type StatusOptions,
  type StopOptions,
  type WaitOptions,
} from "../../core/src/types.ts";
import { GATEWAY_PROVIDER_NAMES, isGatewayProvider, type GatewayProviderName } from "../../core/src/gateway-protocol.ts";
import { redactSecrets } from "../../core/src/redact.ts";

export const CLI_VERSION: string = typeof pkg.version === "string" ? pkg.version : "0.1.0";

export const VALID_AGENTS: readonly AgentName[] = ["claude", "codex", "agy", "kiro"] as const;
export const VALID_AGENT_SELECTIONS: readonly AgentSelection[] = ["claude", "codex", "agy", "kiro", "all"] as const;
export const VALID_HANDOFF_MODES: readonly HandoffMode[] = ["artifacts", "github"] as const;
export const VALID_STATUSES: readonly AttemptStatus[] = [
  "queued",
  "running",
  "done",
  "failed",
  "stale",
  "stopped",
] as const;

export const COMMAND_NAMES = [
  "campaign", "verify", "review", "sweep",
  "start",
  "list",
  "status",
  "sync",
  "notifications",
  "links",
  "open",
  "followup",
  "attach",
  "stop",
  "pull",
  "wait",
  "watch",
  "compare",
  "ship",
  "clean",
  "logs",
  "exec",
  "gateway",
  "doctor",
  "gc",
  "ui",
] as const;

export type CommandName = (typeof COMMAND_NAMES)[number];

export interface UiOptions {
  link?: boolean;
  port: number;
  host: string;
  open: boolean;
}

/** Where `start` reads its task when it is not given inline; `commands.ts` resolves it into `options.task`. */
export type TaskSource = { file: string } | "stdin";

type WorkerFlags = { background?: boolean; notify?: "desktop" };
type LocalCampaignAction =
  | { action: "intake"; campaignId: string; author: string; agent: AgentName; apply: boolean }
  | { action: "takeover"; campaignId: string; key: string };

export type GatewayCommand =
  | { action: "deploy"; name?: string }
  | { action: "provider-add"; provider: GatewayProviderName }
  | { action: "config-push"; file: string }
  | { action: "image-prepare" | "token-list" | "jobs" | "doctor" }
  | { action: "connect"; agent: "claude" | "codex"; label: string }
  | { action: "token-revoke"; label: string }
  | { action: "jobs-cancel" | "jobs-resolve"; id: string }
  | { action: "destroy"; yes: boolean };

export type ParsedCommand =
  | { kind: "command"; command: "gateway"; options: GatewayCommand; json: boolean }
  | { kind: "command"; command: "campaign"; options: LocalCampaignAction; json: boolean; taskSource?: never }
  | { kind: "command"; command: "campaign" | "verify" | "review" | "sweep"; options: CampaignInput & WorkerFlags; taskSource?: TaskSource; json: boolean }
  | { kind: "command"; command: "start"; options: StartOptions & WorkerFlags; taskSource?: TaskSource; json: boolean }
  | { kind: "command"; command: "list"; options: ListOptions; json: boolean }
  | { kind: "command"; command: "status"; options: StatusOptions; json: boolean }
  | { kind: "command"; command: "sync"; options: { runId?: string }; json: boolean }
  | { kind: "command"; command: "notifications"; options: { runId: string; subscriber: string; ack?: number }; json: boolean }
  | { kind: "command"; command: "links"; options: { runId: string }; json: boolean }
  | { kind: "command"; command: "open"; options: { runId: string; agent: AgentName }; json: boolean }
  | { kind: "command"; command: "followup"; options: FollowupOptions; json: boolean }
  | { kind: "command"; command: "attach"; options: AttachOptions; json: boolean }
  | { kind: "command"; command: "stop"; options: StopOptions; json: boolean }
  | { kind: "command"; command: "pull"; options: PullOptions; json: boolean }
  | { kind: "command"; command: "watch"; options: WorkerFlags & { runId: string; timeoutSeconds?: number }; json: boolean }
  | { kind: "command"; command: "wait"; options: WaitOptions; json: boolean }
  | { kind: "command"; command: "compare"; options: { runId: string; file?: string }; json: boolean }
  | { kind: "command"; command: "ship"; options: ShipOptions; json: boolean }
  | { kind: "command"; command: "clean"; options: CleanOptions; json: boolean }
  | { kind: "command"; command: "logs"; options: LogsOptions; json: boolean }
  | { kind: "command"; command: "exec"; options: import("../../core/src/compute.ts").ExecOptions; json: boolean }
  | { kind: "command"; command: "doctor"; options: Record<string, never>; json: boolean }
  | { kind: "command"; command: "gc"; options: GcOptions; json: boolean }
  | { kind: "command"; command: "ui"; options: UiOptions; json: boolean };

export type ParsedCli =
  | { kind: "help"; command?: CommandName; json: boolean }
  | { kind: "version"; json: boolean }
  | ParsedCommand;

export const HELP_TEXT = `farcast - Orchestrate cloud coding agents (claude, codex, agy, kiro) via Cloudflare Artifacts

Usage:
  farcast <command> [options]

Global flags:
  --json                 Output machine-readable JSON
  -h, --help             Show this help message
  -v, --version          Show CLI version

Commands:
  campaign   Queue independent cloud tasks and monitor their results
             farcast campaign create --repo owner/repo [--base main] [--handoff github|artifacts] "objective"
               [--max-active N] [--max-tasks N] [--max-repairs N] [--profile NAME (automatic Modal checks)]
               [--automation NAME --max-calls N]
             farcast campaign cancel <id> (pause permanently and request remote cancellation)
             farcast campaign deliver <id> --key KEY --head-sha SHA [--dry-run] (merge and release)
             farcast campaign add <id> --key KEY --agent AGENT ("task" | --task-file PATH | --task -)
             farcast campaign intake <id> --author LOGIN --agent AGENT [--apply] (preview labeled GitHub issues)
             farcast campaign trial <id> (preview decisions and remaining limits)
             farcast campaign takeover <id> --key KEY (pause dispatch and pull a result)
             farcast campaign list | status <id> | pause <id> | resume <id> [--background]
             farcast campaign tick <id> (dispatch once) | seal <id> | resolve <id> --key KEY (abandon)
             farcast campaign wait <id> --subscriber NAME [--timeout SECONDS]
             farcast campaign ack <id> --subscriber NAME --event ID
             farcast campaign packet <id> (--key KEY | --run RUN)
             farcast campaign ship <id> --key KEY --head-sha SHA --title TITLE (draft PR)

  verify     Preview and approve a named Modal check on a pulled result
             farcast verify <run> [--agent AGENT] [--profile NAME] (--dry-run | --approval DIGEST)
               [--benchmark] [--integrate RUN,RUN]

  review     Record a review of one campaign result
             farcast review <id> --key KEY --reviewer NAME --head-sha SHA --base-sha SHA
               --win low|medium|high --risk low|medium|high --recommendation ship|fix|hold|drop
               --findings TEXT [--complete]

  sweep      Rank campaign results and flag overlapping changes
             farcast sweep <id>

  start      Launch a new run on one or more agents
             farcast start --agent <claude|codex|agy|kiro|all|codex,kiro> [--repo <github-repo>] [options] "<task>"
             all = claude, codex. Name agy and kiro explicitly (e.g. --agent codex,kiro)
             --background [--notify desktop] starts one temporary worker for this run
             Returns the local monitorUrl and a separate waitCommand for each active attempt
             Task: "<task>", --task "<task>", --task - (stdin), or --task-file <path> (exactly one)
             --repo defaults to the current clone's origin remote
             Options: --base <branch> --handoff <github|artifacts> (default: github) --env <codex-env>
                      --project <agy-project> --agy-model <model>

  list       List tracked runs
             farcast list [--agent <claude|codex|agy|kiro>] [--status <status>] [--limit <n>]

  status     Poll and show status for one or all active runs
             farcast status [<run>] [--changed [--subscriber NAME]] [--stale-timeout <sec>]
             Use a subscriber name to track changes independently.
             Without <run>, attempts stale for longer than the stale timeout are listed, not re-checked

  sync       Refresh attempt status once and exit
             farcast sync [<run>]

  notifications  List pending events or acknowledge one event for a subscriber
             farcast notifications <run> --subscriber NAME [--ack ID]

  links      Show session and result links for every attempt
             farcast links <run>

  open       Open a trusted agent session URL or print fallback details
             farcast open <run> --agent <claude|codex|agy|kiro>

  followup   Send a follow-up message to an active attempt
             farcast followup <run> "<message>" [--agent <claude|codex|agy|kiro>]

  attach     Optional: link the Claude cloud session you started (for its link and follow-ups)
             farcast attach <run> <session-id-or-url> [--agent claude]
             Also works on a done or stale attempt with no session yet (a done result is kept)

  stop       Stop a running attempt or all attempts in a run
             farcast stop <run> [--agent <claude|codex|agy|kiro>]

  pull       Fetch completed attempt results into local git worktrees
             farcast pull <run> [--agent <claude|codex|agy|kiro>] [--force]
             Refuses to replace a checkout with local work unless --force.

  wait       Wait until a run's attempt(s) reach a terminal state
             farcast wait <run> [--timeout <sec>] [--interval <sec>] [--agent <claude|codex|agy|kiro>]

  watch      Monitor an existing run without relaunching agents
             farcast watch <run> [--background] [--notify desktop] [--timeout <sec>]
             Watches in the foreground by default. --background returns the worker PID.

  compare    Show a side-by-side diff summary across attempts in a run
             farcast compare <run> [--file <path>]
             Adds commit counts, shared/unique files, exec verdicts; --file prints each
             attempt's patch for one file (capped at 64 KiB per attempt).

  ship       Push a winning attempt branch and open a GitHub PR
             farcast ship <run> [--agent <claude|codex|agy|kiro>] [--title <t>] [--body <b>]
                          [--branch <name>] [--no-draft]
             Pushes the checkout's HEAD to farcast-pr/<run>-<agent> unless --branch.

  clean      Delete handoff branches or Artifacts repos, revoke tokens, and remove local worktrees
             farcast clean <run> [--agent <claude|codex|agy|kiro>] [--rotate-agy-secret]
                          [--dry-run] [--force] [--discard]
             Refuses unpulled results unless --discard.
             Refuses checkouts with local work and keeps a handoff branch a PR uses, unless --force.
             --rotate-agy-secret only records a reminder; rotate the agy secret yourself

  logs       Show attempt events and recent captured output
             farcast logs <run> [--agent <claude|codex|agy|kiro>] [--limit <n>]

  exec       Run shell commands in a disposable sandbox
             farcast exec [--repo DIR | --run <run> [--agent <claude|codex|agy|kiro>]]
               [--provider <sail|modal>] [--fetch PATH]...
               [--workdir DIR] [--dry-run] [--keep-going] [--include-source PATH]...
               [--image IMAGE] [--allow HOST]... [--env KEY=VALUE]... [--cpu VCPU]
               [--memory GiB] [--timeout SECONDS] [--json] -- "command" ["command"...]
             Uploads eligible working files, including untracked files. Review --dry-run first.
             --provider overrides compute.provider (default: modal).
             Repeat --fetch for files relative to --workdir. Downloads go to a private temp directory.
             --run checks each pulled worktree of a run in turn and records a pass/fail verdict.

  gateway    Host a build gateway that remote Claude and Codex sessions can call
             farcast gateway deploy [--name NAME] (create or update it with your wrangler login)
             farcast gateway provider add ${GATEWAY_PROVIDER_NAMES.join("|")} (key from a hidden prompt or stdin, never an argument)
             farcast gateway config push <file> (check and upload images, jobs and token limits)
             farcast gateway image prepare
             farcast gateway connect claude|codex [--label NAME] (create a token and print the setup steps)
               An existing label gets a new token and the old one stops working.
             farcast gateway token list | token revoke <label>
             farcast gateway jobs | jobs cancel <id>
             farcast gateway jobs resolve <id> (confirm that you deleted a leftover sandbox)
             farcast gateway doctor (exits with 1 when a check fails)
             farcast gateway destroy [--yes] (lists what it deletes; --yes deletes it)

  doctor     Verify local environment, Cloudflare Artifacts, GitHub, and agent CLIs
             farcast doctor

  gc         Garbage-collect stale artifacts repos, unshipped handoff branches, pending
             prompt files, worktrees, and runs
             farcast gc [--max-age-days <n>] [--dry-run]

  ui         Start the live Farcast monitor web UI
             farcast ui [--port <port>] [--host <host>] [--open]
             farcast ui --link prints a single-use sign-in link for the default monitor

Exit codes:
  0  Success
  1  Command or runtime failure
  2  Usage / argument error
  3  Run or attempt not found
  4  Service, adapter, or auth unavailable`;

function usageError(message: string, details?: Record<string, unknown>): never {
  throw new FarcastError("USAGE_ERROR", message, {
    exitCode: EXIT_CODE.USAGE,
    details,
  });
}

function isCommandName(value: string): value is CommandName {
  return (COMMAND_NAMES as readonly string[]).includes(value);
}

/**
 * Checks raw argv for `--json` prior to any `--` end-of-flags separator.
 * Used to format parse/usage errors as JSON when the caller requested `--json`.
 */
export function hasJsonFlag(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === "--") return false;
    if (token === "--json") return true;
  }
  return false;
}

interface FlagSpec {
  collect?: string[];
  type: "string" | "boolean";
}

interface ParsedTokens {
  flags: Map<string, string | boolean>;
  positionals: string[];
  json: boolean;
  help: boolean;
  version: boolean;
}

function parseTokens(argv: readonly string[], flagSpecs: Record<string, FlagSpec>): ParsedTokens {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  let json = false;
  let help = false;
  let version = false;
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--version" || token === "-v") {
      version = true;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const flagName = eqIdx === -1 ? token : token.slice(0, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

      const spec = flagSpecs[flagName];
      if (!spec) {
        usageError(`Unknown flag: ${flagName}`);
      }

      if (spec.type === "boolean") {
        if (inlineValue !== undefined) {
          usageError(`Flag ${flagName} does not accept a value`);
        }
        flags.set(flagName, true);
      } else {
        let value: string;
        if (inlineValue !== undefined) {
          value = inlineValue;
        } else {
          if (i + 1 >= argv.length) {
            usageError(`Missing value for flag ${flagName}`);
          }
          value = argv[++i]!;
        }
        spec.collect?.push(value);
        flags.set(flagName, value);
      }
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      usageError(`Unknown flag: ${token}`);
    }

    positionals.push(token);
  }

  return { flags, positionals, json, help, version };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" ? val : undefined;
}

function getBooleanFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function workerFlags(flags: ParsedTokens["flags"], command: "start" | "watch"): WorkerFlags {
  const background = getBooleanFlag(flags, "--background");
  const notify = getStringFlag(flags, "--notify");
  if (notify !== undefined && notify !== "desktop") usageError("Expected --notify desktop");
  if (notify && command === "start" && !background) usageError("start --notify requires --background");
  return { ...(background ? { background } : {}), ...(notify ? { notify } : {}) };
}

function parseAgent(value: string, flagName = "--agent"): AgentName {
  if ((VALID_AGENTS as readonly string[]).includes(value)) {
    return value as AgentName;
  }
  usageError(`Invalid value for ${flagName}: "${value}". Expected one of: ${VALID_AGENTS.join(", ")}`);
}

/** Parses one agent, "all", or a comma-separated subset such as "claude,codex". */
function parseAgentSelection(value: string, flagName = "--agent"): AgentSelection {
  const names = value.split(",").map((v) => v.trim());
  const invalid = () =>
    usageError(
      `Invalid value for ${flagName}: "${value}". Expected one of ${VALID_AGENT_SELECTIONS.join(", ")}, or a comma-separated list such as claude,codex`
    );
  if (names.length === 1) {
    if ((VALID_AGENT_SELECTIONS as readonly string[]).includes(value)) return value as AgentSelection;
    invalid();
  }
  if (!names.every((n) => (VALID_AGENTS as readonly string[]).includes(n))) invalid();
  const agents = VALID_AGENTS.filter((a) => names.includes(a));
  return agents.length === 1 ? agents[0]! : agents;
}

function parseHandoffMode(value: string): HandoffMode {
  if ((VALID_HANDOFF_MODES as readonly string[]).includes(value)) {
    return value as HandoffMode;
  }
  usageError(`Invalid value for --handoff: "${value}". Expected one of: ${VALID_HANDOFF_MODES.join(", ")}`);
}

function parseStatus(value: string): AttemptStatus {
  if ((VALID_STATUSES as readonly string[]).includes(value)) {
    return value as AttemptStatus;
  }
  usageError(`Invalid value for --status: "${value}". Expected one of: ${VALID_STATUSES.join(", ")}`);
}

function parsePositiveNumber(value: string, flagName: string): number {
  if (value.trim() === "") {
    usageError(`Invalid value for ${flagName}: "${value}". Expected a positive number`);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    usageError(`Invalid value for ${flagName}: "${value}". Expected a positive number`);
  }
  return num;
}

function parseNonNegativeNumber(value: string, flagName: string): number {
  if (value.trim() === "") {
    usageError(`Invalid value for ${flagName}: "${value}". Expected a non-negative number`);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    usageError(`Invalid value for ${flagName}: "${value}". Expected a non-negative number`);
  }
  return num;
}

function parsePositiveInteger(value: string, flagName: string): number {
  const num = parsePositiveNumber(value, flagName);
  if (!Number.isInteger(num)) {
    usageError(`Invalid value for ${flagName}: "${value}". Expected a positive integer`);
  }
  return num;
}

function parsePort(value: string, flagName = "--port"): number {
  const num = parsePositiveInteger(value, flagName);
  if (num < 1 || num > 65535) {
    usageError(`Invalid value for ${flagName}: "${value}". Expected an integer between 1 and 65535`);
  }
  return num;
}

function requireNonEmpty(value: string | undefined, label: string): string {
  if (!value || value.trim().length === 0) {
    usageError(`Missing required ${label}`);
  }
  return value;
}

function parseSubscriber(flags: ParsedTokens["flags"]): string {
  const name = requireNonEmpty(getStringFlag(flags, "--subscriber"), "--subscriber").trim();
  if (!SUBSCRIBER_PATTERN.test(name)) usageError("Invalid --subscriber name");
  return name;
}

function assertMaxPositionals(positionals: readonly string[], max: number, command: CommandName): void {
  if (positionals.length > max) {
    usageError(
      `Too many positional arguments for "${command}": unexpected "${positionals.slice(max).join(" ")}"`
    );
  }
}

const campaignFlags = {
  create: ["repo","base","handoff","objective","max-active","max-tasks","max-repairs","profile","automation","max-calls"],
  add: ["key","agent","task","task-file"],
  list: [], status: [], trial: [], pause: [], resume: ["background"], seal: [], tick: [],
  wait: ["subscriber","timeout"], ack: ["subscriber","event"],
  verify: ["agent","profile","dry-run","approval","integrate","benchmark"],
  packet: ["run","key"],
  review: ["run","key","head-sha","base-sha","reviewer","win","risk","recommendation","findings","complete"],
  cancel:[],deliver:["key","head-sha","dry-run"],sweep: [], resolve: ["key"], ship: ["run","key","head-sha","title"],
} satisfies Record<CampaignInput["action"], string[]>;

/** Extra arguments are never repeated in errors, because someone may paste a key as one. */
function parseGateway(rest: string[], json: boolean): ParsedCli {
  const parsed = parseTokens(rest, {
    "--name": { type: "string" },
    "--label": { type: "string" },
    "--yes": { type: "boolean" },
  });
  const finalJson = json || parsed.json;
  if (parsed.help) return { kind: "help", command: "gateway", json: finalJson };
  const { flags, positionals } = parsed;
  const [first, second, third] = positionals;
  const known = `${first ?? ""} ${second ?? ""}`.trim();
  const command = (options: GatewayCommand, words: number, flag?: string): ParsedCli => {
    if (positionals.length > words) usageError("Too many arguments. See farcast gateway --help");
    for (const name of flags.keys()) if (name !== flag) usageError(`${name} does not apply to this gateway command`);
    return { kind: "command", command: "gateway", options, json: finalJson };
  };
  switch (first) {
    case "deploy": {
      const name = getStringFlag(flags, "--name");
      return command({ action: "deploy", ...(name !== undefined ? { name } : {}) }, 1, "--name");
    }
    case "doctor":
      return command({ action: "doctor" }, 1);
    case "destroy":
      return command({ action: "destroy", yes: getBooleanFlag(flags, "--yes") }, 1, "--yes");
    case "connect":
      if (second !== "claude" && second !== "codex") usageError("Use farcast gateway connect claude or connect codex");
      return command({ action: "connect", agent: second, label: getStringFlag(flags, "--label") ?? second }, 2, "--label");
    case "jobs":
      if (second === undefined) return command({ action: "jobs" }, 1);
      break;
  }
  switch (known) {
    case "provider add":
      if (!isGatewayProvider(third)) usageError(`Use farcast gateway ${GATEWAY_PROVIDER_NAMES.map((name) => `provider add ${name}`).join(" or ")}`);
      return command({ action: "provider-add", provider: third }, 3);
    case "config push":
      return command({ action: "config-push", file: requireNonEmpty(third, "job file") }, 3);
    case "image prepare":
      return command({ action: "image-prepare" }, 2);
    case "token list":
      return command({ action: "token-list" }, 2);
    case "token revoke":
      return command({ action: "token-revoke", label: requireNonEmpty(third, "token label") }, 3);
    case "jobs cancel":
    case "jobs resolve":
      return command({ action: known === "jobs cancel" ? "jobs-cancel" : "jobs-resolve", id: requireNonEmpty(third, "job ID") }, 3);
  }
  usageError("Expected a gateway command. See farcast gateway --help");
}

function parseCampaign(command: "campaign" | "verify" | "review" | "sweep", rest: string[], json: boolean): ParsedCommand {
  const raw = command === "campaign" ? rest.shift() : command;
  if (raw === "intake" || raw === "takeover") {
    const parsed = parseTokens(rest, raw === "intake"
      ? { "--agent": { type: "string" }, "--author": { type: "string" }, "--apply": { type: "boolean" } }
      : { "--key": { type: "string" } });
    const campaignId = requireNonEmpty(parsed.positionals.shift(), "campaign ID");
    assertMaxPositionals(parsed.positionals, 0, command);
    const required = (flag: string) => requireNonEmpty(getStringFlag(parsed.flags, flag), flag);
    const options: LocalCampaignAction = raw === "intake"
      ? { action: raw, campaignId, author: required("--author"), agent: parseAgent(required("--agent")),
          apply: getBooleanFlag(parsed.flags, "--apply") }
      : { action: raw, campaignId, key: required("--key") };
    return { kind: "command", command: "campaign", options, json: json || parsed.json };
  }
  const action = campaignActions.find(a => a === raw);
  if (!action) usageError("Expected a campaign action. See farcast campaign --help");
  const specs: Record<string, FlagSpec> = {};
  for (const flag of campaignFlags[action]) {
    specs["--" + flag] = { type: ["background","dry-run","benchmark","complete"].includes(flag) ? "boolean" : "string" };
  }
  const parsed = parseTokens(rest, specs);
  const { flags, positionals } = parsed;
  const options: CampaignInput & WorkerFlags = { action };
  if (action === "verify") options.runId = requireNonEmpty(positionals.shift(), "run ID");
  else if (action !== "create" && action !== "list") options.campaignId = requireNonEmpty(positionals.shift(), "campaign ID");
  let taskSource: TaskSource | undefined;
  if (action === "add" || action === "create") {
    const name = action === "add" ? "task" : "objective";
    const file = getStringFlag(flags, "--task-file");
    const flag = getStringFlag(flags, "--" + name);
    if ([file,flag,...positionals].filter(v => v !== undefined).length !== 1) usageError(`Provide exactly one ${name}`);
    const value = flag ?? positionals.shift();
    if (file !== undefined) taskSource = { file: requireNonEmpty(file, "--task-file") };
    else if (value === "-" && action === "add") taskSource = "stdin";
    else options[name] = requireNonEmpty(value, name);
  }
  assertMaxPositionals(positionals, 0, command);
  for (const [flag, value] of flags) {
    if (["--objective","--task","--task-file"].includes(flag)) continue;
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    const text = String(value);
    switch (flag) {
      case "--run": options.runId = text; break;
      case "--agent": options.agent = parseAgent(text); break;
      case "--handoff": options.handoff = parseHandoffMode(text); break;
      case "--subscriber": options.subscriber = parseSubscriber(flags); break;
      case "--timeout": options.timeoutSeconds = text === "0" ? 0 : parsePositiveInteger(text, flag); break;
      case "--event": options.event = parsePositiveInteger(text, flag); break;
      case "--max-calls": options.maxCalls=parsePositiveInteger(text,flag); break;
      case "--max-active": options.maxActive = parsePositiveInteger(text, flag); break;
      case "--max-tasks": options.maxTasks = parsePositiveInteger(text, flag); break;
      case "--max-repairs": options.maxRepairs = text === "0" ? 0 : parsePositiveInteger(text, flag); break;
      case "--integrate": options.integrate = text.split(",").map(v => requireNonEmpty(v.trim(), "integration run ID")); break;
      default: Object.assign(options, { [key]: value });
    }
  }
  if (action === "verify") {
    if (Boolean(options.dryRun) === Boolean(options.approval)) usageError("Choose --dry-run or --approval DIGEST");
    if (options.integrate && options.benchmark) usageError("Use either --integrate or --benchmark");
  }
  if (action === "add") {
    requireNonEmpty(options.key, "--key");
    requireNonEmpty(options.agent, "--agent");
  }
  if (action === "packet" || action === "review" || action === "ship") {
    if (Boolean(options.key) === Boolean(options.runId)) usageError("Choose --key KEY or --run RUN");
  }
  if (action === "wait" || action === "ack") options.subscriber = parseSubscriber(flags);
  if (action === "ack" && !options.event) usageError("Provide --event ID");
  if (action === "review") {
    for (const key of ["win", "risk"] as const) {
      if (!["low", "medium", "high"].includes(options[key] ?? "")) usageError(`Choose --${key} low, medium or high`);
    }
    if (!["ship", "fix", "hold", "drop"].includes(options.recommendation ?? "")) {
      usageError("Choose --recommendation ship, fix, hold or drop");
    }
  }
  return { kind: "command", command, options, taskSource, json: json || parsed.json };
}

export function parseCliArgs(argv: readonly string[]): ParsedCli {
  // Scan leading global flags before the command token
  let json = false;
  let help = false;
  let version = false;
  let cmdIndex = -1;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      if (i + 1 < argv.length) {
        cmdIndex = i + 1;
      }
      break;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--version" || token === "-v") {
      version = true;
      continue;
    }
    if (token.startsWith("-")) {
      usageError(`Unknown global flag: ${token}`);
    }
    cmdIndex = i;
    break;
  }

  if (version && cmdIndex === -1) {
    return { kind: "version", json };
  }
  if (help && cmdIndex === -1) {
    return { kind: "help", json };
  }
  if (cmdIndex === -1) {
    return { kind: "help", json };
  }

  const commandToken = argv[cmdIndex]!;
  const rest = argv.slice(cmdIndex + 1);

  if (commandToken === "help") {
    const target = rest[0];
    if (target && isCommandName(target)) {
      return { kind: "help", command: target, json: json || hasJsonFlag(rest) };
    }
    return { kind: "help", json: json || hasJsonFlag(rest) };
  }

  if (!isCommandName(commandToken)) {
    usageError(`Unknown command: "${commandToken}". Run "farcast --help" to see available commands.`);
  }

  const command: CommandName = commandToken;

  // Check if --help or --version appears anywhere in rest before `--`
  for (const token of rest) {
    if (token === "--") break;
    if (token === "--help" || token === "-h") {
      return { kind: "help", command, json: json || hasJsonFlag(rest) };
    }
  }
  if (help) {
    return { kind: "help", command, json: json || hasJsonFlag(rest) };
  }

  switch (command) {
    case "campaign":
    case "verify":
    case "review":
    case "sweep":
      return parseCampaign(command, rest, json);
    case "start": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
        "--repo": { type: "string" },
        "--base": { type: "string" },
        "--handoff": { type: "string" },
        "--env": { type: "string" },
        "--project": { type: "string" },
        "--agy-model": { type: "string" },
        "--task": { type: "string" },
        "--task-file": { type: "string" },
        "--background": { type: "boolean" },
        "--notify": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };

      const agentRaw = getStringFlag(parsed.flags, "--agent");
      if (agentRaw === undefined) {
        usageError(`Missing required flag --agent for "start"`);
      }
      const agent = parseAgentSelection(agentRaw);

      // Omitted --repo: the service uses the origin of the current directory's clone.
      const repoRaw = getStringFlag(parsed.flags, "--repo");
      if (repoRaw !== undefined && repoRaw.trim().length === 0) {
        usageError(`Invalid value for --repo: "${repoRaw}"`);
      }
      if (repoRaw?.startsWith("-")) {
        usageError(`Invalid value for --repo: "${repoRaw}"`);
      }

      const taskFlag = getStringFlag(parsed.flags, "--task");
      const taskFile = getStringFlag(parsed.flags, "--task-file");
      assertMaxPositionals(parsed.positionals, 1, command);
      const positionalTask = parsed.positionals[0];

      const sources = [positionalTask, taskFlag, taskFile].filter((v) => v !== undefined);
      if (sources.length > 1) {
        usageError(`Provide the task exactly once: as an argument, --task, --task - (stdin), or --task-file`);
      }
      let taskSource: TaskSource | undefined;
      let task = "";
      if (taskFile !== undefined) {
        taskSource = { file: requireNonEmpty(taskFile, `--task-file path`) };
      } else if (taskFlag === "-") {
        taskSource = "stdin";
      } else {
        task = requireNonEmpty(
          taskFlag ?? positionalTask,
          `task for "start" (an argument, --task, --task - for stdin, or --task-file)`
        );
      }

      const base = getStringFlag(parsed.flags, "--base");
      const handoffRaw = getStringFlag(parsed.flags, "--handoff");
      const handoff = handoffRaw !== undefined ? parseHandoffMode(handoffRaw) : undefined;
      const env = getStringFlag(parsed.flags, "--env");
      const project = getStringFlag(parsed.flags, "--project");
      const agyModel = getStringFlag(parsed.flags, "--agy-model");

      const options: StartOptions & WorkerFlags = {
        ...workerFlags(parsed.flags, command),
        agent,
        ...(repoRaw !== undefined ? { repo: repoRaw } : {}),
        task,
        ...(base !== undefined ? { base } : {}),
        ...(handoff !== undefined ? { handoff } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(project !== undefined ? { project } : {}),
        ...(agyModel !== undefined ? { agyModel } : {}),
      };

      return { kind: "command", command, options, ...(taskSource ? { taskSource } : {}), json: finalJson };
    }

    case "list": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
        "--status": { type: "string" },
        "--limit": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 0, command);

      const agentRaw = getStringFlag(parsed.flags, "--agent");
      const statusRaw = getStringFlag(parsed.flags, "--status");
      const limitRaw = getStringFlag(parsed.flags, "--limit");

      const options: ListOptions = {
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
        ...(statusRaw !== undefined ? { status: parseStatus(statusRaw) } : {}),
        ...(limitRaw !== undefined ? { limit: parsePositiveInteger(limitRaw, "--limit") } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "sync":
    case "links":
    case "open":
    case "notifications": {
      const parsed = parseTokens(rest, {
        ...(command === "open" ? { "--agent": { type: "string" } } : {}),
        ...(command === "notifications" ? { "--subscriber": { type: "string" }, "--ack": { type: "string" } } : {}),
      });
      assertMaxPositionals(parsed.positionals, 1, command);
      const finalJson = json || parsed.json;
      if (command === "sync" && !parsed.positionals.length) {
        return { kind: "command", command, options: {}, json: finalJson };
      }
      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "${command}"`);
      if (command === "open") {
        const agent = parseAgent(requireNonEmpty(getStringFlag(parsed.flags, "--agent"), "--agent"));
        return { kind: "command", command, options: { runId, agent }, json: finalJson };
      }
      if (command === "notifications") {
        const subscriber = parseSubscriber(parsed.flags);
        const raw = getStringFlag(parsed.flags, "--ack");
        if (raw !== undefined && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
          usageError("Expected a positive integer event ID for --ack");
        }
        const options = { runId, subscriber, ...(raw !== undefined ? { ack: Number(raw) } : {}) };
        return { kind: "command", command, options, json: finalJson };
      }
      return { kind: "command", command, options: { runId }, json: finalJson };
    }

    case "status": {
      const parsed = parseTokens(rest, {
        "--changed": { type: "boolean" },
        "--subscriber": { type: "string" },
        "--stale-timeout": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = parsed.positionals[0];
      const changed = getBooleanFlag(parsed.flags, "--changed");
      if (parsed.flags.has("--subscriber") && !changed) usageError("--subscriber requires --changed");
      const staleRaw = getStringFlag(parsed.flags, "--stale-timeout");

      const options: StatusOptions = {
        ...(runId !== undefined ? { runId } : {}),
        ...(changed ? { changed: true } : {}),
        ...(parsed.flags.has("--subscriber") ? { subscriber: parseSubscriber(parsed.flags) } : {}),
        ...(staleRaw !== undefined
          ? { staleTimeoutSeconds: parsePositiveNumber(staleRaw, "--stale-timeout") }
          : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "followup": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 2, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "followup"`);
      const message = requireNonEmpty(parsed.positionals[1], `<message> argument for "followup"`);
      const agentRaw = getStringFlag(parsed.flags, "--agent");

      const options: FollowupOptions = {
        runId,
        message,
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "attach": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 2, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "attach"`);
      const session = requireNonEmpty(parsed.positionals[1], `<session-id-or-url> argument for "attach"`);
      const agentRaw = getStringFlag(parsed.flags, "--agent");

      const options: AttachOptions = {
        runId,
        session,
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "stop": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "stop"`);
      const agentRaw = getStringFlag(parsed.flags, "--agent");

      const options: StopOptions = {
        runId,
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "pull": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
        "--force": { type: "boolean" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "pull"`);
      const agentRaw = getStringFlag(parsed.flags, "--agent");
      const force = getBooleanFlag(parsed.flags, "--force");

      const options: PullOptions = {
        runId,
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
        ...(force ? { force: true } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "watch": {
      const parsed = parseTokens(rest, {
        "--background": { type: "boolean" },
        "--notify": { type: "string" },
        "--timeout": { type: "string" },
      });
      assertMaxPositionals(parsed.positionals, 1, command);
      const timeout = getStringFlag(parsed.flags, "--timeout");
      return {
        kind: "command", command, json: json || parsed.json,
        options: {
          runId: requireNonEmpty(parsed.positionals[0], '<run> argument for "watch"'),
          ...workerFlags(parsed.flags, command),
          ...(timeout !== undefined ? { timeoutSeconds: parsePositiveNumber(timeout, "--timeout") } : {}),
        },
      };
    }

    case "wait": {
      const parsed = parseTokens(rest, {
        "--timeout": { type: "string" },
        "--interval": { type: "string" },
        "--agent": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "wait"`);
      const timeoutRaw = getStringFlag(parsed.flags, "--timeout");
      const intervalRaw = getStringFlag(parsed.flags, "--interval");
      const agentRaw = getStringFlag(parsed.flags, "--agent");

      const options: WaitOptions = {
        runId,
        ...(timeoutRaw !== undefined
          ? { timeoutSeconds: parsePositiveNumber(timeoutRaw, "--timeout") }
          : {}),
        ...(intervalRaw !== undefined
          ? { intervalSeconds: parsePositiveNumber(intervalRaw, "--interval") }
          : {}),
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "compare": {
      const parsed = parseTokens(rest, { "--file": { type: "string" } });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "compare"`);
      const fileRaw = getStringFlag(parsed.flags, "--file");
      if (fileRaw !== undefined && !fileRaw.trim()) usageError("Missing value for --file");

      return {
        kind: "command",
        command,
        options: { runId, ...(fileRaw !== undefined ? { file: fileRaw } : {}) },
        json: finalJson,
      };
    }

    case "ship": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
        "--title": { type: "string" },
        "--body": { type: "string" },
        "--branch": { type: "string" },
        "--no-draft": { type: "boolean" },
        "--draft": { type: "boolean" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "ship"`);
      const agentRaw = getStringFlag(parsed.flags, "--agent");
      const title = getStringFlag(parsed.flags, "--title");
      const body = getStringFlag(parsed.flags, "--body");
      const branch = getStringFlag(parsed.flags, "--branch");
      const noDraft = getBooleanFlag(parsed.flags, "--no-draft");
      const forceDraft = getBooleanFlag(parsed.flags, "--draft");

      if (noDraft && forceDraft) {
        usageError(`Cannot specify both --draft and --no-draft`);
      }

      const options: ShipOptions = {
        runId,
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(branch !== undefined ? { branch } : {}),
        ...(noDraft ? { draft: false } : forceDraft ? { draft: true } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "clean": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
        "--rotate-agy-secret": { type: "boolean" },
        "--discard": { type: "boolean" },
        "--dry-run": { type: "boolean" },
        "--force": { type: "boolean" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "clean"`);
      const agentRaw = getStringFlag(parsed.flags, "--agent");
      const rotateAgySecret = getBooleanFlag(parsed.flags, "--rotate-agy-secret");
      const dryRun = getBooleanFlag(parsed.flags, "--dry-run");
      const force = getBooleanFlag(parsed.flags, "--force");

      const options: CleanOptions = {
        runId,
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
        ...(rotateAgySecret ? { rotateAgySecret: true } : {}),
        ...(getBooleanFlag(parsed.flags, "--discard") ? { discard: true } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(force ? { force: true } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "logs": {
      const parsed = parseTokens(rest, {
        "--agent": { type: "string" },
        "--limit": { type: "string" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 1, command);

      const runId = requireNonEmpty(parsed.positionals[0], `<run> argument for "logs"`);
      const agentRaw = getStringFlag(parsed.flags, "--agent");
      const limitRaw = getStringFlag(parsed.flags, "--limit");

      const options: LogsOptions = {
        runId,
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
        ...(limitRaw !== undefined ? { limit: parsePositiveInteger(limitRaw, "--limit") } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "exec": {
      const split = rest.indexOf("--");
      const allow: string[] = [];
      const includeSource: string[] = [];
      const envEntries: string[] = [];
      const fetch: string[] = [];
      const string = { type: "string" } as const;
      const parsed = parseTokens(split < 0 ? rest : rest.slice(0, split), {
        "--repo": string, "--run": string, "--agent": string, "--workdir": string, "--image": string,
        "--cpu": string, "--memory": string, "--timeout": string, "--provider": string,
        "--fetch": { ...string, collect: fetch },
        "--allow": { ...string, collect: allow },
        "--include-source": { ...string, collect: includeSource },
        "--env": { ...string, collect: envEntries },
        "--dry-run": { type: "boolean" }, "--keep-going": { type: "boolean" },
      });
      if (parsed.help) return { kind: "help", command, json: json || parsed.json };
      const { flags } = parsed;
      if ([...flags.values(), ...allow, ...includeSource, ...envEntries, ...fetch].some(v => typeof v === "string" && (!v.trim() || v.startsWith("--"))))
        usageError("Missing exec option value");
      const env: Record<string, string> = Object.create(null);
      for (const entry of envEntries) {
        const eq = entry.indexOf("=");
        if (eq <= 0 || !entry.slice(0, eq).trim()) {
          usageError("Use --env KEY=VALUE");
        }
        env[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      const value = (name: string) => getStringFlag(flags, name);
      const number = (name: string) => flags.has(name) ? Number(value(name)) : undefined;
      const commands = split < 0 ? [] : rest.slice(split + 1);
      if (parsed.positionals.length || (!commands.length && !flags.has("--dry-run")))
        usageError("Use farcast exec [options] -- \"command\"");
      if (flags.has("--run") && flags.has("--repo")) usageError("--run and --repo are mutually exclusive");
      if (flags.has("--agent") && !flags.has("--run")) usageError("--agent requires --run");
      const provider = value("--provider");
      if (provider !== undefined && provider !== "sail" && provider !== "modal")
        usageError("--provider must be sail or modal");
      const agentRaw = value("--agent");
      return { kind: "command", command, json: json || parsed.json, options: {
        ...(provider ? { provider } : {}),
        ...(fetch.length ? { fetch } : {}),
        repo: value("--repo"), workdir: value("--workdir"), image: value("--image"),
        ...(flags.has("--run") ? { runId: value("--run") } : {}),
        ...(agentRaw !== undefined ? { agent: parseAgent(agentRaw) } : {}),
        cpu: number("--cpu"), memoryGiB: flags.has("--memory") ? Number(value("--memory")?.replace(/GiB$/i, "")) : undefined,
        timeoutSeconds: number("--timeout"), allow, commands,
        ...(includeSource.length ? { includeSource } : {}),
        ...(envEntries.length > 0 ? { env } : {}),
        dryRun: flags.has("--dry-run"), keepGoing: flags.has("--keep-going") || undefined,
      }};
    }
    case "gateway":
      return parseGateway(rest, json);

    case "doctor": {
      const parsed = parseTokens(rest, {});
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 0, command);

      return { kind: "command", command, options: {}, json: finalJson };
    }

    case "gc": {
      const parsed = parseTokens(rest, {
        "--max-age-days": { type: "string" },
        "--dry-run": { type: "boolean" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 0, command);

      const maxAgeRaw = getStringFlag(parsed.flags, "--max-age-days");
      const dryRun = getBooleanFlag(parsed.flags, "--dry-run");

      const options: GcOptions = {
        ...(maxAgeRaw !== undefined
          ? { maxAgeDays: parseNonNegativeNumber(maxAgeRaw, "--max-age-days") }
          : {}),
        ...(dryRun ? { dryRun: true } : {}),
      };

      return { kind: "command", command, options, json: finalJson };
    }

    case "ui": {
      const parsed = parseTokens(rest, {
        "--port": { type: "string" },
        "--host": { type: "string" },
        "--open": { type: "boolean" },
        "--link": { type: "boolean" },
      });
      const finalJson = json || parsed.json;
      if (parsed.help) return { kind: "help", command, json: finalJson };
      assertMaxPositionals(parsed.positionals, 0, command);

      const portRaw = getStringFlag(parsed.flags, "--port");
      const hostRaw = getStringFlag(parsed.flags, "--host");
      const open = getBooleanFlag(parsed.flags, "--open");

      const port = portRaw !== undefined ? parsePort(portRaw, "--port") : 4319;
      if (hostRaw !== undefined && hostRaw.trim().length === 0) {
        usageError(`Invalid value for --host: "${hostRaw}". Expected a non-empty hostname or IP`);
      }
      const host = hostRaw?.trim() || "127.0.0.1";

      const link = getBooleanFlag(parsed.flags, "--link");
      if (link && (portRaw || hostRaw || open)) usageError("--link cannot be combined with --host, --port or --open");
      const options: UiOptions = {
        ...(link ? { link } : {}),
        port,
        host,
        open,
      };

      return { kind: "command", command, options, json: finalJson };
    }
  }
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function toKebabFlag(key: string): string {
  return `--${key.replace(/([A-Z])/g, "-$1").toLowerCase()}`;
}

/**
 * Builds a copy-pasteable `farcast ...` CLI reproducer string from a command
 * name and either an argv array or a structured options record.
 * Automatically redacts any embedded secret patterns.
 */
export function buildCliReproducer(
  command: string,
  args?: readonly string[] | Record<string, unknown>
): string {
  if (command === "exec") {
    // Record only provider and run selection, never commands, paths or env values.
    const record = !Array.isArray(args) && args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    const parts = ["farcast", "exec"];
    if (record.provider === "sail" || record.provider === "modal") parts.push("--provider", record.provider);
    if (typeof record.runId === "string") parts.push("--run", shellQuote(record.runId));
    if (typeof record.agent === "string") parts.push("--agent", shellQuote(record.agent));
    return redactSecrets([...parts, "[commands omitted]"].join(" "));
  }
  if (command === "gateway") {
    // Record only the action: names, labels and paths are user text that could hold a pasted secret.
    const record = !Array.isArray(args) && args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    const words = String(record.action ?? "").replace("-", " ");
    const target = record.action === "provider-add" ? record.provider : record.action === "connect" ? record.agent : undefined;
    const omitted = ["name", "file", "label", "id"].some((key) => typeof record[key] === "string" && record[key] !== target);
    return redactSecrets([
      "farcast", "gateway", words,
      ...(typeof target === "string" ? [target] : []),
      ...(record.yes === true ? ["--yes"] : []),
      ...(omitted ? ["[arguments omitted]"] : []),
    ].join(" "));
  }
  const parts: string[] = ["farcast", command];

  if (Array.isArray(args)) {
    for (const token of args) {
      parts.push(shellQuote(token));
    }
    return redactSecrets(parts.join(" "));
  }

  if (args && typeof args === "object") {
    const record = args as Record<string, unknown>;
    const positionalTail: string[] = [];

    if (command === "campaign") parts.push(shellQuote(String(record.action)));
    if (typeof record.campaignId === "string") parts.push(shellQuote(record.campaignId));
    if (typeof record.runId === "string" && record.campaignId) parts.push("--run");

    // Leading positional runId for run-scoped commands
    if (typeof record.runId === "string" && record.runId.length > 0) {
      parts.push(shellQuote(record.runId));
    }

    // Second positional message for followup
    if (command === "followup" && typeof record.message === "string" && record.message.length > 0) {
      parts.push(shellQuote(record.message));
    }

    // Second positional session for attach
    if (command === "attach" && typeof record.session === "string" && record.session.length > 0) {
      parts.push(shellQuote(record.session));
    }

    for (const [key, value] of Object.entries(record)) {
      if (value === undefined || value === null) continue;
      if (key === "runId" || key === "campaignId" || key === "action") continue;
      if (command === "followup" && key === "message") continue;
      if (command === "attach" && key === "session") continue;

      if (command === "start" && key === "task" && typeof value === "string") {
        if (value) positionalTail.push(shellQuote(value));
        continue;
      }

      if (key === "draft") {
        if (value === false) {
          parts.push("--no-draft");
        }
        continue;
      }

      if (key === "timeoutSeconds") {
        parts.push("--timeout", shellQuote(String(value)));
        continue;
      }
      if (key === "intervalSeconds") {
        parts.push("--interval", shellQuote(String(value)));
        continue;
      }
      if (key === "staleTimeoutSeconds") {
        parts.push("--stale-timeout", shellQuote(String(value)));
        continue;
      }

      const flag = toKebabFlag(key);
      if (typeof value === "boolean") {
        if (value) parts.push(flag);
      } else {
        parts.push(flag, shellQuote(String(value)));
      }
    }

    parts.push(...positionalTail);
  }

  return redactSecrets(parts.join(" "));
}
