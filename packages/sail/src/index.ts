import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import type { CreateSailboxOptions, ExecResult, RunOptions, SailboxFs } from "@sailresearch/sdk";
import { CHECK_OUTPUT, OutputReadError, type ComputePlan as Plan, type ComputeProvider, type SaveOutput, type StepResult } from "../../core/src/compute.ts";
import { redactSecrets } from "../../core/src/redact.ts";
import { FarcastError } from "../../core/src/types.ts";

export { buildGatewayImage } from "./gateway-image.ts";

const CLEANUP_SECONDS = 30;
type Box = {
  readonly expiresAt?: Date;
  fs: Pick<SailboxFs, "write"> & {
    readStream(path: string): Promise<AsyncIterable<Uint8Array> & { close(): Promise<void> }>;
  };
  run(
    command: string[],
    options: RunOptions,
  ): Promise<Pick<ExecResult, "stdout" | "stderr" | "exitCode" | "stdoutTruncated" | "stderrTruncated">>;
  terminate(): Promise<void>;
};
type Options = Pick<
  CreateSailboxOptions,
  "egressPolicy" | "maxLifetimeSeconds" | "vcpuCount" | "memoryLimitGib" | "visibility"
>;
type Backend = {
  apiKey?: string;
  create(plan: Plan, options: Options, check: () => void): Promise<Box>;
};

function loadBackend(): Backend {
  // Load the native binding only when Sail is selected.
  const sdk: typeof import("@sailresearch/sdk") = require("@sailresearch/sdk");
  return {
    apiKey: sdk.resolveConfig().apiKey,
    async create(plan, options, check) {
      const app = await sdk.App.find("farcast-checks", { mintIfMissing: true });
      check();
      let image = sdk.Image.fromRegistry(plan.image).aptInstall(
        "git",
        "ca-certificates",
        "procps",
        "tar",
        "gzip",
      );
      if (plan.setup) image = image.runCommand(plan.setup);
      const spec = await image.build({ timeoutSeconds: plan.timeoutSeconds });
      check();
      return sdk.Sailbox.create({
        app,
        image: spec,
        name: `farcast-${crypto.randomUUID()}`,
        imageBuildTimeoutSeconds: plan.timeoutSeconds,
        ...options,
      });
    },
  };
}

async function* readOutput(fs: Box["fs"], remote: string) {
  try {
    const stream = await fs.readStream(remote);
    try {
      yield* stream;
    } finally {
      await stream.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "FileNotFound")
      throw new OutputReadError("File disappeared during download");
    throw error;
  }
}

function optionsFor(plan: Plan, onFile?: SaveOutput): Options {
  if (plan.fetch?.length && !onFile)
    throw new FarcastError("USAGE_ERROR", "Sail file retrieval requires a file destination");
  for (const file of plan.fetch ?? []) {
    if (
      !file ||
      file.includes("\0") ||
      file.includes("\\") ||
      posix.isAbsolute(file) ||
      file.split("/").includes("..") ||
      posix.normalize(file) === "."
    )
      throw new FarcastError("USAGE_ERROR", "Use workdir-relative file paths");
  }
  if (plan.domains.some((host) => !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/i.test(host)))
    throw new FarcastError("USAGE_ERROR", "Sail requires exact hostnames");
  return {
    visibility: "private",
    vcpuCount: plan.cpu.max,
    memoryLimitGib: plan.memoryGiB.max,
    maxLifetimeSeconds: plan.timeoutSeconds + CLEANUP_SECONDS,
    // Omitting the policy grants unrestricted egress. Even [] allows Sail's API.
    egressPolicy: plan.domains.length ? { allowlist: [...plan.domains] } : { no_network: true },
  };
}

export class SailComputeProvider implements ComputeProvider {
  constructor(private readonly backend: () => Backend = loadBackend, private readonly now = Date.now) {}

  configured() {
    try {
      return Boolean(this.backend().apiKey?.trim());
    } catch {
      return false;
    }
  }

