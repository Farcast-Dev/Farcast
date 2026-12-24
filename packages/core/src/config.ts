import type { VerificationProfile } from "./verification.ts";
import type { ComputeConfig } from "./compute.ts";
import { FarcastError } from "./types.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The Farcast Gateway this installation deployed. `destroy` deletes only what is named here. */
export interface GatewayDeployment {
  name: string;
  bucket: string;
  accountId: string;
  /** Absent until the first deploy reported an address. */
  url?: string;
  /** Set just before the first upload. Until then a Worker with this name is not ours. */
  workerAttempted?: boolean;
  workerDeleted?: boolean;
  invalidReason?: string;
}

export interface FarcastConfig {
  farcastHome: string;
  dbPath: string;
  logsDir: string;
  worktreesDir: string;
  reposCacheDir: string;
  cloudflareAccountId?: string;
  cloudflareNamespace: string;
  cloudflareApiBaseUrl: string;
  defaultStaleTimeoutSeconds: number;
  defaultWriteTokenTtlSeconds: number;
  defaultReadTokenTtlSeconds: number;
  agyTokenTtlSeconds: number;
  gcMaxAgeDays: number;
  defaultCodexEnv?: string;
  defaultAgyProject?: string;
  defaultAgyModel?: string;
  /** Claude Code scheduled task (`trig_...`) with an API trigger that Farcast fires to start Claude attempts. */
  claudeRoutineId?: string;
  compute?: ComputeConfig;
  automation?: Record<string, import("./automation.ts").Automation>;
  verification?: { profiles: Record<string, VerificationProfile> };
  gateway?: GatewayDeployment;
}

export const DEFAULT_CONFIG_VALUES = {
  cloudflareNamespace: "farcast",
  cloudflareApiBaseUrl: "https://api.cloudflare.com/client/v4",
  defaultStaleTimeoutSeconds: 7200,
  defaultWriteTokenTtlSeconds: 7200,
  defaultReadTokenTtlSeconds: 3600,
  agyTokenTtlSeconds: 86400,
  gcMaxAgeDays: 7,
} as const;

interface StoredConfigFile {
  worktreesDir?: string;
  reposCacheDir?: string;
  logsDir?: string;
  dbPath?: string;
  cloudflareAccountId?: string;
  cloudflareNamespace?: string;
  cloudflareApiBaseUrl?: string;
  defaultStaleTimeoutSeconds?: number;
  defaultWriteTokenTtlSeconds?: number;
  defaultReadTokenTtlSeconds?: number;
  agyTokenTtlSeconds?: number;
  gcMaxAgeDays?: number;
  defaultCodexEnv?: string;
  defaultAgyProject?: string;
  defaultAgyModel?: string;
  claudeRoutineId?: string;
  compute?: ComputeConfig;
  automation?: Record<string, import("./automation.ts").Automation>;
  verification?: { profiles: Record<string, VerificationProfile> };
  gateway?: GatewayDeployment;
}

export function expandHomeDir(inputPath: string, homeDir: string = os.homedir()): string {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

export function getConfigFilePath(farcastHome: string): string {
  return path.join(farcastHome, "config.json");
}

function readPositiveNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function readComputeRange(value: unknown): { min: number; max: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.min === "number" &&
    typeof obj.max === "number" &&
    Number.isSafeInteger(obj.min) &&
    Number.isSafeInteger(obj.max) &&
    obj.min > 0 &&
    obj.min <= obj.max
  ) {
    return { min: obj.min, max: obj.max };
  }
  return undefined;
}

const KNOWN_COMPUTE_CONFIG_KEYS = new Set([
  "provider",
  "network",
  "timeoutSeconds",
  "keepGoing",
  "cpu",
  "memoryGiB",
]);

