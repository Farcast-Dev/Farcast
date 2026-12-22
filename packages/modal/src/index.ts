import { ModalClient, OutboundPolicy, OutboundRoute, type Sandbox } from "modal";
import { CHECK_OUTPUT, OutputReadError, type ComputeProvider, type StepResult } from "../../core/src/compute.ts";
import { posix } from "node:path";
import { FarcastError } from "../../core/src/types.ts";
import { redactSecrets } from "../../core/src/redact.ts";

const MAX_LINE_CHARS = 1024 * 1024;
const TRUNCATED_LINE_CHARS = 64 * 1024;
const TRUNCATED_LINE_SUFFIX = "... [truncated oversized line]";

export function nodeHeapLimitMiB(memoryGiB: number): number {
  return Math.max(256, Math.min(8192, Math.floor(memoryGiB * 1024 * 0.75)));
}

export async function streamLines(
  stream: ReadableStream<string>,
  log: (line: string) => void,
  redact: (text: string) => string = (text) => text,
) {
  let buffer = "";
  let discarding = false;
  let pendingCR = false;

  const emitTruncated = (text: string) => {
    const safe = redact(text);
    log(safe.slice(0, TRUNCATED_LINE_CHARS) + TRUNCATED_LINE_SUFFIX);
  };

  const emitLine = (line: string) => {
    if (line.length > MAX_LINE_CHARS) {
      emitTruncated(line);
    } else {
      log(redact(line));
    }
  };

  for await (const rawChunk of stream) {
    if (!rawChunk) continue;
    let chunk = rawChunk;
    if (pendingCR) {
      pendingCR = false;
      if (chunk.startsWith("\n")) chunk = chunk.slice(1);
      if (!chunk) continue;
    }
    if (chunk.endsWith("\r")) pendingCR = true;

    const parts = chunk.split(/\r\n|\n|\r/);
    if (parts.length === 1) {
      if (discarding) continue;
      buffer += parts[0]!;
      if (buffer.length > MAX_LINE_CHARS) {
        emitTruncated(buffer);
        buffer = "";
        discarding = true;
      }
      continue;
    }

    const first = parts[0]!;
    if (discarding) {
      discarding = false;
    } else {
      emitLine(buffer + first);
    }
    buffer = "";

    for (let i = 1; i < parts.length - 1; i++) {
      emitLine(parts[i]!);
    }

    const tail = parts[parts.length - 1]!;
    if (tail.length > MAX_LINE_CHARS) {
      emitTruncated(tail);
      discarding = true;
    } else {
      buffer = tail;
    }
  }

  if (buffer) emitLine(buffer);
}