  async run(
    plan: Plan,
    archive: string,
    commands: string[],
    log: (line: string) => void,
    env: Record<string, string> = {},
    onFile?: SaveOutput,
  ): Promise<StepResult[]> {
    const options = optionsFor(plan, onFile);
    const secrets = Object.values(env);
    let box: Box | undefined;
    let termination: Promise<void> | undefined;
    let interrupted = false;
    const stop = () => {
      if (box) termination ??= box.terminate();
      return termination;
    };
    const interrupt = () => {
      if (interrupted) return;
      interrupted = true;
      if (!box) log("Cancellation pending. Waiting for Sail setup to finish so any new Sailbox can be terminated.");
      stop()?.catch(() => {});
    };
    const check = () => {
      if (interrupted) throw new FarcastError("UNAVAILABLE", "Sail execution interrupted");
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    let failure: FarcastError | undefined;
    try {
      const backend = this.backend();
      if (!backend.apiKey?.trim()) throw new Error("Configure SAIL_API_KEY or ~/.sail");
      secrets.push(backend.apiKey);
      box = await backend.create(plan, options, check);
      check();
      const deadline = Math.min(
        this.now() + plan.timeoutSeconds * 1000,
        (box.expiresAt?.getTime() ?? Infinity) - CLEANUP_SECONDS * 1000,
      );
      const remaining = () => Math.ceil((deadline - this.now()) / 1000);
      const timeout = () => ({ exitCode: 124, durationMs: plan.timeoutSeconds * 1000 });
      if (remaining() <= 0) return [timeout()];
      await box.fs.write("/tmp/src.tar.gz", await readFile(archive), { user: "0:0", mode: 0o600 });
      check();
      const runOptions = { check: false, user: "0:0" };
      const extractSeconds = remaining();
      if (extractSeconds <= 0) return [timeout()];
      const extraction = await box.run(
        ["sh", "-c", "mkdir -p /work && tar xzf /tmp/src.tar.gz -C /work && rm /tmp/src.tar.gz"],
        { ...runOptions, timeoutSeconds: extractSeconds },
      );
      if (extraction.exitCode === 124) return [timeout()];
      if (extraction.exitCode) throw new Error("Could not extract source snapshot");
      const cwd = posix.join("/work", plan.workdir);
      const steps: StepResult[] = [];
      for (const command of commands) {
        check();
        const start = performance.now();
        const timeoutSeconds = remaining();
        if (timeoutSeconds <= 0) {
          steps.push({ exitCode: 124, durationMs: 0 });
          break;
        }
        const result = await box.run(["sh", "-c", command], {
          ...runOptions,
          timeoutSeconds,
          cwd,
          env: {
            ...env,
            CI: "true",
            HUSKY: "0",
            DO_NOT_TRACK: "1",
            TURBO_TELEMETRY_DISABLED: "1",
            NEXT_TELEMETRY_DISABLED: "1",
            COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
            NODE_OPTIONS: "--max-old-space-size=8192",
          },
        });
        steps.push({ exitCode: result.exitCode, durationMs: Math.round(performance.now() - start) });
        for (const output of [result.stdout, result.stderr]) {
          if (!output) continue;
          for (const line of redactSecrets(output, secrets)
            .replace(/\r?\n$/, "")
            .split(/\r\n?|\n/))
            log(line);
        }
        if (result.stdoutTruncated || result.stderrTruncated) log("[Sail truncated command output]");
        if (result.exitCode && (!plan.keepGoing || remaining() <= 0)) break;
      }
      if (steps.length && steps.every((step) => step.exitCode === 0) && onFile) {
        for (const file of plan.fetch ?? []) {
          check();
          const remote = posix.join(cwd, file);
          const status = await box.run(["sh", "-c", CHECK_OUTPUT, "sh", remote], {
            ...runOptions, timeoutSeconds: Math.max(1, remaining()),
          });
          if (status.exitCode) {
            await onFile(file, null);
            break;
          }
          if (!(await onFile(file, readOutput(box.fs, remote)))) break;
        }
      }
      return steps;
    } catch (error) {
      const detail = error instanceof Error ? redactSecrets(error.message, secrets) : "Unknown error";
      failure = new FarcastError(
        "UNAVAILABLE",
        interrupted ? "Sail execution interrupted" : `Sail execution failed: ${detail}`,
      );
      throw failure;
    } finally {
      try {
        await stop();
      } catch {
        throw new FarcastError(
          "UNAVAILABLE",
          `${failure ? failure.message + ". " : ""}Could not confirm Sailbox termination. Check your Sail dashboard.`,
        );
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
      if (!failure) check();
    }
  }
}
