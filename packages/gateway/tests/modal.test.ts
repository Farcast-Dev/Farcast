import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createModalProvider } from "../src/modal.ts";
import { Code, Message, RpcError, call, concat, encode, frame } from "../src/modal-rpc.ts";
import { ProviderError, type ProcessStatus, type SandboxSpec } from "../src/provider.ts";

const ID = "ak-0123456789abcdefghijkl";
const SECRET = "as-0123456789abcdefghijkl";
const KEY = `${ID}:${SECRET}`;
const CONTROL = "https://api.modal.com/modal.client.ModalClient/";
const HOST = "https://worker-1.w.modal.host";
const signal = new AbortController().signal;

const spec: SandboxSpec = {
  jobId: "job-1", imageId: "im-1", cpu: 4, memoryGiB: 8, network: ["registry.npmjs.org", "GitHub.com."],
  env: { NODE_ENV: "test", A: "1" }, maxLifetimeSeconds: 1800,
};

type Bytes = Uint8Array<ArrayBuffer>;
type Handler = (request: Message, headers: Headers) => Bytes[] | Promise<Bytes[]>;
interface Call { method: string; request: Message; headers: Headers; init: RequestInit }
interface Exec { exit: number | null; output: Bytes; done: Promise<void>; stdin: { write(data: Uint8Array): unknown; end(): unknown } }

const jwt = (name: string, seconds: number) =>
  `${name}.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds }))}.sig`;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Speaks gRPC-Web and runs commands with the local shell, so the adapter's scripts are tested too. */
class FakeModal {
  readonly root = mkdtempSync(path.join(tmpdir(), "farcast-modal-test-"));
  readonly calls: Call[] = [];
  readonly sandboxes = new Map<string, { name: string; state: number; tags: Bytes[] }>();
  readonly execs = new Map<string, Exec>();
  private readonly children: Bun.Subprocess[] = [];
  /** Replaces the normal answer of a method. */
  readonly override = new Map<string, Handler>();
  chunkSize = Number.POSITIVE_INFINITY;
  tokens = 0;
  tokenSeconds = 3600;
  routerToken = "router-secret-token-1";