export function readOptionalComputeConfig(value: unknown): ComputeConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { invalidReason: "Invalid compute config in config.json: expected an object" };
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_COMPUTE_CONFIG_KEYS.has(key)) {
      return { invalidReason: `Unknown compute config key in config.json: ${key}` };
    }
  }
  const compute: ComputeConfig = {};
  if (obj.provider !== undefined) {
    if (obj.provider === "modal" || obj.provider === "sail") {
      compute.provider = obj.provider;
    } else {
      return { invalidReason: 'Invalid compute.provider in config.json: expected "modal" or "sail"' };
    }
  }
  if (obj.network !== undefined) {
    if (obj.network === "registry-only") {
      compute.network = "registry-only";
    } else {
      return { invalidReason: 'Invalid compute.network in config.json: only "registry-only" is supported' };
    }
  }
  if (obj.timeoutSeconds !== undefined) {
    if (
      typeof obj.timeoutSeconds === "number" &&
      Number.isSafeInteger(obj.timeoutSeconds) &&
      obj.timeoutSeconds >= 1 &&
      obj.timeoutSeconds <= 86400
    ) {
      compute.timeoutSeconds = obj.timeoutSeconds;
    } else {
      return { invalidReason: "Invalid compute.timeoutSeconds in config.json: must be an integer between 1 and 86400" };
    }
  }
  if (obj.keepGoing !== undefined) {
    if (typeof obj.keepGoing === "boolean") {
      compute.keepGoing = obj.keepGoing;
    } else {
      return { invalidReason: "Invalid compute.keepGoing in config.json: must be a boolean" };
    }
  }
  if (obj.cpu !== undefined) {
    const cpu = readComputeRange(obj.cpu);
    if (cpu) {
      compute.cpu = cpu;
    } else {
      return { invalidReason: "Invalid compute.cpu in config.json: expected { min, max } positive integers with min <= max" };
    }
  }
  if (obj.memoryGiB !== undefined) {
    const memoryGiB = readComputeRange(obj.memoryGiB);
    if (memoryGiB) {
      compute.memoryGiB = memoryGiB;
    } else {
      return { invalidReason: "Invalid compute.memoryGiB in config.json: expected { min, max } positive integers with min <= max" };
    }
  }
  return Object.keys(compute).length > 0 ? compute : undefined;
}

function readOptionalGateway(value: unknown): GatewayDeployment | undefined {
  if (value === undefined) return undefined;
  const obj = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const { name, bucket, accountId, url, workerAttempted, workerDeleted } = obj;
  const parsed = typeof url === "string" ? URL.parse(url) : undefined;
  // These reach wrangler's argv and receive the admin token, so a hand-edited value must fail closed.
  if (
    typeof name !== "string" || !/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/.test(name) ||
    typeof bucket !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    typeof accountId !== "string" || !/^[a-f0-9]{32}$/i.test(accountId) ||
    (url !== undefined && (!parsed || parsed.protocol !== "https:" || parsed.origin !== url)) ||
    [workerAttempted, workerDeleted].some((flag) => flag !== undefined && typeof flag !== "boolean")
  ) {
    return { name: "", bucket: "", accountId: "", invalidReason: "Invalid gateway entry in config.json: expected name, bucket, accountId and an https url" };
  }
  return {
    name,
    bucket,
    accountId,
    ...(typeof url === "string" ? { url } : {}),
    ...(workerAttempted ? { workerAttempted: true } : {}),
    ...(workerDeleted ? { workerDeleted: true } : {}),
  };
}

function readConfigFileSafe(configPath: string): StoredConfigFile {
  try {
    if (!fs.existsSync(configPath)) return {};
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    return {
      worktreesDir: readOptionalString(obj.worktreesDir),
      reposCacheDir: readOptionalString(obj.reposCacheDir),
      logsDir: readOptionalString(obj.logsDir),
      dbPath: readOptionalString(obj.dbPath),
      cloudflareAccountId: readOptionalString(obj.cloudflareAccountId),
      cloudflareNamespace: readOptionalString(obj.cloudflareNamespace),
      cloudflareApiBaseUrl: readOptionalString(obj.cloudflareApiBaseUrl),
      defaultStaleTimeoutSeconds:
        typeof obj.defaultStaleTimeoutSeconds === "number" ? obj.defaultStaleTimeoutSeconds : undefined,
      defaultWriteTokenTtlSeconds:
        typeof obj.defaultWriteTokenTtlSeconds === "number" ? obj.defaultWriteTokenTtlSeconds : undefined,
      defaultReadTokenTtlSeconds:
        typeof obj.defaultReadTokenTtlSeconds === "number" ? obj.defaultReadTokenTtlSeconds : undefined,
      agyTokenTtlSeconds:
        typeof obj.agyTokenTtlSeconds === "number" ? obj.agyTokenTtlSeconds : undefined,
      gcMaxAgeDays: typeof obj.gcMaxAgeDays === "number" ? obj.gcMaxAgeDays : undefined,
      defaultCodexEnv: readOptionalString(obj.defaultCodexEnv),
      defaultAgyProject: readOptionalString(obj.defaultAgyProject),
      defaultAgyModel: readOptionalString(obj.defaultAgyModel),
      compute: readOptionalComputeConfig(obj.compute),
      automation: obj.automation as StoredConfigFile["automation"],
      verification: obj.verification as StoredConfigFile["verification"],
      claudeRoutineId: readOptionalString(obj.claudeRoutineId),
      gateway: readOptionalGateway(obj.gateway),
    };
  } catch {
    return {};
  }
}

