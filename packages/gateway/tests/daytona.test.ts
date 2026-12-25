import { afterEach, describe, expect, test } from "bun:test";
import { createDaytonaProvider } from "../src/daytona.ts";
import { ProviderError, type SandboxSpec } from "../src/provider.ts";

const KEY = "dtn_super_secret_key";
const BOX = "sbx_1";
const API = "https://api.daytona.com";
const TOOLBOX = `https://proxy.example.com/toolbox/${BOX}`;
const signal = new AbortController().signal;

const spec: SandboxSpec = {
  jobId: "job-1",
  imageId: "img_1",
  cpu: 4,
  memoryGiB: 8,
  network: ["registry.npmjs.org", "GitHub.com."],
  env: { NODE_ENV: "test" },
  maxLifetimeSeconds: 1800,
};

interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}
type Reply = Response | Error | ((call: Call) => Response | Promise<Response>);

/** Replies are used in order, so an unexpected or missing request fails the test. */
function setup(...replies: Reply[]) {
  const calls: Call[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = init?.body;
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
    };
    calls.push(call);
    expect(call.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBe(signal);
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected request ${call.method} ${call.url}`);
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(call) : reply;
  };
  const provider = createDaytonaProvider({ apiKey: KEY, fetch: Object.assign(fake, { preconnect: () => {} }) });
  return { provider, calls };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const fail = (status: number, code: string, message = "nope", extra = {}) =>
  json({ code, message, source: "DAYTONA_API", ...extra }, status);

const lifecycle = { timeout_seconds: 1800, on_timeout: "delete", timeout_at: "2026-12-24T12:00:00Z", wake_on_request: false };
const sandbox = (extra = {}) =>
  json({ id: BOX, status: "running", toolbox_proxy_url: "https://proxy.example.com/toolbox/", lifecycle_policy: lifecycle, ...extra });
const rules = (extra = {}) => ({
  version: 2, block_all: true, allow_cidrs: [], allow_domains: ["registry.npmjs.org", "github.com"], ...extra,
});
const policy = (extra = {}) =>
  json({ desired: rules(), applied: rules(), desired_revision: 1, applied_revision: 1, status: "applied", error: null, ...extra });
const process = (extra = {}) => ({ id: "p_1", tag: "build", name: "build", state: "running", truncatedHead: false, ...extra });
const list = (...items: unknown[]) => json({ items });
const page = (extra = {}) => json({ frames: [], nextCursor: "", eof: false, truncatedHead: false, ...extra });
const frame = (data: string, channel = "stdout") => ({ data, channel, cursor: "c", timestamp: 1 });

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected a ProviderError");
}

describe("prepareImage", () => {
  test("creates a missing image and then reads it by the same name", async () => {
    const { provider, calls } = setup(
      fail(404, "IMAGE_NOT_FOUND"),
      json({ id: "img_1", status: "pending" }, 202),
      json({ id: "img_1", status: "ready" }),
    );
    expect(await provider.prepareImage("node 22", "node:22", signal)).toEqual({ status: "pending", id: "img_1" });
    expect(await provider.prepareImage("node 22", "node:22", signal)).toEqual({ status: "ready", id: "img_1" });
    const name = String(calls[0]?.url).split("/").pop();
    expect(name).toMatch(/^farcast-node-22-[0-9a-f]{16}$/);
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", `${API}/images/${name}`],
      ["POST", `${API}/images`],
      ["GET", `${API}/images/${name}`],
    ]);
    expect(calls[1]?.body).toEqual({ name, source: { type: "registry", ref: "node:22" } });
  });

  test("another reference gets another name", async () => {
    const { provider, calls } = setup(json({ id: "a", status: "ready" }), json({ id: "b", status: "ready" }));
    await provider.prepareImage("node", "node:22", signal);
    await provider.prepareImage("node", "node:24", signal);
    expect(calls[0]?.url).not.toBe(calls[1]?.url);
  });

  test("reports a failed image without restarting it, and a refused one without an ID", async () => {
    const { provider, calls } = setup(
      json({ id: "img_1", status: "failed", error: "manifest unknown" }),
      fail(404, "NOT_FOUND"),
      fail(400, "BAD_REQUEST", "bad ref"),
    );
    const failed = await provider.prepareImage("node", "node:nope", signal);
    expect(failed).toMatchObject({ status: "failed", id: "img_1" });
    expect(failed).toHaveProperty("message", expect.stringContaining("manifest unknown"));
    expect(calls).toHaveLength(1);
    expect(await provider.prepareImage("node", "::", signal)).toMatchObject({ status: "failed", id: null });
  });
});

describe("create", () => {
  test("sends the exact request and ignores the one-time access token", async () => {
    const { provider, calls } = setup(json({ id: BOX, status: "pending", access_token: "one-time" }, 202));
    expect(await provider.create(spec, signal)).toEqual({ sandboxId: BOX });
    expect(calls[0]).toMatchObject({ method: "POST", url: `${API}/sandboxes` });
    expect(calls[0]?.body).toEqual({
      image: "img_1",
      cpu: 2,
      cores_max: 2,
      memory_mib: 8192,
      memory_max_mib: 8192,
      persistent: false,
      spot: false,
      ports: [],
      env: { NODE_ENV: "test" },
      labels: { "farcast-job": "job-1" },
      idempotency_key: "job-1",
      wait_seconds: 0,
      create_timeout_seconds: 600,
      lifecycle_policy: { timeout_seconds: 1800, on_timeout: "delete", idle_expiry_seconds: -1 },
      network_policy: { block_all: true, allow_cidrs: [], allow_domains: ["github.com", "registry.npmjs.org"] },
    });
  });

  test("an empty network list blocks everything", async () => {
    const { provider, calls } = setup(json({ id: BOX, status: "pending" }, 202));
    await provider.create({ ...spec, network: [], cpu: 1, memoryGiB: 0.5 }, signal);
    expect(calls[0]?.body).toMatchObject({
      network_policy: { block_all: true, allow_cidrs: [] }, cpu: 0.5, cores_max: 0.5, memory_mib: 512, memory_max_mib: 512,
    });
    expect(calls[0]?.body).not.toHaveProperty("network_policy.allow_domains");
  });

  test("a replay returns the same sandbox even when it is already deleted", async () => {
    const { provider } = setup(
      new Error("socket closed"),
      json({ id: BOX, status: "deleted", access_token: null }, 202),
    );
    expect((await rejection(provider.create(spec, signal))).kind).toBe("retryable");
    expect(await provider.create(spec, signal)).toEqual({ sandboxId: BOX });
  });

  const invalid: Record<string, Record<string, unknown>> = {
    "no network policy": { network: undefined },
    "no lifetime": { maxLifetimeSeconds: undefined },
    "zero lifetime": { maxLifetimeSeconds: 0 },
    "lifetime over a day": { maxLifetimeSeconds: 86_401 },
    wildcard: { network: ["*.example.com"] },
    "IP address": { network: ["1.1.1.1"] },
    "single label": { network: ["localhost"] },
    URL: { network: ["https://example.com"] },
    "fractional vCPU": { cpu: 1.5 },
    "too little memory": { memoryGiB: 0.25 },
  };
  for (const [name, change] of Object.entries(invalid)) {
    test(`refuses before any request: ${name}`, async () => {
      const { provider, calls } = setup();
      expect((await rejection(provider.create(Object.assign({ ...spec }, change), signal))).kind).toBe("rejected");
      expect(calls).toHaveLength(0);
    });
  }

  const outcomes: [string, Reply, ProviderError["kind"]][] = [
    ["network failure", new Error("reset"), "retryable"],
    ["500", fail(500, "INTERNAL_SERVER_ERROR"), "retryable"],
    ["503 with HTML", new Response("<html>", { status: 503 }), "retryable"],
    ["429", fail(429, "RATE_LIMITED"), "retryable"],
    ["redirect", new Response(null, { status: 302 }), "retryable"],
    ["unreadable success", new Response("oops", { status: 202 }), "retryable"],
    ["success without an ID", json({ status: "pending" }, 202), "retryable"],
    ["400", fail(400, "BAD_REQUEST"), "rejected"],
    ["402", fail(402, "ORG_SUSPENDED"), "rejected"],
    ["404 image", fail(404, "IMAGE_NOT_FOUND"), "rejected"],
    ["401", fail(401, "UNAUTHORIZED"), "auth"],
    ["403", fail(403, "FORBIDDEN"), "auth"],
    ["409 reused key", fail(409, "IDEMPOTENCY_KEY_REUSED"), "retryable"],
    ["409 conflict", fail(409, "CONFLICT"), "retryable"],
    ["409 image not ready", fail(409, "IMAGE_NOT_READY"), "retryable"],
    ["409 image failed", fail(409, "IMAGE_BUILD_FAILED"), "rejected"],
  ];
  for (const [name, reply, kind] of outcomes) {
    test(`${name} is ${kind}`, async () => {
      expect((await rejection(setup(reply).provider.create(spec, signal))).kind).toBe(kind);
    });
  }
});

describe("status", () => {
  test("ready only with the exact applied policy, in any order", async () => {
    const { provider, calls } = setup(sandbox(), policy());
    expect(await provider.status(BOX, spec, signal)).toEqual({ status: "ready" });
    expect(calls.map((call) => call.url)).toEqual([`${API}/sandboxes/${BOX}`, `${API}/sandboxes/${BOX}/network-policy`]);
  });

  test("accepts a null, missing or empty domain list only for a blocked network", async () => {
    for (const allow_domains of [null, undefined, []]) {
      const blocked = rules({ allow_domains });
      const { provider } = setup(sandbox(), policy({ desired: blocked, applied: blocked }), sandbox(), policy({ desired: blocked, applied: blocked }));
      expect(await provider.status(BOX, { ...spec, network: [] }, signal)).toEqual({ status: "ready" });
      expect((await provider.status(BOX, spec, signal)).status).toBe("policy_mismatch");
    }
  });

  test("boot states are pending, ended ones are gone, unknown ones never ready", async () => {
    for (const status of ["queued", "pending", "assigned", "booting", "something-new"]) {
      expect(await setup(sandbox({ status })).provider.status(BOX, spec, signal)).toEqual({ status: "pending" });
    }
    for (const status of ["stopping", "stopped", "deleting", "deleted", "failed", "lost"]) {
      const result = await setup(sandbox({ status, error: "host lost" })).provider.status(BOX, spec, signal);
      expect(result).toMatchObject({ status: "gone", message: expect.stringContaining("host lost") });
    }
    expect((await setup(fail(404, "NOT_FOUND")).provider.status(BOX, spec, signal)).status).toBe("gone");
    expect((await setup(sandbox(), fail(404, "NOT_FOUND")).provider.status(BOX, spec, signal)).status).toBe("gone");
  });

  const policies: [string, Record<string, unknown>, string][] = [
    ["still pending", { status: "pending", applied: null, applied_revision: null }, "pending"],
    ["no status", { status: undefined }, "pending"],
    ["older revision applied", { applied_revision: 0 }, "pending"],
    ["no revisions", { applied_revision: undefined, desired_revision: undefined }, "pending"],
    ["failed", { status: "failed", applied: null, error: "nested entry" }, "policy_mismatch"],
    ["open", { desired: null, applied: null }, "policy_mismatch"],
    ["applied is missing", { applied: undefined }, "policy_mismatch"],
    ["extra host", { applied: rules({ allow_domains: ["registry.npmjs.org", "github.com", "evil.com"] }) }, "policy_mismatch"],
    ["extra desired host", { desired: rules({ allow_domains: ["*.github.com"] }), status: "pending" }, "policy_mismatch"],
    ["missing host", { applied: rules({ allow_domains: ["github.com"] }) }, "policy_mismatch"],
    ["extra CIDR", { applied: rules({ allow_cidrs: ["1.1.1.1/32"] }) }, "policy_mismatch"],
    ["CIDRs missing", { applied: rules({ allow_cidrs: undefined }) }, "policy_mismatch"],
    ["not blocking", { applied: rules({ block_all: false }) }, "policy_mismatch"],
    ["blocking unknown", { applied: rules({ block_all: undefined }) }, "policy_mismatch"],
    ["proxy", { applied: rules({ outbound_proxy: { url: "https://p.example.com" } }) }, "policy_mismatch"],
    ["passthrough hosts", { applied: rules({ passthrough_domains: ["github.com"] }) }, "policy_mismatch"],
    ["newer format", { applied: rules({ version: 5 }) }, "policy_mismatch"],
  ];
  for (const [name, change, expected] of policies) {
    test(`network policy ${name} is ${expected}`, async () => {
      expect((await setup(sandbox(), policy(change)).provider.status(BOX, spec, signal)).status as string).toBe(expected);
    });
  }

  test("requires the enforced lifetime", async () => {
    for (const change of [{ timeout_seconds: 3600 }, { timeout_seconds: null }, { on_timeout: "stop" }]) {
      const { provider } = setup(sandbox({ lifecycle_policy: { ...lifecycle, ...change } }));
      expect((await provider.status(BOX, spec, signal)).status).toBe("policy_mismatch");
    }
    expect((await setup(sandbox({ lifecycle_policy: null })).provider.status(BOX, spec, signal)).status).toBe("pending");
  });
});

describe("findByJob", () => {
  test("follows pages, checks labels and leaves out deleted sandboxes", async () => {
    const labels = { "farcast-job": "job-1" };
    const { provider, calls } = setup(
      json({ sandboxes: [{ id: "a", status: "running", labels }, { id: "x", status: "running", labels: {} }], next_cursor: "n1" }),
      json({ sandboxes: [{ id: "b", status: "failed", labels }, { id: "c", status: "deleted", labels }], next_cursor: null }),
    );
    expect(await provider.findByJob("job-1", signal)).toEqual(["a", "b"]);
    const urls = calls.map((call) => new URL(call.url));
    expect(urls[0]?.pathname).toBe("/sandboxes/search");
    expect(urls[0]?.searchParams.get("labels")).toBe('{"farcast-job":"job-1"}');
    expect(urls[0]?.searchParams.get("cursor")).toBeNull();
    expect(urls[1]?.searchParams.get("cursor")).toBe("n1");
  });

  test("never reports an incomplete search as empty", async () => {
    const loop = () => json({ sandboxes: [], next_cursor: "same" });
    expect((await rejection(setup(loop, loop).provider.findByJob("j", signal))).kind).toBe("retryable");
    expect((await rejection(setup(json({})).provider.findByJob("j", signal))).kind).toBe("retryable");
  });
});

describe("upload", () => {
  const chunks = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
  const receive = async (call: Call) => {
    if (!(call.body instanceof ReadableStream)) throw new Error("the body is not a stream");
    const bytes = await new Response(call.body).arrayBuffer();
    expect(call.headers.get("content-length")).toBe(String(bytes.byteLength));
    const form = await new Response(bytes, { headers: { "Content-Type": call.headers.get("content-type") ?? "" } }).formData();
    expect(await (form.get("file") as File).text()).toBe("hello world");
    return new Response(null, { status: 200 });
  };
  const globals = globalThis as { FixedLengthStream?: unknown };
  afterEach(() => {
    delete globals.FixedLengthStream;
  });

  test("streams one multipart file with its exact length", async () => {
    const { provider, calls } = setup(sandbox(), receive);
    await provider.upload(BOX, "/work/a b.tgz", chunks("hello ", "world"), 11, signal);
    expect(calls[1]).toMatchObject({ method: "POST", url: `${TOOLBOX}/files/upload?path=%2Fwork%2Fa+b.tgz&atomic=true` });
  });

  test("uses the Workers fixed-length stream when there is one", async () => {
    const lengths: number[] = [];
    globals.FixedLengthStream = class extends TransformStream<Uint8Array, Uint8Array> {
      constructor(length: number) {
        super();
        lengths.push(length);
      }
    };
    const { provider, calls } = setup(sandbox(), receive);
    await provider.upload(BOX, "/a", chunks("hello world"), 11, signal);
    expect(lengths).toEqual([Number(calls[1]?.headers.get("content-length"))]);
  });

  test("a wrong size breaks the request instead of storing a bad file", async () => {
    for (const size of [10, 12]) {
      const { provider } = setup(sandbox(), receive);
      expect((await rejection(provider.upload(BOX, "/a", chunks("hello ", "world"), size, signal))).kind).toBe("retryable");
    }
  });

  test("refuses a relative path", async () => {
    expect((await rejection(setup().provider.upload(BOX, "a", chunks(), 0, signal))).kind).toBe("rejected");
  });
});

describe("start", () => {
  const spawn = { name: "build", command: "pnpm test", cwd: "/work", timeoutSeconds: 60 };

  test("starts a detached, named, non-login shell command", async () => {
    const { provider, calls } = setup(sandbox(), list(), json(process(), 201));
    await provider.start(BOX, spawn, signal);
    expect(calls[1]?.url).toBe(`${TOOLBOX}/processes?tag=build&state=all`);
    expect(calls[2]).toMatchObject({ method: "POST", url: `${TOOLBOX}/processes` });
    expect(calls[2]?.body).toEqual({
      kind: "exec", shellCommand: expect.stringMatching(/^mkdir '\/tmp\/farcast-claim-build' .*\npnpm test$/), login: false, stdin: "closed", cwd: "/work",
      name: "build", tag: "build", keepLogs: "until_cleanup", timeoutMs: 60_000,
    });
  });

  test("a duplicate request that arrives late does not run the command again", async () => {
    const { provider, calls } = setup(sandbox(), list(), json(process(), 201));
    const name = `test-${crypto.randomUUID()}`;
    await provider.start(BOX, { ...spawn, name, command: "echo ran; exit 3" }, signal);
    const { shellCommand } = calls[2]?.body as { shellCommand: string };
    const run = () => Bun.spawnSync(["sh", "-c", shellCommand]);
    try {
      const first = run();
      expect([first.exitCode, first.stdout.toString()]).toEqual([3, "ran\n"]);
      const second = run();
      expect([second.exitCode, second.stdout.toString()]).toEqual([125, ""]);
    } finally {
      Bun.spawnSync(["rmdir", `/tmp/farcast-claim-${name}`]);
    }
  });

  test("the first of two records decides the result", async () => {
    const { provider } = setup(sandbox(), list(
      process({ id: "late", createdAt: "2026-01-01T00:01:00Z", state: "terminal", reason: "exited", exitCode: 125 }),
      process({ createdAt: "2026-01-01T00:00:00Z", state: "terminal", reason: "exited", exitCode: 0 }),
    ));
    expect(await provider.inspect(BOX, "build", signal)).toEqual({ state: "exited", exitCode: 0 });
  });

  test("NAME_CONFLICT is success, another conflict is not", async () => {
    await setup(sandbox(), list(), fail(409, "NAME_CONFLICT")).provider.start(BOX, spawn, signal);
    const error = await rejection(setup(sandbox(), list(), fail(409, "SANDBOX_NOT_RUNNING")).provider.start(BOX, spawn, signal));
    expect(error.kind).toBe("retryable");
  });

  test("a replay after a lost response does not run a finished process again", async () => {
    const { provider, calls } = setup(
      sandbox(), list(), new Error("reset"), list(process({ state: "terminal", reason: "exited", exitCode: 0, name: null })),
    );
    expect((await rejection(provider.start(BOX, spawn, signal))).kind).toBe("retryable");
    await provider.start(BOX, spawn, signal);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  test("refuses a missing timeout and unusable names", async () => {
    for (const change of [{ timeoutSeconds: 0 }, { name: "a/b" }, { name: ".." }, { name: "entrypoint" }]) {
      const { provider, calls } = setup();
      expect((await rejection(provider.start(BOX, { ...spawn, ...change }, signal))).kind).toBe("rejected");
      expect(calls).toHaveLength(0);
    }
  });
});

describe("inspect", () => {
  const states: [Record<string, unknown>, unknown][] = [
    [{ state: "starting" }, { state: "running" }],
    [{ state: "running" }, { state: "running" }],
    [{ state: "terminal", reason: "exited", exitCode: 0 }, { state: "exited", exitCode: 0 }],
    [{ state: "terminal", reason: "exited", exitCode: 7 }, { state: "exited", exitCode: 7 }],
    [{ state: "terminal", reason: "timed_out", signal: "SIGKILL" }, { state: "timed_out" }],
    [{ state: "terminal", reason: "signaled", signal: "SIGKILL" }, { state: "exited", exitCode: 137 }],
    [{ state: "terminal", reason: "signaled", signal: "TERM", exitCode: 0 }, { state: "exited", exitCode: 143 }],
    [{ state: "terminal", reason: "signaled" }, { state: "lost", message: expect.any(String) }],
    [{ state: "terminal", reason: "exited" }, { state: "lost", message: expect.any(String) }],
    [{ state: "terminal", exitCode: 0 }, { state: "lost", message: expect.any(String) }],
    [{ state: "terminal", reason: "lost", exitCode: 0 }, { state: "lost", message: expect.any(String) }],
    [{ state: "terminal", reason: "failed" }, { state: "lost", message: expect.any(String) }],
  ];
  for (const [change, expected] of states) {
    test(`maps ${JSON.stringify(change)}`, async () => {
      expect(await setup(sandbox(), list(process(change))).provider.inspect(BOX, "build", signal)).toEqual(expected as never);
    });
  }

  test("null only when the list does not hold the process", async () => {
    expect(await setup(sandbox(), list(process({ tag: "other" }))).provider.inspect(BOX, "build", signal)).toBeNull();
    expect((await rejection(setup(sandbox(), json({})).provider.inspect(BOX, "build", signal))).kind).toBe("retryable");
    expect((await rejection(setup(sandbox(), list(process({ state: "new" }))).provider.inspect(BOX, "build", signal))).kind).toBe("retryable");
  });

  test("refuses a toolbox URL that is not plain HTTPS", async () => {
    const { provider, calls } = setup(sandbox({ toolbox_proxy_url: "http://proxy.example.com" }));
    await rejection(provider.inspect(BOX, "build", signal));
    expect(calls).toHaveLength(1);
  });
});

describe("logs", () => {
  test("reads both channels by process ID and continues from the cursor after a restart", async () => {
    const first = setup(sandbox(), list(process()), page({ frames: [frame("a 世"), frame("err\n", "stderr"), frame("{}", "setup")], nextCursor: "c3" }));
    expect(await first.provider.logs(BOX, "build", null, signal)).toEqual({ text: "a 世err\n", cursor: "c3", more: true, gap: false });
    expect(first.calls[2]?.url).toBe(`${TOOLBOX}/processes/p_1/logs?limit=500&encoding=text`);

    // A character split between pages arrives whole in the later one. An old truncation is not a new gap.
    const second = setup(sandbox(), list(process()), page({ frames: [frame("界\n")], nextCursor: "c4", eof: true, truncatedHead: true }), page({ nextCursor: "c4" }));
    expect(await second.provider.logs(BOX, "build", "c3", signal)).toEqual({ text: "界\n", cursor: "c4", more: false, gap: false });
    expect(second.calls[2]?.url).toEndWith("&cursor=c3");
    expect(await second.provider.logs(BOX, "build", "c4", signal)).toEqual({ text: "", cursor: "c4", more: false, gap: false });
    expect(second.calls).toHaveLength(4);
  });

  test("a truncated head is a gap when reading from the start", async () => {
    const { provider } = setup(sandbox(), list(process()), page({ frames: [frame("tail")], nextCursor: "c9", eof: true, truncatedHead: true }));
    expect(await provider.logs(BOX, "build", null, signal)).toMatchObject({ text: "tail", gap: true });
  });

  test("an expired cursor resumes at the first available one and reports the gap", async () => {
    const { provider, calls } = setup(
      sandbox(), list(process()),
      fail(409, "CURSOR_EXPIRED", "evicted", { firstAvailableCursor: "c50" }),
      page({ frames: [frame("later")], nextCursor: "c51", eof: true }),
    );
    expect(await provider.logs(BOX, "build", "c1", signal)).toEqual({ text: "later", cursor: "c51", more: false, gap: true });
    expect(calls[3]?.url).toEndWith("&cursor=c50");
  });

  test("falls back to the process record, and moves on when the position expires again", async () => {
    const { provider } = setup(
      sandbox(), list(process()),
      fail(409, "CURSOR_EXPIRED"), list(process({ firstAvailableCursor: "c50" })),
      fail(409, "CURSOR_EXPIRED", "evicted", { firstAvailableCursor: "c60" }),
    );
    expect(await provider.logs(BOX, "build", "c1", signal)).toEqual({ text: "", cursor: "c60", more: true, gap: true });
  });

  test("rejects a missing process and malformed pages", async () => {
    expect((await rejection(setup(sandbox(), list()).provider.logs(BOX, "build", null, signal))).kind).toBe("rejected");
    for (const bad of [{ frames: null }, { frames: [{ data: 1, channel: "stdout" }] }, { eof: "no" }, { nextCursor: 1 }]) {
      const { provider } = setup(sandbox(), list(process()), page(bad));
      expect((await rejection(provider.logs(BOX, "build", null, signal))).kind).toBe("retryable");
    }
  });
});

describe("destroy and isGone", () => {
  test("deletes and accepts an already deleted sandbox", async () => {
    const { provider, calls } = setup(json({ id: BOX, status: "deleting" }, 202), fail(404, "NOT_FOUND"));
    await provider.destroy(BOX, signal);
    await provider.destroy(BOX, signal);
    expect(calls[0]).toMatchObject({ method: "DELETE", url: `${API}/sandboxes/${BOX}` });
  });

  test("a conflict, an unexplained 404 and an auth error are not success", async () => {
    expect((await rejection(setup(fail(409, "CONFLICT")).provider.destroy(BOX, signal))).kind).toBe("retryable");
    expect((await rejection(setup(new Response("", { status: 404 })).provider.destroy(BOX, signal))).kind).toBe("retryable");
    expect((await rejection(setup(fail(401, "UNAUTHORIZED")).provider.destroy(BOX, signal))).kind).toBe("auth");
  });

  test("gone needs a definitive answer", async () => {
    expect(await setup(fail(404, "NOT_FOUND")).provider.isGone(BOX, signal)).toBe(true);
    expect(await setup(sandbox({ status: "deleted" })).provider.isGone(BOX, signal)).toBe(true);
    for (const status of ["running", "deleting", "failed", "lost"]) {
      expect(await setup(sandbox({ status })).provider.isGone(BOX, signal)).toBe(false);
    }
    for (const status of [401, 403]) {
      expect((await rejection(setup(fail(status, "NOT_FOUND")).provider.isGone(BOX, signal))).kind).toBe("auth");
    }
    expect((await rejection(setup(new Response("<html>", { status: 404 })).provider.isGone(BOX, signal))).kind).toBe("retryable");
    expect((await rejection(setup(sandbox({ id: "other", status: "deleted" })).provider.isGone(BOX, signal))).kind).toBe("retryable");
  });

  test("an empty or dotted ID never reaches the collection", async () => {
    for (const id of ["", ".", ".."]) {
      const { provider, calls } = setup();
      await rejection(provider.destroy(id, signal));
      await rejection(provider.isGone(id, signal));
      expect(calls).toHaveLength(0);
    }
  });
});

describe("secrets", () => {
  test("errors never hold the key, a token or a long body", async () => {
    const replies: Reply[] = [
      new Error(`cannot send Bearer ${KEY}`),
      fail(400, "BAD_REQUEST", `bad key ${KEY} ${"x".repeat(5000)}`),
      new Response(`<html>${KEY}`, { status: 500 }),
      json({ access_token: "one-time-token" }, 202),
    ];
    for (const reply of replies) {
      const error = await rejection(setup(reply).provider.create(spec, signal));
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain("one-time-token");
      expect(error.message.length).toBeLessThan(300);
    }
  });

  test("a malformed key is refused without repeating it", () => {
    try {
      createDaytonaProvider({ apiKey: "bad\nkey" });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect(String(error)).not.toContain("bad\nkey");
    }
  });

  test("calls the global fetch without a receiver", async () => {
    const original = globalThis.fetch;
    let receiver: unknown = "unset";
    globalThis.fetch = Object.assign(
      async function (this: unknown) {
        receiver = this;
        return fail(404, "NOT_FOUND");
      },
      { preconnect: () => {} },
    );
    try {
      expect(await createDaytonaProvider({ apiKey: KEY }).isGone(BOX, signal)).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
    expect(receiver === undefined || receiver === globalThis).toBe(true);
  });
});
