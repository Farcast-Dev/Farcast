import { spawn } from "node:child_process";
import { createFarcastService, FarcastError, redactSecrets, type FarcastServiceApi } from "@farcast/core";
import { Schema } from "effect";
import { watchRun, WatchOptions } from "./watch.ts";
export { watchRun, type WatchOptions } from "./watch.ts";

const workerFlag = "--farcast-run-worker";
const decodeOptions = Schema.decodeUnknownSync(Schema.fromJsonString(WatchOptions));

export async function startBackground(service: FarcastServiceApi, options: WatchOptions) {
  if (!Schema.is(WatchOptions)(options)) throw new FarcastError("USAGE_ERROR", "Invalid watch options or timeout");
  const { id: runId } = await service.getRunDetails(options.runId);
  const args = [workerFlag, JSON.stringify({ ...options, runId })];
  if (!Bun.main.startsWith("/$bunfs/")) args.unshift(Bun.main);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  // The child owns the lock and confirms readiness before the invoking CLI can exit.
  return new Promise<{ runId: string; pid: number }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      fail("Worker startup timed out");
    }, 10000);
    const fail = (reason: string) => {
      clearTimeout(timer);
      reject(new FarcastError("UNAVAILABLE", redactSecrets(reason)));
    };
    child.once("error", () => fail("Could not launch the Farcast worker"));
    child.once("close", () => fail("Worker exited before registering"));
    let reply = "";
    child.stdout.on("data", data => {
      reply += data.toString();
      if (!reply.includes("\n")) return;
      clearTimeout(timer);
      child.stdout.destroy();
      child.unref();
      if (reply.trim() === "ready" && child.pid) resolve({ runId, pid: child.pid });
      else fail(reply.trim() || "Worker registration failed");
    });
  });
}

export async function workerMain(): Promise<number> {
  let opts: WatchOptions;
  let service: ReturnType<typeof createFarcastService>;
  try {
    opts = decodeOptions(process.argv[3]);
    service = createFarcastService();
  } catch (cause) {
    process.stdout.write((cause instanceof FarcastError ? redactSecrets(cause.message) : "Worker initialization failed") + "\n");
    return 1;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const started = Date.now();
  let ready = false;
  let message = "Monitoring interrupted";
  let exitCode = 1;
  try {
    const result = await watchRun(service, opts, {
      signal: controller.signal,
      ready: () => {
        ready = true;
        process.stdout.write("ready\n");
      },
    });
    message = result.outcomes.map(o => `${o.agent} ${o.status}`).join(", ");
    exitCode = 0;
  } catch (cause) {
    if (!controller.signal.aborted) message = cause instanceof FarcastError ? redactSecrets(cause.message) : "Worker failed";
    if (!ready) process.stdout.write(message + "\n");
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    try {
      service.recordInvocation({
        source: "cli", action: "watch", runId: opts.runId, argsSummary: `farcast watch ${opts.runId}`,
        status: exitCode ? "error" : "ok", exitCode, durationMs: Date.now() - started, message,
      });
    } catch { /* Telemetry is best effort. */ }
    service.close();
  }
  return exitCode;
}

export const isWorker = () => process.argv[2] === workerFlag;
