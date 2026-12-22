import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "./exec.ts";
import { redactSecrets } from "./redact.ts";
import { FarcastError, type AgentName, type ExecVerdict } from "./types.ts";

export type ComputeProviderName = "modal" | "sail";

export interface ComputeConfig {
  provider?: ComputeProviderName;
  cpu?: { min: number; max: number };
  memoryGiB?: { min: number; max: number };
  timeoutSeconds?: number;
  keepGoing?: boolean;
  network?: "registry-only";
  invalidReason?: string;
}

export interface ExecOptions {
  provider?: ComputeProviderName;
  fetch?: string[];
  repo?: string;
  /** Run the commands on each pulled worktree of this run (unique prefix allowed); excludes repo. */
  runId?: string;
  /** With runId: only this agent's attempt. */
  agent?: AgentName;
  workdir?: string;
  image?: string;
  cpu?: number;
  memoryGiB?: number;
  timeoutSeconds?: number;
  keepGoing?: boolean;
  allow?: string[];
  includeSource?: string[];
  env?: Record<string, string>;
  dryRun?: boolean;
  commands: string[];
}

export interface StepResult {
  exitCode: number;
  durationMs: number;
}

export const MAX_FETCH_BYTES = 256 * 1024 * 1024;
export const CHECK_OUTPUT = 'test -f "$1" && test "$(realpath -e -- "$1")" = "$1"';
export class OutputReadError extends Error {}
export type SaveOutput = (file: string, stream: AsyncIterable<Uint8Array> | null) => Promise<boolean>;

export interface ComputeProvider {
  configured(): boolean;
  run(
    plan: ComputePlan,
    archive: string,
    commands: string[],
    log: (line: string) => void,
    env?: Record<string, string>,
    onFile?: SaveOutput,
  ): Promise<StepResult[]>;
}

function invalid(message: string): never {
  throw new FarcastError("USAGE_ERROR", message);
}

const sensitive =
  /^(?:\.env.*|.*\.env|\.dev\.vars.*|.*\.(?:pem|key|p12|pfx|jks|keystore|crt|secret|secrets|tfvars|tfstate.*|sqlite3?|db)|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.yarnrc.*|\.pypirc|\.netrc|\.pgpass|\.?credentials.*|.*service[-_]?account.*\.json|\.?secrets?\..*|auth\.json|\.git-credentials|settings\.local\.json|oauth.*\.json|tokens?\.json|hosts\.yml|\.modal\.toml|\.sail|\.git|\.ssh|\.aws|\.gnupg|\.config|\.kube|\.docker|\.claude|\.codex|\.farcast|\.gcloud|\.azure)$/i;

const RESERVED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "COREPACK_ENABLE_DOWNLOAD_PROMPT",
  "CI",
  "HUSKY",
  "DO_NOT_TRACK",
  "TURBO_TELEMETRY_DISABLED",
  "NEXT_TELEMETRY_DISABLED",
  "__PROTO__",
  "CONSTRUCTOR",
  "PROTOTYPE",
]);

const SENSITIVE_ENV_PREFIXES = [
  "SAIL_",
  "MODAL_",
  "CLOUDFLARE_",
  "FARCAST_",
  "GITHUB_",
  "GH_",
  "CLAUDE_",
  "ANTHROPIC_",
  "OPENAI_",
  "AWS_",
  "GOOGLE_",
];

function parseEnv(raw: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  if (!raw) return env;
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      invalid("Invalid environment variable name");
    }
    const upper = key.toUpperCase();
    if (RESERVED_ENV_KEYS.has(upper) || SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      invalid(`Reserved or sensitive environment variable is not allowed: ${key}`);
    }
    if (value.includes("\0")) {
      invalid(`Environment variable value contains NUL byte: ${key}`);
    }
    if (redactSecrets(value) !== value || redactSecrets(`${key}=${value}`) !== `${key}=${value}`) {
      invalid(`Suspected credential in environment variable: ${key}`);
    }
    env[key] = value;
  }
  return env;
}

