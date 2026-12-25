import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProviderError, type ProcessStatus, type SandboxSpec } from "../src/provider.ts";
import { createSailProvider } from "../src/sail.ts";

// Built at run time so that secret scanners do not flag this file.
const KEY = "sk_" + "Ab3x".repeat(5);
const API = "https://sailbox-api.sailresearch.com/v1";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const IMAGE = `org_1:docker.io/library/node@${DIGEST}`;
const signal = new AbortController().signal;

const spec: SandboxSpec = {
  jobId: "job-1", imageId: IMAGE, cpu: 4, memoryGiB: 8, network: ["registry.npmjs.org", "GitHub.com."],
  env: { NODE_ENV: "test", A: "1" }, maxLifetimeSeconds: 1800,
};

type Json = Record<string, any>;
interface Call { name: string; url: URL; headers: Headers; init: RequestInit; body: Json }
type Handler = (call: Call) => Response | Promise<Response>;

const refuse = (status: number, type: string, message = "nope") => Response.json({ error: { type, message } }, { status });
const notFound = () => refuse(404, "not_found_error", "not found");

/** Answers as Sail does and runs commands with the local shell, so the adapter's scripts are tested too. */
class FakeSail {
  readonly root = mkdtempSync(path.join(tmpdir(), "farcast-sail-test-"));
  readonly calls: Call[] = [];
  readonly boxes: Json[] = [];
  readonly identity: Json = { org_id: "org_1", user_id: "user_1" };
  /** Replaces the normal answer. */
  readonly override = new Map<string, Handler>();
  private readonly replays = new Map<string, Json>();

  readonly fetch = Object.assign(async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    init.signal?.throwIfAborted();
    if (headers.get("authorization") !== `Bearer ${KEY}`) return refuse(401, "authentication_error", `bad key ${headers.get("authorization")}`);
    const route = url.pathname.replace(/sbx_[^/]+/, ":id");
    const name = `${init.method ?? "GET"} ${route.replace("/v1", "")}`;
    const call = { name, url, headers, init, body: typeof init.body === "string" ? JSON.parse(init.body) : {} };
    this.calls.push(call);
    const handler = this.override.get(name) ?? this.handlers[name];
    if (!handler) throw new Error(`unexpected request ${name}`);
    return handler(call);
  }, { preconnect: () => {} });

  readonly handlers: Record<string, Handler> = {
    "GET /whoami": () => Response.json(this.identity),
    "POST /apps/find": ({ url }) => url.host === "api.sailresearch.com" ? Response.json({ id: "app_1" }) : notFound(),
    "GET /sailboxes": ({ url }) => {
      const found = this.boxes.filter((box) => box.external_id === url.searchParams.get("external_id")).reverse();
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return Response.json({ data: found.slice(offset, offset + limit), has_more: found.length > offset + limit });
    },
    "POST /sailboxes": ({ body, headers }) => {
      const key = headers.get("idempotency-key") ?? "";
      const earlier = this.replays.get(key);
      if (earlier) return Response.json(earlier);
      const live = this.boxes.find((box) => box.external_id === body.external_id && ["creating", "running"].includes(box.status));
      if (live) return Response.json({ ...live, created: false });
      const box = this.add(body);
      this.replays.set(key, box);
      return Response.json(box);
    },
    "GET /sailboxes/:id": (call) => Response.json(this.box(call) ?? {}, this.box(call) ? {} : { status: 500 }),
    "POST /sailboxes/:id/terminate": (call) => {
      const box = this.box(call);
      if (box) box.status = "terminated";
      return new Response(null, { status: 202 });
    },
    "PUT /sailboxes/:id/files": async ({ url, init }) => {
      let bytes: ArrayBuffer;
      try {
        bytes = await new Response(init.body).arrayBuffer();
      } catch {
        throw new TypeError("the request body failed");
      }
      const file = url.searchParams.get("path") ?? "";
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, new Uint8Array(bytes));
      return Response.json({ size_bytes: bytes.byteLength });
    },
    "POST /sailboxes/:id/exec": async ({ body }) => {
      const command = (body.command as string[]).map((arg) => arg.replaceAll("/var/lib/farcast", `${this.root}/state`));
      const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore", cwd: this.root });
      const output = Buffer.from(await new Response(child.stdout).arrayBuffer());
      const events: Json[] = [{ type: "started" }];
      for (let at = 0; at < output.byteLength; at += 8191) events.push({ type: "stdout", data: output.subarray(at, at + 8191).toString("base64") });
      events.push({ type: "exit", return_code: await child.exited });
      return new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    },
  };

  private box({ url }: Call): Json | undefined {
    return this.boxes.find((box) => url.pathname.split("/")[3] === box.sailbox_id);
  }

  add(body: Json, extra: Json = {}): Json {
    const now = Date.now();
    const box = {
      sailbox_id: `sbx_${this.boxes.length + 1}`, external_id: body.external_id, status: "running",
      created_at: new Date(now).toISOString(), started_at: new Date(now).toISOString(),
      expires_at: new Date(now + body.max_lifetime_seconds * 1000).toISOString(),
      auto_sleep: body.auto_sleep, vcpu_count: body.vcpu_count, memory_mib: body.memory_limit_gib * 1024,
      egress_policy: { policy_id: null, name: null, document: body.egress_policy, secrets: [] }, ...extra,
    };
    this.boxes.push(box);
    return box;
  }

  names(): string[] {
    return this.calls.map(({ name }) => name);
  }

  /** The detached scripts, with their process groups. */
  close(): void {
    const state = path.join(this.root, "state");
    for (const file of existsSync(state) ? readdirSync(state, { recursive: true, encoding: "utf8" }) : []) {
      if (!/pid$/.test(file)) continue;
      const pid = Number(readFileSync(path.join(state, file), "utf8"));
      try {
        if (pid > 1 && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(this.root)) process.kill(-pid, "SIGKILL");
      } catch {}
    }
    rmSync(this.root, { recursive: true, force: true });
  }
}

