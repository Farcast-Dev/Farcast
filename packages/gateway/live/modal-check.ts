/**
 * Checks the Modal adapter against the real API, inside a throwaway Worker. It spends a little credit.
 *   bun packages/gateway/live/modal-check.ts
 * It needs a wrangler login and an active profile in ~/.modal.toml. It deploys one Worker with a random
 * name, stores the Modal token in it as a secret, and deletes the Worker, its sandboxes and its Modal app
 * at the end, also after a failure.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { ImageStatus, LogPage, ProcessStatus, SandboxSpec, SandboxStatus } from "../src/provider.ts";
import type { Reply, WorkerCall } from "./modal-worker.ts";

const ALLOWED = "registry.npmjs.org";
const UPLOAD_BYTES = 90 * 1024 * 1024;
const SHORT_LIFETIME_SECONDS = 45;
const MINUTE = 60_000;
/** Some shells report the kill in the log. */
const KILLED_LOG = /^begin\n(?:Killed\n)?$/;

const run = crypto.randomUUID().slice(0, 8);
const worker = `farcast-modal-spike-${run}`;
const app = `farcast-gateway-spike-${run}`;
const version = crypto.randomUUID();
const bearer = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const modalToken = readModalToken();
const secrets = [bearer, modalToken, ...modalToken.split(":")];

const dir = mkdtempSync(path.join(tmpdir(), "farcast-modal-check-"));
const stop = new AbortController();
process.on("SIGINT", () => stop.abort());
process.on("SIGTERM", () => stop.abort());

const sandboxes = new Set<string>();
const jobs = [`check-${run}-main`, `check-${run}-short`, `check-${run}-alpine`] as const;
const timings = new Map<string, { ms: number[]; requests: number }>();
let origin = "";
let failures = 0;

function readModalToken(): string {
  const file = process.env.MODAL_CONFIG_PATH || path.join(homedir(), ".modal.toml");
  const profiles = Object.values(Bun.TOML.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>);
  const active = profiles.find((profile) => profile.active === true);
  if (typeof active?.token_id !== "string" || typeof active.token_secret !== "string") throw new Error("No active Modal profile.");
  return `${active.token_id}:${active.token_secret}`;
}

function redact(text: string): string {
  return secrets.reduce((result, secret) => result.split(secret).join("[REDACTED]"), text);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function wrangler(args: string[], stdin?: string): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(["wrangler", ...args], {
    cwd: dir,
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", WRANGLER_SEND_METRICS: "false",
      WRANGLER_LOG: "log", WRANGLER_LOG_SANITIZE: "true", WRANGLER_LOG_PATH: path.join(dir, "logs"),
    },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, output: redact(stdout + stderr) };
}

