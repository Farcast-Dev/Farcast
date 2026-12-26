/**
 * Checks the Sail adapter against the real API. It spends a little credit.
 *   bun packages/gateway/live/sail-check.ts
 * It uses the local Sail login (`sail auth login`, or SAIL_API_KEY) from this machine, without a Worker. Its
 * sandboxes are in an app with a random name, and it ends them all, also after a failure. Sail cannot delete
 * an app or an image, so the empty app and the built image stay in the account.
 */
import { buildGatewayImage } from "../../sail/src/gateway-image.ts";
import type { ProcessStatus, SandboxSpec } from "../src/provider.ts";
import { createSailProvider } from "../src/sail.ts";

const API = "https://sailbox-api.sailresearch.com/v1";
const ALLOWED = "registry.npmjs.org";
const REFERENCE = "node:22-bookworm-slim";
const UPLOAD_BYTES = 90 * 1024 * 1024;
const SHORT_LIFETIME_SECONDS = 45;
/** Sail puts an idle sandbox to sleep after 30 seconds, unless that is switched off. */
const IDLE_SECONDS = 45;
const MINUTE = 60_000;
const KILLED_LOG = /^begin\n(?:Killed\n)?$/;

const apiKey = readKey();
const run = crypto.randomUUID().slice(0, 8);
const app = `farcast-gateway-check-${run}`;
const make = (key = apiKey) => createSailProvider({ apiKey: key, appName: app });
const sail = make();
const stop = new AbortController();
process.on("SIGINT", () => stop.abort());
process.on("SIGTERM", () => stop.abort());

const jobs = ["main", "short", "idle", "cut", "unbuilt"].map((name) => `check-${run}-${name}`) as [string, string, string, string, string];
const sandboxes = new Set<string>();
let imageId = "";
let failures = 0;

function readKey(): string {
  const { resolveConfig } = require("@sailresearch/sdk") as { resolveConfig(): { apiKey?: string } };
  const key = resolveConfig().apiKey?.trim();
  if (!key) throw new Error("Sail is not signed in. Run sail auth login.");
  return key;
}

const redact = (text: string) => text.split(apiKey).join("[REDACTED]");
const call = () => AbortSignal.any([stop.signal, AbortSignal.timeout(100_000)]);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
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

async function until<T>(what: string, timeoutMs: number, poll: () => Promise<T | null>, everyMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await poll();
    if (value !== null) return value;
    assert(Date.now() < deadline, `timed out waiting for ${what}`);
    await Bun.sleep(everyMs);
  }
}

const spec = (jobId: string, network: string[], maxLifetimeSeconds: number): SandboxSpec => ({
  jobId, imageId, cpu: 1, memoryGiB: 2, network, env: { FARCAST_CHECK: run }, maxLifetimeSeconds,
});

async function create(target: SandboxSpec, provider = sail): Promise<string> {
  const { sandboxId } = await provider.create(target, call());
  sandboxes.add(sandboxId);
  return sandboxId;
}

const ready = (id: string, target: SandboxSpec) =>
  until("the sandbox to be ready", 2 * MINUTE, async () => {
    const status = await sail.status(id, target, call());
    if (status.status === "ready") return true;
    assert(status.status === "pending", JSON.stringify(status));
    return null;
  });

const start = (id: string, name: string, command: string, timeoutSeconds = 120, provider = sail) =>
  provider.start(id, { name, command, cwd: "/tmp", timeoutSeconds }, call());

/** Every read uses a new adapter, as after a restart of the gateway. */
const inspect = (id: string, name: string) => make().inspect(id, name, call());

const finish = (id: string, name: string): Promise<ProcessStatus> =>
  until(`process ${name}`, 2 * MINUTE, async () => {
    const status = await inspect(id, name);
    assert(status, `process ${name} does not exist`);
    return status.state === "running" ? null : status;
  });

async function output(id: string, name: string): Promise<string> {
  let text = "";
  let cursor: string | null = null;
  for (let page = 0; page < 200; page += 1) {
    const next = await make().logs(id, name, cursor, call());
    assert(!next.gap, "the log has a gap");
    text += next.text;
    cursor = next.cursor;
    if (!next.more) return text;
  }
  throw new Error("the log did not end");
}

