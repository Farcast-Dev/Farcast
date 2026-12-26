import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayConfig, GatewayJob, GatewayLogsResponse, GatewayPrepareResponse, GatewayStatus } from "../../core/src/gateway-protocol.ts";
import { Gateway } from "../src/index.ts";
import { type Method, FakeProvider } from "./fake-provider.ts";
import { ADMIN_TOKEN, HOUR, Harness, MINUTE, MODAL_KEY, PROVIDER_KEY, SAIL_KEY, mixedConfig, sha256, testConfig } from "./fake-harness.ts";

const COMMANDS = ["install", "build", "check"];
const DAY = 24 * HOUR;

let h: Harness;
let errors: ReturnType<typeof spyOn>;

beforeEach(async () => {
  errors = spyOn(console, "error").mockImplementation(() => {});
  h = await Harness.ready();
});
afterEach(() => errors.mockRestore());

const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
const status = async () => (await (await h.admin("GET", "/admin/status")).json()) as GatewayStatus;

async function expectCleanPass(id: string): Promise<void> {
  await h.done(id);
  const job = await h.job(id);
  expect(job.reason).toBeNull();
  expect(job).toMatchObject({ state: "passed", cleanup: "confirmed" });
  expect(job.steps.map((step) => step.exitCode)).toEqual([0, 0, 0]);
  expect(h.provider.sandboxes).toHaveLength(1);
  expect(h.provider.live()).toHaveLength(0);
  expect(h.provider.ran).toEqual(COMMANDS);
}

describe("a normal job", () => {
  test("runs every command once, then deletes the sandbox and refunds unused minutes", async () => {
    h.provider.scripts.build = { duration: 90_000, pages: [{ text: "building\n" }] };
    const id = await h.submit();
    expect(h.row(id).minutes).toBe(25);
    await expectCleanPass(id);
    expect(h.row(id).minutes).toBeLessThanOrEqual(3);
    expect(await h.logText(id)).toBe("$ install\n$ build\nbuilding\n$ check\n");
    const [sandbox] = h.provider.sandboxes;
    expect(sandbox?.spec).toMatchObject({ jobId: id, imageId: "img-node:22-bookworm", network: ["registry.npmjs.org"], env: { NODE_ENV: "test" } });
    expect(sandbox?.spec.maxLifetimeSeconds).toBe(50 * 60);
  });

  test("stops at the first failing command", async () => {
    h.provider.scripts.build = { exitCode: 7, pages: [{ text: "broken" }] };
    const id = await h.submit();
    await h.done(id);
    expect(await h.job(id)).toMatchObject({ state: "failed", reason: "Exit code 7.", cleanup: "confirmed" });
    expect(h.provider.ran).toEqual(["install", "build"]);
    expect(await h.logText(id)).toContain("broken\n");
    const response = await h.agent("GET", `/v1/jobs/${id}`, { headers: { Accept: "text/plain" } });
    expect(await response.text()).toBe(
      `id=${id}\nstate=failed\ncleanup=confirmed\nreason=Exit code 7.\nexit_code=7\nstep=2\nsteps=3\n`,
    );
  });

  test("polls every 5 seconds in the first minute, then every 15", async () => {
    h.provider.scripts.install = { duration: 3 * MINUTE };
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "watch" && row.step === 0);
    const start = h.clock;
    const times: number[] = [];
    while (h.row(id).step === 0 && h.row(id).phase === "watch") {
      await h.alarm();
      times.push((h.clock - start) / 1000);
    }
    expect(times.slice(0, 14)).toEqual([5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 75, 90]);
  });

  test("a config change does not alter an admitted job", async () => {
    const id = await h.submit();
    const config = testConfig();
    config.jobs.test = { ...config.jobs.test!, commands: ["other"], cpu: 8, timeoutMinutes: 1 };
    config.images.node22 = "node:24";
    expect((await h.admin("PUT", "/admin/config", config)).status).toBe(204);
    await expectCleanPass(id);
    // The fixed variables keep a test runner from writing a missing snapshot and passing.
    expect(h.provider.sandboxes[0]?.spec).toMatchObject({ cpu: 2, imageId: "img-node:22-bookworm", env: { NODE_ENV: "test", CI: "true", NODE_OPTIONS: "--max-old-space-size=3072" } });
  });

  test("the setup command checks and unpacks a real archive", async () => {
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "watch");
    const directory = mkdtempSync(join(tmpdir(), "fgw-test-"));
    try {
      await Bun.write(join(directory, "input/a b.txt"), "hello");
      Bun.spawnSync(["tar", "-czf", join(directory, "farcast-source.tgz"), "-C", join(directory, "input"), "."]);
      const actual = new Bun.CryptoHasher("sha256").update(readFileSync(join(directory, "farcast-source.tgz"))).digest("hex");
      const command = h.provider.sandboxes[0]!.processes.get(`${id}-setup`)!.spec.command.replaceAll("/tmp/", `${directory}/`);
      expect(Bun.spawnSync(["sh", "-c", command]).exitCode).not.toBe(0);
      expect(Bun.spawnSync(["sh", "-c", command.replace(sha256("source"), actual)]).exitCode).toBe(0);
      expect(readFileSync(join(directory, "farcast-workspace/a b.txt"), "utf8")).toBe("hello");
    } finally {
      rmSync(directory, { recursive: true });
    }
  });
});