async function check<T>(name: string, action: () => Promise<T>): Promise<T | undefined> {
  const started = performance.now();
  const seconds = () => `${((performance.now() - started) / 1000).toFixed(1)}s`;
  try {
    const value = await action();
    console.log(`PASS  ${name} (${seconds()})`);
    return value;
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name} (${seconds()}): ${redact(error instanceof Error ? error.message : String(error))}`);
    return undefined;
  }
}

async function until<T>(what: string, timeoutMs: number, poll: () => Promise<T | null>, everyMs = 1500, signal = stop.signal): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    const value = await poll();
    if (value !== null) return value;
    assert(Date.now() < deadline, `timed out waiting for ${what}`);
    await Bun.sleep(everyMs);
  }
}

/** `instance` picks one of two adapters in the Worker. Like a restarted gateway, they share no memory. */
async function ask(input: WorkerCall, instance: "first" | "restarted" = "first", signal = stop.signal): Promise<unknown> {
  const response = await fetch(`${origin}/${instance}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}` },
    body: JSON.stringify(input),
    signal: AbortSignal.any([signal, AbortSignal.timeout(100_000)]),
  });
  assert(response.ok, `the Worker answered HTTP ${response.status}`);
  const reply = (await response.json()) as Reply;
  const entry = timings.get(input.method) ?? { ms: [], requests: 0 };
  entry.ms.push(reply.ms);
  entry.requests = Math.max(entry.requests, reply.requests);
  timings.set(input.method, entry);
  if ("error" in reply) throw Object.assign(new Error(`${reply.error.kind}: ${reply.error.message}`), reply.error);
  return reply.value;
}

let imageId = "";
const spec = (jobId: string, network: string[], maxLifetimeSeconds: number, image = imageId): SandboxSpec => ({
  jobId, imageId: image, cpu: 1, memoryGiB: 1, network, env: { FARCAST_CHECK: run }, maxLifetimeSeconds,
});

async function create(target: SandboxSpec, instance: "first" | "restarted" = "first"): Promise<string> {
  const { sandboxId } = (await ask({ method: "create", spec: target }, instance)) as { sandboxId: string };
  sandboxes.add(sandboxId);
  return sandboxId;
}

const statusOf = async (sandboxId: string, target: SandboxSpec) =>
  (await ask({ method: "status", sandboxId, spec: target })) as SandboxStatus;

const ready = (sandboxId: string, target: SandboxSpec) =>
  until("the sandbox to be ready", 3 * MINUTE, async () => {
    const status = await statusOf(sandboxId, target);
    if (status.status === "ready") return true;
    assert(status.status === "pending", JSON.stringify(status));
    return null;
  });

const start = (sandboxId: string, name: string, command: string, timeoutSeconds = 120, instance: "first" | "restarted" = "first") =>
  ask({ method: "start", sandboxId, process: { name, command, cwd: "/tmp", timeoutSeconds } }, instance);

const inspect = async (sandboxId: string, name: string) =>
  (await ask({ method: "inspect", sandboxId, name }, "restarted")) as ProcessStatus | null;

const finish = (sandboxId: string, name: string, timeoutMs = 2 * MINUTE): Promise<ProcessStatus> =>
  until(`process ${name}`, timeoutMs, async () => {
    const status = await inspect(sandboxId, name);
    assert(status, `process ${name} does not exist`);
    return status.state === "running" ? null : status;
  });

async function output(sandboxId: string, name: string): Promise<string> {
  let text = "";
  let cursor: string | null = null;
  for (let page = 0; page < 200; page += 1) {
    const next = (await ask({ method: "logs", sandboxId, name, cursor }, page % 2 ? "first" : "restarted")) as LogPage;
    assert(!next.gap, "the log has a gap");
    text += next.text;
    cursor = next.cursor;
    if (!next.more) return text;
  }
  throw new Error("the log did not end");
}

async function command(sandboxId: string, name: string, script: string): Promise<string> {
  await start(sandboxId, name, script);
  const status = await finish(sandboxId, name);
  const text = await output(sandboxId, name);
  assert(status.state === "exited" && status.exitCode === 0, `${JSON.stringify(status)}: ${text.slice(-300)}`);
  return text;
}

const networkScript = `node -e '
const net = require("node:net");
const web = (url) => fetch(url, { signal: AbortSignal.timeout(8000), redirect: "manual" }).then((r) => r.status, () => 0);
const tcp = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 8000 });
  const end = (value) => { socket.destroy(); resolve(value); };
  socket.on("connect", () => end("open")).on("error", () => end("blocked")).on("timeout", () => end("blocked"));
});
const claimed = () => new Promise((resolve) => {
  const socket = require("node:tls").connect({ host: "140.82.112.3", port: 443, servername: "${ALLOWED}", rejectUnauthorized: false, timeout: 8000 });
  const end = (value) => { socket.destroy(); resolve(value); };
  socket.on("secureConnect", () => end(/github/.test(socket.getPeerCertificate().subjectaltname || "") ? "reached" : "not reached"));
  socket.on("error", () => end("not reached")).on("timeout", () => end("not reached"));
});
Promise.all([
  web("https://${ALLOWED}/"), web("https://example.com/"), web("http://example.com/"),
  web("https://1.1.1.1/"), web("http://1.1.1.1/"), tcp("1.1.1.1", 53), tcp("2606:4700:4700::1111", 443),
  claimed(),
]).then((r) => { console.log(JSON.stringify(r)); process.exit(0); });
'`;

function assertNetwork(text: string, allowsHost: boolean): void {
  const seen = text.trim().split("\n").at(-1) ?? "";
  assert(seen === JSON.stringify([allowsHost ? 200 : 0, 0, 0, 0, 0, "blocked", "blocked", "not reached"]), `unexpected access: ${seen}`);
}