export function loadConfig(
  overrides: Partial<FarcastConfig> = {},
  env: Record<string, string | undefined> = process.env
): FarcastConfig {
  const homeDir = os.homedir();

  const rawFarcastHome =
    overrides.farcastHome ??
    readOptionalString(env.FARCAST_HOME) ??
    path.join(homeDir, ".farcast");
  const farcastHome = path.resolve(expandHomeDir(rawFarcastHome, homeDir));

  const fileConfig = readConfigFileSafe(getConfigFilePath(farcastHome));

  const rawDbPath = overrides.dbPath ?? fileConfig.dbPath ?? path.join(farcastHome, "farcast.db");
  const dbPath =
    rawDbPath === ":memory:" ? ":memory:" : path.resolve(expandHomeDir(rawDbPath, homeDir));

  const rawLogsDir = overrides.logsDir ?? fileConfig.logsDir ?? path.join(farcastHome, "logs");
  const logsDir = path.resolve(expandHomeDir(rawLogsDir, homeDir));

  const rawWorktreesDir =
    overrides.worktreesDir ??
    readOptionalString(env.FARCAST_WORKTREES_DIR) ??
    fileConfig.worktreesDir ??
    path.join(farcastHome, "worktrees");
  const worktreesDir = path.resolve(expandHomeDir(rawWorktreesDir, homeDir));

  const rawReposCacheDir =
    overrides.reposCacheDir ?? fileConfig.reposCacheDir ?? path.join(farcastHome, "repos");
  const reposCacheDir = path.resolve(expandHomeDir(rawReposCacheDir, homeDir));

  const cloudflareAccountId =
    overrides.cloudflareAccountId ??
    readOptionalString(env.CLOUDFLARE_ACCOUNT_ID) ??
    fileConfig.cloudflareAccountId;

  const cloudflareNamespace =
    overrides.cloudflareNamespace ??
    readOptionalString(env.CLOUDFLARE_ARTIFACTS_NAMESPACE) ??
    fileConfig.cloudflareNamespace ??
    DEFAULT_CONFIG_VALUES.cloudflareNamespace;

  const cloudflareApiBaseUrl = (
    overrides.cloudflareApiBaseUrl ??
    readOptionalString(env.CLOUDFLARE_API_BASE_URL) ??
    fileConfig.cloudflareApiBaseUrl ??
    DEFAULT_CONFIG_VALUES.cloudflareApiBaseUrl
  ).replace(/\/+$/, "");

  const defaultCodexEnv =
    overrides.defaultCodexEnv ??
    readOptionalString(env.FARCAST_CODEX_ENV) ??
    fileConfig.defaultCodexEnv;

  const defaultAgyProject =
    overrides.defaultAgyProject ??
    readOptionalString(env.FARCAST_AGY_PROJECT) ??
    fileConfig.defaultAgyProject;

  const defaultAgyModel =
    overrides.defaultAgyModel ??
    readOptionalString(env.FARCAST_AGY_MODEL) ??
    fileConfig.defaultAgyModel;

  const claudeRoutineId =
    overrides.claudeRoutineId ??
    readOptionalString(env.FARCAST_CLAUDE_ROUTINE) ??
    fileConfig.claudeRoutineId;

  const compute = overrides.compute ?? fileConfig.compute;
  const automation = overrides.automation ?? fileConfig.automation;
  const verification = overrides.verification ?? fileConfig.verification;
  const gateway = overrides.gateway ?? fileConfig.gateway;

  return {
    farcastHome,
    dbPath,
    logsDir,
    worktreesDir,
    reposCacheDir,
    ...(cloudflareAccountId ? { cloudflareAccountId } : {}),
    cloudflareNamespace,
    cloudflareApiBaseUrl,
    defaultStaleTimeoutSeconds: readPositiveNumber(
      overrides.defaultStaleTimeoutSeconds ?? fileConfig.defaultStaleTimeoutSeconds,
      DEFAULT_CONFIG_VALUES.defaultStaleTimeoutSeconds
    ),
    defaultWriteTokenTtlSeconds: readPositiveNumber(
      overrides.defaultWriteTokenTtlSeconds ?? fileConfig.defaultWriteTokenTtlSeconds,
      DEFAULT_CONFIG_VALUES.defaultWriteTokenTtlSeconds
    ),
    defaultReadTokenTtlSeconds: readPositiveNumber(
      overrides.defaultReadTokenTtlSeconds ?? fileConfig.defaultReadTokenTtlSeconds,
      DEFAULT_CONFIG_VALUES.defaultReadTokenTtlSeconds
    ),
    agyTokenTtlSeconds: readPositiveNumber(
      overrides.agyTokenTtlSeconds ?? fileConfig.agyTokenTtlSeconds,
      DEFAULT_CONFIG_VALUES.agyTokenTtlSeconds
    ),
    gcMaxAgeDays: readPositiveNumber(
      overrides.gcMaxAgeDays ?? fileConfig.gcMaxAgeDays,
      DEFAULT_CONFIG_VALUES.gcMaxAgeDays
    ),
    ...(defaultCodexEnv ? { defaultCodexEnv } : {}),
    ...(defaultAgyProject ? { defaultAgyProject } : {}),
    ...(defaultAgyModel ? { defaultAgyModel } : {}),
    ...(compute ? { compute } : {}),
    ...(automation ? {automation}:{}),
    ...(verification ? { verification } : {}),
    ...(claudeRoutineId ? { claudeRoutineId } : {}),
    ...(gateway ? { gateway } : {}),
  };
}