  readonly fetch = Object.assign(async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const control = url.startsWith(CONTROL);
    if (!control && !url.startsWith(`${HOST}/modal.task_command_router.TaskCommandRouter/`)) throw new Error(`unexpected URL ${url}`);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const headers = new Headers(init.headers);
    init.signal?.throwIfAborted();
    try {
      let answer: Bytes[];
      if (method === "TaskExecStdinWriteStream") {
        answer = await this.stdin(init.body as ReadableStream<Uint8Array>);
      } else {
        const request = new Message(new Uint8Array((init.body as Bytes).slice(5)));
        this.calls.push({ method, request, headers, init });
        if (!control && headers.get("authorization") !== `Bearer ${this.routerToken}`) throw new RpcError(Code.UNAUTHENTICATED, "token expired");
        const handler = this.override.get(method) ?? this.handlers[method];
        if (!handler) throw new Error(`unexpected method ${method}`);
        answer = await handler(request, headers);
      }
      return this.respond(answer, 0, "");
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      return this.respond([], error.code, error.message);
    }
  }, { preconnect: () => {} });

  private respond(messages: Bytes[], code: number, message: string): Response {
    const trailers = new Uint8Array(frame(new TextEncoder().encode(`grpc-status: ${code}\r\ngrpc-message: ${encodeURIComponent(message)}\r\n`)));
    trailers[0] = 0x80;
    return new Response(chunked(concat([...messages.map(frame), trailers]), this.chunkSize));
  }

  private readonly handlers: Record<string, Handler> = {
    AuthTokenGet: (_, headers) => {
      if (headers.get("x-modal-token-secret") !== SECRET) throw new RpcError(Code.UNAUTHENTICATED, `Token validation failed for ${ID} ${SECRET}`);
      this.tokens += 1;
      return [encode([1, jwt(`session-${this.tokens}`, this.tokenSeconds)])];
    },
    AppGetOrCreate: () => [encode([1, "ap-1"])],
    SandboxGetFromNameV2: (request) => {
      const found = [...this.sandboxes].reverse().find(([, box]) => box.name === request.string(1) && (box.state < 6 || request.number(4) === 1));
      if (!found) throw new RpcError(Code.NOT_FOUND, "not found");
      return [encode([1, found[0]])];
    },
    SandboxCreateV2: (request) => {
      const name = request.message(2).string(30);
      if ([...this.sandboxes.values()].some((box) => box.name === name && box.state < 6)) throw new RpcError(Code.ALREADY_EXISTS, "in use");
      const id = `sb-${this.sandboxes.size + 1}`;
      this.sandboxes.set(id, { name, state: 4, tags: request.messages(4).map((tag) => encode([1, tag.string(1)], [2, tag.string(2)])) });
      return [encode([1, id])];
    },
    SandboxGetStatus: (request) => [encode([1, encode([1, this.box(request).state], [8, "reached its timeout"])])],
    SandboxTagsGetV2: (request) => [encode(...this.box(request).tags.map((tag): [number, Bytes] => [1, tag]))],
    SandboxTerminateV2: (request) => {
      this.box(request).state = 6;
      return [encode()];
    },
    SandboxGetTaskIdV2: () => [encode([1, "ta-1"])],
    SandboxGetCommandRouterAccess: () => [encode([1, this.routerToken], [2, HOST])],
    TaskExecStart: (request) => {
      const id = request.string(2);
      if (!this.execs.has(id)) this.execs.set(id, this.spawn(request));
      return [encode()];
    },
    TaskExecPoll: (request) => {
      const { exit } = this.exec(request);
      return [exit === null ? encode() : encode([1, exit])];
    },
    TaskExecStdioRead: async (request) => {
      const exec = this.exec(request);
      await exec.done;
      const parts: Bytes[] = [];
      for (let at = 0; at < exec.output.byteLength; at += 8192) parts.push(encode([1, exec.output.slice(at, at + 8192)]));
      return parts;
    },
  };

  private box(request: Message) {
    const box = this.sandboxes.get(request.string(1));
    if (!box) throw new RpcError(Code.NOT_FOUND, "sandbox not found");
    return box;
  }

  private exec(request: Message): Exec {
    const exec = this.execs.get(request.string(2));
    if (!exec) throw new RpcError(Code.FAILED_PRECONDITION, "Failed to poll exec process: exec not found. State is kept for 10 minutes.");
    return exec;
  }

  private spawn(request: Message): Exec {
    const args = new TextDecoder();
    const command = request.raw(3).map((arg) => args.decode(arg).replaceAll("/var/lib/farcast", `${this.root}/state`));
    const child = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "ignore", cwd: this.root });
    this.children.push(child);
    const exec: Exec = { exit: null, output: new Uint8Array(), done: Promise.resolve(), stdin: child.stdin };
    exec.done = (async () => {
      if (request.number(4)) exec.output = new Uint8Array(await new Response(child.stdout).arrayBuffer());
      exec.exit = await child.exited;
    })();
    return exec;
  }

  private async stdin(body: ReadableStream<Uint8Array>): Promise<Bytes[]> {
    let data: Bytes;
    try {
      data = new Uint8Array(await new Response(body).arrayBuffer());
    } catch {
      throw new TypeError("the request body failed");
    }
    let exec: Exec | undefined;
    for (let at = 0; at < data.byteLength; ) {
      const size = new DataView(data.buffer).getUint32(at + 1);
      const message = new Message(data.slice(at + 5, at + 5 + size));
      at += 5 + size;
      if (message.has(1)) exec = this.exec(message.message(1));
      if (message.has(2)) exec?.stdin.write(message.bytes(2));
      if (message.has(3)) exec?.stdin.end();
    }
    return [encode()];
  }

  async close(): Promise<void> {
    for (const child of this.children) child.kill("SIGKILL");
    await Promise.all(this.children.map((child) => child.exited));
    rmSync(this.root, { recursive: true, force: true });
  }

  methods(): string[] {
    return this.calls.map(({ method }) => method);
  }
}

function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, Math.min(at + size, bytes.byteLength)));
      at += size;
    },
  });
}

let modal: FakeModal;
beforeEach(() => {
  modal = new FakeModal();
});
afterEach(() => modal.close());