async function mainSandbox(): Promise<void> {
  const target = spec(jobs[0], [ALLOWED], 15 * 60);
  const id = await check("four concurrent creates give one sandbox", async () => {
    const results = await Promise.allSettled([create(target), create(target, "restarted"), create(target), create(target, "restarted")]);
    const ids = new Set(results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])));
    const failed = results.filter((result) => result.status === "rejected");
    assert(ids.size === 1 && failed.length === 0, `${ids.size} sandboxes, ${failed.map((result) => String(result.reason)).join("; ")}`);
    return [...ids][0];
  });
  if (!id) return;
  await check("a create replay gives the same sandbox", async () => assert((await create(target, "restarted")) === id, "a second sandbox"));
  if (!(await check("the sandbox is ready with this spec", () => ready(id, target)))) return;
  await check("another spec is a policy mismatch", async () => {
    const status = await statusOf(id, { ...target, network: [ALLOWED, "example.com"] });
    assert(status.status === "policy_mismatch", JSON.stringify(status));
  });
  await check("search finds the sandbox by job", async () => {
    const found = await ask({ method: "findByJob", jobId: jobs[0] }, "restarted");
    assert(JSON.stringify(found) === JSON.stringify([id]), JSON.stringify(found));
  });

  await Promise.all([
    check("a 90 MB upload keeps its hash", async () => {
      const file = "/tmp/farcast-check/upload.bin";
      const upload = async () => (await ask({ method: "uploadGenerated", sandboxId: id, path: file, size: UPLOAD_BYTES })) as string;
      await upload();
      // The second one replaces the first.
      const hash = await upload();
      const text = await command(id, "hash", `sha256sum ${file}; ls /tmp/farcast-check | wc -l`);
      assert(text === `${hash}  ${file}\n1\n`, `the hash differs or files are left over: ${text}`);
    }),
    check("a detached command returns exit code 7 and whole logs", async () => {
      await start(id, "exit7", `node -e 'process.stdout.write("a" + "世".repeat(1000000) + "\\n")'; echo oops >&2; exit 7`);
      const status = await finish(id, "exit7");
      assert(status.state === "exited" && status.exitCode === 7, JSON.stringify(status));
      const text = await output(id, "exit7");
      assert(text === `a${"世".repeat(1_000_000)}\noops\n`, `the output differs (${text.length} characters)`);
    }),
    check("logs of a silent, running process return at once", async () => {
      await start(id, "silent", "echo begin; sleep 25");
      await until("the first line", 20_000, async () => ((await output(id, "silent")) === "begin\n" ? true : null), 500);
      const started = Date.now();
      const page = (await ask({ method: "logs", sandboxId: id, name: "silent", cursor: "6" })) as LogPage;
      assert(page.text === "" && !page.more && Date.now() - started < 10_000, `${JSON.stringify(page)} after ${Date.now() - started} ms`);
      assert((await inspect(id, "silent"))?.state === "running", "it does not run any more");
    }),
    check("start replays run the command once, also after it finished", async () => {
      const once = "echo run >> /tmp/once; sleep 3";
      await Promise.all([start(id, "once", once), start(id, "once", once, 120, "restarted")]);
      await finish(id, "once");
      await start(id, "once", once);
      await start(id, "once", once, 120, "restarted");
      const count = await command(id, "count", "sleep 1; wc -l < /tmp/once");
      assert(count.trim() === "1", `it ran ${count.trim()} times`);
    }),
    check("a process over its limit times out, and exit code 137 does not", async () => {
      await Promise.all([start(id, "slow", "echo begin; sleep 60", 3), start(id, "killed", "kill -9 $$")]);
      const [slow, killed] = await Promise.all([finish(id, "slow"), finish(id, "killed")]);
      assert(slow.state === "timed_out", JSON.stringify(slow));
      assert(killed.state === "exited" && killed.exitCode === 137, JSON.stringify(killed));
      assert(KILLED_LOG.test(await output(id, "slow")), "the output before the timeout is wrong");
    }),
    check("SIGINT, kill 0 and a killed sleep do not change the verdict", async () => {
      await Promise.all([
        start(id, "sigint", "trap 'exit 9' INT; kill -INT $$; sleep 1; exit 0"),
        start(id, "group", "trap '' TERM; sleep 60 & kill 0; exit 5"),
      ]);
      const [sigint, group] = await Promise.all([finish(id, "sigint"), finish(id, "group")]);
      assert(sigint.state === "exited" && sigint.exitCode === 9, JSON.stringify(sigint));
      assert(group.state === "exited" && group.exitCode === 5, JSON.stringify(group));
    }),
    check("an unknown process is null", async () => assert((await inspect(id, "never-started")) === null, "it exists")),
    check("only the allowed host is reachable", async () => assertNetwork(await command(id, "network", networkScript), true)),
  ]);

  await check("deletion is confirmed", () => destroyed(id));
  await check("a create replay after deletion does not make a new sandbox", async () => {
    assert((await create(target)) === id, "it made a second sandbox");
    const status = await statusOf(id, target);
    assert(status.status === "gone", JSON.stringify(status));
  });
}