async function command(id: string, name: string, script: string): Promise<string> {
  await start(id, name, script);
  const status = await finish(id, name);
  const text = await output(id, name);
  assert(status.state === "exited" && status.exitCode === 0, `${JSON.stringify(status)}: ${text.slice(-300)}`);
  return text;
}

const networkScript = `node -e '
const net = require("node:net");
const web = (url) => fetch(url, { signal: AbortSignal.timeout(8000), redirect: "manual" }).then((r) => r.status, () => 0);
const tcp = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 8000 });
  const end = (value) => { socket.destroy(); resolve(value); };
  socket.on("connect", () => { socket.on("data", () => end("answered")); if (port === 53) socket.write(Buffer.from("001d0001010000010000000000000765786d61706c6503636f6d0000010001", "hex")); setTimeout(() => end("silent"), 5000); });
  socket.on("error", () => end("blocked")).on("timeout", () => end("blocked")).on("close", () => end("closed"));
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
  claimed(), web("${API}/whoami"),
]).then((r) => { console.log(JSON.stringify(r)); process.exit(0); });
'`;

async function network(id: string, allowsHost: boolean): Promise<void> {
  const text = await command(id, "network", networkScript);
  const seen = JSON.parse(text.trim().split("\n").at(-1) ?? "") as unknown[];
  console.log(`      name, other https/http, IP https/http, DNS over TCP, IPv6, claimed name, Sail API: ${JSON.stringify(seen)}`);
  assert(seen[0] === (allowsHost ? 200 : 0), "the allowed host");
  assert(!seen.slice(1, 5).some((status) => status === 200 || status === 301 || status === 302), "another host answered");
  assert(seen[5] !== "answered" && seen[6] !== "answered" && seen[7] === "not reached", "an address answered");
  assert(allowsHost || seen[8] === 0, "Sail's API answered under the full block");
}

/**
 * A socket in every sandbox names the calling user, and Sail's API trusts that name for calls about the
 * sandbox itself. Only root may make them here, but builds run as root.
 */
const selfApi = `node -e '
const socket = require("node:net").connect("/run/sailbox/user.sock");
const id = process.env.SAILBOX_ID;
let user = "";
socket.on("data", (data) => { user += data; }).on("error", (error) => { console.log(error.code); process.exit(0); }).on("end", async () => {
  const headers = { "X-Sail-Source-Sailbox-ID": id, "X-Sail-Source-Sailbox-User": user.trim(), "Content-Type": "application/json" };
  const ask = (method, path, body) => fetch("${API}" + path, { method, headers, body, signal: AbortSignal.timeout(8000) }).then((r) => r.status, () => 0);
  console.log(JSON.stringify([
    await ask("GET", "/sailboxes/" + id), await ask("GET", "/sailboxes"), await ask("GET", "/whoami"), await ask("POST", "/sailboxes", "{}"),
    await ask("POST", "/sailboxes/" + id + "/exec", JSON.stringify({ command: ["true"] })),
    await ask("PUT", "/sailboxes/" + id + "/egress-policy", JSON.stringify({ egress_policy: {} })),
  ]));
  process.exit(0);
});'`;

