/**
 * Checks the Daytona adapter against the real API. It spends a little credit.
 *   DAYTONA_API_KEY=... bun packages/gateway/live/daytona-check.ts [--long]
 * The key needs write:sandboxes, delete:sandboxes, write:images and delete:images.
 */
import { createDaytonaProvider } from "../src/daytona.ts";
import type { ProcessStatus, SandboxSpec } from "../src/provider.ts";

const API = "https://api.daytona.com";
const ALLOWED = "registry.npmjs.org";
const UPLOAD_BYTES = 90 * 1024 * 1024;
const SHORT_LIFETIME_SECONDS = 45;
const MINUTE = 60_000;

const apiKey = process.env.DAYTONA_API_KEY?.trim() ?? "";
if (!apiKey) {
  console.error("Set DAYTONA_API_KEY.");
  process.exit(2);
}
const long = process.argv.includes("--long");
const provider = createDaytonaProvider({ apiKey });
/** A second instance has no memory of the first, like a restarted gateway. */
const restarted = createDaytonaProvider({ apiKey });

const run = crypto.randomUUID().slice(0, 8);
const stop = new AbortController();
process.on("SIGINT", () => stop.abort());

const sandboxes = new Set<string>();
const jobs = [`farcast-check-${run}-main`, `farcast-check-${run}-short`] as const;
let imageId: string | null = null;
let failures = 0;

const during = () => AbortSignal.any([stop.signal, AbortSignal.timeout(MINUTE)]);
const cleanupSignal = () => AbortSignal.timeout(MINUTE);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split(apiKey).join("[REDACTED]");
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
    console.log(`FAIL  ${name} (${seconds()}): ${reason(error)}`);
    return undefined;
  }
}

async function until<T>(what: string, timeoutMs: number, poll: () => Promise<T | null>, everyMs = 1500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    stop.signal.throwIfAborted();
    const value = await poll();
    if (value !== null) return value;
    assert(Date.now() < deadline, `timed out waiting for ${what}`);
    await Bun.sleep(everyMs);
  }
}

const spec = (jobId: string, network: string[], maxLifetimeSeconds: number): SandboxSpec => ({
  jobId, imageId: imageId ?? "", cpu: 1, memoryGiB: 1, network, env: { FARCAST_CHECK: run }, maxLifetimeSeconds,
});

async function create(target: SandboxSpec): Promise<string> {
  const { sandboxId } = await provider.create(target, during());
  sandboxes.add(sandboxId);
  return sandboxId;
}

const ready = (sandboxId: string, target: SandboxSpec) =>
  until("the sandbox to be ready", 3 * MINUTE, async () => {
    const status = await provider.status(sandboxId, target, during());
    if (status.status === "ready") return true;
    assert(status.status === "pending", `${status.status}: ${"message" in status ? status.message : ""}`);
    return null;
  });

const start = (sandboxId: string, name: string, command: string, timeoutSeconds = 120, from = provider) =>
  from.start(sandboxId, { name, command, cwd: "/tmp", timeoutSeconds }, during());

const finish = (sandboxId: string, name: string, timeoutMs = 2 * MINUTE, everyMs = 1500): Promise<ProcessStatus> =>
  until(`process ${name}`, timeoutMs, async () => {
    const status = await provider.inspect(sandboxId, name, during());
    assert(status, `process ${name} does not exist`);
    return status.state === "running" ? null : status;
  }, everyMs);

async function output(sandboxId: string, name: string): Promise<string> {
  let text = "";
  let cursor: string | null = null;
  for (let page = 0; page < 200; page += 1) {
    const next = await restarted.logs(sandboxId, name, cursor, during());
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

function generatedUpload() {
  const hash = new Bun.CryptoHasher("sha256");
  const chunk = new Uint8Array(65_536);
  let left = UPLOAD_BYTES;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left === 0) return controller.close();
      crypto.getRandomValues(chunk);
      const part = chunk.slice(0, Math.min(left, chunk.byteLength));
      left -= part.byteLength;
      hash.update(part);
      controller.enqueue(part);
    },
  });
  return { stream, digest: () => hash.digest("hex") };
}

/** Reports what each target answers. A policy with hosts sends web traffic through a proxy, which
 * answers a request to an address with 403, so only that status counts as blocked. */
