import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "./exec.ts";
import { redactSecrets } from "./redact.ts";
import { FarcastError } from "./types.ts";

export interface ComputeConfig {
  provider?: "modal";
  cpu?: { min: number; max: number };
  memoryGiB?: { min: number; max: number };
  timeoutSeconds?: number;
  keepGoing?: boolean;
  network?: "registry-only";
}

export interface ExecOptions {
  repo?: string;
  workdir?: string;
  image?: string;
  cpu?: number;
  memoryGiB?: number;
  timeoutSeconds?: number;
  keepGoing?: boolean;
  allow?: string[];
  dryRun?: boolean;
  commands: string[];
}

export interface StepResult {
  exitCode: number;
  durationMs: number;
}

export interface ComputeProvider {
  configured(): boolean;
  run(
    plan: ComputePlan,
    archive: string,
    commands: string[],
    log: (line: string) => void,
  ): Promise<StepResult[]>;
}

function invalid(message: string): never {
  throw new FarcastError("USAGE_ERROR", message);
}

const sensitive =
  /^(?:\.env.*|.*\.env|\.dev\.vars.*|.*\.(?:pem|key|p12|pfx|jks|keystore|crt|secret|secrets|tfvars|tfstate.*|sqlite3?|db)|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.yarnrc.*|\.pypirc|\.netrc|\.pgpass|\.?credentials.*|.*service[-_]?account.*\.json|\.?secrets?\..*|auth\.json|\.git-credentials|settings\.local\.json|oauth.*\.json|tokens?\.json|hosts\.yml|\.modal\.toml|\.git|\.ssh|\.aws|\.gnupg|\.config|\.kube|\.docker|\.claude|\.codex|\.farcast|\.gcloud|\.azure)$/i;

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

function makePlan(
  opts: ExecOptions,
  config: ComputeConfig,
  root: string,
  files: string[],
  excluded: string[],
) {
  if (
    (config.provider && config.provider !== "modal") ||
    (config.network && config.network !== "registry-only")
  )
    invalid("Only Modal with registry-only networking is supported");
  const workdir = opts.workdir ?? ".";
  if (path.isAbsolute(workdir) || workdir.split("/").includes("..")) invalid("Use a repo-relative workdir");
  const timeoutSeconds = opts.timeoutSeconds ?? config.timeoutSeconds ?? 900;
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400)
    invalid("Timeout must be 1–86400 seconds");
  const detected = stack(root, files);
  const domains = [...new Set([...detected.domains, ...(opts.allow ?? [])])];
  if (domains.some((d) => !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/i.test(d)))
    invalid("Use exact hostnames with --allow");
  if (opts.image !== undefined && !/^[a-z0-9][a-z0-9./_:@-]*$/i.test(opts.image))
    invalid("Invalid image reference");
  return {
    provider: "modal",
    files,
    excluded,
    domains,
    workdir,
    timeoutSeconds,
    image: opts.image ?? detected.image,
    setup: opts.image ? "" : detected.setup,
    cpu: range(config.cpu, opts.cpu, 4, 16),
    memoryGiB: range(config.memoryGiB, opts.memoryGiB, 16, 32),
    keepGoing: opts.keepGoing ?? config.keepGoing === true,
  };
}

export type ComputePlan = ReturnType<typeof makePlan>;
export type ExecResult = { plan: ComputePlan; dryRun: boolean; steps: StepResult[] };

export async function executeCompute(
  opts: ExecOptions,
  config: ComputeConfig,
  runner: CommandRunner,
  provider?: ComputeProvider,
  log: (line: string) => void = () => {},
): Promise<ExecResult> {
  if (!opts.commands.length && !opts.dryRun) invalid("Supply commands after --");
  if (opts.commands.some((c) => !c.trim() || redactSecrets(c) !== c))
    invalid("Empty command or suspected credential in command");
  const repo = opts.repo ?? ".";
  if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory())
    invalid("Repository directory does not exist");
  const root = fs.realpathSync(repo);
  const git = await runner.run(["git", "ls-files", "-co", "--exclude-standard", "-z"], { cwd: root });
  if (git.exitCode) invalid("Run inside a Git repository or use --repo");
  const files: string[] = [],
    excluded: string[] = [];
  for (const name of new Set(git.stdout.split("\0").filter(Boolean))) {
    const file = path.resolve(root, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (
      name.split("/").some((p) => sensitive.test(p) || p === "..") ||
      !stat?.isFile() ||
      stat.nlink > 1 ||
      fs.realpathSync(file) !== file ||
      !file.startsWith(root + path.sep)
    ) {
      excluded.push(name);
    } else files.push(name);
  }
  const plan = makePlan(opts, config, root, files, excluded);
  if (opts.dryRun) return { plan, dryRun: true, steps: [] };
  if (!provider?.configured())
    throw new FarcastError("UNAVAILABLE", "Configure Modal first with modal setup");
  if (!files.length) invalid("No eligible files to upload");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-exec-"));
  try {
    const archive = path.join(dir, "src.tar.gz");
    const tar = await runner.run(["tar", "-czf", archive, "--no-recursion", "--null", "-T", "-"], {
      cwd: root,
      stdin: files.map((name) => "./" + name + "\0").join(""),
      env: { TAR_OPTIONS: undefined },
    });
    if (tar.exitCode) throw new FarcastError("INTERNAL_ERROR", "Source archive creation failed");
    const steps = await provider.run(plan, archive, opts.commands, (line) => log(redactSecrets(line)));
    return { plan, dryRun: false, steps };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