let sail: FakeSail;
beforeEach(() => {
  sail = new FakeSail();
});
afterEach(() => sail.close());

const provider = (apiKey = KEY) => createSailProvider({ apiKey, fetch: sail.fetch });
async function failure(work: Promise<unknown>): Promise<ProviderError> {
  const error: unknown = await work.then(() => null, (reason: unknown) => reason);
  if (!(error instanceof ProviderError)) throw new Error(`expected a ProviderError, got ${String(error)}`);
  return error;
}
const sandbox = async (): Promise<string> => (await provider().create(spec, signal)).sandboxId;
const start = (id: string, name: string, command: string, timeoutSeconds = 20) =>
  provider().start(id, { name, command, cwd: sail.root, timeoutSeconds }, signal);
async function finish(id: string, name: string): Promise<ProcessStatus | null> {
  for (;;) {
    const status = await provider().inspect(id, name, signal);
    if (status?.state !== "running") return status;
    await Bun.sleep(20);
  }
}

describe("the key", () => {
  test("must have Sail's form", () => {
    for (const key of ["", "sk_", "sk_short", "dtn_0123456789", `${KEY} x`, `${KEY}\nx`]) expect(() => provider(key)).toThrow(ProviderError);
  });

  test("is checked with one request that follows no redirect", async () => {
    await provider().verify(signal);
    expect(sail.names()).toEqual(["GET /whoami"]);
    expect(sail.calls[0]?.init).toMatchObject({ redirect: "manual", signal });
    sail.override.set("GET /whoami", () => new Response(null, { status: 302, headers: { Location: "https://example.com" } }));
    expect((await failure(provider().verify(signal))).kind).toBe("retryable");
  });

  test("a refused key is an auth error without the key in it", async () => {
    const wrong = `sk_${"Zz9y".repeat(5)}`;
    const error = await failure(provider(wrong).verify(signal));
    expect([error.kind, error.message.includes("bad key")]).toEqual(["auth", true]);
    expect(error.message).not.toContain(wrong);
  });
});