function range(value: ComputeConfig["cpu"], fixed: number | undefined, min: number, max: number) {
  const limits = fixed !== undefined ? { min: fixed, max: fixed } : (value ?? { min, max });
  if (![limits.min, limits.max].every((n) => Number.isSafeInteger(n) && n > 0) || limits.min > limits.max)
    invalid("Compute limits must be positive integers with min <= max");
  return { min: limits.min, max: limits.max };
}

function stack(root: string, files: string[]) {
  const read = (name: string) =>
    files.includes(name) ? fs.readFileSync(path.join(root, name), "utf8").trim() : "";
  const npm = ["registry.npmjs.org"];
  // The oven/bun entrypoint can exit before Modal accepts the source upload.
  if (files.includes("bun.lock") || files.includes("bun.lockb"))
    return { image: "node:22-slim", domains: npm, setup: "npm install -g bun@1" };
  if (files.includes("package.json")) {
    let pkg: { packageManager?: string; engines?: { node?: string } };
    try {
      pkg = JSON.parse(read("package.json"));
    } catch {
      invalid("Cannot detect runtime from malformed package.json");
    }
    const major = (read(".nvmrc") || String(pkg?.engines?.node ?? "")).match(/\d+/)?.[0] ?? "22";
    const manager = String(pkg?.packageManager ?? "").split("@")[0];
    const yarn = manager === "yarn" || files.includes("yarn.lock");
    const pnpm = manager === "pnpm" || files.includes("pnpm-lock.yaml");
    return {
      image: `node:${major}-slim`,
      domains: yarn ? [...npm, "registry.yarnpkg.com", "repo.yarnpkg.com"] : npm,
      setup: yarn || pnpm ? "npm install -g --force corepack && corepack enable" : "",
    };
  }
  if (
    files.includes("pyproject.toml") ||
    files.includes("uv.lock") ||
    files.includes("requirements.txt") ||
    files.includes("setup.py")
  ) {
    const version = read(".python-version").match(/^3\.\d+/)?.[0] ?? "3.12";
    return {
      image: `python:${version}-slim`,
      domains: ["pypi.org", "files.pythonhosted.org"],
      setup: "pip install uv",
    };
  }
  return { image: "debian:bookworm-slim", domains: [] as string[], setup: "" };
}

/**
 * Checks that do not depend on the checkout. `exec --run` runs them once, before any sandbox, so
 * bad options abort instead of being reported once per worktree.
 */
export function validateExecOptions(opts: ExecOptions, config: ComputeConfig) {
  if (!opts.commands.length && !opts.dryRun) invalid("Supply commands after --");
  if (opts.commands.some((c) => !c.trim() || redactSecrets(c) !== c))
    invalid("Empty command or suspected credential in command");
  if (config.invalidReason) invalid(config.invalidReason);
  const provider = opts.provider ?? config.provider ?? "modal";
  if (provider !== "modal" && provider !== "sail") invalid("Use --provider modal or sail");
  if (config.network && config.network !== "registry-only") invalid("Only registry-only networking is supported");
  const fetch = [...new Set(opts.fetch)];
  for (const file of fetch) {
    if (/[\\\x00-\x1f\x7f]/.test(file) || redactSecrets(file) !== file ||
      file.split("/").some(part => !part || part === "." || part === ".." || sensitive.test(part)))
      invalid("Use a non-sensitive file path relative to --workdir with --fetch");
  }
  const workdir = opts.workdir ?? ".";
  const normalizedWorkdir = path.posix.normalize(workdir).replace(/\/+$/, "") || ".";
  if (
    !workdir ||
    workdir.includes("\0") ||
    workdir.includes("\\") ||
    path.isAbsolute(workdir) ||
    workdir.split("/").includes("..") ||
    normalizedWorkdir === ".." ||
    normalizedWorkdir.startsWith("../")
  )
    invalid("Use a repo-relative workdir");
  const timeoutSeconds = opts.timeoutSeconds ?? config.timeoutSeconds ?? 900;
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400)
    invalid("Timeout must be 1–86400 seconds");
  if ((opts.allow ?? []).some((d) => !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/i.test(d)))
    invalid("Use exact hostnames with --allow");
  if (opts.image !== undefined && !/^[a-z0-9][a-z0-9./_:@-]*$/i.test(opts.image))
    invalid("Invalid image reference");
  const cpu = range(config.cpu, opts.cpu, 4, 16);
  const memoryGiB = range(config.memoryGiB, opts.memoryGiB, 16, 32);
  if (provider === "sail") {
    // Sail rounds up to powers of two. Never silently exceed the operator's cap.
    if (cpu.max > 64 || !Number.isInteger(Math.log2(cpu.max)))
      invalid("Sail requires a power-of-two CPU limit from 1 to 64");
    if (memoryGiB.max < 16 || memoryGiB.max > 256 || !Number.isInteger(Math.log2(memoryGiB.max)))
      invalid("Sail requires a power-of-two memory limit from 16 to 256 GiB");
    cpu.min = cpu.max;
    memoryGiB.min = memoryGiB.max;
  }
  return {
    provider,
    fetch,
    workdir: normalizedWorkdir,
    timeoutSeconds,
    cpu,
    memoryGiB,
    env: parseEnv(opts.env),
  };
}

