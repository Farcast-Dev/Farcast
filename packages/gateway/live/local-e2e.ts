/**
 * Runs the gateway in the real Workers runtime (`wrangler dev --local`) against a fake Daytona that
 * really executes commands, with the real fcg client. It needs no account and never deploys.
 *   bun packages/gateway/live/local-e2e.ts [--keep]
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { GatewayAdminClient } from "../../core/src/gateway-client.ts";
import type { GatewayConfig, GatewayJob, GatewayJobDefinition } from "../../core/src/gateway-protocol.ts";
import { gatewayWranglerConfig } from "../../core/src/gateway.ts";
import { FakeDaytona, type Gate } from "./fake-daytona.ts";

const began = Date.now();
const keep = process.argv.includes("--keep");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-local-e2e-"));
const source = path.join(import.meta.dir, "../src/index.ts");
const fcg = path.join(import.meta.dir, "../client/fcg");
const wrangler = Bun.which("wrangler");
if (!wrangler) throw new Error("wrangler is not installed.");
/** The node next to wrangler goes first, because a version-manager shim downloads node into every new HOME. */
const PATH = `${path.dirname(wrangler)}:${process.env.PATH ?? ""}`;
const instances: Instance[] = [];
const results: { ok: boolean; name: string; detail: string }[] = [];

const seconds = (from = began) => ((Date.now() - from) / 1000).toFixed(1);
const hex = (bytes = 16) => randomBytes(bytes).toString("hex");
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function check<T>(name: string, run: () => Promise<{ detail: string; value: T }>): Promise<T | undefined> {
  const from = Date.now();
  try {
    const { detail, value } = await run();
    results.push({ ok: true, name, detail });
    console.log(`PASS  [${seconds()}s] ${name} (${seconds(from)}s): ${detail}`);
    return value;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ ok: false, name, detail });
    console.log(`FAIL  [${seconds()}s] ${name} (${seconds(from)}s): ${detail}`);
    return undefined;
  }
}