const provider = (apiKey = KEY) => createModalProvider({ apiKey, fetch: modal.fetch });
const fails = (code: number, message = "nope"): Handler => () => {
  throw new RpcError(code, message);
};
async function failure(work: Promise<unknown>): Promise<ProviderError> {
  const error: unknown = await work.then(() => null, (reason: unknown) => reason);
  if (!(error instanceof ProviderError)) throw new Error(`expected a ProviderError, got ${String(error)}`);
  return error;
}
async function sandbox(): Promise<string> {
  return (await provider().create(spec, signal)).sandboxId;
}
const start = (id: string, name: string, command: string, timeoutSeconds = 20) =>
  provider().start(id, { name, command, cwd: modal.root, timeoutSeconds }, signal);
async function finish(id: string, name: string): Promise<ProcessStatus | null> {
  for (;;) {
    const status = await provider().inspect(id, name, signal);
    if (status?.state !== "running") return status;
    await Bun.sleep(20);
  }
}

describe("codec", () => {
  test("writes and reads the protobuf wire format", () => {
    expect([...encode([1, 150])]).toEqual([0x08, 0x96, 0x01]);
    expect([...encode([2, "testing"])]).toEqual([0x12, 0x07, 0x74, 0x65, 0x73, 0x74, 0x69, 0x6e, 0x67]);
    expect([...encode([30, "a"], [4, undefined])]).toEqual([0xf2, 0x01, 0x01, 0x61]);
    // -1 as int32, a fixed64, a fixed32, then a repeated string.
    const message = new Message(Uint8Array.from([
      0x08, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1, 0x11, 1, 0, 0, 0, 0, 0, 0, 0, 0x1d, 2, 0, 0, 0, 0x22, 1, 0x61, 0x22, 1, 0x62,
    ]));
    expect([message.number(1), message.number(2), message.number(3), message.string(4)]).toEqual([-1, 1, 2, "b"]);
    expect(message.raw(4).map(text)).toEqual(["a", "b"]);
    expect(() => new Message(Uint8Array.from([0x0a, 5, 1]))).toThrow(RpcError);
  });

  const read = async (response: Response) => {
    const messages: Message[] = [];
    const sent = { url: "https://x.test/", headers: {}, body: encode(), signal };
    for await (const message of call(async () => response, sent)) messages.push(message);
    return messages;
  };
  const trailers = (value: string) => {
    const bytes = frame(new TextEncoder().encode(value));
    bytes[0] = 0x80;
    return bytes;
  };

  test("reads frames that are split anywhere, large ones and compressed ones", async () => {
    const large = new Uint8Array(5_000_000).fill(7);
    const small = concat([frame(encode([1, "one"])), frame(encode([1, "two"])), trailers("grpc-status:0\r\n")]);
    for (const size of [1, 2, 5, 7]) {
      expect((await read(new Response(chunked(small, size)))).map((message) => message.string(1))).toEqual(["one", "two"]);
    }
    const [message] = await read(new Response(chunked(concat([frame(encode([1, large])), trailers("grpc-status: 0")]), 60_001)));
    expect(Bun.hash(message?.bytes(1) ?? "")).toBe(Bun.hash(large));
    const packed = frame(new Uint8Array(Bun.gzipSync(encode([1, "packed"]))));
    packed[0] = 1;
    const body = concat([packed, trailers("grpc-status: 0")]);
    expect((await read(new Response(body, { headers: { "grpc-encoding": "gzip" } })))[0]?.string(1)).toBe("packed");
    await expect(read(new Response(body))).rejects.toThrow("unknown encoding");
  });

  test("reports a status from headers or trailers, and never accepts a cut response", async () => {
    await expect(read(new Response(null, { headers: { "grpc-status": "5", "grpc-message": "not%20here" } }))).rejects.toMatchObject({ code: 5, message: "not here" });
    await expect(read(new Response(trailers("grpc-status: 7\r\ngrpc-message: no%21")))).rejects.toMatchObject({ code: 7, message: "no!" });
    await expect(read(new Response("busy", { status: 503 }))).rejects.toMatchObject({ code: Code.UNAVAILABLE });
    await expect(read(new Response(frame(encode([1, "one"]))))).rejects.toMatchObject({ code: Code.UNAVAILABLE });
    await expect(read(new Response(concat([frame(encode([1, "one"]))]).slice(0, 7)))).rejects.toMatchObject({ code: Code.UNAVAILABLE });
  });
});