async function mainSandbox(): Promise<void> {
  const target = spec(jobs[0], [ALLOWED], 10 * 60);
  const id = await check("four concurrent creates give one sandbox", async () => {
    const results = await Promise.allSettled([sail, make(), sail, make()].map((provider) => create(target, provider)));
    const ids = new Set(results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])));
    const failed = results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));
    // A create may ask to be repeated, but must not be refused or give a second sandbox.
    if (failed.length) console.log(`      ${failed.length} asked for a retry: ${redact(failed[0] ?? "")}`);
    assert(ids.size === 1, `${ids.size} sandboxes, ${failed.join("; ")}`);
    return [...ids][0];
  });
  if (!id) return;
  await check("a create replay gives the same sandbox", async () => assert((await create(target, make())) === id, "a second sandbox"));
  if (!(await check("the sandbox is ready with this spec", () => ready(id, target)))) return;
  await check("another spec is a policy mismatch", async () => {
    for (const change of [{ network: [ALLOWED, "example.com"] }, { network: [] }, { maxLifetimeSeconds: 60 }, { cpu: 2 }]) {
      const status = await sail.status(id, { ...target, ...change }, call());
      assert(status.status === "policy_mismatch", JSON.stringify([change, status]));
    }
  });
  await check("search finds the sandbox by job", async () => {
    const found = await make().findByJob(jobs[0], call());
    assert(JSON.stringify(found) === JSON.stringify([id]), JSON.stringify(found));
  });

  await Promise.all([
    check("a 90 MB upload keeps its hash", async () => {
      const block = crypto.getRandomValues(new Uint8Array(65_536));
      const hasher = new Bun.CryptoHasher("sha256");
      for (let sent = 0; sent < UPLOAD_BYTES; sent += block.length) hasher.update(block);
      let left = UPLOAD_BYTES;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (left <= 0) return controller.close();
          controller.enqueue(block.slice());
          left -= block.length;
        },
      });
      const file = "/tmp/farcast-check/upload.bin";
      await sail.upload(id, file, new Response("an older file").body as ReadableStream<Uint8Array>, 13, call());
      const started = Date.now();
      await sail.upload(id, file, body, UPLOAD_BYTES, call());
      console.log(`      90 MB took ${((Date.now() - started) / 1000).toFixed(1)}s`);
      const text = await command(id, "hash", `sha256sum ${file}; ls /tmp/farcast-check | wc -l`);
      assert(text === `${hasher.digest("hex")}  ${file}\n1\n`, `the hash differs or files are left over: ${text}`);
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
      const page = await make().logs(id, "silent", "6", call());
      assert(page.text === "" && !page.more && Date.now() - started < 10_000, `${JSON.stringify(page)} after ${Date.now() - started} ms`);
      console.log(`      the empty page took ${Date.now() - started} ms`);
      assert((await inspect(id, "silent"))?.state === "running", "it does not run any more");
    }),
    check("start replays run the command once, also after it finished", async () => {
      const once = "echo run >> /tmp/once; sleep 3";
      await Promise.all([sail, make(), sail, make()].map((provider) => start(id, "once", once, 120, provider)));
      await finish(id, "once");
      await start(id, "once", once, 120, make());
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
    check("SIGINT and kill 0 do not change the verdict", async () => {
      await Promise.all([
        start(id, "sigint", "trap 'exit 9' INT; kill -INT $$; sleep 1; exit 0"),
        start(id, "group", "trap '' TERM; sleep 60 & kill 0; exit 5"),
      ]);
      const [sigint, group] = await Promise.all([finish(id, "sigint"), finish(id, "group")]);
      assert(sigint.state === "exited" && sigint.exitCode === 9, JSON.stringify(sigint));
      assert(group.state === "exited" && group.exitCode === 5, JSON.stringify(group));
    }),
    check("an unknown process is null", async () => assert((await inspect(id, "never-started")) === null, "it exists")),
    check("only the allowed host and Sail's API are reachable", () => network(id, true)),
    check("a build can use the sandbox's own API only as root, and not to run or list anything", async () => {
      const text = await command(id, "self", `${selfApi}\nsetpriv --reuid=1000 --regid=1000 --clear-groups ${selfApi}`);
      const [root, other] = text.trim().split("\n");
      console.log(`      read itself, list, whoami, create, exec, change its network: ${root} as root, ${other} as another user`);
      assert(root === "[200,403,403,403,403,403]" && other === "[403,403,403,403,403,403]", "it has other access than documented");
    }),
  ]);

  await check("deletion is confirmed", () => destroyed(id));
  await check("a create replay after deletion does not make a new sandbox", async () => {
    assert((await create(target)) === id && (await create(target, make())) === id, "it made a second sandbox");
    const status = await sail.status(id, target, call());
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
    check("nothing is reachable under the full block", () => network(id, false)),
    check("an abandoned, busy sandbox ends by itself", async () => {
      await start(id, "busy", "while true; do echo busy; done", 600);
      await until("the sandbox to end", 3 * MINUTE, async () => ((await sail.isGone(id, call())) ? true : null));
      console.log(`      it ended about ${Math.round((Date.now() - created) / 1000)}s after the create`);
      const status = await sail.status(id, target, call());
      assert(status.status === "gone", JSON.stringify(status));
    }),
  ]);
}