async function until<T>(what: string, limitSeconds: number, poll: () => T | Promise<T>, everyMs = 200): Promise<NonNullable<T>> {
  const deadline = Date.now() + limitSeconds * 1000;
  for (;;) {
    const value = await poll();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out after ${limitSeconds}s: ${what}`);
    await Bun.sleep(everyMs);
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Nothing but a private HOME, so neither wrangler nor fcg can find a real login or key. */
function cleanEnv(home: string): Record<string, string> {
  fs.mkdirSync(path.join(home, "tmp"), { recursive: true });
  return {
    PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"), XDG_DATA_HOME: path.join(home, ".local/share"),
    TMPDIR: path.join(home, "tmp"), LANG: "C.UTF-8", CI: "1", NO_COLOR: "1", FORCE_COLOR: "0",
    WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", WRANGLER_LOG_PATH: path.join(home, "logs"),
    CLOUDFLARE_CF_FETCH_ENABLED: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  };
}

function exec(command: string[], cwd: string, env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0] ?? "", command.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (data) => { out += data; });
    child.stderr.on("data", (data) => { err += data; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

/** The process and every descendant, read from /proc. */
function processTree(pid: number): number[] {
  const parents = new Map<number, number>();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch {}
  }
  const tree = [pid];
  for (const parent of tree) for (const [child, of] of parents) if (of === parent) tree.push(child);
  return tree;
}

async function bundle(entry: string, outfile: string): Promise<void> {
  // The options of build.ts, which itself writes into the checkout.
  const built = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm", external: ["cloudflare:*"], sourcemap: "none" });
  assert(built.success && built.outputs[0], `Bundling failed: ${built.logs.join("\n")}`);
  await Bun.write(outfile, built.outputs[0]);
}

const deployment = { name: "farcast-gateway", accountId: "0".repeat(32), bucket: "farcast-gateway-snapshots-00000000" };
const productConfig = () => gatewayWranglerConfig(deployment, "0.0.0-live");

class Instance {
  readonly dir: string;
  readonly home: string;
  readonly fake: FakeDaytona;
  readonly adminToken = `fgw_admin_${randomBytes(32).toString("base64url")}`;
  readonly apiKey = `dummy-${hex()}`;
  readonly admin: GatewayAdminClient;
  peakRss = 0;
  private child: ChildProcess | null = null;
  private port = 0;
  private inspector = 0;
  private sampler: ReturnType<typeof setInterval> | undefined;

  constructor(readonly name: string, private readonly entry: string) {
    this.dir = path.join(root, name);
    this.home = path.join(this.dir, "home");
    fs.mkdirSync(path.join(this.dir, "boxes"), { recursive: true });
    this.fake = new FakeDaytona(path.join(this.dir, "boxes"), this.apiKey);
    // The product's client accepts only HTTPS, so its requests are redirected here.
    this.admin = new GatewayAdminClient("https://gateway.invalid", this.adminToken, (input, init) =>
      fetch(String(input).replace("https://gateway.invalid", this.url), { ...init, keepalive: false }));
    instances.push(this);
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get log(): string {
    return fs.readFileSync(path.join(this.dir, "wrangler.log"), "utf8");
  }

  get state(): string {
    return path.join(this.dir, "state");
  }

  async start(): Promise<void> {
    const work = path.join(this.dir, "work");
    if (!this.port) {
      this.port = await freePort();
      this.inspector = await freePort();
      await bundle(this.entry, path.join(work, "worker.js"));
      const config = productConfig();
      fs.writeFileSync(path.join(work, "wrangler.json"), JSON.stringify({ ...config, vars: { ...config.vars, FAKE_DAYTONA: this.fake.url } }));
      fs.writeFileSync(path.join(work, ".dev.vars"), `ADMIN_TOKEN_HASH="${sha256(this.adminToken)}"\nDAYTONA_API_KEY="${this.apiKey}"\n`, { mode: 0o600 });
    }
    const log = fs.openSync(path.join(this.dir, "wrangler.log"), "a");
    this.child = spawn(wrangler as string, [
      "dev", "--local", "--config", path.join(work, "wrangler.json"), "--ip", "127.0.0.1", "--port", String(this.port),
      "--inspector-port", String(this.inspector), "--persist-to", this.state, "--show-interactive-dev-session=false",
    ], { cwd: work, env: cleanEnv(this.home), detached: true, stdio: ["ignore", log, log] });
    fs.closeSync(log);
    const { child } = this;
    // A public 404 from the Worker touches no Durable Object, so it cannot wake a job.
    await until(`${this.name}: wrangler to listen`, 40, async () => {
      assert(child.exitCode === null, `wrangler exited: ${this.log.slice(-800)}`);
      const response = await fetch(`${this.url}/ready`, { keepalive: false, signal: AbortSignal.timeout(1000) }).catch(() => null);
      return response?.status === 404 && (await response.text()).includes("not_found");
    });
    this.sampler = setInterval(() => { this.peakRss = Math.max(this.peakRss, this.rss()); }, 100);
  }

  /** Resident memory of workerd in MiB. It holds the Worker, the Durable Object and the R2 simulator. */
  rss(): number {
    let total = 0;
    for (const pid of this.child?.pid ? processTree(this.child.pid) : []) {
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        if (/^Name:\s+workerd$/m.test(status)) total += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) / 1024;
      } catch {}
    }
    return Math.round(total);
  }

  /** SIGKILL, so no part of wrangler or workerd can finish anything. */
  async kill(): Promise<void> {
    clearInterval(this.sampler);
    const pid = this.child?.pid;
    this.child = null;
    if (!pid) return;
    const tree = processTree(pid);
    for (const member of tree) try { process.kill(member, "SIGKILL"); } catch {}
    await until("the killed processes to end", 5, () => tree.every((member) => {
      try { return /^State:\s+Z/m.test(fs.readFileSync(`/proc/${member}/status`, "utf8")); } catch { return true; }
    }), 20);
  }

  async setup(jobs: GatewayConfig["jobs"], tokens: Record<string, Partial<GatewayConfig["tokens"][string]>>): Promise<Record<string, string>> {
    await this.admin.putConfig({
      images: { node: "node:22" }, jobs,
      tokens: Object.fromEntries(Object.entries(tokens).map(([label, policy]) =>
        [label, { jobs: Object.keys(jobs), maxConcurrent: 20, minutesPerDay: 1000, uploadMBPerDay: 5000, ...policy }])),
    });
    const images = await until("the image", 10, async () => {
      const { daytona: images } = await this.admin.prepareImages();
      return images?.node?.status === "ready" ? images : null;
    });
    assert(images.node?.id, "the image has no ID");
    const created: Record<string, string> = {};
    for (const label of Object.keys(tokens)) created[label] = (await this.admin.createToken(label)).token;
    return created;
  }

  async api(token: string, method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const response = await fetch(this.url + route, {
      method, keepalive: false, headers: { Authorization: `Bearer ${token}`, ...headers },
      ...(body === undefined ? {} : { body: body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }),
    });
    const text = await response.text();
    try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
  }

  async cron(): Promise<string> {
    const response = await fetch(`${this.url}/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*`, { keepalive: false });
    assert(response.ok, `scheduled: HTTP ${response.status}`);
    return response.text();
  }

  async live(route: string): Promise<any> {
    return (await fetch(`${this.url}/__live/${route}`, { keepalive: false })).json();
  }

  async upload(token: string, archive: Uint8Array<ArrayBuffer>): Promise<string> {
    const sha = sha256(archive);
    const { status, body } = await this.api(token, "PUT", `/v1/uploads/${sha}`, archive);
    assert(status === 201 || status === 200, `upload: HTTP ${status} ${JSON.stringify(body)}`);
    return sha;
  }

  async submit(token: string, job: string, sha: string): Promise<string> {
    const { status, body } = await this.api(token, "POST", "/v1/jobs", { job, source: sha }, { "Idempotency-Key": hex() });
    assert(status === 202, `create ${job}: HTTP ${status} ${JSON.stringify(body)}`);
    return body.id;
  }

  async job(token: string, id: string): Promise<GatewayJob> {
    const { status, body } = await this.api(token, "GET", `/v1/jobs/${id}`);
    assert(status === 200, `job ${id}: HTTP ${status}`);
    return body;
  }

  settled(token: string, id: string, limitSeconds: number): Promise<GatewayJob> {
    return until(`job ${id} to finish and be cleaned up`, limitSeconds, async () => {
      const job = await this.job(token, id).catch(() => null);
      return job?.finishedAt && job.cleanup === "confirmed" ? job : null;
    }, 500);
  }

  fcg(token: string, repo: string, args: string[], env: Record<string, string> = {}) {
    return exec([fcg, ...args], repo, {
      ...cleanEnv(path.join(this.dir, "agent")), FARCAST_GATEWAY_URL: this.url, FARCAST_GATEWAY_TOKEN: token, FCG_POLL_SECONDS: "0.5", ...env,
    });
  }
}

const job = (commands: string[], gate?: Gate): GatewayJobDefinition => ({
  provider: "daytona", image: "node", cpu: 2, memoryGiB: 2, timeoutMinutes: 5, network: ["registry.npmjs.org"], commands,
  ...(gate ? { env: { LIVE_GATE: gate } } : {}),
});

async function repository(name: string, files: Record<string, string | Uint8Array>): Promise<string> {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
  const env = cleanEnv(path.join(root, `${name}-home`));
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "start"]]) {
    const { code, err } = await exec(["git", ...args], dir, env);
    assert(code === 0, `git ${args[0]}: ${err}`);
  }
  return dir;
}

async function archive(): Promise<Uint8Array<ArrayBuffer>> {
  const dir = await repository(`archive-${hex(4)}`, { "file.txt": `content ${hex()}\n` });
  const { code } = await exec(["tar", "-czf", `${dir}.tgz`, "file.txt"], dir, cleanEnv(`${dir}-home`));
  assert(code === 0, "tar failed");
  return new Uint8Array(await Bun.file(`${dir}.tgz`).arrayBuffer());
}

const jobId = (text: string): string => /job-[0-9a-f-]{36}/.exec(text)?.[0] ?? "";
const once = (counts: Record<string, number>, steps: number) => {
  const names = ["setup", ...Array.from({ length: steps }, (_, step) => `step-${step}`)];
  return Object.keys(counts).length === names.length && names.every((name) => counts[name] === 1);
};

/** Fix loop, limits, cancel, isolation, wrong hash and one slow provider call. */
async function everyday(): Promise<void> {
  const gateway = new Instance("everyday", path.join(import.meta.dir, "local-worker.ts"));
  await gateway.start();
  const tokens = await gateway.setup({
    test: job(["test -f new.txt && test ! -e .env && echo files-ok", "sh test.sh"]),
    long: job(["i=0; while [ $i -lt 60 ]; do i=$((i+1)); echo tick $i; sleep 1; done"]),
    quick: job(["echo quick"]),
    slow: job(["echo slow"], "status-slow"),
  }, { claude: {}, codex: {}, limited: { maxConcurrent: 1 } });
  const { claude = "", codex = "", limited = "" } = tokens;
  const repo = await repository("agent-repo", {
    "test.sh": 'if [ "$(cat value.txt)" = good ]; then echo "1 passed"; else echo "expected good, got $(cat value.txt)" >&2; exit 7; fi\n', "value.txt": "good\n",
  });

  await Promise.all([
    check("fail, fix, pass through fcg", async () => {
      fs.writeFileSync(path.join(repo, "value.txt"), "bad\n");
      fs.writeFileSync(path.join(repo, "new.txt"), "untracked\n");
      fs.writeFileSync(path.join(repo, ".env"), "NOT_A_SECRET=1\n");
      const failed = await gateway.fcg(claude, repo, ["run", "test"]);
      const seen = `exit ${failed.code}: ${failed.out}${failed.err}`;
      assert(failed.code === 1 && /files-ok/.test(failed.out) && /expected good, got bad/.test(failed.out) && /Exit code 7\. Stopped at step 2 of 2/.test(failed.out), seen);
      assert(/sensitive/.test(failed.err) && /\.env/.test(failed.err), `.env was not reported: ${failed.err}`);
      fs.writeFileSync(path.join(repo, "value.txt"), "good\n");
      const passed = await gateway.fcg(claude, repo, ["run", "test"]);
      assert(passed.code === 0 && /1 passed/.test(passed.out), `exit ${passed.code}: ${passed.out}${passed.err}`);
      const ids = [failed.out, passed.out].map(jobId);
      assert(ids[0] !== ids[1], "the second run reused the first job");
      for (const id of ids) {
        await gateway.settled(claude, id, 20);
        assert(gateway.fake.of(id).length === 1 && once(gateway.fake.executions(id), 2), `${id}: ${JSON.stringify(gateway.fake.executions(id))}`);
      }
      const log = await gateway.fcg(claude, repo, ["logs", ids[0] ?? ""]);
      return { value: null, detail: `fcg exit 1 then 0; first log ${JSON.stringify(log.out)}` };
    }),

    check("concurrency 429, foreign token 404, live logs and cancel", async () => {
      const sha = await gateway.upload(limited, await archive());
      const id = await gateway.submit(limited, "long", sha);
      const second = await gateway.api(limited, "POST", "/v1/jobs", { job: "quick", source: sha }, { "Idempotency-Key": hex() });
      assert(second.status === 429 && second.body.error.code === "limit", `second job: HTTP ${second.status} ${JSON.stringify(second.body)}`);
      const viaFcg = await gateway.fcg(limited, repo, ["run", "quick"]);
      assert(viaFcg.code === 4 && /HTTP 429/.test(viaFcg.err), `fcg at the limit: ${viaFcg.code} ${viaFcg.err}`);
      const foreign = await Promise.all([["GET", ""], ["GET", "/logs"], ["POST", "/cancel"]].map(([method = "", suffix = ""]) =>
        gateway.api(codex, method, `/v1/jobs/${id}${suffix}`).then(({ status }) => status)));
      assert(foreign.every((status) => status === 404), `foreign token: ${foreign}`);
      const stolen = await gateway.api(codex, "POST", "/v1/jobs", { job: "quick", source: sha }, { "Idempotency-Key": hex() });
      assert(stolen.status === 404, `foreign snapshot: HTTP ${stolen.status}`);
      const live = await until("live log lines", 25, async () => {
        const { out } = await gateway.fcg(limited, repo, ["logs", id]);
        return out.includes("tick 1\n") ? out : null;
      });
      const pid = gateway.fake.of(id)[0]?.processes.at(-1)?.child.pid ?? 0;
      const cancelled = await gateway.fcg(limited, repo, ["cancel", id]);
      assert(cancelled.code === 0 && /cancelled/.test(cancelled.out), `cancel: ${cancelled.out}${cancelled.err}`);
      const done = await gateway.settled(limited, id, 25);
      assert(done.state === "cancelled" && !fs.existsSync(`/proc/${pid}`), "the command still runs");
      const wait = await gateway.fcg(limited, repo, ["wait", id]);
      assert(wait.code === 6, `fcg wait: exit ${wait.code}`);
      const next = await gateway.submit(limited, "quick", sha);
      assert((await gateway.settled(limited, next, 40)).state === "passed", "the freed slot does not work");
      return { value: null, detail: `429 "${second.body.error.message}"; foreign ${foreign}; ${live.trim().split("\n").length} lines while running; cancel deleted ${gateway.fake.of(id).length} sandbox; slot freed` };
    }),

    check("wrong hash on upload", async () => {
      const { error } = await gateway.live("r2-wrong-hash");
      const { status, body } = await gateway.api(claude, "PUT", `/v1/uploads/${"0".repeat(64)}`, await archive());
      const chunked = await new Promise<number>((resolve, reject) => {
        const request = http.request(`${gateway.url}/v1/uploads/${"1".repeat(64)}`, { method: "PUT", headers: { Authorization: `Bearer ${claude}`, "Transfer-Encoding": "chunked" } },
          (response) => { response.resume(); resolve(response.statusCode ?? 0); });
        request.on("error", reject);
        request.end("body without a length");
      });
      const detail = `R2 says "${error}"; product: HTTP ${status} ${JSON.stringify(body)}; chunked upload: HTTP ${chunked}`;
      assert(status === 400 && body.error?.code === "invalid" && chunked === 400, detail);
      return { value: null, detail };
    }),
  ]);

  await check("one slow provider call does not stall other jobs", async () => {
    const sha = await gateway.upload(claude, await archive());
    const from = Date.now();
    const slow = await gateway.submit(claude, "slow", sha);
    await until("the slow call", 10, () => gateway.fake.reached.has(`status-slow ${slow}`));
    const quick = await gateway.submit(claude, "quick", sha);
    const submitted = Date.now();
    await until("the other job to start", 60, () => gateway.fake.createCalls.has(quick), 50);
    const waited = (Date.now() - submitted) / 1000;
    const [a, b] = await Promise.all([gateway.settled(claude, slow, 90), gateway.settled(claude, quick, 90)]);
    assert(a.state === "passed" && b.state === "passed", `${a.state} ${b.state}`);
    const detail = `a new job waited ${waited.toFixed(1)}s for its first provider call while another job's status call took ${gateway.fake.slowMs / 1000}s`;
    assert(waited < 5, detail);
    return { value: null, detail: `${detail} (${seconds(from)}s in total)` };
  });
  await finishInstance(gateway);
}