describe("regressions", () => {
  test("a slow provider call does not delay other jobs", async () => {
    h.callTimeoutMs = 30_000;
    h.restart();
    const slow = await h.submit();
    let answer = () => {};
    h.provider.inject("status", "before", () => new Promise<void>((resolve) => { answer = resolve; }));
    await h.until(slow, (row) => row.phase === "ready");
    await h.alarmOnly();
    while (!h.provider.calls.includes("status")) await Bun.sleep(1);

    const quick = await h.submit("adhoc", { commands: ["quick"] });
    for (let turn = 0; turn < 60 && h.row(quick).phase !== "done"; turn++) {
      await h.alarmOnly();
      await Bun.sleep(1);
    }
    expect(h.row(quick)).toMatchObject({ phase: "done", state: "passed" });
    expect(h.row(slow).phase).toBe("ready");
    answer();
    await h.disk.settle();
    await h.done(slow);
    expect(h.row(slow).state).toBe("passed");
    expect(h.provider.sandboxes).toHaveLength(2);
  });

  test("a cancel during a running call is cleaned up right after it", async () => {
    h.callTimeoutMs = 30_000;
    h.restart();
    const id = await h.submit();
    let answer = () => {};
    h.provider.inject("create", "after", () => new Promise<void>((resolve) => { answer = resolve; }));
    await h.alarmOnly();
    while (!h.provider.sandboxes.length) await Bun.sleep(1);
    await h.cancel(id);
    const cancelledAt = h.clock;
    await h.alarmOnly();
    answer();
    await h.disk.settle();
    await h.done(id);
    expect(h.provider.live()).toHaveLength(0);
    expect(h.clock - cancelledAt).toBeLessThan(10_000);
  });

  for (const phase of ["create", "watch", "cleanup"] as const)
    test(`a provider key that changes during ${phase} never confirms the cleanup`, async () => {
      if (phase === "create") h.provider.fail("create", { when: "after" });
      if (phase === "cleanup") h.provider.fail("destroy", { times: 1000 });
      const id = await h.submit();
      await h.until(id, (row) => row.phase === phase && row.create_attempts > 0);
      h.env.DAYTONA_API_KEY = "another-project-key-0123456789";
      h.restart();
      h.provider.heal();
      await h.until(id, (row) => row.cleanup === "unconfirmed");
      expect(h.provider.sandboxes).toHaveLength(1);
      if (phase !== "cleanup") expect(h.row(id).state).toBe("unknown");
      expect((await h.admin("POST", `/admin/jobs/${id}/resolve`)).status).toBe(200);
      expect(h.row(id).phase).toBe("done");
    });

  test("an unconfirmed cleanup can still be resolved after the results expire", async () => {
    h.provider.fail("isGone", { times: 100_000 });
    const id = await h.submit();
    await h.until(id, (row) => row.cleanup === "unconfirmed");
    h.clock += 8 * DAY;
    await h.scheduled();
    expect(await h.logText(id)).toContain("$ install");
    expect((await h.admin("POST", `/admin/jobs/${id}/resolve`)).status).toBe(200);
  });

  test("time spent unpacking counts toward the daily minutes", async () => {
    h.provider.scripts.setup = { duration: 60 * MINUTE };
    const id = await h.submit("adhoc", { commands: ["x"] });
    await h.done(id);
    expect((await h.job(id)).state).toBe("provider_error");
    expect(h.row(id).minutes).toBeGreaterThanOrEqual(5);
  });

  test("the operator can check whether the key works", async () => {
    const check = async () => ((await (await h.admin("POST", "/admin/providers/check")).json()) as { providers: { daytona: unknown } }).providers.daytona;
    const keyId = sha256(PROVIDER_KEY).slice(0, 16);
    expect(await check()).toEqual({ keyId, ok: true, message: null });
    h.provider.fail("verify", { kind: "auth", message: `refused ${PROVIDER_KEY}` });
    const refused = await check();
    expect(refused).toMatchObject({ keyId, ok: false });
    expect(JSON.stringify(refused)).not.toContain(PROVIDER_KEY);
    expect((await h.agent("POST", "/admin/providers/check")).status).toBe(401);
  });
});

describe("crash and resume", () => {
  const methods: Method[] = ["create", "status", "upload", "start", "inspect", "logs", "destroy", "isGone"];
  for (const method of methods)
    for (const when of ["before", "after"] as const)
      for (const skip of method === "start" || method === "inspect" || method === "logs" ? [0, 1, 3] : [0])
        test(`${when} ${method} number ${skip + 1}`, async () => {
          h.provider.inject(method, when, h.crash, { skip });
          const id = await h.submit();
          await expectCleanPass(id);
          expect(h.crashes).toBe(1);
          expect(await h.logText(id)).toBe("$ install\n$ build\n$ check\n");
        });

  test("a crash between every two calls still runs everything once", async () => {
    for (const method of methods) h.provider.inject(method, "after", h.crash, { times: 2 });
    await expectCleanPass(await h.submit());
    expect(h.crashes).toBeGreaterThan(8);
  });

  test("a crash while reading logs does not repeat or lose saved lines", async () => {
    h.provider.scripts.install = { pages: [{ text: "one\ntw" }, { text: "o\nthree\n" }, { text: "four\n" }] };
    h.provider.inject("logs", "after", h.crash, { skip: 2 });
    const id = await h.submit();
    await expectCleanPass(id);
    expect(await h.logText(id)).toBe("$ install\none\ntwo\nthree\nfour\n$ build\n$ check\n");
  });

  test("the cron trigger restores a lost alarm", async () => {
    const id = await h.submit();
    h.disk.alarmAt = null;
    await h.scheduled();
    await expectCleanPass(id);
  });

  test("the schema is created once and survives a restart", async () => {
    const id = await h.submit();
    h.restart();
    expect((await h.job(id)).state).toBe("queued");
  });
});

describe("lost responses and outages", () => {
  for (const method of ["create", "start", "upload", "inspect", "logs", "destroy"] as const)
    test(`a lost ${method} response is retried without repeating the work`, async () => {
      h.provider.fail(method, { when: "after", times: 2 });
      await expectCleanPass(await h.submit());
    });

  test("a create that never answers is found by its job label", async () => {
    h.provider.fail("create", { when: "after", times: 1000 });
    await expectCleanPass(await h.submit());
    expect(h.provider.calls).toContain("findByJob");
  });

  test("a create that stays unclear becomes unknown, and a late sandbox is still deleted", async () => {
    h.provider.fail("create", { when: "after", times: 1000 });
    h.provider.fail("findByJob", { times: 3 });
    const id = await h.submit();
    await h.done(id);
    expect(await h.job(id)).toMatchObject({ state: "unknown", cleanup: "confirmed" });
    expect(h.provider.live()).toHaveLength(0);
    expect(h.provider.ran).toEqual([]);
  });

  test("without any sandbox, the slot is freed only after the search stays empty for a while", async () => {
    h.provider.fail("create", { times: 1000 });
    const id = await h.submit();
    const { create_attempt_at } = await h.until(id, (row) => row.state === "unknown");
    await h.done(id);
    expect(h.clock - (create_attempt_at ?? 0)).toBeGreaterThanOrEqual(3 * MINUTE);
    expect(h.row(id).minutes).toBe(0);
  });

  test("a refused create ends at once and costs nothing", async () => {
    h.provider.fail("create", { kind: "rejected", message: `bad key ${PROVIDER_KEY}` });
    const id = await h.submit();
    await h.done(id);
    const job = await h.job(id);
    expect(job).toMatchObject({ state: "provider_error", cleanup: "confirmed" });
    expect(job.reason).not.toContain(PROVIDER_KEY);
    expect(h.row(id).minutes).toBe(0);
  });

  test("a refused create after a lost one still searches for the sandbox", async () => {
    h.provider.fail("create", { when: "after" });
    h.provider.fail("create", { kind: "rejected" });
    const id = await h.submit();
    await h.done(id);
    expect((await h.job(id)).state).toBe("provider_error");
    expect(h.provider.sandboxes).toHaveLength(1);
    expect(h.provider.live()).toHaveLength(0);
  });

  test("a call that hangs is cut off and retried", async () => {
    h.callTimeoutMs = 5;
    h.restart();
    h.provider.inject("create", "after", () => new Promise(() => {}));
    h.provider.inject("inspect", "before", () => new Promise(() => {}));
    await expectCleanPass(await h.submit());
  });

  test("a build that ends during an outage keeps its result", async () => {
    h.provider.scripts.install = { duration: 2 * MINUTE };
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "watch" && row.step === 0);
    for (const method of ["inspect", "status", "logs"] as const) h.provider.fail(method, { times: 40 });
    await expectCleanPass(id);
  });

  test("an outage past the sandbox lifetime gives unknown and never a pass", async () => {
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "watch" && row.step === 0);
    const started = h.row(id).started_at ?? 0;
    for (const method of ["inspect", "status", "logs", "isGone"] as const) h.provider.fail(method, { times: 100_000 });
    await h.until(id, (row) => row.finished_at !== null);
    expect(h.row(id).state).toBe("unknown");
    expect(h.clock - started).toBeGreaterThanOrEqual(50 * MINUTE);
    h.provider.heal();
    await h.done(id);
  });

  test("a sandbox that dies during a command is noticed quickly", async () => {
    h.provider.scripts.install = { duration: 10 * MINUTE };
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "watch" && row.step === 0);
    h.provider.live()[0]!.gone = true;
    h.provider.fail("inspect");
    const before = h.clock;
    await h.done(id);
    expect(await h.job(id)).toMatchObject({ state: "unknown", reason: "The sandbox ended early." });
    expect(h.clock - before).toBeLessThan(MINUTE);
  });

  test("a process that the provider lost is unknown and is not restarted", async () => {
    h.provider.scripts.install = { lost: true };
    const id = await h.submit();
    await h.done(id);
    expect((await h.job(id)).state).toBe("unknown");
    expect(h.provider.ran).toEqual(["install"]);
  });

  test("a process that disappears is unknown and is not restarted", async () => {
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "watch" && row.step === 0);
    h.provider.live()[0]!.processes.clear();
    await h.done(id);
    expect((await h.job(id)).state).toBe("unknown");
    expect(h.provider.ran).toEqual(["install"]);
  });

  test("lost logs leave a marker and do not change the exit code", async () => {
    h.provider.fail("logs", { times: 100, skip: 1 });
    h.provider.scripts.install = { exitCode: 3 };
    const id = await h.submit();
    await h.done(id);
    expect((await h.job(id)).state).toBe("failed");
    expect(await h.logText(id)).toContain("some output is missing");
  });
});