function makePlan(
  opts: ExecOptions,
  config: ComputeConfig,
  checked: ReturnType<typeof validateExecOptions>,
  root: string,
  files: string[],
  excluded: string[],
  pinned: boolean,
) {
  const { workdir, timeoutSeconds, cpu, memoryGiB } = checked;
  const resolvedWorkdir = path.join(root, workdir);
  if (!fs.statSync(resolvedWorkdir, { throwIfNoEntry: false })?.isDirectory())
    invalid("Workdir does not exist or is not a directory");
  const realWorkdir = fs.realpathSync(resolvedWorkdir);
  if (realWorkdir !== root && !realWorkdir.startsWith(root + path.sep))
    invalid("Use a repo-relative workdir");
  if (workdir !== ".") {
    const prefix = workdir + "/";
    if (!files.some((f) => f.startsWith(prefix)))
      invalid(`Workdir "${workdir}" has no eligible files to upload`);
  }
  const detected = pinned ? { image: opts.image!, domains: [], setup: "" } : stack(root, files);
  const domains = [...new Set([...detected.domains, ...(opts.allow ?? [])])];
  return {
    provider: checked.provider,
    ...(checked.fetch.length ? { fetch: checked.fetch } : {}),
    files,
    excluded,
    domains,
    ...(checked.provider === "sail" ? { sailApiReachable: domains.length > 0 } : {}),
    envKeys: Object.keys(checked.env),
    workdir,
    timeoutSeconds,
    image: opts.image ?? detected.image,
    setup: opts.image ? "" : detected.setup,
    cpu,
    memoryGiB,
    keepGoing: opts.keepGoing ?? config.keepGoing === true,
  };
}

export type ComputePlan = ReturnType<typeof makePlan>;
export type ExecResult = {
  plan: ComputePlan;
  dryRun: boolean;
  steps: StepResult[];
  fetched?: string[];
  fetchError?: string;
};

export interface ExecAttemptResult {
  attemptId: string;
  agent: AgentName;
  worktreePath: string | null;
  outcome: "passed" | "failed" | "skipped" | "error" | "preview";
  reason?: string;
  verdict?: ExecVerdict;
  result?: ExecResult;
}

export interface ExecRunResult {
  runId: string;
  attempts: ExecAttemptResult[];
}