/** Every job sits at another point of its life when wrangler is killed. */
async function crashes(): Promise<void> {
  const gateway = new Instance("crashes", path.join(import.meta.dir, "local-worker.ts"));
  await gateway.start();
  const gates = {
    "create, request lost": "create-dropped", "create, answer lost": "create-lost", "sandbox upload": "upload-stuck",
    "start, request lost": "start-dropped", "start, answer lost": "start-lost", "delete, answer lost": "delete-lost",
  } as const satisfies Record<string, Gate>;
  const running = "echo before; while [ ! -f $HOME/release ]; do sleep 0.1; done; echo after";
  const jobs = Object.fromEntries(Object.values(gates).map((gate) => [gate, job(["echo one", "echo two"], gate)]));
  const { claude = "" } = await gateway.setup({ ...jobs, running: job([running, "echo two"]) }, { claude: {} });
  const sha = await gateway.upload(claude, await archive());
  const names = [...Object.keys(gates), "command runs"];
  const ids = Object.fromEntries(await Promise.all(names.map(async (name) =>
    [name, await gateway.submit(claude, name in gates ? gates[name as keyof typeof gates] : "running", sha)] as const)));
  const runningId = ids["command runs"] ?? "";

  const half = new Uint8Array(randomBytes(8 * 1024 * 1024));
  const halfSha = sha256(half);
  const killed: Record<string, number> = {};
  let callsBefore = 0;
  let restarted = 0;

  // One stuck call holds up the alarm for every job, so each point that is reached gets its own crash.
  const ready = await check("SIGKILL at every crash point", async () => {
    let kills = 0;
    while (names.some((name) => !killed[name])) {
      const reached = () => names.filter((name) => !killed[name] && (name in gates
        ? gateway.fake.reached.has(`${gates[name as keyof typeof gates]} ${ids[name]}`)
        : gateway.fake.executions(runningId)["step-0"] === 1));
      await until(`a crash point of ${names.filter((name) => !killed[name])}`, 60, () => reached().length > 0, 50);
      let request: http.ClientRequest | undefined;
      if (!kills) {
        // Half a snapshot is on its way from the agent to R2.
        request = http.request(`${gateway.url}/v1/uploads/${halfSha}`, { method: "PUT", headers: { Authorization: `Bearer ${claude}`, "Content-Length": half.length } });
        request.on("error", () => {});
        request.write(half.subarray(0, half.length / 2));
      }
      await Bun.sleep(400);
      const hit = reached();
      await gateway.kill();
      kills++;
      request?.destroy();
      for (const name of hit) killed[name] = Date.now();
      // This command ends while no gateway is running.
      if (hit.includes("command runs")) gateway.fake.release(runningId);
      await Bun.sleep(300);
      callsBefore = gateway.fake.calls.length;
      await gateway.start();
      restarted = Date.now();
      // After a crash all jobs wait for the lease, so the cron handler moves the untouched ones on.
      // Nothing helps after the last crash.
      if (names.some((name) => !killed[name])) await gateway.cron();
    }
    return { value: true, detail: `${kills} crashes and restarts on the same state` };
  });
  if (!ready) return finishInstance(gateway);

  await Promise.all([
    check("alarms resume on their own after the restart", async () => {
      const first = await until("the first provider call without any request to the gateway", 100, () => gateway.fake.calls[callsBefore]);
      return { value: null, detail: `first call ${((first.at - restarted) / 1000).toFixed(1)}s after wrangler was back: ${first.what}` };
    }).then(() => Promise.all([
      check("agent upload cut by the crash can be repeated", async () => {
        const { status } = await gateway.api(claude, "PUT", `/v1/uploads/${halfSha}`, half);
        assert(status === 201, `HTTP ${status}`);
        return { value: null, detail: `HTTP ${status}` };
      }),
      ...Object.entries(ids).map(([name, id]) => check(`crash: ${name}`, async () => {
        const done = await gateway.settled(claude, id, 170);
        const { fake } = gateway;
        const [box] = fake.of(id);
        const log = (await gateway.api(claude, "GET", `/v1/jobs/${id}/logs`, undefined, { Accept: "text/plain" })).body;
        const detail = `${done.state}${done.reason ? ` (${done.reason})` : ""} ${((Date.now() - (killed[name] ?? 0)) / 1000).toFixed(0)}s after the kill; ${fake.of(id).length} sandbox, ` +
          `${fake.createCalls.get(id)} create calls, ${box?.uploads} uploads, runs ${JSON.stringify(fake.executions(id))}, ${box?.deletes} deletes; log ${JSON.stringify(log)}`;
        assert(done.state === "passed" && fake.of(id).length === 1 && box?.status === "deleted" && once(fake.executions(id), 2), detail);
        const expected = name === "command runs" ? "before\nafter\n" : "one\n";
        assert(String(log).includes(expected) && String(log).endsWith("$ echo two\ntwo\n") && String(log).split("$ echo two").length === 2, `log: ${detail}`);
        return { value: null, detail };
      })),
    ])),
  ]);
  await finishInstance(gateway);
}

