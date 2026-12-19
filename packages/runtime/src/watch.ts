import { FarcastError, type AgentName, type AttemptRecord, type FarcastServiceApi } from "@farcast/core";
import { Clock, Effect, Schedule, Schema } from "effect";
import { deliverDesktop } from "./desktop.ts";

export const WatchOptions = Schema.Struct({
  runId: Schema.NonEmptyString,
  timeoutSeconds: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2147483))),
  notify: Schema.optionalKey(Schema.Literal("desktop")),
});
export type WatchOptions = typeof WatchOptions.Type;

type Monitor = Pick<FarcastServiceApi, "getRunDetails" | "status" | "notifications" | "claimWatcher">;
interface Hooks {
  ready?: () => void;
  deliver?: typeof deliverDesktop;
  signal?: AbortSignal;
}

const failure = (cause: unknown) => cause instanceof FarcastError ? cause :
  new FarcastError("INTERNAL_ERROR", "Unable to monitor the run", { cause });

const pollAgent = Effect.fn("Farcast.pollAgent")(function*(
  service: Monitor, runId: string, initial: AttemptRecord, deadline: number, notify: Effect.Effect<void>, hasSibling: () => boolean
) {
  const agent = initial.agent;
  let waitingForInput = agent === "agy" && initial.sync?.phase === "needs_input";
  let lastProvider = Date.parse(initial.sync?.lastProviderCheckAt ?? "") || -Infinity;
  let round = 0;
  const poll = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis;
    if (now >= deadline) return { status: "timeout", delay: 0 };
    const resultOnly = !waitingForInput && now - lastProvider < 600_000;
    const waitDelayMs = Math.min(120_000, 15_000 * 1.5 ** round++);
    const snapshot = yield* Effect.tryPromise({
      try: () => service.status({ runId, agent, resultOnly, waitDelayMs }),
      catch: failure,
    });
    const attempt = snapshot.runs[0]?.attempts[0]?.attempt;
    if (!attempt) return yield* Effect.fail(new FarcastError("NOT_FOUND", "Attempt disappeared during monitoring"));
    lastProvider = Date.parse(attempt.sync?.lastProviderCheckAt ?? "") || lastProvider;
    yield* notify;
    waitingForInput = agent === "agy" && attempt.sync?.phase === "needs_input";
    const status = attempt.handoffCleanedAt ? "cleaned" :
      waitingForInput && !hasSibling() ? "needs_input" : attempt.status;
    if (status !== "running" && status !== "queued" && status !== "stale") return { status, delay: 0 };
    const checked = yield* Clock.currentTimeMillis;
    const due = Date.parse(attempt.sync?.nextCheckAt ?? "") || checked + waitDelayMs;
    return { status, delay: Math.max(1, Math.min(deadline, due) - checked) };
  });
  const schedule = Schedule.forever.pipe(
    Schedule.setInputType<{ status: string; delay: number }>(),
    Schedule.while(({ input }) => input.delay > 0),
    Schedule.addDelay(({ input }) => Effect.succeed(input.delay)),
    Schedule.passthrough,
  );
  const result = yield* Effect.repeat(poll, schedule);
  return { agent, status: result.status };
});

const monitor = Effect.fn("Farcast.watchRun")(function*(service: Monitor, options: WatchOptions, hooks: Hooks) {
  const timeout = options.timeoutSeconds ?? 7200;
  const run = yield* Effect.tryPromise({ try: () => service.getRunDetails(options.runId), catch: failure });
  const runId = run.id;
  yield* Effect.acquireRelease(
    Effect.try({ try: () => service.claimWatcher?.(runId, timeout), catch: failure }),
    release => Effect.sync(() => release?.()),
  );
  const deadline = (yield* Clock.currentTimeMillis) + timeout * 1000;
  hooks.ready?.();
  const delivery = Effect.tryPromise({
    try: () => (hooks.deliver ?? deliverDesktop)(service, runId),
    catch: failure,
  });
  const notify = options.notify ? delivery.pipe(Effect.ignore) : Effect.void;
  yield* notify;
  let active = run.attempts.length;
  const outcomes = yield* Effect.forEach(run.attempts, attempt =>
    pollAgent(service, runId, attempt, deadline, notify, () => active > 1).pipe(
      Effect.ensuring(Effect.sync(() => { active--; })),
      Effect.catch(() => Effect.succeed({ agent: attempt.agent, status: "watch_error" })),
    ), { concurrency: "unbounded" });
  if (options.notify) yield* delivery.pipe(Effect.retry(Schedule.spaced("1 second").pipe(Schedule.upTo({ times: 2 }))));
  const unfinished = outcomes.filter(o => o.status === "timeout" || o.status === "watch_error");
  if (unfinished.length) {
    return yield* Effect.fail(new FarcastError(unfinished.some(o => o.status === "timeout") ? "TIMEOUT" : "UNAVAILABLE",
      `Monitoring ended for ${runId}: ${outcomes.map(o => o.agent + " " + o.status).join(", ")}. Resume with farcast watch ${runId}.`));
  }
  return { runId, outcomes };
});

export function watchRun(service: Monitor, options: WatchOptions, hooks: Hooks = {}): Promise<{
  runId: string; outcomes: Array<{agent: AgentName; status: string}>;
}> {
  if (!Schema.is(WatchOptions)(options)) throw new FarcastError("USAGE_ERROR", "Invalid watch options or timeout");
  return Effect.runPromise(Effect.scoped(monitor(service, options, hooks)), { signal: hooks.signal });
}