export function createModalProvider(createClient: () => ModalClient = () => new ModalClient()): ComputeProvider {
  return {
    configured() {
      try {
        const client = createClient();
        try {
          return Boolean(client.profile.tokenId && client.profile.tokenSecret);
        } finally {
          client.close();
        }
      } catch {
        return false;
      }
    },

    async run(plan, archive, commands, log, env, onFile) {
      const client = createClient();
      client.profile.imageBuilderVersion ||= "2025.06";
      const secrets = [client.profile.tokenId, client.profile.tokenSecret, ...Object.values(env ?? {})];
      let sandbox: Sandbox | undefined;
      let termination: Promise<void> | undefined;
      let interrupted = false;
      const stop = () => {
        if (sandbox) termination ??= sandbox.terminate();
        return termination;
      };
      const interrupt = () => {
        interrupted = true;
        stop()?.catch(() => {});
      };
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
      let runError: FarcastError | undefined;
      try {
        const app = await client.apps.fromName("farcast-checks", { createIfMissing: true });
        const base = client.images.fromRegistry(plan.image);
        const image = base.dockerfileCommands([
          "RUN apt-get update && apt-get install -y git ca-certificates procps tar gzip && rm -rf /var/lib/apt/lists/*",
          ...(plan.setup ? ["RUN " + plan.setup] : []),
        ]);
        if (interrupted) throw new Error("Interrupted");
        sandbox = await client.sandboxes.create(app, image, {
          runtime: "vm",
          env: {
            ...(env ?? {}),
            CI: "true",
            HUSKY: "0",
            DO_NOT_TRACK: "1",
            TURBO_TELEMETRY_DISABLED: "1",
            NEXT_TELEMETRY_DISABLED: "1",
            COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
            NODE_OPTIONS: `--max-old-space-size=${nodeHeapLimitMiB(plan.memoryGiB.max)}`,
          },
          cpu: plan.cpu.min / 2,
          cpuLimit: plan.cpu.max / 2,
          memoryMiB: plan.memoryGiB.min * 1024,
          memoryLimitMiB: plan.memoryGiB.max * 1024,
          timeoutMs: plan.timeoutSeconds * 1000,
          outboundPolicy: new OutboundPolicy({
            routes: [
              ...(plan.domains.length ? [OutboundRoute.tls({ domains: plan.domains })] : []),
              OutboundRoute.any().block(),
            ],
          }),
        });
        if (interrupted) throw new Error("Interrupted");
        await sandbox.filesystem.copyFromLocal(archive, "/tmp/src.tar.gz");
        const extract = await sandbox.exec([
          "sh",
          "-c",
          "mkdir -p /work && tar xzf /tmp/src.tar.gz -C /work && rm /tmp/src.tar.gz",
        ]);
        if (await extract.wait()) throw new Error("Could not extract source snapshot");
        const steps: StepResult[] = [];
        for (const command of commands) {
          if (interrupted) throw new Error("Interrupted");
          const start = performance.now();
          const proc = await sandbox.exec(["sh", "-c", command], { workdir: "/work/" + plan.workdir });
          const redact = (line: string) => redactSecrets(line, secrets);
          const [exitCode] = await Promise.all([
            proc.wait(),
            streamLines(proc.stdout, log, redact),
            streamLines(proc.stderr, log, redact),
          ]);
          steps.push({ exitCode, durationMs: Math.round(performance.now() - start) });
          if (exitCode && !plan.keepGoing) break;
        }
        // A signal during the last command must stop the caller, not record a failed step.
        if (interrupted) throw new Error("Interrupted");
        if (onFile && steps.every(step => step.exitCode === 0)) {
          for (const file of plan.fetch ?? []) {
            const remote = posix.join("/work", plan.workdir, file);
            const status = await sandbox.exec(["sh", "-c", CHECK_OUTPUT, "sh", remote]);
            if (await status.wait()) {
              await onFile(file, null);
              break;
            }
            if (interrupted) throw new Error("Interrupted");
            const proc = await sandbox.exec(["cat", "--", remote], { mode: "binary" });
            async function* chunks() {
              yield* proc.stdout;
              if (await proc.wait()) throw new OutputReadError("File read failed");
            }
            if (!(await onFile(file, chunks()))) break;
          }
        }
        return steps;
      } catch (error) {
        const detail = error instanceof Error ? redactSecrets(error.message, secrets) : "Unknown error";
        runError = new FarcastError(
          "UNAVAILABLE",
          interrupted ? "Modal execution interrupted" : "Modal execution failed: " + detail,
        );
        throw runError;
      } finally {
        try {
          await stop();
        } catch {
          throw new FarcastError(
            "UNAVAILABLE",
            runError
              ? `${runError.message} (Also could not confirm sandbox termination. Check your Modal dashboard.)`
              : "Could not confirm sandbox termination. Check your Modal dashboard.",
          );
        } finally {
          process.off("SIGINT", interrupt);
          process.off("SIGTERM", interrupt);
          client.close();
        }
        // Interrupted while the sandbox was being terminated after the last command.
        if (interrupted && !runError) throw new FarcastError("UNAVAILABLE", "Modal execution interrupted");
      }
    },
  };
}

export const modalProvider: ComputeProvider = createModalProvider();