describe("errors", () => {
  test("have a kind that says whether something can exist", async () => {
    for (const [status, type, message, kind] of [
      [400, "invalid_request_error", "", "rejected"], [401, "authentication_error", "", "auth"], [402, "billing_error", "", "auth"],
      [403, "permission_error", "", "auth"], [404, "not_found_error", "", "rejected"], [404, "", "", "retryable"],
      [409, "conflict_error", "image has not been built", "rejected"],
      [429, "rate_limit_error", "", "retryable"], [500, "api_error", "", "retryable"], [503, "api_error", "", "retryable"],
    ] as const) {
      sail.override.set("POST /sailboxes", () => refuse(status, type, message));
      expect([status, message, (await failure(provider().create(spec, signal))).kind]).toEqual([status, message, kind]);
    }
  });

  test("a failed connection and an aborted call are retryable", async () => {
    const offline = createSailProvider({ apiKey: KEY, fetch: Object.assign(async () => { throw new Error(KEY); }, { preconnect: () => {} }) });
    const error = await failure(offline.create(spec, signal));
    expect([error.kind, error.message.includes(KEY)]).toEqual(["retryable", false]);
    const aborted = await failure(provider().create(spec, AbortSignal.abort()));
    expect([aborted.kind, aborted.message.includes("aborted")]).toEqual(["retryable", true]);
  });

  test("an unreadable answer is retryable", async () => {
    sail.override.set("POST /sailboxes", () => new Response("<html>"));
    expect((await failure(provider().create(spec, signal))).kind).toBe("retryable");
  });
});

describe("create", () => {
  test("refuses a spec without a policy or a lifetime before any request", async () => {
    const broken: Partial<Record<keyof SandboxSpec, unknown>>[] = [
      { network: undefined }, { network: ["*.npmjs.org"] }, { network: ["1.1.1.1"] }, { network: [""] }, { maxLifetimeSeconds: undefined },
      { maxLifetimeSeconds: 0 }, { maxLifetimeSeconds: 86_401 }, { cpu: 0.5 }, { cpu: 65 }, { memoryGiB: 1 }, { jobId: "a b" },
      { imageId: "" }, { imageId: "docker.io/library/node:22" },
    ];
    for (const change of broken) expect((await failure(provider().create({ ...spec, ...change } as SandboxSpec, signal))).kind).toBe("rejected");
    expect(sail.calls).toHaveLength(0);
  });

  test("sends the limits and the policy in one request", async () => {
    await sandbox();
    const sent = sail.calls.find(({ name }) => name === "POST /sailboxes");
    expect(sent?.body).toEqual({
      app_id: "app_1", name: "job-1", external_id: "job-1", image: { oci: { ref: `docker.io/library/node@${DIGEST}` } },
      vcpu_count: 4, memory_limit_gib: 8, max_lifetime_seconds: 1800, auto_sleep: { automatic: false },
      egress_policy: { allowlist: ["github.com", "registry.npmjs.org"] }, visibility: "private", self_sailbox_api_access: "root",
      env: { NODE_ENV: "test", A: "1" },
    });
  });

  test("an empty list blocks everything", async () => {
    await provider().create({ ...spec, network: [] }, signal);
    expect(sail.calls.at(-1)?.body.egress_policy).toEqual({ no_network: true });
  });

  test("a key of the whole organization cannot make a private sandbox", async () => {
    sail.identity.user_id = null;
    await sandbox();
    expect(sail.calls.at(-1)?.body.visibility).toBe("org");
  });

  test("gives one sandbox per job, also for concurrent calls and after it ended", async () => {
    const ids = await Promise.all([1, 2, 3, 4].map(sandbox));
    expect(new Set(ids)).toEqual(new Set(["sbx_1"]));
    await provider().destroy("sbx_1", signal);
    expect(await sandbox()).toBe("sbx_1");
    expect(sail.boxes).toHaveLength(1);
  });

  test("replaces a sandbox that never started, but not one that did", async () => {
    const body = { external_id: "job-1", max_lifetime_seconds: 1800, memory_limit_gib: 8 };
    sail.add(body, { status: "failed", started_at: null });
    expect(await sandbox()).toBe("sbx_2");
    Object.assign(sail.boxes[1]!, { status: "failed" });
    expect(await sandbox()).toBe("sbx_2");
    expect(sail.boxes).toHaveLength(2);
  });

  test("a stored error does not fail the next attempt", async () => {
    const stored = new Map<string, Response>();
    const normal = sail.handlers["POST /sailboxes"]!;
    sail.override.set("POST /sailboxes", (call) => {
      const key = call.headers.get("idempotency-key") ?? "";
      if (!stored.size) stored.set(key, refuse(429, "rate_limit_error", "limit reached"));
      return stored.get(key)?.clone() ?? normal(call);
    });
    expect((await failure(sandbox())).kind).toBe("retryable");
    expect(await sandbox()).toBe("sbx_1");
  });

  test("a sandbox that is still booting is not taken over until it runs", async () => {
    const body = { external_id: "job-1", max_lifetime_seconds: 1800, memory_limit_gib: 8 };
    const booting = sail.add(body, { status: "creating", started_at: null });
    expect((await failure(sandbox())).kind).toBe("retryable");
    sail.override.set("GET /sailboxes", () => Response.json({ data: [], has_more: false }));
    expect((await failure(sandbox())).kind).toBe("retryable");
    sail.override.clear();
    booting.status = "failed";
    expect(await sandbox()).toBe("sbx_2");
  });

  test("an image that is not built points to the command that builds it", async () => {
    sail.override.set("POST /sailboxes", () => refuse(409, "conflict_error", "image sha256:1 has not been built"));
    expect((await failure(sandbox())).message).toContain("farcast gateway image prepare");
  });

  test("an image of another organization is refused before Sail is asked for a sandbox", async () => {
    sail.identity.org_id = "org_2";
    const error = await failure(sandbox());
    expect([error.kind, error.message.includes("another Sail organization")]).toEqual(["rejected", true]);
    expect(sail.names()).not.toContain("POST /sailboxes");
  });
});