export function ensureFarcastDirs(config: FarcastConfig): void {
  fs.mkdirSync(config.farcastHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.logsDir, { recursive: true });
  fs.mkdirSync(config.worktreesDir, { recursive: true });
  fs.mkdirSync(config.reposCacheDir, { recursive: true });
  if (config.dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  }
}

export function saveConfig(config: FarcastConfig): void {
  if (config.compute?.invalidReason) {
    throw new FarcastError("USAGE_ERROR", config.compute.invalidReason);
  }
  if (config.gateway?.invalidReason) {
    throw new FarcastError("USAGE_ERROR", config.gateway.invalidReason);
  }
  fs.mkdirSync(config.farcastHome, { recursive: true, mode: 0o700 });
  const persisted: StoredConfigFile = {
    worktreesDir: config.worktreesDir,
    reposCacheDir: config.reposCacheDir,
    logsDir: config.logsDir,
    dbPath: config.dbPath,
    ...(config.cloudflareAccountId ? { cloudflareAccountId: config.cloudflareAccountId } : {}),
    cloudflareNamespace: config.cloudflareNamespace,
    cloudflareApiBaseUrl: config.cloudflareApiBaseUrl,
    defaultStaleTimeoutSeconds: config.defaultStaleTimeoutSeconds,
    defaultWriteTokenTtlSeconds: config.defaultWriteTokenTtlSeconds,
    defaultReadTokenTtlSeconds: config.defaultReadTokenTtlSeconds,
    agyTokenTtlSeconds: config.agyTokenTtlSeconds,
    gcMaxAgeDays: config.gcMaxAgeDays,
    ...(config.defaultCodexEnv ? { defaultCodexEnv: config.defaultCodexEnv } : {}),
    ...(config.defaultAgyProject ? { defaultAgyProject: config.defaultAgyProject } : {}),
    ...(config.defaultAgyModel ? { defaultAgyModel: config.defaultAgyModel } : {}),
    compute: config.compute,
    automation: config.automation,
    verification: config.verification,
    ...(config.claudeRoutineId ? { claudeRoutineId: config.claudeRoutineId } : {}),
    ...(config.gateway ? { gateway: config.gateway } : {}),
  };

  const configPath = getConfigFilePath(config.farcastHome);
  fs.writeFileSync(configPath, `${JSON.stringify(persisted, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

/** Changes only the `gateway` entry, so values that came from the environment are not written to the file. */
export function saveGatewayDeployment(farcastHome: string, gateway: GatewayDeployment | undefined): void {
  const configPath = getConfigFilePath(farcastHome);
  let stored: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch {
      parsed = undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new FarcastError("USAGE_ERROR", `Cannot update ${configPath}: it is not valid JSON. Fix it, then try again.`);
    }
    stored = parsed as Record<string, unknown>;
  }
  if (gateway) stored.gateway = gateway;
  else delete stored.gateway;
  fs.mkdirSync(farcastHome, { recursive: true, mode: 0o700 });
  const target = fs.existsSync(configPath) ? fs.realpathSync(configPath) : configPath;
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(stored, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, target);
}
