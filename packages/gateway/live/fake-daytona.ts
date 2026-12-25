/**
 * The Daytona v2 endpoints that src/daytona.ts calls, in the shape of Daytona's API reference.
 * Commands really run, so only pass harmless ones. A job picks a fault with its LIVE_GATE variable.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** `lost` ops act and never answer. `dropped` never acts. Each fires once per sandbox or create key. */
export type Gate =
  | "create-dropped" | "create-lost" | "upload-stuck" | "start-dropped" | "start-lost" | "delete-lost"
  | "status-slow" | "upload-slow";

interface Frame { channel: string; cursor: string; data: string; timestamp: number }
interface Process {
  id: string; name: string; child: ChildProcess; state: "running" | "terminal"; reason: string | null;
  exitCode: number | null; signal: string | null; frames: Frame[];
}
export interface Sandbox {
  id: string; job: string; dir: string; status: string; env: Record<string, string>; timeoutSeconds: number;
  network: Record<string, unknown>; processes: Process[]; upload: { bytes: number; contentLength: string | null; encoding: string | null; sha: string } | null;
  uploads: number; deletes: number;
}
interface CreateBody {
  image: string; idempotency_key: string; labels: Record<string, string>; env: Record<string, string>;
  lifecycle_policy: { timeout_seconds: number }; network_policy: { allow_domains?: string[] };
}
interface ProcessBody { shellCommand: string; cwd: string; name: string; tag: string; timeoutMs: number }

const never = (signal: AbortSignal) =>
  new Promise<Response>((resolve) => signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), { once: true }));
const fail = (status: number, code: string) => Response.json({ code, message: "fake", source: "FAKE", trace_id: "t" }, { status });

export class FakeDaytona {
  readonly sandboxes: Sandbox[] = [];
  readonly createCalls = new Map<string, number>();
  readonly reached = new Set<string>();
  readonly calls: { at: number; job: string; what: string }[] = [];
  readonly problems: string[] = [];
  slowMs = 20_000;
  onSlowUpload: () => void = () => {};
  private readonly images = new Map<string, string>();
  private readonly server;

  constructor(private readonly root: string, private readonly apiKey: string) {
    this.server = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 256 * 1024 * 1024,
      fetch: async (request) => {
        try {
          return await this.route(request);
        } catch (error) {
          if (!request.signal.aborted) this.problems.push(String(error));
          return fail(500, "INTERNAL_SERVER_ERROR");
        }
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  of(job: string): Sandbox[] {
    return this.sandboxes.filter((sandbox) => sandbox.job === job);
  }

  /** How often each command of a job was really spawned. */
  executions(job: string): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const { name } of this.of(job).flatMap((sandbox) => sandbox.processes)) {
      const short = name.slice(job.length + 1);
      counts[short] = (counts[short] ?? 0) + 1;
    }
    return counts;
  }

  /** Lets a command that waits for `$HOME/release` go on. */
  release(job: string): void {
    for (const sandbox of this.of(job)) fs.writeFileSync(path.join(sandbox.dir, "home/release"), "");
  }

  stop(): void {
    for (const sandbox of this.sandboxes) this.kill(sandbox);
    this.server.stop(true);
  }

  private gate(gate: Gate, env: Record<string, string>, job: string): boolean {
    const key = `${gate} ${job}`;
    if (env.LIVE_GATE !== gate || this.reached.has(key)) return false;
    this.reached.add(key);
    return true;
  }