describe("deadlines", () => {
  test("a command whose start was lost is not started after the time limit", async () => {
    const config = testConfig();
    config.jobs.test!.timeoutMinutes = 1;
    await h.admin("PUT", "/admin/config", config);
    // The lease of a crashed turn is longer than this job.
    h.provider.inject("start", "before", h.crash, { skip: 1 });
    const id = await h.submit();
    await h.done(id);
    expect([(await h.job(id)).state, h.provider.ran]).toEqual(["unknown", []]);
    expect(await h.logText(id)).toBe("$ install\n");
  });

  test("a result that exists after the time limit is still read, and a late start gets only the time that is left", async () => {
    const config = testConfig();
    config.jobs.adhoc!.timeoutMinutes = 1;
    await h.admin("PUT", "/admin/config", config);
    h.provider.inject("start", "after", h.crash, { skip: 1 });
    const finished = await h.submit("adhoc", { commands: ["x"] });
    await h.done(finished);
    expect((await h.job(finished)).state).toBe("passed");
    // The answer to the start is lost just as the time runs out.
    h.provider.inject("start", "after", () => { h.clock += MINUTE; throw new Error("connection lost"); }, { skip: 1 });
    const lost = await h.submit("adhoc", { commands: ["x"] });
    await h.done(lost);
    expect((await h.job(lost)).state).toBe("passed");
    h.provider.fail("start", { times: 3, skip: 1 });
    const late = await h.submit("adhoc", { commands: ["y"] });
    await h.done(late);
    expect(h.provider.sandboxes[2]!.processes.get(`${late}-step-0`)!.spec.timeoutSeconds).toBe(45);
  });

  test("a policy mismatch deletes the sandbox before anything is uploaded", async () => {
    h.provider.sandboxStatus = { status: "policy_mismatch", message: "The network is open." };
    const id = await h.submit();
    await h.done(id);
    expect(await h.job(id)).toMatchObject({ state: "provider_error", reason: "The network is open.", cleanup: "confirmed" });
    expect(h.provider.calls).not.toContain("upload");
  });

  test("a sandbox that never becomes ready is given up", async () => {
    h.provider.sandboxStatus = { status: "pending" };
    const id = await h.submit();
    const start = h.clock;
    await h.done(id);
    expect((await h.job(id)).state).toBe("provider_error");
    expect(h.clock - start).toBeLessThan(6 * MINUTE);
  });

  test("an upload that keeps failing is given up", async () => {
    h.provider.fail("upload", { times: 1000 });
    const id = await h.submit();
    await h.done(id);
    expect(await h.job(id)).toMatchObject({ state: "provider_error", cleanup: "confirmed" });
  });

  test("a corrupt upload is a provider error and runs no command", async () => {
    h.provider.corruptUploads = true;
    const id = await h.submit();
    await h.done(id);
    expect((await h.job(id)).state).toBe("provider_error");
    expect(h.provider.ran).toEqual([]);
  });

  test("the time limit covers all commands together", async () => {
    h.provider.scripts.install = { duration: 15 * MINUTE };
    h.provider.scripts.build = { duration: 15 * MINUTE };
    const id = await h.submit();
    await h.done(id);
    const job = await h.job(id);
    expect(job.state).toBe("timed_out");
    expect((job.finishedAt ?? 0) - (job.steps[0]?.startedAt ?? 0)).toBeLessThanOrEqual(20 * MINUTE + 1000);
    expect(h.provider.ran).toEqual(["install", "build"]);
    const limits = [0, 1].map((step) => h.provider.sandboxes[0]?.processes.get(`${id}-step-${step}`)?.spec.timeoutSeconds);
    expect(limits[0]).toBe(20 * 60);
    expect(limits[1]).toBeLessThanOrEqual(5 * 60);
    expect(h.row(id).minutes).toBe(21);
  });

  test("a command that prints without end cannot outlast the limit", async () => {
    h.provider.scripts.install = { duration: HOUR, pages: Array.from({ length: 5000 }, () => ({ text: "spam\n" })) };
    const id = await h.submit();
    await h.done(id);
    expect((await h.job(id)).state).toBe("timed_out");
  });
});

describe("cancel", () => {
  test("before the sandbox is requested", async () => {
    const id = await h.submit();
    expect(await (await h.cancel(id)).json()).toMatchObject({ state: "cancelled", cleanup: "none" });
    expect(h.row(id)).toMatchObject({ phase: "done", minutes: 0 });
    expect(h.provider.calls).not.toContain("create");
  });

  for (const phase of ["create", "ready", "upload", "start", "watch", "drain"] as const)
    test(`in phase ${phase}`, async () => {
      if (phase === "create") h.provider.fail("create", { when: "after" });
      h.provider.scripts.build = { duration: MINUTE };
      const id = await h.submit();
      await h.until(id, (row) => row.phase === phase && (phase !== "watch" || row.step === 1));
      expect(await (await h.cancel(id)).json()).toMatchObject({ state: "cancelled", cleanup: "pending" });
      const ran = h.provider.ran.length;
      await h.done(id);
      expect(await h.job(id)).toMatchObject({ state: "cancelled", cleanup: "confirmed" });
      expect(h.provider.live()).toHaveLength(0);
      expect(h.provider.ran).toHaveLength(ran);
    });

  for (const method of ["create", "status", "upload", "start", "inspect", "logs"] as const)
    for (const when of ["before", "after"] as const)
      test(`while ${method} is in flight (${when})`, async () => {
        let id = "";
        h.provider.inject(method, when, () => h.cancel(id));
        id = await h.submit();
        await h.done(id);
        expect(await h.job(id)).toMatchObject({ state: "cancelled", cleanup: "confirmed" });
        expect(h.provider.live()).toHaveLength(0);
        expect(h.provider.sandboxes).toHaveLength(1);
      });

  test("while create is in flight and the instance then crashes", async () => {
    let id = "";
    h.provider.inject("create", "after", async () => {
      await h.cancel(id);
      h.crash();
    });
    id = await h.submit();
    await h.done(id);
    expect((await h.job(id)).state).toBe("cancelled");
    expect(h.provider.sandboxes).toHaveLength(1);
    expect(h.provider.live()).toHaveLength(0);
  });

  test("the ID from an in-flight create is kept, so cleanup does not depend on the search", async () => {
    let id = "";
    h.provider.inject("create", "after", () => h.cancel(id));
    h.provider.fail("findByJob", { times: 1000 });
    id = await h.submit();
    await h.done(id);
    expect(h.provider.live()).toHaveLength(0);
  });

  test("a finished job keeps its result", async () => {
    const id = await h.submit();
    await h.done(id);
    expect(await (await h.cancel(id)).json()).toMatchObject({ state: "passed" });
  });

  test("the operator can cancel any job", async () => {
    const id = await h.submit();
    const job = (await (await h.admin("POST", `/admin/jobs/${id}/cancel`)).json()) as GatewayJob;
    expect(job).toMatchObject({ state: "cancelled", sandboxId: null });
  });
});