const networkScript = (allowed: string | null) => `node -e '
const net = require("node:net");
const web = (url) => fetch(url, { signal: AbortSignal.timeout(8000), redirect: "manual" }).then((r) => r.status, () => 0);
const tcp = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 8000 });
  const end = (value) => { socket.destroy(); resolve(value); };
  socket.on("connect", () => end("open")).on("error", () => end("blocked")).on("timeout", () => end("blocked"));
});
Promise.all([
  ${allowed ? `web("https://${allowed}/")` : "0"},
  web("https://example.com/"), web("http://example.com/"),
  web("https://1.1.1.1/"), web("http://1.1.1.1/"), tcp("1.1.1.1", 53),
]).then((r) => { console.log(JSON.stringify(r)); process.exit(0); });
'`;

function assertNetwork(text: string, allowsHost: boolean): void {
  const results: unknown = JSON.parse(text.trim().split("\n").at(-1) ?? "");
  assert(Array.isArray(results) && results.length === 6, `unexpected result ${text}`);
  const [allowed, nameTls, nameHttp, ipTls, ipHttp, ipTcp] = results as unknown[];
  const seen = JSON.stringify(results);
  if (allowsHost) assert(allowed === 200, `${ALLOWED} is not reachable: ${seen}`);
  const blocked = (value: unknown) => value === 0 || value === 403;
  assert(blocked(nameTls) && blocked(nameHttp), `a blocked name is reachable: ${seen}`);
  assert(blocked(ipTls) && blocked(ipHttp) && ipTcp === "blocked", `a blocked address is reachable: ${seen}`);
}

async function mainSandbox(): Promise<void> {
  const target = spec(jobs[0], [ALLOWED], long ? 75 * 60 : 15 * 60);
  const id = await check("create", () => create(target));
  if (!id) return;
  await check("create replay gives the same sandbox", async () => {
    const replay = await restarted.create(target, during());
    sandboxes.add(replay.sandboxId);
    assert(replay.sandboxId === id, "the replay made a second sandbox");
  });
  if (!(await check("the allowlist and lifetime are applied exactly", () => ready(id, target)))) return;

  await Promise.all([
    check("a 90 MB upload keeps its hash", async () => {
      const file = generatedUpload();
      await provider.upload(id, "/tmp/farcast-check/upload.bin", file.stream, UPLOAD_BYTES, during());
      const text = await command(id, "hash", "sha256sum /tmp/farcast-check/upload.bin");
      assert(text.startsWith(file.digest()), "the hash differs");
    }),
    check("a detached command returns exit code 7 and whole logs", async () => {
      await start(id, "exit7", `node -e 'process.stdout.write("世".repeat(200000) + "\\n")'; echo oops >&2; exit 7`);
      const status = await finish(id, "exit7");
      assert(status.state === "exited" && status.exitCode === 7, JSON.stringify(status));
      const text = await output(id, "exit7");
      assert(text.replace("oops\n", "") === `${"世".repeat(200_000)}\n`, `stdout differs (${text.length} characters)`);
      assert(text.includes("oops\n"), "stderr is missing");
    }),
    check("start replays run the command once, also after it finished", async () => {
      const once = "echo run >> /tmp/once; sleep 3";
      await start(id, "once", once);
      await start(id, "once", once, 120, restarted);
      await finish(id, "once");
      await start(id, "once", once);
      await start(id, "once", once, 120, restarted);
      const count = await command(id, "count", "sleep 1; wc -l < /tmp/once");
      assert(count.trim() === "1", `it ran ${count.trim()} times`);
    }),
    check("a process over its limit times out", async () => {
      await start(id, "slow", "sleep 60", 2);
      const status = await finish(id, "slow");
      assert(status.state === "timed_out", JSON.stringify(status));
    }),
    check("only the allowed host is reachable", async () => assertNetwork(await command(id, "network", networkScript(ALLOWED)), true)),
    check("search finds the sandbox by job", () =>
      until("the search index", MINUTE, async () => {
        const found = await provider.findByJob(jobs[0], during());
        if (found.length === 0) return null;
        assert(found.length === 1 && found[0] === id, `found ${found.length} sandboxes`);
        return true;
      })),
    long
      ? check("a 60-minute detached command finishes", async () => {
          await start(id, "long", "sleep 3600; echo finished", 65 * 60);
          const status = await finish(id, "long", 65 * MINUTE, 30_000);
          assert(status.state === "exited" && status.exitCode === 0, JSON.stringify(status));
          assert((await output(id, "long")) === "finished\n", "the output is missing");
        })
      : null,
  ]);
}