/** Nothing deletes this one, and it stays busy, so only its own lifetime can end it. */
async function shortSandbox(): Promise<void> {
  const target = spec(jobs[1], [], SHORT_LIFETIME_SECONDS);
  const created = Date.now();
  const id = await check("create with a short lifetime and no network", () => create(target));
  if (!id || !(await check("the blocked sandbox is ready", () => ready(id, target)))) return;
  await Promise.all([
    check("nothing is reachable under the full block", async () => assertNetwork(await command(id, "network", networkScript), false)),
    check("an abandoned, busy sandbox ends by itself", async () => {
      await start(id, "busy", "while true; do echo busy; done", 600);
      await until("the sandbox to end", 3 * MINUTE, async () => ((await ask({ method: "isGone", sandboxId: id })) ? true : null));
      console.log(`      it ended about ${Math.round((Date.now() - created) / 1000)}s after the create`);
      const status = await statusOf(id, target);
      assert(status.status === "gone", JSON.stringify(status));
    }),
  ]);
}

/** BusyBox tools, and an image whose own user is not root. */
async function alpineSandbox(): Promise<void> {
  const image = await prepare("nginxinc/nginx-unprivileged:alpine");
  const target = spec(jobs[2], [], 5 * 60, image);
  const id = await create(target);
  await ready(id, target);
  const hash = (await ask({ method: "uploadGenerated", sandboxId: id, path: "/tmp/file", size: 100_000 })) as string;
  assert((await command(id, "hash", "sha256sum /tmp/file")) === `${hash}  /tmp/file\n`, "the hash differs");
  await start(id, "slow", "echo begin; sleep 60", 3);
  assert((await finish(id, "slow")).state === "timed_out", "it did not time out");
  assert(KILLED_LOG.test(await output(id, "slow")), "the output is wrong");
}

const prepare = (reference: string) =>
  until("the image", 5 * MINUTE, async () => {
    const image = (await ask({ method: "prepareImage", alias: "check", reference })) as ImageStatus;
    assert(image.status !== "failed", image.status === "failed" ? image.message : "");
    return image.status === "ready" ? image.id : null;
  });

async function destroyed(id: string, signal = stop.signal): Promise<void> {
  await ask({ method: "destroy", sandboxId: id }, "first", signal);
  await until("the sandbox to end", 2 * MINUTE, async () => ((await ask({ method: "isGone", sandboxId: id }, "restarted", signal)) ? true : null), 1000, signal);
}