describe("cleanup", () => {
  test("an unconfirmed cleanup holds the slot, keeps retrying and frees the slot later", async () => {
    h.provider.fail("isGone", { times: 100_000 });
    const id = await h.submit("test", { label: "codex" });
    await h.until(id, (row) => row.cleanup === "unconfirmed");
    expect(await h.job(id, "codex")).toMatchObject({ state: "passed", cleanup: "unconfirmed" });
    expect(await status()).toMatchObject({ activeJobs: 1, unconfirmedCleanups: [{ jobId: id, sandboxId: "sbx-1" }] });
    const blocked = await h.post({ job: "test", source: sha256("source") }, { label: "codex" });
    expect([blocked.status, await code(blocked)]).toEqual([429, "limit"]);

    const before = h.clock;
    await h.alarm();
    expect(h.clock - before).toBe(5 * MINUTE);
    h.provider.heal();
    await h.done(id);
    expect((await h.job(id, "codex")).cleanup).toBe("confirmed");
    expect((await h.post({ job: "test", source: sha256("source") }, { label: "codex" })).status).toBe(202);
  });

  test("after a repeated create, a second sandbox with the same job label is also deleted", async () => {
    h.provider.fail("create", { when: "after" });
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "watch");
    const [first] = h.provider.sandboxes;
    h.provider.sandboxes.push({ ...first!, id: "sbx-extra", processes: new Map() });
    await h.done(id);
    expect(h.provider.live()).toHaveLength(0);
  });

  test("a failed delete is fine once the sandbox has ended by itself", async () => {
    h.provider.fail("destroy", { times: 1000 });
    h.provider.inject("destroy", "after", () => {});
    const id = await h.submit();
    await h.until(id, (row) => row.phase === "cleanup");
    h.provider.live()[0]!.gone = true;
    await h.done(id);
    expect((await h.job(id)).cleanup).toBe("confirmed");
  });

  test("the operator can resolve only an unconfirmed cleanup", async () => {
    h.provider.fail("isGone", { times: 100_000 });
    const id = await h.submit();
    expect((await h.admin("POST", `/admin/jobs/${id}/resolve`)).status).toBe(409);
    await h.until(id, (row) => row.cleanup === "unconfirmed");
    expect(await (await h.admin("POST", `/admin/jobs/${id}/resolve`)).json()).toMatchObject({ cleanup: "confirmed" });
    expect((await status()).activeJobs).toBe(0);
  });
});

describe("admission", () => {
  test("the same key returns the same job and another request conflicts", async () => {
    await h.upload();
    const body = { job: "test", source: sha256("source") };
    const [first, second] = await Promise.all([h.post(body, { key: "k1" }), h.post(body, { key: "k1" })]);
    const { id } = (await first.json()) as GatewayJob;
    expect(((await second.json()) as GatewayJob).id).toBe(id);
    await h.done(id);
    expect(await (await h.post(body, { key: "k1" })).json()).toMatchObject({ id, state: "passed" });
    expect(h.provider.sandboxes).toHaveLength(1);
    const conflict = await h.post({ ...body, job: "adhoc", commands: ["x"] }, { key: "k1" });
    expect([conflict.status, await code(conflict)]).toEqual([409, "conflict"]);
  });

  test("the same key of another token is separate", async () => {
    await h.upload();
    await h.upload("source", { label: "codex" });
    const body = { job: "test", source: sha256("source") };
    const mine = (await (await h.post(body, { key: "k" })).json()) as GatewayJob;
    const theirs = (await (await h.post(body, { key: "k", label: "codex" })).json()) as GatewayJob;
    expect(mine.id).not.toBe(theirs.id);
  });

  test("concurrent requests cannot pass the concurrency limit", async () => {
    await h.upload();
    const replies = await Promise.all(
      Array.from({ length: 6 }, () => h.post({ job: "adhoc", source: sha256("source"), commands: ["x"] })));
    expect(replies.map((reply) => reply.status).sort()).toEqual([202, 202, 429, 429, 429, 429]);
  });

  test("minutes are reserved in full, refunded at the end and reset the next day", async () => {
    const config = testConfig();
    config.tokens.claude!.minutesPerDay = 39;
    await h.admin("PUT", "/admin/config", config);
    const first = await h.submit();
    const body = { job: "test", source: sha256("source") };
    const refused = await h.post(body);
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("14 of 39 are left");
    await h.done(first);
    expect(h.row(first).minutes).toBe(1);

    h.provider.scripts.install = { duration: 19 * MINUTE + 30_000 };
    const second = await h.submit();
    await h.done(second);
    expect(h.row(second).minutes).toBe(20);
    expect((await h.post(body)).status).toBe(429);
    h.clock += DAY;
    expect(await h.submit()).toStartWith("job-");
  });

  test("rejects bad requests before it creates anything", async () => {
    await h.upload();
    const source = sha256("source");
    const cases: [unknown, number][] = [
      [{ job: "test", source: "nope" }, 400],
      [{ job: "test", source: sha256("other") }, 404],
      [{ job: "missing", source }, 404],
      [{ job: "constructor", source }, 404],
      [{ job: "hidden", source }, 404],
      [{ job: "test", source, commands: ["x"] }, 400],
      [{ job: "adhoc", source }, 400],
      [{ job: "adhoc", source, commands: [] }, 400],
      [{ job: "adhoc", source, commands: [1] }, 400],
      [{ job: "adhoc", source, commands: ["x".repeat(600_000)] }, 413],
      [[], 400],
    ];
    for (const [body, expected] of cases) expect((await h.post(body)).status).toBe(expected);
    expect((await h.post({ job: "test", source }, { key: "" })).status).toBe(400);
    expect((await h.agent("POST", "/v1/jobs", { body: "{", headers: { "Idempotency-Key": "k" } })).status).toBe(400);
    expect((await status()).activeJobs).toBe(0);
  });

  test("rejects a job whose image is not prepared or whose provider has no key", async () => {
    const config = testConfig();
    config.images.node22 = "node:24";
    await h.admin("PUT", "/admin/config", config);
    await h.upload();
    const body = { job: "test", source: sha256("source") };
    expect((await h.post(body)).status).toBe(503);
    h.provider.images.node22 = { status: "pending", id: "img-new" };
    await h.admin("POST", "/admin/images/prepare");
    expect((await h.post(body)).status).toBe(503);
    delete h.provider.images.node22;
    await h.admin("POST", "/admin/images/prepare");
    h.hasProvider = false;
    h.restart();
    const missing = await h.post(body);
    expect([missing.status, await code(missing)]).toEqual([503, "unavailable"]);
    expect(h.provider.calls).not.toContain("create");
  });
});