describe("the key", () => {
  test("must have two parts", () => {
    for (const key of ["", "ak-only", ":", "a:", ":b", "a:b:c", "a b:c"]) expect(() => provider(key)).toThrow(ProviderError);
  });

  test("is checked with one request that Cloudflare converts to gRPC", async () => {
    await provider().verify(signal);
    expect(modal.methods()).toEqual(["AuthTokenGet"]);
    const [sent] = modal.calls;
    expect(sent?.init).toMatchObject({ method: "POST", redirect: "manual", signal, cf: { grpcWeb: "convert" } });
    expect(sent?.headers.get("content-type")).toBe("application/grpc-web+proto");
  });

  test("a refused key is an auth error without the key in it", async () => {
    const error = await failure(provider(`${ID}:as-wrong`).verify(signal));
    expect(error.kind).toBe("auth");
    expect(error.message).toContain("Token validation failed");
    expect(error.message).not.toContain(ID);
    expect(error.message).not.toContain(SECRET);
  });

  test("a session token is reused, and renewed before it expires or when it is refused", async () => {
    const one = provider();
    await one.findByJob("x", signal);
    await one.findByJob("x", signal);
    expect(modal.tokens).toBe(1);
    let refusals = 1;
    modal.override.set("SandboxGetFromNameV2", () => {
      if (refusals-- > 0) throw new RpcError(Code.UNAUTHENTICATED, "Jwt is expired");
      return [encode([1, "sb-9"])];
    });
    expect(await one.findByJob("x", signal)).toEqual(["sb-9"]);
    expect(modal.tokens).toBe(2);

    modal.tokenSeconds = 60;
    const two = provider();
    await two.findByJob("x", signal);
    await two.findByJob("x", signal);
    expect(modal.tokens).toBe(4);
  });
});

describe("errors", () => {
  test("have a kind that says whether something can exist", async () => {
    const kinds = [
      [Code.UNAVAILABLE, "retryable"], [Code.RESOURCE_EXHAUSTED, "retryable"], [Code.UNKNOWN, "retryable"], [Code.INTERNAL, "retryable"],
      [Code.DEADLINE_EXCEEDED, "retryable"], [Code.INVALID_ARGUMENT, "rejected"], [Code.FAILED_PRECONDITION, "rejected"],
      [Code.PERMISSION_DENIED, "auth"], [Code.UNAUTHENTICATED, "auth"],
    ] as const;
    for (const [code, kind] of kinds) {
      modal.override.set("SandboxCreateV2", fails(code));
      expect((await failure(provider().create(spec, signal))).kind).toBe(kind);
    }
  });

  test("a failed connection and an aborted call are retryable", async () => {
    const offline = createModalProvider({ apiKey: KEY, fetch: Object.assign(async () => { throw new Error(SECRET); }, { preconnect: () => {} }) });
    const error = await failure(offline.create(spec, signal));
    expect(error.kind).toBe("retryable");
    expect(error.message).not.toContain(SECRET);
    const aborted = await failure(provider().create(spec, AbortSignal.abort()));
    expect([aborted.kind, aborted.message.includes("aborted")]).toEqual(["retryable", true]);
  });
});

