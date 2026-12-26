import { buildEnv, parseEnv } from "./compute-policy.ts";
import {
  GATEWAY_PROVIDER_NAMES,
  GATEWAY_SETUP_MINUTES,
  gatewayProvider,
  isGatewayProvider,
  type GatewayConfig,
  type GatewayJobDefinition,
  type GatewayProviderName,
  type GatewayTokenPolicy,
} from "./gateway-protocol.ts";
import { redactSecrets } from "./redact.ts";
import { FarcastError } from "./types.ts";

// Shared by the CLI and the Worker: keep this file free of Node and Bun imports.

export const GATEWAY_LIMITS = {
  cpu: { min: 1, max: 64 },
  memoryGiB: { min: 1, max: 128 },
  timeoutMinutes: { min: 1, max: 60 },
  commands: 50,
  commandLength: 8192,
  hosts: 100,
  entries: 100,
} as const;

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
// `@` may only introduce a digest, so `user:password@registry` cannot pass as an image.
const IMAGE = /^[a-z0-9][a-z0-9./_:-]{0,254}(?:@sha256:[a-f0-9]{64})?$/i;

// Wider than redactSecrets: rejecting a config by mistake is cheap, storing a key in it is not.
const CREDENTIAL =
  /-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:sk|rk)[-_][A-Za-z0-9_-]{16,}|\bxox[a-z]-[A-Za-z0-9-]{10,}|\bnpm_[A-Za-z0-9]{30,}|\bglpat-[A-Za-z0-9_-]{16,}|\bAIza[A-Za-z0-9_-]{30,}|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/;

function fail(path: string, message: string): never {
  throw new FarcastError("USAGE_ERROR", `Gateway config: ${path}: ${message}`);
}

function suspicious(value: string): boolean {
  return redactSecrets(value) !== value || CREDENTIAL.test(value);
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "expected an object");
  return value as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, path: string, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = [...required, ...optional];
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    // Only a short plain word is safe to repeat; anything else may be a pasted secret.
    const shown = /^[A-Za-z]{1,24}$/.test(key) ? ` "${key}"` : "";
    fail(path, `unknown key${shown}. Allowed: ${allowed.join(", ")}`);
  }
  for (const key of required) if (!Object.hasOwn(value, key)) fail(path, `missing "${key}"`);
}

/** Entries of a user-named map. An unsafe name is reported by position, never repeated. */
function named(value: unknown, path: string): [string, unknown][] {
  const entries = Object.entries(object(value, path));
  if (entries.length > GATEWAY_LIMITS.entries) fail(path, `at most ${GATEWAY_LIMITS.entries} entries`);
  entries.forEach(([name], index) => {
    if (!NAME.test(name) || /^(?:constructor|prototype)$/i.test(name) || suspicious(name))
      fail(path, `entry ${index + 1} has an unsafe name. Use 1-63 letters, digits, "-" or "_"`);
  });
  return entries;
}

function integer(value: unknown, path: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    fail(path, max === Number.MAX_SAFE_INTEGER ? "expected a positive integer" : `expected an integer from ${min} to ${max}`);
  return value;
}

function strings(value: unknown, path: string, max: number): string[] {
  if (!Array.isArray(value)) fail(path, "expected an array of strings");
  if (value.length > max) fail(path, `at most ${max} entries`);
  return value.map((item: unknown, index) =>
    typeof item === "string" ? item : fail(`${path}[${index}]`, "expected a string"));
}

/** Checks commands from the config or from an agent. Never repeats a command in the error. */
export function validateGatewayCommands(value: unknown, path = "commands"): string[] {
  const commands = strings(value, path, GATEWAY_LIMITS.commands);
  if (!commands.length) fail(path, "expected at least one command");
  commands.forEach((command, index) => {
    const at = `${path}[${index}]`;
    if (!command.trim()) fail(at, "empty command");
    if (command.includes("\0")) fail(at, "command contains a NUL byte");
    if (command.length > GATEWAY_LIMITS.commandLength) fail(at, `longer than ${GATEWAY_LIMITS.commandLength} characters`);
    if (suspicious(command)) fail(at, "suspected credential in command");
  });
  return commands;
}

function env(value: unknown, path: string, provider: GatewayProviderName): Record<string, string> {
  const raw: Record<string, string> = Object.create(null);
  Object.entries(object(value, path)).forEach(([key, item], index) => {
    if (suspicious(key)) fail(path, `entry ${index + 1}: suspected credential in a variable name`);
    if (typeof item !== "string") fail(path, `entry ${index + 1}: expected a string value`);
    if (/^DAYTONA_/i.test(key) || (provider === "sail" && /^SAILBOX_/i.test(key))) fail(path, `reserved or sensitive environment variable is not allowed: ${key}`);
    if (suspicious(item)) fail(path, `entry ${index + 1}: suspected credential in the value`);
    if (provider === "sail" && (item.length > 4096 || /[\x00-\x1f\x7f]/.test(item)))
      fail(path, `entry ${index + 1}: Sail accepts values of at most 4096 characters without line breaks or other control characters`);
    raw[key] = item;
  });
  const room = 100 - Object.keys(buildEnv(1)).length;
  if (provider === "sail" && Object.keys(raw).length > room) fail(path, `Sail accepts at most ${room} variables next to the ones that Farcast sets`);
  try {
    return { ...parseEnv(raw) };
  } catch (error) {
    fail(path, redactSecrets(error instanceof Error ? error.message : "invalid environment"));
  }
}