describe("uploads", () => {
  test("stores once, then reports the stored snapshot without charging again", async () => {
    expect((await h.upload()).status).toBe(201);
    expect((await h.upload()).status).toBe(200);
    expect(h.uploadedBytes()).toBe(6);
    expect((await h.upload("source", { label: "codex" })).status).toBe(201);
    expect(h.bucket.objects.size).toBe(2);
  });

  test("checks the length and hash", async () => {
    expect((await h.upload("x", { length: "" })).status).toBe(400);
    expect((await h.upload("x", { length: "0" })).status).toBe(400);
    expect((await h.upload("x", { length: String(95 * 1024 * 1024 + 1) })).status).toBe(413);
    expect((await h.agent("PUT", "/v1/uploads/nothex", { body: "x" })).status).toBe(400);
    const wrong = await h.upload("x", { sha: sha256("y") });
    expect([wrong.status, await code(wrong)]).toEqual([400, "invalid"]);
    expect((await h.upload("xy", { length: "5" })).status).toBe(400);
    expect(h.uploadedBytes()).toBe(0);
    await h.alarm();
    expect(h.bucket.objects.size).toBe(0);
  });

  test("a failed upload refunds its quota and can be repeated", async () => {
    const large = "x".repeat(700 * 1024);
    h.bucket.putError = new Error("network connection lost");
    expect((await h.upload(large)).status).toBe(503);
    expect(h.uploadedBytes()).toBe(0);
    h.bucket.putError = null;
    expect((await h.upload(large)).status).toBe(201);
    const over = await h.upload("y".repeat(400 * 1024));
    expect([over.status, await code(over)]).toEqual([429, "limit"]);
    h.clock += DAY;
    await h.alarm();
    expect((await h.upload("y".repeat(400 * 1024))).status).toBe(201);
  });

  test("concurrent uploads cannot pass the daily limit", async () => {
    const replies = await Promise.all(["a", "b", "c"].map((letter) => h.upload(letter.repeat(500 * 1024))));
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 201, 429]);
  });

  test("if the Worker dies after the reservation, the quota and the object are released after an hour", async () => {
    h.bucket.duringPut = () => new Promise(() => {});
    void h.upload();
    while (!h.uploadedBytes()) await Bun.sleep(0);
    const [{ object_key } = { object_key: "" }] = h.disk.db.query<{ object_key: string }, []>("SELECT object_key FROM uploads").all();
    h.bucket.objects.set(object_key, new Uint8Array(6));
    h.bucket.duringPut = null;
    expect((await h.upload()).status).toBe(201);
    expect(h.uploadedBytes()).toBe(12);
    await h.alarm();
    expect(h.uploadedBytes()).toBe(6);
    expect(h.bucket.objects.has(object_key)).toBe(false);
    expect(h.bucket.objects.size).toBe(1);
  });

  test("a commit after the reservation expired is refused and leaves no object", async () => {
    h.bucket.duringPut = async () => { h.clock += 2 * HOUR; };
    expect((await h.upload()).status).toBe(503);
    expect(h.bucket.objects.size).toBe(0);
  });

  test("a commit whose answer is lost keeps the snapshot", async () => {
    const connect = h.disk.setAlarmError;
    h.bucket.duringPut = async () => { h.disk.setAlarmError = new Error("storage is busy"); };
    expect((await h.upload()).status).toBe(503);
    h.bucket.duringPut = null;
    h.disk.setAlarmError = connect;
    expect((await h.upload()).status).toBe(200);
    expect(h.bucket.objects.size).toBe(1);
    await expectCleanPass(await h.submit());
  });

  test("snapshots expire after 24 hours, and a failed delete is retried", async () => {
    await h.upload();
    const stored = h.clock;
    h.bucket.deleteError = new Error("down");
    await h.alarm();
    expect(h.clock).toBe(stored + DAY);
    expect((await h.post({ job: "test", source: sha256("source") })).status).toBe(404);
    expect(h.bucket.objects.size).toBe(1);
    h.bucket.deleteError = null;
    await h.alarm();
    expect(h.bucket.objects.size).toBe(0);
    expect(h.disk.alarmAt).toBeNull();
  });
});

describe("access", () => {
  test("every unauthenticated request gets the same 401", async () => {
    const old = h.tokens.claude;
    await h.issue("claude");
    const unknown = await h.issue("nobody");
    await h.issue("codex");
    await h.admin("DELETE", "/admin/tokens/codex");
    const bodies = new Set<string>();
    for (const token of [undefined, "", "fgw_wrong", ADMIN_TOKEN, old, unknown, h.tokens.codex])
      for (const path of ["/v1/jobs/x", "/v1/nothing"]) {
        const response = await h.request("GET", path, { token });
        expect(response.status).toBe(401);
        bodies.add(await response.text());
      }
    const fresh = await h.issue("claude");
    for (const token of [undefined, fresh]) {
      const response = await h.request("GET", "/admin/status", { token });
      expect(response.status).toBe(401);
      bodies.add(await response.text());
    }
    expect((await h.request("PUT", `/v1/uploads/${sha256("x")}`, { body: "x" })).status).toBe(401);
    expect(bodies.size).toBe(1);
  });

  test("an empty admin hash never matches", async () => {
    h.env.ADMIN_TOKEN_HASH = "";
    expect((await h.request("GET", "/admin/status")).status).toBe(401);
  });

  test("tokens are random, prefixed and stored only as hashes", async () => {
    expect(h.tokens.claude).toMatch(/^fgw_[A-Za-z0-9_-]{43}$/);
    const listing = await (await h.admin("GET", "/admin/tokens")).text();
    expect(listing).not.toContain("hash");
    expect(JSON.stringify(h.disk.db.query("SELECT * FROM tokens").all())).not.toContain(h.tokens.claude!);
  });

  test("a token cannot see, cancel or read jobs and uploads of another token", async () => {
    const id = await h.submit();
    for (const [method, path] of [["GET", ""], ["GET", "/logs"], ["POST", "/cancel"]] as const) {
      const foreign = await h.agent(method, `/v1/jobs/${id}${path}`, { label: "codex" });
      const missing = await h.agent(method, `/v1/jobs/job-missing${path}`, { label: "codex" });
      expect([foreign.status, await foreign.text()]).toEqual([404, await missing.text()]);
    }
    expect(h.row(id).state).toBe("queued");
    expect((await h.post({ job: "test", source: sha256("source") }, { label: "codex" })).status).toBe(404);
    expect(await h.job(id)).not.toHaveProperty("sandboxId");
  });

  test("the Worker does not forward internal paths", async () => {
    for (const path of ["/internal/tick", "/v1/../internal/tick", "//internal/tick", "/"])
      expect((await h.request("POST", path, { token: ADMIN_TOKEN })).status).toBe(404);
  });

  test("errors follow the Accept header and never echo request headers", async () => {
    const response = await h.agent("GET", "/v1/jobs/nope", { headers: { Accept: "text/plain", "X-Secret": "echo-me" } });
    expect(await response.text()).toBe("code=not_found\nmessage=Not found.\n");
  });

  test("a malformed provider key does not break the rest of the gateway", async () => {
    const gateway = new Gateway(h.disk.connect().state, { ...h.env, DAYTONA_API_KEY: "bad key" });
    const response = await gateway.fetch(new Request("https://x/admin/status", { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } }));
    expect(await response.json()).toMatchObject({ providers: { daytona: false } });
    const check = await gateway.fetch(new Request("https://x/admin/providers/check", { method: "POST", headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } }));
    const answer = await check.text();
    expect(JSON.parse(answer).providers).toEqual({ daytona: { keyId: sha256("bad key").slice(0, 16), ok: false, message: expect.stringContaining("malformed") } });
    expect(answer).not.toContain("bad key");
  });
});