/** A snapshot close to the limit, memory while it streams, and the cron handler. */
async function large(): Promise<void> {
  const plain = new Instance("product-bundle", source);
  await check("the unmodified product bundle starts", async () => {
    await plain.start();
    const status = await plain.admin.status();
    assert(status.providers.daytona && !status.configured && status.version === "0.0.0-live", JSON.stringify(status));
    return { value: null, detail: JSON.stringify(status) };
  });
  await finishInstance(plain);

  const gateway = new Instance("large", path.join(import.meta.dir, "local-worker.ts"));
  await gateway.start();
  const { claude = "" } = await gateway.setup({ big: job(["sha256sum big.bin"], "upload-slow"), nap: job(["sleep 8; echo woke"]) }, { claude: {} });
  const big = randomBytes(90 * 1024 * 1024);
  const repo = await repository("big-repo", { "small.txt": "x\n" });
  fs.writeFileSync(path.join(repo, "big.bin"), big);

  await check("90 MB snapshot arrives intact", async () => {
    const samples: number[] = [];
    gateway.fake.onSlowUpload = () => {
      samples.push(gateway.rss());
      const timer = setInterval(() => { samples.push(gateway.rss()); }, 200);
      setTimeout(() => clearInterval(timer), 3500);
    };
    const run = await gateway.fcg(claude, repo, ["run", "big"], { FCG_WAIT_SECONDS: "120" });
    assert(run.code === 0 && run.out.includes(sha256(big)), `exit ${run.code}: ${run.out}${run.err}\n${gateway.log.slice(-1500)}`);
    const upload = gateway.fake.of(jobId(run.out))[0]?.upload;
    const bad = /out of memory|exceeded.*memory|Uncaught|Error:/i.exec(gateway.log)?.[0];
    assert(!bad, `wrangler log: ${gateway.log.slice(-1500)}`);
    const detail = `${upload?.bytes} bytes, Content-Length ${upload?.contentLength}, Transfer-Encoding ${upload?.encoding}; ` +
      `workerd grew from ${samples[0]} to ${Math.max(...samples)} MiB while Daytona stopped reading for 4s, peak ${gateway.peakRss}`;
    assert(upload?.contentLength && !upload.encoding, detail);
    return { value: null, detail };
  });

  await check("agent upload streams into R2", async () => {
    const data = randomBytes(60 * 1024 * 1024);
    const blobs = () => {
      let total = 0;
      for (const entry of fs.readdirSync(gateway.state, { recursive: true, withFileTypes: true }))
        if (entry.isFile() && /blobs/.test(entry.parentPath)) try { total += fs.statSync(path.join(entry.parentPath, entry.name)).size; } catch {}
      return total;
    };
    const before = blobs();
    const rss = gateway.rss();
    const { status, stored, during } = await new Promise<{ status: number; stored: number; during: number }>((resolve, reject) => {
      let stored = 0;
      let during = 0;
      const request = http.request(`${gateway.url}/v1/uploads/${sha256(data)}`, { method: "PUT", headers: { Authorization: `Bearer ${claude}`, "Content-Length": data.length } },
        (response) => { response.resume(); resolve({ status: response.statusCode ?? 0, stored, during }); });
      request.on("error", reject);
      request.write(data.subarray(0, 40 * 1024 * 1024));
      setTimeout(() => {
        stored = blobs() - before;
        during = gateway.rss();
        request.end(data.subarray(40 * 1024 * 1024));
      }, 2500);
    });
    const detail = `HTTP ${status}; after 40 of 60 MiB, ${(stored / 1024 ** 2).toFixed(1)} MiB were already on R2's disk; workerd ${rss} to ${during} MiB`;
    assert(status === 201 && stored > 30 * 1024 ** 2, detail);
    return { value: null, detail };
  });

  await check("fcg sees a refusal sent before its 90 MB body is read", async () => {
    fs.rmSync(path.join(repo, ".git/farcast-gateway"), { recursive: true });
    const refused = await gateway.fcg(`fgw_${"x".repeat(43)}`, repo, ["run", "nap"]);
    assert(refused.code === 4 && /HTTP 401/.test(refused.err), `wrong token: exit ${refused.code} ${refused.err}`);
    return { value: null, detail: "HTTP 401, exit 4" };
  });

  await check("fcg sees that a 90 MB snapshot is already stored", async () => {
    fs.rmSync(path.join(repo, ".git/farcast-gateway"), { recursive: true, force: true });
    const known = await gateway.fcg(claude, repo, ["run", "nap"], { FCG_WAIT_SECONDS: "0" });
    assert(known.code === 3 && /already had this snapshot/.test(known.err), `known snapshot: exit ${known.code} ${known.err}`);
    await gateway.fcg(claude, repo, ["cancel", jobId(known.out)]);
    await gateway.settled(claude, jobId(known.out), 60);
    return { value: null, detail: "HTTP 200, job started" };
  });

  await check("the cron handler re-arms a lost alarm", async () => {
    const id = await gateway.submit(claude, "nap", await gateway.upload(claude, await archive()));
    await until("the command to start", 30, () => gateway.fake.executions(id)["step-0"] === 1, 50);
    await Bun.sleep(500);
    await gateway.live("drop-alarm");
    const calls = gateway.fake.calls.length;
    await Bun.sleep(8000);
    const { alarm: lost } = await gateway.live("alarm");
    assert(lost === null && gateway.fake.calls.length === calls, "the alarm was not lost, so this proves nothing");
    const answer = await gateway.cron();
    const { alarm } = await gateway.live("alarm");
    const done = await gateway.settled(claude, id, 40);
    assert(alarm !== null && done.state === "passed", `${answer}, alarm ${alarm}, ${done.state}`);
    return { value: null, detail: `8s without an alarm or a provider call; scheduled answered "${answer}"; alarm set; job passed` };
  });
  await finishInstance(gateway);
}