function job(value: unknown, path: string, images: Record<string, string>): GatewayJobDefinition {
  const raw = object(value, path);
  keys(raw, path, ["provider", "image", "cpu", "memoryGiB", "timeoutMinutes", "network", "commands"], ["env"]);
  if (!isGatewayProvider(raw.provider))
    fail(`${path}.provider`, `expected one of ${GATEWAY_PROVIDER_NAMES.map((name) => `"${name}"`).join(", ")}`);
  if (typeof raw.image !== "string" || !Object.hasOwn(images, raw.image))
    fail(`${path}.image`, "unknown image. Use a name from \"images\"");
  const range = (key: "cpu" | "memoryGiB" | "timeoutMinutes") =>
    integer(raw[key], `${path}.${key}`, GATEWAY_LIMITS[key].min, GATEWAY_LIMITS[key].max);
  const memoryGiB = range("memoryGiB");
  const { title, minMemoryGiB = 0 } = gatewayProvider(raw.provider);
  if (memoryGiB < minMemoryGiB) fail(`${path}.memoryGiB`, `${title} needs at least ${minMemoryGiB}`);
  const network = strings(raw.network, `${path}.network`, GATEWAY_LIMITS.hosts).map((host, index) =>
    HOST.test(host) && !suspicious(host)
      ? host.toLowerCase()
      : fail(`${path}.network[${index}]`, "use an exact hostname, without a scheme, port, path, wildcard or IP address"));
  return {
    provider: raw.provider,
    image: raw.image,
    cpu: range("cpu"),
    memoryGiB,
    timeoutMinutes: range("timeoutMinutes"),
    network: [...new Set(network)],
    ...(raw.env !== undefined ? { env: env(raw.env, `${path}.env`, raw.provider) } : {}),
    commands: raw.commands === "any" ? "any" : validateGatewayCommands(raw.commands, `${path}.commands`),
  };
}

function token(value: unknown, path: string, jobs: Record<string, GatewayJobDefinition>): GatewayTokenPolicy {
  const raw = object(value, path);
  keys(raw, path, ["jobs", "maxConcurrent", "minutesPerDay", "uploadMBPerDay"]);
  const names = strings(raw.jobs, `${path}.jobs`, GATEWAY_LIMITS.entries);
  if (!names.length) fail(`${path}.jobs`, "expected at least one job");
  names.forEach((name, index) => {
    if (!Object.hasOwn(jobs, name)) fail(`${path}.jobs[${index}]`, "unknown job. Use a name from \"jobs\"");
  });
  const minutesPerDay = integer(raw.minutesPerDay, `${path}.minutesPerDay`);
  const needed = Math.max(...names.map((name) => jobs[name]?.timeoutMinutes ?? 0)) + GATEWAY_SETUP_MINUTES;
  if (minutesPerDay < needed)
    fail(`${path}.minutesPerDay`, `expected at least ${needed}: the longest job's limit plus ${GATEWAY_SETUP_MINUTES} minutes for setup`);
  return {
    jobs: [...new Set(names)],
    maxConcurrent: integer(raw.maxConcurrent, `${path}.maxConcurrent`),
    minutesPerDay,
    uploadMBPerDay: integer(raw.uploadMBPerDay, `${path}.uploadMBPerDay`),
  };
}

/** The images each provider has to prepare: only those that one of its jobs uses. */
export function gatewayImageUses(config: GatewayConfig): { provider: GatewayProviderName; alias: string }[] {
  const jobs = Object.values(config.jobs);
  return GATEWAY_PROVIDER_NAMES.flatMap((provider) =>
    [...new Set(jobs.filter((job) => job.provider === provider).map((job) => job.image))].map((alias) => ({ provider, alias })));
}

/** Throws a `USAGE_ERROR` that names the path of the problem and never repeats a suspected secret. */
export function validateGatewayConfig(input: unknown): GatewayConfig {
  const raw = object(input, "root");
  keys(raw, "root", ["images", "jobs", "tokens"]);
  const images = Object.fromEntries(named(raw.images, "images").map(([name, value]) => [
    name,
    typeof value === "string" && IMAGE.test(value) && !suspicious(value)
      ? value
      : fail(`images.${name}`, "invalid image reference"),
  ]));
  const jobs = Object.fromEntries(named(raw.jobs, "jobs").map(([name, value]) => [name, job(value, `jobs.${name}`, images)]));
  const tokens = Object.fromEntries(named(raw.tokens, "tokens").map(([name, value]) => [name, token(value, `tokens.${name}`, jobs)]));
  return { images, jobs, tokens };
}