  private kill(sandbox: Sandbox): void {
    for (const { child, state } of sandbox.processes) if (state === "running" && child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("authorization") !== `Bearer ${this.apiKey}`) return fail(401, "UNAUTHORIZED");
    const [area, id = "", ...rest] = url.pathname.slice(1).split("/").map(decodeURIComponent);
    if (area === "images") return await this.image(request, id);
    if (area === "toolbox") return await this.toolbox(request, url, id, rest);
    if (area !== "sandboxes") return fail(404, "ROUTE_NOT_FOUND");
    if (request.method === "POST" && !id) return await this.create(request);
    if (id === "search") {
      const labels = JSON.parse(url.searchParams.get("labels") ?? "{}") as Record<string, string>;
      const found = this.of(labels["farcast-job"] ?? "").filter((sandbox) => sandbox.status !== "deleted");
      return Response.json({ sandboxes: found.map((sandbox) => this.view(sandbox)), next_cursor: null });
    }
    const sandbox = this.sandboxes.find((entry) => entry.id === id);
    if (!sandbox || sandbox.status === "deleted") return fail(404, "NOT_FOUND");
    this.calls.push({ at: Date.now(), job: sandbox.job, what: `${request.method} ${rest[0] ?? "sandbox"}` });
    if (request.method === "DELETE") {
      sandbox.deletes++;
      if (sandbox.status !== "deleting") {
        sandbox.status = "deleting";
        this.kill(sandbox);
        setTimeout(() => {
          sandbox.status = "deleted";
          fs.rmSync(sandbox.dir, { recursive: true, force: true });
        }, 300);
      }
      if (this.gate("delete-lost", sandbox.env, sandbox.job)) return never(request.signal);
      return Response.json({ id, status: "deleting" }, { status: 202 });
    }
    if (rest[0] === "network-policy")
      return Response.json({ desired: sandbox.network, applied: sandbox.network, desired_revision: 1, applied_revision: 1, applied_start_id: "s", status: "applied", error: null });
    if (this.gate("status-slow", sandbox.env, sandbox.job)) await Bun.sleep(this.slowMs);
    return Response.json(this.view(sandbox));
  }

  private view(sandbox: Sandbox) {
    return {
      id: sandbox.id, status: sandbox.status, error: null, labels: sandbox.env ? { "farcast-job": sandbox.job } : {},
      // The adapter insists on HTTPS here. The wrapper entry maps this origin to the fake.
      toolbox_proxy_url: "https://api.daytona.com/toolbox",
      lifecycle_policy: { timeout_seconds: sandbox.timeoutSeconds, on_timeout: "delete", timeout_at: new Date(Date.now() + sandbox.timeoutSeconds * 1000).toISOString() },
    };
  }

  private async image(request: Request, name: string): Promise<Response> {
    if (request.method === "POST") {
      const body = (await request.json()) as { name: string };
      this.images.set(body.name, `img_${this.images.size + 1}`);
      return Response.json({ id: this.images.get(body.name), status: "pending" }, { status: 202 });
    }
    const id = this.images.get(name);
    return id ? Response.json({ id, status: "ready" }) : fail(404, "IMAGE_NOT_FOUND");
  }

  private async create(request: Request): Promise<Response> {
    const body = (await request.json()) as CreateBody;
    const job = body.idempotency_key;
    this.createCalls.set(job, (this.createCalls.get(job) ?? 0) + 1);
    if (this.gate("create-dropped", body.env, job)) return never(request.signal);
    let [sandbox] = this.of(job);
    if (!sandbox) {
      const id = `sbx_${crypto.randomUUID().slice(0, 8)}`;
      const dir = path.join(this.root, id);
      for (const name of ["home", "tmp"]) fs.mkdirSync(path.join(dir, name), { recursive: true });
      const domains = body.network_policy.allow_domains;
      sandbox = {
        id, job: body.labels["farcast-job"] ?? "", dir, status: "booting", env: body.env, timeoutSeconds: body.lifecycle_policy.timeout_seconds,
        network: { version: 2, block_all: true, allow_cidrs: [], allow_domains: domains ?? null }, processes: [], upload: null, uploads: 0, deletes: 0,
      };
      this.sandboxes.push(sandbox);
      const booted = sandbox;
      setTimeout(() => { if (booted.status === "booting") booted.status = "running"; }, 200);
    }
    if (this.gate("create-lost", body.env, job)) return never(request.signal);
    return Response.json({ ...this.view(sandbox), access_token: "one-time" }, { status: 202 });
  }

  private async toolbox(request: Request, url: URL, id: string, [area, item, sub]: string[]): Promise<Response> {
    const sandbox = this.sandboxes.find((entry) => entry.id === id);
    if (!sandbox || sandbox.status === "deleted") return fail(404, "SANDBOX_NOT_FOUND");
    if (sandbox.status !== "running") return fail(409, "SANDBOX_NOT_RUNNING");
    this.calls.push({ at: Date.now(), job: sandbox.job, what: `${request.method} ${area}${sub ? ` ${sub}` : ""}` });
    if (area === "files") return await this.upload(request, url, sandbox);
    if (request.method === "POST") return await this.start(request, sandbox);
    if (sub === "logs") {
      const process = sandbox.processes.find((entry) => entry.id === item);
      if (!process) return fail(404, "PROCESS_NOT_FOUND");
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const frames = process.frames.slice(from, from + Number(url.searchParams.get("limit") ?? 100));
      const next = from + frames.length;
      return Response.json({
        frames, nextCursor: String(next), firstAvailableCursor: "0", truncatedHead: false,
        eof: process.state === "terminal" && next === process.frames.length,
      });
    }
    const tag = url.searchParams.get("tag");
    return Response.json({ items: sandbox.processes.filter((entry) => entry.name === tag).map((entry) => this.processView(entry)) });
  }