async function dryRun(): Promise<void> {
  const dir = path.join(root, "dry-run");
  const env = cleanEnv(path.join(dir, "home"));
  await check("generated config and bundle pass wrangler deploy --dry-run", async () => {
    const help = await exec([wrangler as string, "deploy", "--help"], dir, env);
    const promise = /--dry-run\s+(.*)/.exec(help.out + help.err)?.[1] ?? "";
    assert(/without actually uploading/.test(promise), `--dry-run no longer promises that: ${promise}`);
    const work = path.join(dir, "work");
    await bundle(source, path.join(work, "worker.js"));
    fs.writeFileSync(path.join(work, "wrangler.json"), JSON.stringify(productConfig()));
    const { code, out, err } = await exec([wrangler as string, "deploy", "--config", path.join(work, "wrangler.json"), "--dry-run", "--outdir", path.join(dir, "out")], work, env);
    const files = fs.existsSync(path.join(dir, "out")) ? fs.readdirSync(path.join(dir, "out")) : [];
    assert(code === 0 && files.includes("worker.js") && !/warning/i.test(out + err), `exit ${code}: ${out}${err}`);
    return { value: null, detail: `${out.replace(/\s+/g, " ").trim()} Files: ${files}` };
  });
}

async function finishInstance(gateway: Instance): Promise<void> {
  await gateway.kill();
  gateway.fake.stop();
  const { problems } = gateway.fake;
  const errors = fs.existsSync(path.join(gateway.dir, "wrangler.log")) ? gateway.log.split("\n").filter((line) => /error|exception|memory/i.test(line)) : [];
  if (problems.length || errors.length) console.log(`NOTE  ${gateway.name}: fake ${JSON.stringify(problems)}; wrangler log ${JSON.stringify(errors.slice(0, 8))}`);
}

async function stopAll(): Promise<void> {
  for (const gateway of instances) {
    await gateway.kill().catch(() => {});
    gateway.fake.stop();
  }
  if (keep) console.log(`Kept ${root}`);
  else fs.rmSync(root, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stopAll().finally(() => process.exit(130)));

try {
  const parts = await Promise.allSettled([everyday(), crashes(), large(), dryRun()]);
  for (const part of parts) if (part.status === "rejected") {
    results.push({ ok: false, name: "harness", detail: String(part.reason) });
    console.log(`FAIL  harness: ${part.reason instanceof Error ? part.reason.stack : part.reason}`);
  }
} finally {
  await stopAll();
}
const failed = results.filter(({ ok }) => !ok);
console.log(`${results.length - failed.length} passed, ${failed.length} failed in ${seconds()}s.`);
process.exit(failed.length ? 1 : 0);