/** Nothing deletes this one, and it stays busy, so only its own lifetime can end it. */
async function shortSandbox(): Promise<void> {
  const target = spec(jobs[1], [], SHORT_LIFETIME_SECONDS);
  const id = await check("create with a short lifetime", () => create(target));
  if (!id) return;
  if (!(await check("the full network block is applied exactly", () => ready(id, target)))) return;
  await Promise.all([
    check("nothing is reachable under the full block", async () => assertNetwork(await command(id, "network", networkScript(null)), false)),
    check("an abandoned, busy sandbox ends by itself", async () => {
      await start(id, "busy", "while true; do echo busy; sleep 1; done", 600);
      await until("the sandbox to end", 3 * MINUTE, async () => ((await provider.isGone(id, during())) ? true : null), 3000);
    }),
  ]);
}

/** Searches by name as well, because the response that held the ID can be lost. */
async function createdImages(): Promise<string[]> {
  const ids = new Set(imageId ? [imageId] : []);
  const prefix = `farcast-check-${run}-`;
  const response = await fetch(`${API}/images/search?name_prefix=${prefix}`, {
    headers: { Authorization: `Bearer ${apiKey}` }, signal: cleanupSignal(),
  }).catch(() => null);
  if (response?.ok) {
    const body = (await response.json().catch(() => null)) as { images?: { id?: unknown; name?: unknown }[] } | null;
    for (const image of body?.images ?? []) {
      if (typeof image.id === "string" && typeof image.name === "string" && image.name.startsWith(prefix)) ids.add(image.id);
    }
  }
  return [...ids];
}

async function cleanup(): Promise<void> {
  // The search also finds a sandbox whose create response was lost.
  for (const job of jobs) {
    for (const id of await provider.findByJob(job, cleanupSignal()).catch(() => [])) sandboxes.add(id);
  }
  await Promise.all([...sandboxes].map((id) =>
    check(`delete ${id} is confirmed`, async () => {
      const deadline = Date.now() + 2 * MINUTE;
      await provider.destroy(id, cleanupSignal());
      while (!(await provider.isGone(id, cleanupSignal()))) {
        assert(Date.now() < deadline, "it still exists. Delete it in the Daytona dashboard.");
        await Bun.sleep(1500);
      }
    })));
  await check("search by job is empty after cleanup", async () => {
    const deadline = Date.now() + MINUTE;
    for (;;) {
      const left = (await Promise.all(jobs.map((job) => provider.findByJob(job, cleanupSignal())))).flat();
      if (left.length === 0) return;
      assert(Date.now() < deadline, `still listed: ${left.join(", ")}`);
      await Bun.sleep(2000);
    }
  });
  for (const id of await createdImages()) {
    // The alias is random per run, so this image cannot be one that existed before.
    await check(`delete image ${id}`, async () => {
      const deadline = Date.now() + MINUTE;
      for (;;) {
        const response = await fetch(`${API}/images/${encodeURIComponent(id)}`, {
          method: "DELETE", headers: { Authorization: `Bearer ${apiKey}` }, signal: cleanupSignal(),
        });
        await response.body?.cancel();
        if (response.ok || response.status === 404) return;
        // 409 while a deleted sandbox still holds the image.
        assert(response.status === 409 && Date.now() < deadline, `HTTP ${response.status}. Delete it in the Daytona dashboard.`);
        await Bun.sleep(3000);
      }
    });
  }
}

try {
  const prepared = await check("prepare an image", () =>
    until("the image", 5 * MINUTE, async () => {
      const image = await provider.prepareImage(`check-${run}`, "node:22-bookworm-slim", during());
      imageId = image.id ?? imageId;
      assert(image.status !== "failed", image.status === "failed" ? image.message : "");
      return image.status === "ready" ? true : null;
    }));
  if (prepared) await Promise.all([mainSandbox(), shortSandbox()]);
} finally {
  await cleanup();
}
console.log(failures === 0 ? "All checks passed." : `${failures} checks failed.`);
process.exit(failures === 0 ? 0 : 1);