export async function executeCompute(
  opts: ExecOptions,
  config: ComputeConfig,
  runner: CommandRunner,
  provider?: ComputeProvider,
  log: (line: string) => void = () => {},
  pinned = false,
): Promise<ExecResult> {
  const checked = validateExecOptions(opts, config);
  const repo = opts.repo ?? ".";
  if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory())
    invalid("Repository directory does not exist");
  const root = fs.realpathSync(repo);
  // The checkout may be an agent's untrusted worktree: never run its hooks or fsmonitor.
  const git = await runner.run(
    ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "ls-files", "-t", "-co", "--exclude-standard", "-z"],
    { cwd: root },
  );
  if (git.exitCode) invalid("Run inside a Git repository or use --repo");
  const files: string[] = [],
    excluded: string[] = [];
  const reviewed = new Set(opts.includeSource);
  const entries = new Set(git.stdout.split("\0").filter(Boolean));
  for (const entry of entries) {
    const name = entry.slice(2);
    const include = entry.startsWith("H ") && reviewed.has(name) &&
      /^secrets?\.[cm]?[jt]sx?$/i.test(path.basename(name));
    const file = path.resolve(root, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (
      name.split("/").some((p, i, parts) => p === ".." || (sensitive.test(p) && !(include && i === parts.length - 1))) ||
      !stat?.isFile() ||
      stat.nlink > 1 ||
      fs.realpathSync(file) !== file ||
      !file.startsWith(root + path.sep)
    ) {
      excluded.push(name);
    } else {
      files.push(name);
      if (include) reviewed.delete(name);
    }
  }
  if (reviewed.size) invalid("--include-source requires an exact tracked secret(s).js or .ts source path outside sensitive directories");
  const env = checked.env;
  const envValues = Object.values(env);
  const plan = makePlan(opts, config, checked, root, files, excluded, pinned);
  if (opts.dryRun) return { plan, dryRun: true, steps: [] };
  if (!provider?.configured())
    throw new FarcastError("UNAVAILABLE", plan.provider === "sail"
      ? "Configure Sail first with sail auth login or SAIL_API_KEY"
      : "Configure Modal first with modal setup");
  if (!files.length) invalid("No eligible files to upload");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-exec-"));
  let output: string | undefined;
  const fetched: string[] = [];
  const pending = new Set(plan.fetch);
  let fetchError: string | undefined;
  const save: SaveOutput = async (file, stream) => {
    if (!pending.delete(file)) throw new FarcastError("UNAVAILABLE", "Unexpected download from sandbox");
    if (!stream) {
      fetchError = `Expected a regular file without symlinks: ${file}`;
      return false;
    }
    try {
      // Never follow a path inside an agent-controlled checkout.
      output ??= fs.mkdtempSync(path.join(os.tmpdir(), "farcast-output-"));
      const target = path.join(output, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const fd = fs.openSync(target, "wx", 0o600);
      try {
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.byteLength;
          if (size > MAX_FETCH_BYTES) {
            fetchError = `Output exceeds 256 MiB: ${file}`;
            return false;
          }
          fs.writeFileSync(fd, chunk);
        }
      } finally {
        fs.closeSync(fd);
      }
      fetched.push(target);
      return true;
    } catch (error) {
      // Transport failures and local disk errors should stop the batch.
      if (!(error instanceof OutputReadError)) throw error;
      fetchError = `Could not download ${file}`;
      return false;
    }
  };
  try {
    const archive = path.join(dir, "src.tar.gz");
    const tar = await runner.run(["tar", "-czf", archive, "--no-recursion", "--null", "-T", "-"], {
      cwd: root,
      stdin: files.map((name) => "./" + name + "\0").join(""),
      env: { TAR_OPTIONS: undefined },
    });
    if (tar.exitCode) throw new FarcastError("INTERNAL_ERROR", "Source archive creation failed");
    let steps: StepResult[];
    try {
      steps = await provider.run(
        plan,
        archive,
        opts.commands,
        (line) => log(redactSecrets(line, envValues)),
        env,
        plan.fetch ? save : undefined,
      );
    } catch (error) {
      if (error instanceof FarcastError) {
        const safeMessage = redactSecrets(error.message, envValues);
        throw safeMessage === error.message ? error : new FarcastError(error.code, safeMessage);
      }
      throw new FarcastError(
        "UNAVAILABLE",
        redactSecrets(error instanceof Error ? error.message : String(error), envValues),
      );
    }
    if (plan.fetch && steps.length === opts.commands.length && steps.every(step => step.exitCode === 0)) {
      if (fetchError || pending.size)
        return { plan, dryRun: false, steps, fetchError: fetchError ?? "Sandbox did not return all requested files" };
      output = undefined;
      return { plan, dryRun: false, steps, fetched };
    }
    return { plan, dryRun: false, steps };
  } finally {
    if (output) fs.rmSync(output, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
