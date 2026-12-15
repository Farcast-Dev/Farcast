import type { ComputeConfig } from "./compute.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
      compute: obj.compute as ComputeConfig | undefined,
      claudeRoutineId: readOptionalString(obj.claudeRoutineId),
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
    path.join(homeDir, "Hircentive", ".farcast", "worktrees");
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
    compute: overrides.compute ?? fileConfig.compute,
    ...(claudeRoutineId ? { claudeRoutineId } : {}),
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
    ...(config.claudeRoutineId ? { claudeRoutineId: config.claudeRoutineId } : {}),
  };

  const configPath = getConfigFilePath(config.farcastHome);
  fs.writeFileSync(configPath, `${JSON.stringify(persisted, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}
