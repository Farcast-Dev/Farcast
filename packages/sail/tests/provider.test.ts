import { expect, mock, test } from "bun:test";
import type { RunOptions } from "@sailresearch/sdk";
import type { ComputePlan } from "../../core/src/compute.ts";
import { SailComputeProvider } from "../src/index.ts";

const plan: ComputePlan = {
  provider: "sail",
  image: "node:22-slim",
  setup: "",
  files: ["pkg/index.ts"],
  excluded: [],
  envKeys: [],
  domains: ["registry.npmjs.org"],
  workdir: "pkg",
  timeoutSeconds: 120,
  cpu: { min: 4, max: 16 },
  memoryGiB: { min: 16, max: 32 },
  keepGoing: false,
};
const archive = import.meta.path;
const apiKey = "fake-sail-key";
const bytes = Buffer.from([0, 255, 1]);

function fake(...codes: number[]) {
  const write = mock(async () => {});
  const close = mock(async () => {});
  const read = mock(async (_path: string) => ({
    async *[Symbol.asyncIterator]() { yield bytes; },
    close,
  }));
  const terminate = mock(async () => {});
  const run = mock(async (_command: string[], _options: RunOptions) => ({
    exitCode: codes.shift() ?? 0,
    stdout: `${apiKey}\n`,
    stderr: "fake-env-value\n",
    stdoutTruncated: false,
    stderrTruncated: false,
  }));
  const create = mock(async (_plan: ComputePlan, _options: object) => ({
    fs: { write, readStream: read },
    run,
    terminate,
  }));
  const provider = new SailComputeProvider(() => ({ apiKey, create }));
  return { provider, create, run, read, write, terminate, close };
}

test("configuration is local and fails closed when the binding or key is missing", () => {
  const { provider, create } = fake();
  expect(provider.configured()).toBe(true);
  expect(create).not.toHaveBeenCalled();
  expect(new SailComputeProvider(() => ({ create })).configured()).toBe(false);
  expect(
    new SailComputeProvider(() => {
      throw new Error("missing binding");
    }).configured(),
  ).toBe(false);
});

