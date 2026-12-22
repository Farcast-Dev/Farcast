import { spawn } from "node:child_process";
import { createFarcastService, FarcastError, redactSecrets, type FarcastServiceApi } from "@farcast/core";
import { Effect, Schema } from "effect";
import { watchRun, WatchOptions } from "./watch.ts";
export { watchRun, type WatchOptions } from "./watch.ts";

const workerFlag = "--farcast-run-worker";
const CampaignWorker = Schema.Struct({ campaignId: Schema.NonEmptyString });
const decodeOptions = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Union([WatchOptions, CampaignWorker])));

export function runCampaignWorker(service: Pick<FarcastServiceApi, "campaign">, campaignId: string, signal?: AbortSignal) {
  const tick = Effect.tryPromise({
    try: () => service.campaign!({ action: "tick", campaignId }),
    catch: error => error instanceof FarcastError ? error : new FarcastError("UNAVAILABLE", "Campaign tick failed"),
  });
  return Effect.runPromise(Effect.gen(function*() {
    while (true) {
      const result = yield* tick;
      if (result.idle) return;
      yield* Effect.sleep(Math.max(1, result.delayMs ?? 15000));
    }
  }), { signal });
}

export async function startCampaignBackground(campaignId: string) {
  const pid = await spawnWorker({ campaignId });
  return { campaignId, pid };
}

export async function startBackground(service: FarcastServiceApi, options: WatchOptions) {
  if (!Schema.is(WatchOptions)(options)) throw new FarcastError("USAGE_ERROR", "Invalid watch options or timeout");
  const { id: runId } = await service.getRunDetails(options.runId);
  const pid = await spawnWorker({ ...options, runId });
  return { runId, pid };
}

function spawnWorker(options: WatchOptions | typeof CampaignWorker.Type) {
  const args = [workerFlag, JSON.stringify(options)];
  if (!Bun.main.startsWith("/$bunfs/")) args.unshift(Bun.main);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  // Wait for child initialization before the invoking CLI exits.
  return new Promise<number>((resolve, reject) => {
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
      if (reply.trim() === "ready" && child.pid) resolve(child.pid);
      else fail(reply.trim() || "Worker registration failed");
    });
  });
}

export async function workerMain(deps?: Parameters<typeof createFarcastService>[0]): Promise<number> {
  let opts: WatchOptions | typeof CampaignWorker.Type;
  let service: ReturnType<typeof createFarcastService>;
  try {
    opts = decodeOptions(process.argv[3]);
    service = createFarcastService(deps);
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
    const onReady = () => {
      ready = true;
      process.stdout.write("ready\n");
    };
    if ("campaignId" in opts) {
      const { campaignId } = opts;
      const { campaigns } = await service.campaign({ action: "list" });
      if (!campaigns?.some(c => c.id === campaignId)) throw new FarcastError("NOT_FOUND", "Campaign not found");
      onReady();
      await runCampaignWorker(service, campaignId, controller.signal);
      message = "Campaign worker idle";
    } else {
      const result = await watchRun(service, opts, { signal: controller.signal, ready: onReady });
      message = result.outcomes.map(o => `${o.agent} ${o.status}`).join(", ");
    }
    exitCode = 0;
  } catch (cause) {
    if (!controller.signal.aborted) message = cause instanceof FarcastError ? redactSecrets(cause.message) : "Worker failed";
    if (!ready) process.stdout.write(message + "\n");
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    try {
      service.recordInvocation({
        source: "cli",
        ...("campaignId" in opts
          ? { action: "campaign", runId: null, argsSummary: `farcast campaign tick ${opts.campaignId}` }
          : { action: "watch", runId: opts.runId, argsSummary: `farcast watch ${opts.runId}` }),
        status: exitCode ? "error" : "ok", exitCode, durationMs: Date.now() - started, message,
      });
    } catch { /* Telemetry is best effort. */ }
    service.close();
  }
  return exitCode;
}

export const isWorker = () => process.argv[2] === workerFlag;