async function deploy(): Promise<void> {
  const built = await Bun.build({ entrypoints: [path.join(import.meta.dir, "modal-worker.ts")], target: "browser", format: "esm" });
  const code = await built.outputs[0]?.text();
  assert(built.success && code, "the Worker does not build");
  writeFileSync(path.join(dir, "worker.js"), code, { mode: 0o600 });
  writeFileSync(path.join(dir, "wrangler.json"), JSON.stringify({
    name: worker, main: "worker.js", no_bundle: true, compatibility_date: "2026-12-01", workers_dev: true, preview_urls: false,
    observability: { enabled: false },
    vars: { APP: app, VERSION: version },
    durable_objects: { bindings: [{ name: "BOX", class_name: "Box" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Box"] }],
  }), { mode: 0o600 });
  const deployed = await wrangler(["deploy", "--config", path.join(dir, "wrangler.json")]);
  origin = deployed.output.match(/https:\/\/[^\s"]+\.workers\.dev/)?.[0] ?? "";
  assert(deployed.code === 0 && origin, `wrangler deploy failed: ${deployed.output.slice(-500)}`);
  // The bearer goes first, so no route can use the Modal token without it.
  const hash = new Bun.CryptoHasher("sha256").update(bearer).digest("hex");
  for (const [name, value] of [["BEARER_HASH", hash], ["MODAL_TOKEN", modalToken]] as const) {
    const stored = await wrangler(["secret", "put", name, "--name", worker], value);
    assert(stored.code === 0, `wrangler secret put failed: ${stored.output.slice(-500)}`);
  }
  let streak = 0;
  await until("the Worker to answer", 2 * MINUTE, async () => {
    const response = await fetch(`${origin}/probe`, {
      method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: JSON.stringify({ method: "verify" }), signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    const reply = response?.ok ? ((await response.json()) as Reply) : null;
    // Old copies answer for a few seconds after a secret is stored.
    streak = reply && "value" in reply ? streak + 1 : 0;
    return streak >= 5 ? true : null;
  });
}

async function cleanup(): Promise<void> {
  const signal = new AbortController().signal;
  if (origin) {
    for (const jobId of jobs) {
      // The search also finds a sandbox whose create response was lost.
      const found = (await ask({ method: "findByJob", jobId }, "first", signal).catch(() => [])) as string[];
      for (const id of found) sandboxes.add(id);
    }
    await Promise.all([...sandboxes].map((id) => check(`sandbox ${id} is gone`, () => destroyed(id, signal))));
    await check("no sandbox is left for any job", async () => {
      const left = (await Promise.all(jobs.map((jobId) => ask({ method: "findByJob", jobId }, "restarted", signal)))) as string[][];
      assert(left.flat().length === 0, `still listed: ${left.flat().join(", ")}`);
    });
    await check(`Modal app ${app} is stopped`, async () => {
      const state = await ask({ method: "stopApp" }, "first", signal);
      assert(state === 5, `its state is ${String(state)}. Run: modal app stop ${app}`);
    });
  }
  await check(`Worker ${worker} is deleted`, async () => {
    const removed = await wrangler(["delete", "--name", worker, "--force"]);
    const lookup = await wrangler(["deployments", "list", "--name", worker, "--json"]);
    assert(lookup.code !== 0 && /10007|does not exist/.test(lookup.output), `delete it in the Cloudflare dashboard. ${removed.output.slice(-300)}`);
  });
  rmSync(dir, { recursive: true, force: true });
}

try {
  if (await check(`deploy ${worker}`, async () => (await deploy(), true))) {
    await check("a request without the bearer token is refused", async () => {
      const response = await fetch(`${origin}/first`, { method: "POST", body: JSON.stringify({ method: "verify" }) });
      assert(response.status === 401, `HTTP ${response.status}`);
    });
    await check("the key works", () => ask({ method: "verify" }));
    await check("a wrong key is an auth error", async () => {
      const error: unknown = await ask({ method: "verify", wrongKey: true }).then(() => null, (reason: unknown) => reason);
      assert(error instanceof Error && "kind" in error && error.kind === "auth", String(error));
      console.log(`      ${error.message}`);
    });
    await check("a missing image fails with its reason", async () => {
      const failed = await until("the failure", 2 * MINUTE, async () => {
        const image = (await ask({ method: "prepareImage", alias: "bad", reference: `farcast.invalid/none:${run}` })) as ImageStatus;
        assert(image.status !== "ready", "it is ready");
        return image.status === "failed" ? image : null;
      });
      console.log(`      ${failed.message}`);
    });
    const prepared = await check("prepare an image", async () => (imageId = await prepare("node:22-bookworm-slim")));
    if (prepared) await Promise.all([mainSandbox(), shortSandbox(), check("a BusyBox image without a root user works", alpineSandbox)]);
  }
} finally {
  await cleanup();
}
for (const [method, { ms, requests }] of timings) {
  const sorted = ms.toSorted((a, b) => a - b);
  console.log(`      ${method}: ${ms.length} calls, median ${sorted[Math.floor(ms.length / 2)]} ms, slowest ${sorted.at(-1)} ms, at most ${requests} overlapping requests`);
}
console.log(failures === 0 ? "All checks passed." : `${failures} checks failed.`);
process.exit(failures === 0 ? 0 : 1);