describe("status", () => {
  test("is ready only for a running sandbox that has exactly this spec", async () => {
    const id = await sandbox();
    const box = sail.boxes[0]!;
    const status = async (changed: Partial<SandboxSpec> = {}) => (await provider().status(id, { ...spec, ...changed }, signal)).status;
    expect([await status(), await status({ network: ["github.com", "registry.npmjs.org"] })]).toEqual(["ready", "ready"]);
    for (const change of [{ network: [] }, { network: [...spec.network, "example.com"] }, { maxLifetimeSeconds: 1700 }, { cpu: 2 }, { memoryGiB: 4 }, { jobId: "job-2" }]) {
      expect(await status(change)).toBe("policy_mismatch");
    }
    const good = structuredClone(box);
    const { document } = good.egress_policy;
    for (const change of [
      { auto_sleep: { automatic: true } }, { auto_sleep: null }, { expires_at: null }, { egress_policy: null },
      { egress_policy: { policy_id: "pol_1", document } }, { egress_policy: { policy_id: null, document: {} } },
      { egress_policy: { policy_id: null, document: { ...document, rules: { any: [{}] } } } },
    ]) {
      Object.assign(box, good, change);
      expect([change, await status()]).toEqual([change, "policy_mismatch"]);
    }
    Object.assign(box, good, { egress_policy: { policy_id: null, document: { ...document, rules: null, no_network: false } } });
    expect(await status()).toBe("ready");
    for (const state of ["creating", "sleeping", "a new one"]) {
      box.status = state;
      expect(await status()).toBe("pending");
    }
    for (const state of ["terminating", "terminated", "failed"]) {
      box.status = state;
      expect(await status()).toBe("gone");
    }
    sail.override.set("GET /sailboxes/:id", notFound);
    expect(await status()).toBe("gone");
  });

  test("a full block must be reported as one", async () => {
    const blocked = { ...spec, network: [] };
    const { sandboxId } = await provider().create(blocked, signal);
    expect(await provider().status(sandboxId, blocked, signal)).toEqual({ status: "ready" });
    sail.boxes[0]!.egress_policy.document = { allowlist: [] };
    expect((await provider().status(sandboxId, blocked, signal)).status).toBe("policy_mismatch");
  });
});