  private processView(entry: Process) {
    return {
      id: entry.id, kind: "exec", name: entry.state === "running" ? entry.name : null, tag: entry.name, state: entry.state, reason: entry.reason,
      exitCode: entry.exitCode, signal: entry.signal, pid: entry.child.pid, firstAvailableCursor: "0", lastCursor: String(entry.frames.length), truncatedHead: false,
    };
  }

  private async upload(request: Request, url: URL, sandbox: Sandbox): Promise<Response> {
    sandbox.uploads++;
    const boundary = /boundary=(.+)$/.exec(request.headers.get("content-type") ?? "")?.[1];
    if (!request.body || !boundary) return fail(400, "BAD_REQUEST");
    const reader = request.body.getReader();
    if (this.gate("upload-stuck", sandbox.env, sandbox.job)) {
      await reader.read();
      return never(request.signal);
    }
    const target = path.join(sandbox.dir, url.searchParams.get("path") ?? "");
    const part = `${target}.part`;
    const file = fs.openSync(part, "w");
    const contentLength = request.headers.get("content-length");
    let bytes = 0;
    if (this.gate("upload-slow", sandbox.env, sandbox.job)) {
      const { value } = await reader.read();
      if (value) bytes += fs.writeSync(file, value);
      this.onSlowUpload();
      await Bun.sleep(4000);
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += fs.writeSync(file, value);
    }
    fs.closeSync(file);
    const raw = new Uint8Array(await Bun.file(part).arrayBuffer());
    const head = Buffer.from(raw.subarray(0, 1024)).indexOf("\r\n\r\n") + 4;
    const tail = Buffer.byteLength(`\r\n--${boundary}--\r\n`);
    if (String(bytes) !== contentLength || Buffer.from(raw.subarray(raw.length - tail)).toString() !== `\r\n--${boundary}--\r\n`) return fail(400, "BAD_REQUEST");
    const content = raw.subarray(head, raw.length - tail);
    fs.writeFileSync(target, content);
    fs.rmSync(part);
    sandbox.upload = { bytes: content.length, contentLength, encoding: request.headers.get("transfer-encoding"), sha: new Bun.CryptoHasher("sha256").update(content).digest("hex") };
    return new Response(null, { status: 200 });
  }

  private async start(request: Request, sandbox: Sandbox): Promise<Response> {
    const body = (await request.json()) as ProcessBody;
    const first = body.name.endsWith("-step-0");
    if (first && this.gate("start-dropped", sandbox.env, sandbox.job)) return never(request.signal);
    if (sandbox.processes.some((entry) => entry.name === body.name && entry.state === "running")) return fail(409, "NAME_CONFLICT");
    const local = (text: string) => text.replaceAll("/tmp/farcast-", `${sandbox.dir}/tmp/farcast-`);
    const child = spawn("/bin/sh", ["-c", local(body.shellCommand)], {
      cwd: body.cwd === "/tmp" ? path.join(sandbox.dir, "tmp") : local(body.cwd),
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ...sandbox.env, HOME: path.join(sandbox.dir, "home"), TMPDIR: path.join(sandbox.dir, "tmp") },
      detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const entry: Process = { id: `p_${crypto.randomUUID().slice(0, 8)}`, name: body.name, child, state: "running", reason: null, exitCode: null, signal: null, frames: [] };
    sandbox.processes.push(entry);
    for (const channel of ["stdout", "stderr"] as const) {
      const decoder = new TextDecoder();
      child[channel]?.on("data", (data: Buffer) => entry.frames.push({ channel, cursor: String(entry.frames.length + 1), data: decoder.decode(data, { stream: true }), timestamp: Date.now() }));
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }, body.timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      Object.assign(entry, { state: "terminal", exitCode: code, signal, reason: timedOut ? "timed_out" : signal ? "signaled" : "exited" });
    });
    if (first && this.gate("start-lost", sandbox.env, sandbox.job)) return never(request.signal);
    return Response.json(this.processView(entry), { status: 201 });
  }
}