test("sets the host policy and lifetime, redacts both streams and fetches binary files after success", async () => {
  const { provider, create, run, read, write, terminate, close } = fake();
  const logs: string[] = [];
  const onFile = mock(async (file: string, stream: AsyncIterable<Uint8Array> | null) => {
    expect(file).toBe("out/test.bin");
    expect(await Array.fromAsync(stream!)).toEqual([bytes]);
    return true;
  });
  const result = await provider.run(
    { ...plan, fetch: ["out/test.bin"] },
    archive,
    ["build", "test"],
    (line) => logs.push(line),
    { VALUE: "fake-env-value" },
    onFile,
  );
  expect(result.map((step) => step.exitCode)).toEqual([0, 0]);
  expect(create.mock.calls[0]![1]).toMatchObject({
    egressPolicy: { allowlist: plan.domains },
    maxLifetimeSeconds: 150,
    visibility: "private",
    vcpuCount: 16,
    memoryLimitGib: 32,
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[1]![0]).toEqual(["sh", "-c", "build"]);
  expect(run.mock.calls[1]![1]).toMatchObject({ cwd: "/work/pkg", env: { VALUE: "fake-env-value" } });
  expect(JSON.stringify(run.mock.calls)).not.toContain(apiKey);
  expect(logs).toHaveLength(4);
  expect(logs.join("")).not.toContain(apiKey);
  expect(logs.join("")).not.toContain("fake-env-value");
  expect(read).toHaveBeenCalledWith("/work/pkg/out/test.bin");
  expect(onFile).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(terminate).toHaveBeenCalledTimes(1);
});

for (const keepGoing of [true, false]) {
  test(`no hosts disables networking; failed steps suppress all fetches (keepGoing=${keepGoing})`, async () => {
    const { provider, create, read, terminate } = fake(0, 2, 0);
    const result = await provider.run(
      { ...plan, domains: [], keepGoing, fetch: ["file"] },
      archive,
      ["first", "second"],
      () => {},
      {},
      async () => true,
    );
    expect(create.mock.calls[0]![1]).toMatchObject({ egressPolicy: { no_network: true } });
    expect(result.map((step) => step.exitCode)).toEqual(keepGoing ? [2, 0] : [2]);
    expect(read).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledTimes(1);
  });
}

test("rejects unsupported requests before creating resources", async () => {
  const { provider, create } = fake();
  for (const overrides of [
    { domains: ["*.example.com"] },
    { fetch: ["../file"] },
    { fetch: ["/etc/passwd"] },
  ]) {
    await expect(
      provider.run(
        { ...plan, ...overrides },
        archive,
        ["test"],
        () => {},
        {},
        async () => true,
      ),
    ).rejects.toMatchObject({ code: "USAGE_ERROR" });
  }
  expect(create).not.toHaveBeenCalled();
});

test("failed file check prevents read and still terminates", async () => {
  const { provider, read, terminate } = fake(0, 0, 1);
  const save = mock(async () => false);
  const steps = await provider.run(
      { ...plan, fetch: ["link"] },
      archive,
      ["build"],
      () => {},
      {},
      save,
    );
  expect(steps[0]?.exitCode).toBe(0);
  expect(save).toHaveBeenCalledWith("link", null);
  expect(read).not.toHaveBeenCalled();
  expect(terminate).toHaveBeenCalledTimes(1);
});

test("redacts errors and reports failed cleanup alongside the command error", async () => {
  const { provider, run, terminate } = fake();
  run.mockRejectedValueOnce(new Error(`upload failed ${apiKey}`));
  terminate.mockRejectedValueOnce(new Error(apiKey));
  await expect(provider.run(plan, archive, ["test"], () => {})).rejects.toThrow(
    /upload failed \[REDACTED.*Could not confirm Sailbox termination/,
  );
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} during creation reports cancellation and terminates a late box`, async () => {
    const { create, terminate, write } = fake();
    const logs: string[] = [];
    const listeners = process.listenerCount(signal);
    const provider = new SailComputeProvider(() => ({
      apiKey,
      async create(plan, options) {
        process.emit(signal);
        return create(plan, options);
      },
    }));
    await expect(provider.run(plan, archive, ["build"], line => logs.push(line))).rejects.toThrow("interrupted");
    expect(logs[0]).toContain("Cancellation pending");
    expect(write).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(process.listenerCount(signal)).toBe(listeners);
  });
}

test("failed creation redacts credentials and removes signal handlers", async () => {
  const { provider, create, terminate } = fake();
  const listeners = process.listenerCount("SIGINT");
  create.mockRejectedValueOnce(new Error(`creation failed ${apiKey}`));
  await expect(provider.run(plan, archive, ["build"], () => {})).rejects.toThrow("creation failed [REDACTED]");
  expect(terminate).not.toHaveBeenCalled();
  expect(process.listenerCount("SIGINT")).toBe(listeners);
});

test("capacity and earlier commands consume the deadline; timeout and truncation are reported", async () => {
  let now = 0;
  const { create, terminate } = fake(0, 0, 124);
  const budgets: number[] = [];
  const provider = new SailComputeProvider(() => ({
    apiKey,
    async create(plan, options) {
      const box = await create(plan, options);
      return {
        ...box, expiresAt: new Date(130_000),
        async run(cmd, opts) {
          budgets.push(opts.timeoutSeconds!);
          now += 10_000;
          const result = await box.run(cmd, opts);
          return { ...result, stdoutTruncated: result.exitCode === 124 };
        },
      };
    },
  }), () => now);
  const logs: string[] = [];
  const steps = await provider.run(plan, archive, ["build", "test"], line => logs.push(line));
  expect(budgets).toEqual([100, 90, 80]);
  expect(steps.map(s => s.exitCode)).toEqual([0, 124]);
  expect(logs).toContain("[Sail truncated command output]");
  expect(terminate).toHaveBeenCalledTimes(1);
});