describe("search and deletion", () => {
  test("deletion is confirmed only when Sail reports the end", async () => {
    const id = await sandbox();
    expect(await provider().findByJob(spec.jobId, signal)).toEqual([id]);
    for (const state of ["running", "terminating", "failed"]) {
      sail.boxes[0]!.status = state;
      expect(await provider().isGone(id, signal)).toBe(false);
    }
    await provider().destroy(id, signal);
    await provider().destroy(id, signal);
    expect(await provider().isGone(id, signal)).toBe(true);
    expect(await provider().findByJob(spec.jobId, signal)).toEqual([]);
    sail.override.set("POST /sailboxes/:id/terminate", notFound);
    await provider().destroy(id, signal);
    sail.override.set("GET /sailboxes/:id", notFound);
    expect(await provider().isGone(id, signal)).toBe(true);
    // Not Sail's own answer, so it proves nothing.
    sail.override.set("GET /sailboxes/:id", () => new Response("not found", { status: 404 }));
    expect((await failure(provider().isGone(id, signal))).kind).toBe("retryable");
    for (const id of ["", ".", ".."]) expect((await failure(provider().destroy(id, signal))).kind).toBe("rejected");
  });

  test("the search reads every page", async () => {
    for (let i = 0; i < 150; i += 1) sail.add({ external_id: "job-1", max_lifetime_seconds: 1 });
    expect(new Set(await provider().findByJob("job-1", signal)).size).toBe(150);
  });
});

describe("images", () => {
  const prepare = (reference: string, built?: string) => provider().prepareImage("node", reference, signal, built);

  test("are never ready without one from the CLI", async () => {
    expect(await prepare("node:22")).toMatchObject({ status: "failed", id: null, message: expect.stringContaining("farcast gateway image prepare") });
    expect(sail.calls).toHaveLength(0);
  });

  test("are accepted for the reference they were built from", async () => {
    for (const [reference, repository] of [
      ["node:22", "docker.io/library/node"], ["docker.io/library/node", "docker.io/library/node"], [`node@${DIGEST}`, "docker.io/library/node"],
      ["docker.io/node:22", "docker.io/library/node"], ["index.docker.io/library/node:22", "docker.io/library/node"],
      ["acme/tool:1", "docker.io/acme/tool"], ["ghcr.io/acme/tool:1", "ghcr.io/acme/tool"], [`ghcr.io/a/b:1@${DIGEST}`, "ghcr.io/a/b"],
    ] as const) {
      const id = `org_1:${repository}@${DIGEST}`;
      expect(await prepare(reference, id)).toEqual({ status: "ready", id });
    }
  });

  test("a malformed or foreign ID is refused without a request", async () => {
    const other = `sha256:${"cd".repeat(32)}`;
    for (const [reference, id] of [
      ["node:22", ""], ["node:22", "node:22"], ["node:22", `docker.io/library/node@${DIGEST}`], ["node:22", `${IMAGE}\n`], ["node:22", `${IMAGE}0`],
      ["node:22", `org_1:docker.io/library/python@${DIGEST}`], ["node:22", `org_1:evil.example/library/node@${DIGEST}`],
      [`node@${other}`, IMAGE], ["node:22", `org_1:docker.io/library/node:22@${DIGEST}`],
    ] as const) {
      expect((await failure(prepare(reference, id))).kind).toBe("rejected");
    }
    expect(sail.calls).toHaveLength(0);
  });

  test("an image of another organization fails with the reason", async () => {
    sail.identity.org_id = "org_2";
    expect(await prepare("node:22", IMAGE)).toMatchObject({ status: "failed", id: null, message: expect.stringContaining("another Sail organization") });
  });
});

// The scripts run in Sail's Linux images. They need `setsid -f` and /proc.
const onLinux = describe.skipIf(process.platform !== "linux");