describe("create", () => {
  test("refuses a spec without a policy or a lifetime before any request", async () => {
    const broken: Partial<Record<keyof SandboxSpec, unknown>>[] = [
      { network: undefined }, { network: ["*.npmjs.org"] }, { network: ["1.1.1.1"] }, { network: [""] }, { maxLifetimeSeconds: undefined },
      { maxLifetimeSeconds: 0 }, { maxLifetimeSeconds: 86_401 }, { cpu: 0.5 }, { memoryGiB: 0 }, { jobId: "a b" }, { imageId: "" },
    ];
    for (const change of broken) {
      expect((await failure(provider().create({ ...spec, ...change } as SandboxSpec, signal))).kind).toBe("rejected");
    }
    expect(modal.calls).toHaveLength(0);
  });

  test("sends the limits and the policy in one request", async () => {
    await sandbox();
    const request = modal.calls.find(({ method }) => method === "SandboxCreateV2")?.request;
    const definition = request?.message(2);
    expect([request?.string(1), definition?.string(3), definition?.number(7), definition?.string(30)]).toEqual(["ap-1", "im-1", 1800, "job-1"]);
    const resources = definition?.message(5);
    // 4 vCPUs are 2 physical cores.
    expect([resources?.number(3), resources?.number(7), resources?.number(2), resources?.number(5)]).toEqual([2000, 2000, 8192, 8192]);
    const routes = definition?.message(44).messages(2) ?? [];
    expect(routes).toHaveLength(2);
    expect(routes[0]?.message(2).raw(3).map(text)).toEqual(["github.com", "registry.npmjs.org"]);
    expect(routes[1]?.message(4).message(20).has(1)).toBe(true);
    const variables = request?.message(6).message(2).messages(1).map((entry) => [entry.string(1), entry.string(2)]);
    expect(variables).toEqual([["A", "1"], ["NODE_ENV", "test"]]);
  });

  test("an empty list blocks everything", async () => {
    await provider().create({ ...spec, network: [], env: {} }, signal);
    const request = modal.calls.find(({ method }) => method === "SandboxCreateV2")?.request;
    const routes = request?.message(2).message(44).messages(2) ?? [];
    expect(routes.map((route) => route.has(4) && route.message(4).message(20).has(1))).toEqual([true]);
    expect(request?.has(6)).toBe(false);
  });

  test("gives one sandbox per job, also for concurrent calls and after it ended", async () => {
    const ids = await Promise.all([1, 2, 3, 4].map(() => sandbox()));
    expect(new Set(ids)).toEqual(new Set(["sb-1"]));
    await provider().destroy("sb-1", signal);
    expect(await sandbox()).toBe("sb-1");
    expect(modal.sandboxes.size).toBe(1);
  });

  test("a name whose sandbox cannot be found is retryable", async () => {
    modal.override.set("SandboxCreateV2", fails(Code.ALREADY_EXISTS));
    expect((await failure(provider().create(spec, signal))).kind).toBe("retryable");
  });
});

describe("status", () => {
  test("is ready only for a running sandbox that was made with this spec", async () => {
    const id = await sandbox();
    const box = modal.sandboxes.get(id);
    if (!box) throw new Error("no sandbox");
    expect(await provider().status(id, spec, signal)).toEqual({ status: "ready" });
    expect(await provider().status(id, { ...spec, network: ["github.com", "registry.npmjs.org"], env: { A: "1", NODE_ENV: "test" } }, signal)).toEqual({ status: "ready" });
    for (const change of [{ network: [] }, { network: [...spec.network, "example.com"] }, { maxLifetimeSeconds: 1801 }, { cpu: 2 }, { env: {} }, { jobId: "job-2" }]) {
      expect((await provider().status(id, { ...spec, ...change }, signal)).status).toBe("policy_mismatch");
    }
    box.state = 3;
    expect((await provider().status(id, spec, signal)).status).toBe("pending");
    box.tags = [];
    expect((await provider().status(id, spec, signal)).status).toBe("policy_mismatch");
    for (const state of [5, 6]) {
      box.state = state;
      expect(await provider().status(id, spec, signal)).toEqual({ status: "gone", message: "The sandbox ended: reached its timeout" });
    }
    expect((await provider().status("sb-404", spec, signal)).status).toBe("gone");
  });
});

describe("search and deletion", () => {
  test("deletion is confirmed only when Modal reports the end", async () => {
    const id = await sandbox();
    expect(await provider().findByJob(spec.jobId, signal)).toEqual([id]);
    expect(await provider().isGone(id, signal)).toBe(false);
    const box = modal.sandboxes.get(id);
    if (box) box.state = 5;
    expect(await provider().isGone(id, signal)).toBe(false);
    await provider().destroy(id, signal);
    await provider().destroy(id, signal);
    await provider().destroy("sb-404", signal);
    expect(await provider().isGone(id, signal)).toBe(true);
    expect(await provider().isGone("sb-404", signal)).toBe(true);
    expect(await provider().findByJob(spec.jobId, signal)).toEqual([]);
    modal.override.set("SandboxGetStatus", fails(Code.UNAVAILABLE));
    expect((await failure(provider().isGone(id, signal))).kind).toBe("retryable");
  });
});