describe("admin", () => {
  test("config is validated, stored and reported", async () => {
    expect(await (await h.admin("GET", "/admin/config")).json()).toEqual(testConfig());
    expect((await h.admin("PUT", "/admin/config", { images: {} })).status).toBe(400);
    expect(await status()).toEqual({
      version: "test",
      configured: true,
      providers: { daytona: true, modal: false, sail: false },
      preparedImages: { daytona: { node22: "img-node:22-bookworm" }, modal: {}, sail: {} },
      activeJobs: 0,
      unconfirmedCleanups: [],
    });
    const fresh = new Harness();
    expect((await fresh.admin("GET", "/admin/config")).status).toBe(404);
  });

  test("a passing outage while preparing images keeps the ready image", async () => {
    h.provider.fail("prepareImage");
    expect(await (await h.admin("POST", "/admin/images/prepare")).json()).toMatchObject({ providers: { daytona: { node22: { status: "pending" } } } });
    expect((await status()).preparedImages.daytona?.node22).toBeDefined();
    h.provider.images.node22 = { status: "failed", id: null, message: `no such image ${PROVIDER_KEY}` };
    const reply = await (await h.admin("POST", "/admin/images/prepare")).text();
    expect(reply).toContain("failed");
    expect(reply).not.toContain(PROVIDER_KEY);
  });

  test("lists jobs newest first and answers 404 for unknown ones", async () => {
    const first = await h.submit();
    const second = await h.submit();
    const { jobs } = (await (await h.admin("GET", "/admin/jobs")).json()) as { jobs: GatewayJob[] };
    expect(jobs.map((job) => job.id)).toEqual([second, first]);
    for (const action of ["cancel", "resolve"]) expect((await h.admin("POST", `/admin/jobs/nope/${action}`)).status).toBe(404);
    expect((await h.admin("DELETE", "/admin/tokens/nope")).status).toBe(404);
    expect((await h.admin("POST", "/admin/tokens", { label: "../x" })).status).toBe(400);
  });

  test("results disappear after 7 days", async () => {
    const id = await h.submit();
    await h.done(id);
    const finished = (await h.job(id)).finishedAt ?? 0;
    h.clock = finished + 7 * DAY - 1;
    expect((await h.agent("GET", `/v1/jobs/${id}`)).status).toBe(200);
    h.clock++;
    expect((await h.agent("GET", `/v1/jobs/${id}`)).status).toBe(404);
    await h.alarm();
    expect(h.disk.db.query("SELECT * FROM logs").all()).toEqual([]);
    expect(h.disk.db.query("SELECT * FROM jobs").all()).toEqual([]);
  });
});

describe("logs", () => {
  const run = async (pages: { text: string; gap?: boolean }[]) => {
    h.provider.scripts.x = { pages };
    const id = await h.submit("adhoc", { commands: ["x"] });
    await h.done(id);
    return id;
  };

  test("secrets split across pages are redacted", async () => {
    const github = `ghp_${"a1B2".repeat(9)}`;
    const text = `start\nkey ${PROVIDER_KEY} token ${github} end\n`;
    for (let cut = 6; cut < text.length; cut += 3) {
      h = await Harness.ready();
      const log = await h.logText(await run([{ text: text.slice(0, cut) }, { text: text.slice(cut) }]));
      expect(log).toBe("$ x\nstart\nkey [REDACTED] token [REDACTED_GH_TOKEN] end\n");
    }
  });

  test("a secret in an unfinished last line is held back, then redacted", async () => {
    h.provider.scripts.x = { duration: 30_000, pages: [{ text: `a\n${PROVIDER_KEY}` }] };
    const id = await h.submit("adhoc", { commands: ["x"] });
    await h.until(id, (row) => row.hold !== "");
    expect(await h.logText(id)).toBe("$ x\na\n");
    await h.cancel(id);
    expect(await h.logText(id)).toBe("$ x\na\n[REDACTED]\n");
    expect(h.row(id).hold).toBe("");
  });

  test("a gap is marked and drops the partial lines on both sides", async () => {
    const log = await h.logText(await run([{ text: "one\nprovider-key-" }, { text: "0123456789\ntwo\n", gap: true }]));
    expect(log).toBe("$ x\none\n[farcast: some output is missing here]\ntwo\n");
  });

  test("a line without an end is dropped whole instead of being cut", async () => {
    const log = await h.logText(await run([{ text: `${"z".repeat(70_000)}provider-` }, { text: "key-0123456789\nafter\n" }]));
    expect(log).toBe("$ x\n[farcast: a line longer than 64 KB was left out]\nafter\n");
  });

  test("the newest 4 MB are kept and the loss is reported", async () => {
    const line = `${"é".repeat(499)}\n`;
    const id = await run([...Array.from({ length: 12 }, () => ({ text: line.repeat(500) })), { text: "the end\n" }]);
    const body = (await (await h.agent("GET", `/v1/jobs/${id}/logs`)).json()) as GatewayLogsResponse;
    const text = body.chunks.map((chunk) => chunk.text).join("");
    expect(body.truncated).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(Buffer.byteLength(text)).toBeGreaterThan(3.8 * 1024 * 1024);
    expect(text).toEndWith("the end\n");
    const plain = await h.agent("GET", `/v1/jobs/${id}/logs`, { headers: { Accept: "text/plain" } });
    expect(await plain.text()).toStartWith("[farcast: older output was dropped");
  });

  test("after and tail page through the log", async () => {
    const id = await run([{ text: "1\n2\n" }, { text: "3\n4\n" }]);
    const get = async (query: string) => (await (await h.agent("GET", `/v1/jobs/${id}/logs${query}`)).json()) as GatewayLogsResponse;
    expect(await get("?after=2")).toEqual({ chunks: [{ seq: 3, text: "3\n4\n" }], next: 3, truncated: false });
    expect(await get("?after=3")).toEqual({ chunks: [], next: 3, truncated: false });
    expect(await get("?tail=2")).toEqual({ chunks: [{ seq: 3, text: "3\n4\n" }], next: 3, truncated: false });
    expect((await get("?tail=100")).chunks[0]?.text).toBe("$ x\n1\n2\n3\n4\n");
    const plain = await h.agent("GET", `/v1/jobs/${id}/logs?after=1`, { headers: { Accept: "text/plain" } });
    expect([plain.headers.get("X-Farcast-Next"), await plain.text()]).toEqual(["3", "1\n2\n3\n4\n"]);
    expect((await h.agent("GET", `/v1/jobs/${id}/logs?after=-1`)).status).toBe(400);
  });
});