onLinux("processes", () => {
  test("keep their exit code and their output in order", async () => {
    const id = await sandbox();
    await start(id, "p", "echo out; echo err >&2; echo again >/dev/stdout; cat; exit 7");
    expect(await finish(id, "p")).toEqual({ state: "exited", exitCode: 7 });
    expect(await provider().logs(id, "p", null, signal)).toEqual({ text: "out\nerr\nagain\n", cursor: "14", more: false, gap: false });
    expect(sail.calls.find(({ name }) => name.endsWith("/exec"))?.body).toMatchObject({ user: "0:0" });
  });

  test("run once, however often the start is repeated", async () => {
    const id = await sandbox();
    const command = "echo run >>once; sleep 0.3; exit 3";
    await Promise.all(Array.from({ length: 8 }, () => start(id, "p", command)));
    expect(await provider().inspect(id, "p", signal)).toEqual({ state: "running" });
    await start(id, "p", command);
    expect(await finish(id, "p")).toEqual({ state: "exited", exitCode: 3 });
    await start(id, "p", command);
    expect(await finish(id, "p")).toEqual({ state: "exited", exitCode: 3 });
    expect(readFileSync(path.join(sail.root, "once"), "utf8")).toBe("run\n");
    expect(readdirSync(path.join(sail.root, "state")).sort()).toEqual(["p", "p.pid"]);
  });

  test("a timeout differs from exit code 137", async () => {
    const id = await sandbox();
    await Promise.all([start(id, "slow", "echo begin; exec sleep 30", 1), start(id, "killed", "kill -9 $$")]);
    expect(await finish(id, "killed")).toEqual({ state: "exited", exitCode: 137 });
    expect(await finish(id, "slow")).toEqual({ state: "timed_out" });
    expect((await provider().logs(id, "slow", null, signal)).text).toMatch(/^begin\n(?:Killed\n)?$/);
  }, 15_000);

  test("can be interrupted, and cannot take the wrapper down with them", async () => {
    const id = await sandbox();
    await Promise.all([
      start(id, "interrupt", "trap 'exit 9' INT; kill -INT $$; sleep 1; exit 0"),
      start(id, "group", "trap '' TERM; kill 0; exit 5"),
    ]);
    expect(await finish(id, "interrupt")).toEqual({ state: "exited", exitCode: 9 });
    expect(await finish(id, "group")).toEqual({ state: "exited", exitCode: 5 });
  }, 15_000);

  test("one whose script is gone is lost, also when another process has its ID", async () => {
    const id = await sandbox();
    await start(id, "p", "sleep 5");
    const file = path.join(sail.root, "state/p.pid");
    const pid = Number(readFileSync(file, "utf8"));
    writeFileSync(file, `${process.pid}\n`);
    expect((await provider().inspect(id, "p", signal))?.state).toBe("lost");
    writeFileSync(file, `${pid}\n`);
    expect((await provider().inspect(id, "p", signal))?.state).toBe("running");
    process.kill(-pid, "SIGKILL");
    await Bun.sleep(50);
    expect((await provider().inspect(id, "p", signal))?.state).toBe("lost");
  });

  test("an unknown one is null, and one that has written nothing yet has an empty log", async () => {
    const id = await sandbox();
    expect(await provider().inspect(id, "never", signal)).toBeNull();
    expect((await failure(provider().logs(id, "never", null, signal))).kind).toBe("rejected");
    await start(id, "p", "true");
    await finish(id, "p");
    renameSync(path.join(sail.root, "state/p/log"), path.join(sail.root, "state/p/other"));
    expect(await provider().logs(id, "p", null, signal)).toEqual({ text: "", cursor: "0", more: false, gap: false });
  });

  test("a start that cannot run is not reported as a start", async () => {
    const id = await sandbox();
    writeFileSync(path.join(sail.root, "state"), "in the way");
    expect((await failure(start(id, "p", "true"))).kind).toBe("retryable");
    rmSync(path.join(sail.root, "state"));
  });

  test("log pages never split a character, and any instance continues from the cursor", async () => {
    const id = await sandbox();
    await start(id, "p", "true");
    await finish(id, "p");
    const expected = `a${"世".repeat(700_000)}😀end`;
    writeFileSync(path.join(sail.root, "state/p/log"), expected);
    let all = "";
    let cursor: string | null = null;
    let pages = 0;
    for (let more = true; more; pages += 1) {
      const page = await provider().logs(id, "p", cursor, signal);
      all += page.text;
      ({ cursor, more } = page);
    }
    expect([all === expected, pages]).toEqual([true, 3]);
  });
});