describe("images", () => {
  const log = (line: string) => encode([2, encode([1, line])]);

  test("a finished image needs one request", async () => {
    modal.override.set("ImageGetOrCreate", () => [encode([1, "im-7"], [2, encode([1, 1])])]);
    expect(await provider().prepareImage("node", "node:22", signal)).toEqual({ status: "ready", id: "im-7" });
    const request = modal.calls.find(({ method }) => method === "ImageGetOrCreate")?.request;
    expect([request?.message(2).string(6), request?.string(4), request?.string(9)]).toEqual(["FROM node:22", "ap-1", "2025.06"]);
  });

  test("a running build is asked again without a second request to build", async () => {
    modal.override.set("ImageGetOrCreate", () => [encode([1, "im-7"])]);
    modal.override.set("ImageJoinStreaming", () => [log("pulling")]);
    const one = provider();
    expect(await one.prepareImage("node", "node:22", signal)).toEqual({ status: "pending", id: "im-7" });
    expect(await one.prepareImage("node", "node:22", signal)).toEqual({ status: "pending", id: "im-7" });
    modal.override.set("ImageJoinStreaming", () => [log("pulled"), encode([1, encode([1, 1])])]);
    expect(await one.prepareImage("node", "node:22", signal)).toEqual({ status: "ready", id: "im-7" });
    expect(modal.methods().filter((method) => method === "ImageGetOrCreate")).toHaveLength(1);
  });

  test("a stopped app is looked up again", async () => {
    const one = provider();
    modal.override.set("ImageGetOrCreate", fails(Code.FAILED_PRECONDITION, "app is stopped"));
    await failure(one.prepareImage("node", "node:22", signal));
    await failure(one.prepareImage("node", "node:22", signal));
    expect(modal.methods().filter((method) => method === "AppGetOrCreate")).toHaveLength(2);
  });

  test("a failed build reports the end of its log", async () => {
    modal.override.set("ImageGetOrCreate", () => [encode([1, "im-7"])]);
    modal.override.set("ImageJoinStreaming", () => [log("no such host\n"), encode([1, encode([1, 2])])]);
    const image = await provider().prepareImage("node", "node:22", signal);
    expect(image).toEqual({ status: "failed", id: "im-7", message: 'Modal could not prepare "node:22": no such host' });
  });

  test("a reference cannot add lines to the Dockerfile", async () => {
    for (const reference of ["", "node:22\nRUN true", "node AS x", "--platform=x"]) {
      expect((await failure(provider().prepareImage("node", reference, signal))).kind).toBe("rejected");
    }
    expect(modal.calls).toHaveLength(0);
  });
});