test("the provider key never reaches a response, the database or an error log", async () => {
  h.provider.scripts.install = { exitCode: 1, pages: [{ text: `${PROVIDER_KEY}\n` }] };
  h.provider.fail("status", { kind: "rejected", message: `denied ${PROVIDER_KEY}` });
  await h.done(await h.submit());
  await h.done(await h.submit());
  for (const table of ["jobs", "logs", "meta"]) expect(JSON.stringify(h.disk.db.query(`SELECT * FROM ${table}`).all())).not.toContain(PROVIDER_KEY);
  expect(JSON.stringify(errors.mock.calls)).not.toContain(PROVIDER_KEY);
  expect(h.provider).toBeInstanceOf(FakeProvider);
});

describe("two providers", () => {
  const checks = async () => ((await (await h.admin("POST", "/admin/providers/check")).json()) as { providers: Record<string, unknown> }).providers;
  const prepare = async () => (await (await h.admin("POST", "/admin/images/prepare")).json()) as GatewayPrepareResponse;
  const keyId = (key: string) => sha256(key).slice(0, 16);

  beforeEach(async () => {
    h = await Harness.mixed();
  });

  test("each job runs on its own provider with that provider's image and key", async () => {
    const daytona = await h.submit("test");
    const modal = await h.submit("modal", { commands: ["x"] });
    expect(h.row(daytona)).toMatchObject({ provider: "daytona", image_id: "img-node:22-bookworm", provider_key: keyId(PROVIDER_KEY) });
    expect(h.row(modal)).toMatchObject({ provider: "modal", image_id: "im-modal", provider_key: keyId(MODAL_KEY) });
    await h.done(daytona);
    await h.done(modal);
    expect([(await h.job(daytona)).state, (await h.job(modal)).state]).toEqual(["passed", "passed"]);
    expect(h.provider.ran).toEqual(COMMANDS);
    expect(h.modal.ran).toEqual(["x"]);
    expect([h.provider.sandboxes.length, h.modal.sandboxes.length]).toEqual([1, 1]);
  });

  for (const [change, key] of [["replacing", "ak-newkey:as-newkey"], ["removing", undefined]] as const) {
    test(`${change} one provider's key leaves the other provider's jobs alone`, async () => {
      const daytona = await h.submit("test");
      const modal = await h.submit("modal", { commands: ["x"] });
      await h.until(modal, (row) => row.phase === "start");
      h.env.MODAL_TOKEN = key;
      h.restart();
      await h.done(daytona);
      expect(await h.job(daytona)).toMatchObject({ state: "passed", cleanup: "confirmed" });
      await h.until(modal, (row) => row.cleanup === "unconfirmed");
      expect(await h.job(modal)).toMatchObject({ state: "unknown", reason: expect.stringContaining("key changed") });
      expect((await status()).unconfirmedCleanups).toEqual([{ jobId: modal, provider: "modal", sandboxId: "sbx-1" }]);
    });
  }

  test("replacing the Daytona key leaves Modal jobs alone", async () => {
    const modal = await h.submit("modal", { commands: ["x"] });
    await h.until(modal, (row) => row.phase === "start");
    h.env.DAYTONA_API_KEY = "another-daytona-key";
    h.restart();
    await h.done(modal);
    expect(await h.job(modal)).toMatchObject({ state: "passed", cleanup: "confirmed" });
  });

  test("no job starts while the operator replaces an idle provider's key", async () => {
    const next = "ak-newkey:as-newkey";
    const request = (key: string) => h.admin("POST", "/admin/providers/pause", { provider: "modal", keyId: keyId(key) });
    const pause = async (key = next) => (await request(key)).json();
    const post = async () => (await h.post({ job: "modal", source: sha256("source"), commands: ["x"] })).status;
    await h.done(await h.submit("modal", { commands: ["x"] }));
    expect(await pause()).toEqual({ activeJobs: 0 });
    expect(await post()).toBe(503);
    await h.done(await h.submit("test"));
    // A repeated command goes on. Any other key has to wait, the current one too.
    const statuses = [];
    for (const key of [next, "ak-third:as-third", h.env.MODAL_TOKEN!]) statuses.push((await request(key)).status);
    expect(statuses).toEqual([200, 409, 409]);
    // A change that never comes does not block the provider for good.
    h.clock += 6 * MINUTE;
    await h.done(await h.submit("modal", { commands: ["x"] }));
    expect(await pause()).toEqual({ activeJobs: 0 });
    // Another key belongs to another account until its images are prepared there.
    h.env.MODAL_TOKEN = next;
    h.restart();
    expect((await status()).preparedImages.modal).toEqual({});
    expect(await post()).toBe(503);
    await prepare();
    expect(await post()).toBe(202);
    // An active job is only reported.
    expect(await pause("ak-third:as-third")).toEqual({ activeJobs: 1 });
    expect(await post()).toBe(202);
    // Storing the current key again blocks nothing.
    await Promise.all(h.disk.db.query<{ id: string }, []>("SELECT id FROM jobs").all().map(({ id }) => h.cancel(id)));
    while (h.disk.db.query("SELECT id FROM jobs WHERE phase != 'done'").get()) await h.alarm();
    expect(await pause()).toEqual({ activeJobs: 0 });
    expect(await post()).toBe(202);
    expect((await h.admin("POST", "/admin/providers/pause", { provider: "nope" })).status).toBe(400);
  });

  test("without a Modal key, Daytona keeps working and only Modal jobs are refused", async () => {
    delete h.env.MODAL_TOKEN;
    h.restart();
    expect((await prepare()).providers).toEqual({
      daytona: { node22: { status: "ready", id: "img-node:22-bookworm" } },
      modal: { node22: { status: "failed", id: null, message: "The gateway has no usable key for Modal." } },
    });
    const daytona = await h.submit("test");
    const refused = await h.post({ job: "modal", source: sha256("source"), commands: ["x"] });
    expect(refused.status).toBe(503);
    expect(await refused.text()).toContain("Modal");
    await h.done(daytona);
    expect((await h.job(daytona)).state).toBe("passed");
    expect(await checks()).toMatchObject({ daytona: { ok: true }, modal: { keyId: null, ok: false } });
    await h.admin("PUT", "/admin/config", testConfig());
    expect(Object.keys(await checks())).toEqual(["daytona"]);
    expect(Object.keys((await prepare()).providers)).toEqual(["daytona"]);
  });

  test("a malformed Modal key leaves Daytona working", async () => {
    const gateway = new Gateway(h.disk.connect().state, { ...h.env, DAYTONA_API_KEY: "dtn-0123456789abcdef", MODAL_TOKEN: "ak-only-the-id" });
    const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };
    const answer = (await (await gateway.fetch(new Request("https://x/admin/status", { headers }))).json()) as GatewayStatus;
    expect(answer.providers).toEqual({ daytona: true, modal: false, sail: false });
  });

  test("each provider prepares only the images its jobs use, and no result hides another", async () => {
    const config = mixedConfig();
    config.jobs.hidden!.image = "extra";
    await h.admin("PUT", "/admin/config", config);
    h.modal.images.node22 = { status: "failed", id: null, message: "no such tag" };
    let answer = await prepare();
    expect(answer.providers).toEqual({
      daytona: { node22: { status: "ready", id: "img-node:22-bookworm" }, extra: { status: "ready", id: "img-node:20-bookworm" } },
      modal: { node22: { status: "failed", id: null, message: "no such tag" } },
    });
    expect((await status()).preparedImages).toMatchObject({ daytona: { node22: "img-node:22-bookworm" }, modal: {} });
    h.provider.images.node22 = { status: "pending", id: null };
    answer = await prepare();
    expect([answer.providers.daytona?.node22?.status, answer.providers.modal?.node22?.status]).toEqual(["pending", "failed"]);
  });

  test("the Modal key and each half are redacted everywhere", async () => {
    // Shapes that the general patterns do not know, so only the stored value can mask them.
    for (const key of [MODAL_KEY, "ak-short1:as-short2"]) {
      h = await Harness.mixed();
      h.env.MODAL_TOKEN = key;
      h.restart();
      await prepare();
      const parts = [key, ...key.split(":")];
      const text = parts.map((part) => `<${part}>\n`).join("");
      h.modal.scripts.x = { exitCode: 1, pages: [{ text }] };
      h.modal.fail("verify", { kind: "auth", message: text });
      const answer = JSON.stringify(await checks());
      const id = await h.submit("modal", { commands: ["x"] });
      await h.done(id);
      h.modal.fail("create", { kind: "rejected", message: text });
      const refused = await h.submit("modal", { commands: ["x"] });
      await h.done(refused);
      expect((await h.job(refused)).reason).toContain("refused the sandbox");
      const seen = answer + (await h.logText(id)) + JSON.stringify([h.row(id), h.row(refused), errors.mock.calls]);
      expect(await h.logText(id)).toContain("<[REDACTED");
      for (const part of parts) expect(seen).not.toContain(part);
    }
  });
});