describe("commands in the sandbox", () => {
  test("need a safe name and a limit", async () => {
    for (const change of [{ name: "../x" }, { name: "a/b" }, { name: "" }, { timeoutSeconds: 0 }]) {
      const process = { name: "p", command: "true", cwd: "/tmp", timeoutSeconds: 5, ...change };
      expect((await failure(provider().start("sbx_1", process, signal))).kind).toBe("rejected");
    }
    expect(sail.calls).toHaveLength(0);
  });

  test("an answer that breaks off is retried, and an ended sandbox is refused", async () => {
    const line = (event: Json) => `${JSON.stringify(event)}\n`;
    const absent = line({ type: "stdout", data: btoa("absent\n") });
    for (const answer of ["", absent, `${absent}{"type":"ex`, absent + line({ type: "error", message: "lost" }), absent + line({ type: "exit", return_code: 1 })]) {
      sail.override.set("POST /sailboxes/:id/exec", () => new Response(answer));
      expect((await failure(provider().inspect("sbx_1", "p", signal))).kind).toBe("retryable");
    }
    sail.override.set("POST /sailboxes/:id/exec", () => new Response(line({ type: "stdout", data: btoa("100\npartial") }) + line({ type: "exit", return_code: 0 })));
    expect((await failure(provider().logs("sbx_1", "p", null, signal))).kind).toBe("retryable");
    expect((await failure(provider().logs("sbx_1", "p", "x", signal))).kind).toBe("rejected");
    sail.override.set("POST /sailboxes/:id/exec", notFound);
    expect(await failure(provider().inspect("sbx_1", "p", signal))).toMatchObject({ kind: "rejected", message: "The Sail sandbox has ended." });
  });
});

describe("upload", () => {
  const body = (text: string) => new Response(text).body as ReadableStream<Uint8Array>;

  test("replaces the whole file, can be repeated and removes what broken uploads left", async () => {
    const id = await sandbox();
    const file = path.join(sail.root, "a/b/file.bin");
    await provider().upload(id, file, body("first, longer"), 13, signal);
    writeFileSync(`${file}.farcast-upload-old`, "part");
    const large = "x".repeat(900_000);
    for (let round = 0; round < 2; round += 1) await provider().upload(id, file, body(large), large.length, signal);
    expect(readFileSync(file, "utf8") === large).toBe(true);
    expect(readdirSync(path.dirname(file))).toEqual(["file.bin"]);
    await provider().upload(id, file, body(""), 0, signal);
    expect(readFileSync(file, "utf8")).toBe("");
  });

  test("a body of another size, or one that Sail cut, leaves the old file", async () => {
    const id = await sandbox();
    const file = path.join(sail.root, "file.bin");
    await provider().upload(id, file, body("old"), 3, signal);
    for (const size of [2, 9]) {
      const error = await failure(provider().upload(id, file, body("newer"), size, signal));
      expect([error.kind, error.message.includes("declared size")]).toEqual(["retryable", true]);
    }
    sail.override.set("PUT /sailboxes/:id/files", async ({ url, init }) => {
      const bytes = await new Response(init.body).arrayBuffer();
      writeFileSync(url.searchParams.get("path") ?? "", new Uint8Array(bytes.slice(1)));
      return Response.json({ size_bytes: bytes.byteLength });
    });
    expect((await failure(provider().upload(id, file, body("newer"), 5, signal))).kind).toBe("retryable");
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  test("a refused upload releases its source", async () => {
    for (const [target, size] of [["relative", 1], ["/tmp/x", -1]] as const) {
      let cancelled = false;
      const source = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
      expect((await failure(provider().upload("sbx_1", target, source, size, signal))).kind).toBe("rejected");
      expect(cancelled).toBe(true);
    }
  });
});
