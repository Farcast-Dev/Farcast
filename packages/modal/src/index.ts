import { ModalClient, OutboundPolicy, OutboundRoute, type Sandbox } from "modal";
import type { ComputeProvider, StepResult } from "../../core/src/compute.ts";
import { FarcastError } from "../../core/src/types.ts";
import { redactSecrets } from "../../core/src/redact.ts";

async function streamLines(stream: ReadableStream<string>, log: (line: string) => void) {
  let buffer = "";
  for await (const chunk of stream) {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) log(line);
    if (buffer.length > 1024 * 1024) throw new Error("Sandbox log line exceeds 1 MiB");
  }
  if (buffer) log(buffer);
}

export const modalProvider: ComputeProvider = {
  configured() {
    try {
      const client = new ModalClient();
      try {
        return Boolean(client.profile.tokenId && client.profile.tokenSecret);
      } finally {
        client.close();
      }
    } catch {
      return false;
    }
  },

  async run(plan, archive, commands, log) {
    const client = new ModalClient();
    client.profile.imageBuilderVersion ||= "2025.06";
    const secrets = [client.profile.tokenId, client.profile.tokenSecret];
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
          CI: "true",
          HUSKY: "0",
          DO_NOT_TRACK: "1",
          TURBO_TELEMETRY_DISABLED: "1",
          NEXT_TELEMETRY_DISABLED: "1",
          NODE_OPTIONS: "--max-old-space-size=8192",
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
        const emit = (line: string) => log(redactSecrets(line, secrets));
        const [exitCode] = await Promise.all([
          proc.wait(),
          streamLines(proc.stdout, emit),
          streamLines(proc.stderr, emit),
        ]);
        steps.push({ exitCode, durationMs: Math.round(performance.now() - start) });
        if (exitCode && !plan.keepGoing) break;
      }
      return steps;
    } catch (error) {
      const detail = error instanceof Error ? redactSecrets(error.message, secrets) : "Unknown error";
      throw new FarcastError(
        "UNAVAILABLE",
        interrupted ? "Modal execution interrupted" : "Modal execution failed: " + detail,
      );
    } finally {
      try {
        await stop();
      } catch {
        throw new FarcastError(
          "UNAVAILABLE",
          "Could not confirm sandbox termination. Check your Modal dashboard.",
        );
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
        client.close();
      }
    }
  },
};