describe("an image that only the CLI can build", () => {
  const ID = "org_1:docker.io/library/node@sha256:1";
  const reference = "node:22-bookworm";
  const put = async (change: (config: GatewayConfig) => void = () => {}) => {
    const config = mixedConfig();
    config.jobs.sail = { ...config.jobs.adhoc!, provider: "sail" };
    config.tokens.claude!.jobs.push("sail");
    change(config);
    return h.admin("PUT", "/admin/config", config);
  };
  const prepare = async (built?: unknown) => {
    const response = await h.admin("POST", "/admin/images/prepare", built === undefined ? undefined : { built });
    return { status: response.status, body: (await response.json()) as GatewayPrepareResponse };
  };
  const stateOf = async (built?: unknown) => (await prepare(built)).body.providers.sail?.node22;

  beforeEach(async () => {
    h = await Harness.mixed();
    h.env.SAIL_API_KEY = SAIL_KEY;
    // As the real adapter answers.
    h.sail.prepareImage = async (_alias, _reference, _signal, id) =>
      id === undefined ? { status: "failed", id: null, message: "not built" }
        : id.startsWith("org_1:") ? { status: "ready", id } : { status: "failed", id: null, message: "another Sail organization" };
    h.restart();
    await put();
  });

  test("is not ready until it is handed over, and then stays ready without another hand-over", async () => {
    expect((await prepare()).body.providers).toMatchObject({ daytona: { node22: { status: "ready" } }, modal: { node22: { status: "ready" } }, sail: { node22: { status: "failed", message: "not built" } } });
    expect((await h.post({ job: "sail", source: sha256("source"), commands: ["x"] })).status).toBe(503);

    expect(await stateOf({ sail: { node22: { reference, id: ID } } })).toEqual({ status: "ready", id: ID });
    expect(await stateOf()).toEqual({ status: "ready", id: ID });
    // The Workers runtime turns a missing body into an empty stream.
    const empty = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    expect((await h.request("POST", "/admin/images/prepare", { token: ADMIN_TOKEN, body: empty })).status).toBe(200);
    expect((await status()).preparedImages.sail).toEqual({ node22: ID });
  });

  test("runs beside the other providers with its own image and key", async () => {
    await prepare({ sail: { node22: { reference, id: ID } } });
    const ids = [await h.submit("test"), await h.submit("sail", { commands: ["x"] })] as const;
    expect(h.row(ids[1])).toMatchObject({ provider: "sail", image_id: ID, provider_key: sha256(SAIL_KEY).slice(0, 16) });
    await h.until(ids[1], (row) => row.phase === "start");
    // Another provider's key changes, so only that provider's jobs lose their sandbox.
    h.env.MODAL_TOKEN = "ak-newkey:as-newkey";
    h.restart();
    for (const id of ids) await h.done(id);
    for (const id of ids) expect(await h.job(id)).toMatchObject({ state: "passed", cleanup: "confirmed" });
    expect([h.sail.ran, h.modal.ran]).toEqual([["x"], []]);
  });

  test("replacing its key leaves the other jobs alone", async () => {
    await prepare({ sail: { node22: { reference, id: ID } } });
    const daytona = await h.submit("test");
    const sail = await h.submit("sail", { commands: ["x"] });
    await h.until(sail, (row) => row.phase === "start");
    h.env.SAIL_API_KEY = `${SAIL_KEY}new`;
    h.restart();
    await h.done(daytona);
    expect((await h.job(daytona)).state).toBe("passed");
    await h.until(sail, (row) => row.cleanup === "unconfirmed");
    expect(await h.job(sail)).toMatchObject({ state: "unknown", reason: expect.stringContaining("key changed") });
  });

  test("a changed reference needs a new build", async () => {
    await prepare({ sail: { node22: { reference, id: ID } } });
    await put((config) => { config.images.node22 = "node:24"; });
    expect((await stateOf())?.status).toBe("failed");
    // Built before the job file changed.
    expect(await stateOf({ sail: { node22: { reference, id: ID } } })).toMatchObject({ status: "failed", message: expect.stringContaining("another reference") });
    expect((await h.post({ job: "sail", source: sha256("source"), commands: ["x"] })).status).toBe(503);
    expect((await stateOf({ sail: { node22: { reference: "node:24", id: ID } } }))?.status).toBe("ready");
  });

  test("a refused one does not replace the stored one", async () => {
    await prepare({ sail: { node22: { reference, id: ID } } });
    expect(await stateOf({ sail: { node22: { reference, id: "org_2:x" } } })).toMatchObject({ status: "failed", message: "another Sail organization" });
    expect((await status()).preparedImages.sail).toEqual({ node22: ID });
  });

  test("a hand-over of another shape is refused as a whole", async () => {
    for (const built of [
      null, [], "x", { sail: [] }, { sail: { node22: ID } }, { sail: { node22: { id: ID } } }, { sail: { node22: { reference, id: "" } } },
      { sail: { node22: { reference, id: 1 } } }, { sail: { node22: { reference, id: "x".repeat(1025) } } }, { daytona: { node22: { reference, id: "x" } } },
    ]) {
      expect([built, (await prepare(built)).status]).toEqual([built, 400]);
    }
    expect((await status()).preparedImages.sail).toEqual({});
    // An alias that no Sail job uses is ignored.
    expect((await prepare({ sail: { extra: { reference: "node:20-bookworm", id: ID } } })).body.providers.sail).not.toHaveProperty("extra");
  });
});