describe("processes", () => {
  test("keep their exit code and their output in order", async () => {
    const id = await sandbox();
    await start(id, "p", "echo out; echo err >&2; echo again >/dev/stdout; cat; exit 7");
    expect(await finish(id, "p")).toEqual({ state: "exited", exitCode: 7 });
    expect(await provider().logs(id, "p", null, signal)).toEqual({ text: "out\nerr\nagain\n", cursor: "14", more: false, gap: false });
    const request = modal.calls.find(({ method }) => method === "TaskExecStart")?.request;
    expect([request?.string(1), request?.string(2), request?.number(6)]).toEqual(["ta-1", "p", 80]);
  });

  test("run once, also after Modal forgot them", async () => {
    const id = await sandbox();
    const command = "echo run >>once; exit 3";
    await Promise.all([start(id, "p", command), start(id, "p", command)]);
    await finish(id, "p");
    modal.execs.clear();
    expect(await provider().inspect(id, "p", signal)).toEqual({ state: "exited", exitCode: 3 });
    await start(id, "p", command);
    expect(await finish(id, "p")).toEqual({ state: "exited", exitCode: 3 });
    expect(readFileSync(path.join(modal.root, "once"), "utf8")).toBe("run\n");
  });

  test("a timeout differs from exit code 137", async () => {
    const id = await sandbox();
    await Promise.all([start(id, "slow", "echo begin; exec sleep 30", 1), start(id, "killed", "kill -9 $$")]);
    expect(await finish(id, "killed")).toEqual({ state: "exited", exitCode: 137 });
    expect(await finish(id, "slow")).toEqual({ state: "timed_out" });
    // Some shells, such as dash, report the kill in the log.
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

  test("do not time out when the timer's sleep is killed", async () => {
    const id = await sandbox();
    const seconds = 90_000 + Math.floor(Math.random() * 9000);
    await start(id, "p", `while [ ! -s go ]; do sleep 0.05; done; cat go; exit 3`, seconds);
    let timer: number | undefined;
    while (!timer) {
      const list = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,args="]).stdout.toString();
      const rows = [...list.matchAll(/^\s*(\d+)\s+(\d+)\s+(.*)$/gm)].map(([, pid, parent, args]) => ({ pid: Number(pid), parent: Number(parent), args }));
      const isOurs = (pid: number): boolean => pid === process.pid || rows.some((row) => row.pid === pid && isOurs(row.parent));
      timer = rows.find((row) => row.args === `sleep ${seconds}` && isOurs(row.pid))?.pid;
      await Bun.sleep(20);
    }
    process.kill(timer);
    await Bun.sleep(100);
    writeFileSync(path.join(modal.root, "go"), "went on\n");
    expect(await finish(id, "p")).toEqual({ state: "exited", exitCode: 3 });
    expect((await provider().logs(id, "p", null, signal)).text).toBe("went on\n");
  }, 15_000);

  test("a timeout also ends the command's children", async () => {
    const id = await sandbox();
    await start(id, "p", `(sleep 3; echo late >"${modal.root}/late") & wait`, 1);
    expect(await finish(id, "p")).toEqual({ state: "timed_out" });
    await Bun.sleep(2500);
    expect(existsSync(path.join(modal.root, "late"))).toBe(false);
  }, 15_000);

  test("one without a result is lost, and an unknown one is null", async () => {
    const id = await sandbox();
    await start(id, "p", "true");
    await finish(id, "p");
    writeFileSync(path.join(modal.root, "state/p/result"), "");
    expect((await provider().inspect(id, "p", signal))?.state).toBe("lost");
    expect(await provider().inspect(id, "never", signal)).toBeNull();
    expect((await failure(provider().logs(id, "never", null, signal))).kind).toBe("rejected");
  });

  test("need a safe name and a limit", async () => {
    for (const change of [{ name: "../x" }, { name: "a/b" }, { name: "" }, { timeoutSeconds: 0 }]) {
      const process = { name: "p", command: "true", cwd: "/tmp", timeoutSeconds: 5, ...change };
      expect((await failure(provider().start("sb-1", process, signal))).kind).toBe("rejected");
    }
    expect(modal.calls).toHaveLength(0);
  });
});

describe("logs", () => {
  test("return at once while a process is silent", async () => {
    const id = await sandbox();
    await start(id, "p", "printf begin; sleep 3");
    let page = await provider().logs(id, "p", null, signal);
    while (page.text === "") page = await provider().logs(id, "p", page.cursor, signal);
    expect(page).toEqual({ text: "begin", cursor: "5", more: false, gap: false });
    expect(await provider().logs(id, "p", "5", signal)).toEqual({ text: "", cursor: "5", more: false, gap: false });
    expect(await provider().inspect(id, "p", signal)).toEqual({ state: "running" });
  });

  test("pages never split a character", async () => {
    const id = await sandbox();
    await start(id, "p", "true");
    await finish(id, "p");
    const expected = `a${"世".repeat(700_000)}😀end`;
    writeFileSync(path.join(modal.root, "state/p/log"), expected);
    let all = "";
    let cursor: string | null = null;
    let pages = 0;
    for (let more = true; more; pages += 1) {
      const page = await provider().logs(id, "p", cursor, signal);
      all += page.text;
      ({ cursor, more } = page);
    }
    expect(all === expected).toBe(true);
    expect(pages).toBe(3);
  });

  test("wait for the rest of a character that is still being written", async () => {
    const id = await sandbox();
    await start(id, "p", "true");
    await finish(id, "p");
    const file = path.join(modal.root, "state/p/log");
    const bytes = new TextEncoder().encode("ok😀");
    writeFileSync(file, bytes.slice(0, 5));
    expect(await provider().logs(id, "p", null, signal)).toMatchObject({ text: "ok", cursor: "2" });
    expect(await provider().logs(id, "p", "2", signal)).toMatchObject({ text: "", cursor: "2", more: false });
    writeFileSync(file, bytes);
    expect(await provider().logs(id, "p", "2", signal)).toMatchObject({ text: "😀", cursor: "6" });
  });

  test("a short page is retried instead of skipped", async () => {
    const id = await sandbox();
    modal.override.set("TaskExecStdioRead", () => [encode([1, "100\npartial"])]);
    expect((await failure(provider().logs(id, "p", null, signal))).kind).toBe("retryable");
    expect((await failure(provider().logs(id, "p", "x", signal))).kind).toBe("rejected");
  });
});

describe("upload", () => {
  const body = (...parts: string[]) => new Response(parts.join("")).body as ReadableStream<Uint8Array>;

  test("replaces the whole file and can be repeated", async () => {
    const id = await sandbox();
    const file = path.join(modal.root, "a/b/file.bin");
    await provider().upload(id, file, body("first, longer"), 13, signal);
    const large = "x".repeat(900_000);
    for (let round = 0; round < 2; round += 1) await provider().upload(id, file, body(large), large.length, signal);
    expect(readFileSync(file, "utf8") === large).toBe(true);
    expect(readdirSync(path.dirname(file))).toEqual(["file.bin"]);
    await provider().upload(id, file, body(""), 0, signal);
    expect(readFileSync(file, "utf8")).toBe("");
  });

  test("a body of another size leaves the old file", async () => {
    const id = await sandbox();
    const file = path.join(modal.root, "file.bin");
    await provider().upload(id, file, body("old"), 3, signal);
    for (const size of [2, 9]) {
      const error = await failure(provider().upload(id, file, body("newer"), size, signal));
      expect([error.kind, error.message.includes("declared size")]).toEqual(["retryable", true]);
    }
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  test("a refused upload releases its source", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
    expect((await failure(provider().upload("sb-1", "relative", source, 1, signal))).kind).toBe("rejected");
    expect(cancelled).toBe(true);
  });
});

describe("the sandbox's own host", () => {
  test("gets only its own token, which is renewed once", async () => {
    const id = await sandbox();
    const one = provider();
    await one.start(id, { name: "p", command: "true", cwd: "/tmp", timeoutSeconds: 5 }, signal);
    modal.routerToken = "router-secret-token-2";
    await one.inspect(id, "p", signal);
    for (const { method, headers } of modal.calls.filter(({ method }) => method.startsWith("TaskExec"))) {
      expect([method, headers.get("x-modal-token-secret"), headers.get("x-modal-auth-token")]).toEqual([method, null, null]);
    }
  });

  test("a refused token is not an error of the key and does not appear in messages", async () => {
    const id = await sandbox();
    modal.override.set("TaskExecPoll", () => { throw new RpcError(Code.UNAUTHENTICATED, `bad ${modal.routerToken}`); });
    const error = await failure(provider().inspect(id, "p", signal));
    expect(error.kind).toBe("retryable");
    modal.override.set("TaskExecPoll", () => { throw new RpcError(Code.INTERNAL, `bad ${modal.routerToken}`); });
    expect((await failure(provider().inspect(id, "p", signal))).message).not.toContain(modal.routerToken);
  });

  test("an ended sandbox is refused, an unreachable one is retried", async () => {
    const id = await sandbox();
    modal.override.set("TaskExecStart", fails(Code.NOT_FOUND, "already shut down"));
    expect((await failure(start(id, "p", "true"))).kind).toBe("retryable");
    await provider().destroy(id, signal);
    const error = await failure(start(id, "p", "true"));
    expect([error.kind, error.message]).toEqual(["rejected", "The Modal sandbox has ended."]);
  });
});