/** Nothing talks to this one while its command does no work. */
async function idleSandbox(): Promise<void> {
  const target = spec(jobs[2], [], 5 * 60);
  const id = await create(target);
  await ready(id, target);
  await start(id, "idle", `a=$(date +%s); sleep ${IDLE_SECONDS}; echo $(($(date +%s) - a)); cat /proc/uptime`);
  await Bun.sleep((IDLE_SECONDS + 3) * 1000);
  const status = await sail.status(id, target, call());
  assert(status.status === "ready", JSON.stringify(status));
  const state = await inspect(id, "idle");
  assert(state?.state === "exited" && state.exitCode === 0, `after ${IDLE_SECONDS + 3}s: ${JSON.stringify(state)}`);
  const [elapsed, uptime] = (await output(id, "idle")).split("\n");
  console.log(`      the command measured ${elapsed}s, uptime ${uptime?.split(" ")[0]}s`);
}

/** The gateway gives up on a create after a minute, and Sail then cancels it. */
async function cutCreate(): Promise<void> {
  const target = spec(jobs[3], [], 5 * 60);
  const cut = new AbortController();
  setTimeout(() => cut.abort(), 1500);
  const first = await sail.create(target, cut.signal).then(({ sandboxId }) => sandboxId, (error: unknown) => String(error));
  await Bun.sleep(3000);
  const id = await until("a create", MINUTE, () => create(target, make()).catch(() => null));
  await ready(id, target);
  const found = await make().findByJob(jobs[3], call());
  console.log(`      the first create: ${redact(first)}. Then ${found.length} listed, one of them ready`);
  assert(found.includes(id), "the search misses the sandbox");
  // The gateway must be able to confirm the end of the one that failed, too.
  for (const each of found) await destroyed(each);
}

async function destroyed(id: string): Promise<void> {
  const signal = () => AbortSignal.timeout(100_000);
  await sail.destroy(id, signal());
  await until("the sandbox to end", MINUTE, async () => ((await make().isGone(id, signal())) ? true : null));
}

async function cleanup(): Promise<void> {
  const signal = () => AbortSignal.timeout(100_000);
  await check("every sandbox is gone", async () => {
    // The search also finds a sandbox whose create response was lost.
    for (const found of await Promise.all(jobs.map((jobId) => make().findByJob(jobId, signal())))) for (const id of found) sandboxes.add(id);
    await Promise.all([...sandboxes].map(destroyed));
    const left = (await Promise.all(jobs.map((jobId) => make().findByJob(jobId, signal())))).flat();
    assert(left.length === 0, `still listed: ${left.join(", ")}`);
    console.log(`      ${sandboxes.size} sandboxes ended. The empty app ${app} stays, because Sail cannot delete apps`);
  });
}

async function refusal(work: Promise<unknown>, kind: string): Promise<void> {
  const error: unknown = await work.then(() => null, (reason: unknown) => reason);
  assert(error instanceof Error && "kind" in error && error.kind === kind, String(error));
  console.log(`      ${redact(error.message)}`);
}

try {
  await check("the key works", () => sail.verify(call()));
  await check("a wrong key is an auth error", () => refusal(make(`sk_${"0".repeat(20)}`).verify(call()), "auth"));
  const built = await check("the CLI's builder pins an image, and the adapter accepts it", async () => {
    const id = await buildGatewayImage(REFERENCE);
    assert(!id.includes(apiKey), "the ID contains the key");
    const image = await sail.prepareImage("check", REFERENCE, call(), id);
    assert(image.status === "ready", JSON.stringify(image));
    return imageId = image.id;
  });
  if (built) {
    await check("without a build, or with one from another organization, an image is not ready", async () => {
      const none = await sail.prepareImage("check", REFERENCE, call());
      const foreign = await sail.prepareImage("check", REFERENCE, call(), built.replace(/^[^:]+/, "org_other"));
      assert(none.status === "failed" && foreign.status === "failed" && foreign.message.includes("another Sail organization"), JSON.stringify([none, foreign]));
    });
    await Promise.all([
      mainSandbox(), shortSandbox(),
      check(`a silent command runs for ${IDLE_SECONDS}s without anyone asking`, idleSandbox),
      check("a create that is cut off can be repeated and cleaned up", cutCreate),
      check("an image that Sail does not have is refused", () => {
        const missing = built.replace(/[0-9a-f]{64}$/, "0".repeat(64));
        return refusal(sail.create({ ...spec(jobs[4], [], 60), imageId: missing }, call()), "rejected");
      }),
    ]);
  }
} finally {
  await cleanup();
}
console.log(failures === 0 ? "All checks passed." : `${failures} checks failed.`);
process.exit(failures === 0 ? 0 : 1);
