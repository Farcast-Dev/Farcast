import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const client = path.join(import.meta.dir, "../client/fcg");
const coreSrc = path.join(import.meta.dir, "../../core/src");
const shell = Bun.which("dash") ?? "/bin/sh";
const token = "fgw_test-token\"with\\quotes";
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fcg-test-")));
const servers: { stop(force?: boolean): unknown }[] = [];

afterAll(() => {
  for (const server of servers) server.stop(true);
  fs.rmSync(scratch, { recursive: true, force: true });
});

interface FakeJob {
  id: string;
  key: string;
  body: string;
  state: string;
}

interface Recorded {
  method: string;
  path: string;
  authorization: string | null;
  key: string | null;
}

class FakeGateway {
  requests: Recorded[] = [];
  uploads = new Map<string, Uint8Array>();
  jobs: FakeJob[] = [];
  /** State given to a job when it is read, in order. The last one repeats. */
  states = ["passed"];
  fields = "cleanup=confirmed\nreason=\nexit_code=\nstep=\nsteps=1\n";
  log = "build output\n";
  logPages: string[] | undefined;
  intercept: (request: Request, url: URL) => Response | undefined | Promise<undefined> = () => undefined;
  readonly url: string;
  private reads = 0;

  constructor() {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.handle(request) });
    servers.push(server);
    this.url = `http://127.0.0.1:${server.port}`;
  }

  count(method: string, prefix: string) {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(prefix)).length;
  }

  private text(job: FakeJob, status = 200) {
    return new Response(`id=${job.id}\nstate=${job.state}\n${this.fields}`, { status });
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    this.requests.push({
      method: request.method,
      path: url.pathname + url.search,
      authorization: request.headers.get("authorization"),
      key: request.headers.get("idempotency-key"),
    });
    const bytes = request.method === "GET" ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
    const early = await this.intercept(request, url);
    if (early) return early;
    if (request.headers.get("accept") !== "text/plain") return error(400, "invalid", "wanted text/plain");
    const parts = url.pathname.split("/").slice(2);
    if (request.method === "PUT") {
      const hash = parts[1]!;
      if (request.headers.get("content-length") !== String(bytes.length)) return error(400, "invalid", "length");
      if (createHash("sha256").update(bytes).digest("hex") !== hash) return error(400, "invalid", "hash");
      const known = this.uploads.has(hash);
      this.uploads.set(hash, bytes);
      return new Response(null, { status: known ? 200 : 201 });
    }
    if (request.method === "POST" && parts.length === 1) {
      const key = request.headers.get("idempotency-key");
      if (!key) return error(400, "invalid", "key");
      const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      let job = this.jobs.find((j) => j.key === key);
      if (job && job.body !== body) return error(409, "conflict", "different request");
      if (!job) {
        if (!this.uploads.has(JSON.parse(body).source)) return error(404, "not_found", "The snapshot is missing or expired. Upload it again.");
        job = { id: `job_${this.jobs.length + 1}`, key, body, state: "queued" };
        this.jobs.push(job);
      }
      return this.text(job, 202);
    }
    const job = this.jobs.find((j) => j.id === parts[1]);
    if (!job) return error(404, "not_found", "no such job");
    if (parts[2] === "cancel") {
      job.state = "cancelled";
      return this.text(job);
    }
    if (parts[2] === "logs") {
      if (url.searchParams.has("tail") || !this.logPages) {
        return new Response(this.log, { headers: { "X-Farcast-Next": "0" } });
      }
      const after = Number(url.searchParams.get("after"));
      return new Response(this.logPages[after] ?? "", {
        headers: { "X-Farcast-Next": String(Math.min(after + 1, this.logPages.length)) },
      });
    }
    if (job.state !== "cancelled") job.state = this.states[Math.min(this.reads++, this.states.length - 1)]!;
    return this.text(job);
  }
}

function error(status: number, code: string, message: string) {
  return new Response(`code=${code}\nmessage=${message}\n`, { status });
}

function env(extra: Record<string, string | undefined> = {}) {
  return {
    PATH: process.env.PATH,
    HOME: scratch,
    TMPDIR: scratch,
    GIT_CONFIG_NOSYSTEM: "1",
    FARCAST_GATEWAY_TOKEN: token,
    FCG_POLL_SECONDS: "0.05",
    FCG_RETRY_SECONDS: "0.02",
    ...extra,
  };
}

function start(gateway: FakeGateway | string, cwd: string, args: string[], extra: Record<string, string | undefined> = {}, script = client) {
  const url = typeof gateway === "string" ? gateway : gateway.url;
  return Bun.spawn([shell, script, ...args], {
    cwd,
    env: env({ FARCAST_GATEWAY_URL: url, ...extra }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function fcg(...params: Parameters<typeof start>) {
  const child = start(...params);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(out + err).not.toContain(token);
  return { code, out, err };
}

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: env(),
    stdout: "ignore",
    stderr: "pipe",
  });
  const err = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(err);
}

async function repo(files: Record<string, string> = { "a.txt": "a\n" }) {
  const root = fs.mkdtempSync(path.join(scratch, "repo-"));
  await git(root, "init", "-q");
  for (const [name, text] of Object.entries(files)) write(root, name, text);
  return root;
}

function write(root: string, name: string, text = "x") {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function entries(gateway: FakeGateway) {
  const tar = Bun.gunzipSync(new Uint8Array([...gateway.uploads.values()].at(-1)!));
  const files = new Map<string, { text: string; mode: string; mtime: number; type: string }>();
  let longName: string | undefined;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = Buffer.from(tar.subarray(at, at + 512));
    if (header.every((b) => b === 0)) break;
    const string = (from: number, length: number) => header.toString("utf8", from, from + length).replace(/\0.*$/s, "");
    const size = parseInt(string(124, 12), 8);
    const text = Buffer.from(tar.subarray(at + 512, at + 512 + size)).toString("utf8");
    const type = string(156, 1);
    if (type === "L") longName = text.replace(/\0$/, "");
    else {
      files.set(longName ?? string(0, 100), { text, type, mode: string(100, 8), mtime: parseInt(string(136, 12), 8) });
      longName = undefined;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

function sensitiveName() {
  for (const file of ["compute-policy.ts", "compute.ts"]) {
    const full = path.join(coreSrc, file);
    const literal = fs.existsSync(full) && fs.readFileSync(full, "utf8").match(/(?:SENSITIVE_NAME|sensitive)(?::\s*RegExp)?\s*=\s*\/(\^.*\$)\/i;/);
    if (literal) return literal[1]!;
  }
  throw new Error("Cannot find the sensitive-name expression in packages/core/src");
}

describe("script", () => {
  test("can be embedded in a setup script", () => {
    const text = fs.readFileSync(client, "utf8");
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThan(40_000);
    expect(text.split("\n")).not.toContain("FCG_EOF");
    expect(text.split("__FARCAST_GATEWAY_URL__")).toHaveLength(2);
  });

  test("passes shellcheck", async () => {
    const shellcheck = Bun.which("shellcheck");
    if (!shellcheck) return;
    const child = Bun.spawn([shellcheck, "-s", "sh", client], { stdout: "pipe" });
    expect(await new Response(child.stdout).text()).toBe("");
  });

  test.concurrent("uses the installed URL and detects a missing one", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    const missing = await fcg("", root, ["run", "test"]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("No gateway URL");

    const installed = path.join(fs.mkdtempSync(path.join(scratch, "bin-")), "fcg");
    fs.writeFileSync(installed, fs.readFileSync(client, "utf8").replaceAll("__FARCAST_GATEWAY_URL__", `${gateway.url}/`));
    expect((await fcg("", root, ["run", "test"], {}, installed)).code).toBe(0);
  });

  test.concurrent("rejects unsafe gateway URLs", async () => {
    const urls = ["http://example.com", "http://127.0.0.1.example.com", "http://localhost@example.com", "ftp://x", "https://a b", "https://x/\"\nurl = \"y"];
    for (const result of await Promise.all(urls.map((url) => fcg(url, scratch, ["wait", "job_1"])))) {
      expect(result.code).toBe(2);
      expect(result.err).toContain("gateway URL");
    }
  });

  test.concurrent("reports wrong usage with exit code 2", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    const calls = [[], ["nope"], ["run"], ["run", "test", "pnpm test"], ["run", "adhoc", "--"], ["run", "adhoc", "--", ""], ["wait"], ["wait", "../x"], ["logs", "a", "b"]];
    for (const result of await Promise.all(calls.map((args) => fcg(gateway, root, args)))) expect(result.code).toBe(2);
    expect((await fcg(gateway, scratch, ["run", "test"])).code).toBe(2);
    const help = await fcg("", scratch, ["help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("fcg wait <id>");
    expect(gateway.requests).toHaveLength(0);
  });
});

describe("request", () => {
  test.concurrent("escapes commands exactly", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    const controls = Array.from({ length: 31 }, (_, i) => String.fromCharCode(i + 1)).join("");
    const commands = [
      `echo "a" 'b' \\ \\n \\\\ $HOME \`id\` %s %d &`,
      "line one\nline two\n\n",
      "\n",
      `tab\there${controls}\x7f`,
      "héllo 日本語 🚀",
      "-n",
      " lead and trail ",
    ];
    const result = await fcg(gateway, root, ["run", 'job "x"\\', "--", ...commands]);
    expect(result.code).toBe(0);
    const body = JSON.parse(gateway.jobs[0]!.body);
    expect(body).toEqual({ job: 'job "x"\\', source: [...gateway.uploads.keys()][0], commands });
    await fcg(gateway, root, ["run", "test"]);
    expect(Object.keys(JSON.parse(gateway.jobs[1]!.body))).toEqual(["job", "source"]);
  });

  test.concurrent("keeps the token out of argv and child environments", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    const bin = fs.mkdtempSync(path.join(scratch, "bin-"));
    const argv = path.join(bin, "argv");
    fs.writeFileSync(
      path.join(bin, "curl"),
      `#!/bin/sh\nprintf '%s\\n' "$@" >>'${argv}'\nenv >>'${argv}'\nexec '${Bun.which("curl")}' "$@"\n`,
      { mode: 0o755 },
    );
    const result = await fcg(gateway, root, ["run", "test"], { PATH: `${bin}:${process.env.PATH}` });
    expect(result.code).toBe(0);
    expect(gateway.requests.every((r) => r.authorization === `Bearer ${token}`)).toBe(true);
    const seen = fs.readFileSync(argv, "utf8");
    expect(seen).toContain("-K");
    expect(seen).not.toContain("fgw_test");
    expect(seen).not.toMatch(/--insecure|^-L$/m);
  });

  test.concurrent("sends no Authorization header without a token", async () => {
    const gateway = new FakeGateway();
    const result = await fcg(gateway, await repo(), ["run", "test"], { FARCAST_GATEWAY_TOKEN: undefined });
    expect(result.code).toBe(0);
    expect(gateway.requests.every((r) => r.authorization === null)).toBe(true);
  });

  test.concurrent("does not follow redirects", async () => {
    const gateway = new FakeGateway();
    const target = new FakeGateway();
    gateway.intercept = () => Response.redirect(`${target.url}/v1/jobs/job_1`, 302);
    expect((await fcg(gateway, scratch, ["wait", "job_1"])).code).toBe(4);
    expect(target.requests).toHaveLength(0);
  });

  test.concurrent("retries server errors and lost responses with the same key", async () => {
    const gateway = new FakeGateway();
    const failures = { PUT: 2, POST: 2, GET: 2 };
    gateway.intercept = (request, url) => {
      const method = request.method as keyof typeof failures;
      if (failures[method]-- > 0) {
        if (method === "POST") gateway.jobs[0] ??= { id: "job_1", key: request.headers.get("idempotency-key")!, body: "", state: "queued" };
        return error(url.pathname.includes("uploads") ? 500 : 503, "unavailable", "flaky");
      }
      if (method === "POST" && gateway.jobs[0]?.body === "") {
        return new Response("id=job_1\nstate=queued\n", { status: 202 });
      }
    };
    const result = await fcg(gateway, await repo(), ["run", "test"]);
    expect(result.code).toBe(0);
    expect(gateway.count("PUT", "/v1/uploads")).toBe(3);
    const keys = gateway.requests.filter((r) => r.key).map((r) => r.key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
  });

  test.concurrent("reports an unreachable gateway with exit code 4", async () => {
    const result = await fcg("http://127.0.0.1:1", await repo(), ["run", "test"]);
    expect(result.code).toBe(4);
    expect(result.err).toContain("Cannot reach the gateway");
    const wait = await fcg("http://127.0.0.1:1", scratch, ["wait", "job_1"], { FCG_WAIT_SECONDS: "0" });
    expect(wait.code).toBe(4);
  });

  for (const [status, text, code] of [
    [400, "rejected the request", 2],
    [401, "did not accept the token", 4],
    [409, "conflicts", 4],
    [413, "too large", 4],
    [429, "limit was reached", 4],
    [503, "unavailable", 4],
  ] as const) {
    test.concurrent(`explains HTTP ${status}`, async () => {
      const gateway = new FakeGateway();
      const root = await repo();
      gateway.intercept = (request) =>
        request.method === "POST" ? error(status, "limit", `why\x1b[31m ${token}`) : undefined;
      const result = await fcg(gateway, root, ["run", "test"]);
      expect(result.code).toBe(code);
      expect(result.err).toContain(text);
      expect(result.err).toContain("why [redacted]");
      gateway.intercept = () => undefined;
      expect((await fcg(gateway, root, ["run", "test"])).code).toBe(0);
    });
  }
});

describe("snapshot", () => {
  test.concurrent("packs odd names and skips everything it should", async () => {
    const odd = ["-rf", "--checkpoint=1", "sp ace/f ile", "quo\"te's", "new\nline", "back\\slash\\n", "*", "[a]", "$(id)", "ünï/日本", " lead", "trail ", "@LongLink", `${"d".repeat(90)}/${"f".repeat(90)}`];
    const root = await repo({ ".gitignore": "ignored\n", ignored: "no", "deleted.txt": "no", "real/inner.txt": "in", "moved/inner.txt": "in", "tracked.txt": "old", ...Object.fromEntries(odd.map((name) => [name, `text of ${name}`])) });
    await git(root, "add", "-A");
    await git(root, "commit", "-qm", "x");
    fs.rmSync(path.join(root, "deleted.txt"));
    fs.rmSync(path.join(root, "moved"), { recursive: true });
    fs.symlinkSync("real", path.join(root, "moved"));
    fs.symlinkSync("/etc/passwd", path.join(root, "link"));
    fs.symlinkSync("missing", path.join(root, "dangling"));
    write(root, "tracked.txt", "new");
    write(root, "untracked.txt");
    write(root, "run.sh");
    fs.chmodSync(path.join(root, "run.sh"), 0o700);
    write(root, "sub/dir/here");

    const gateway = new FakeGateway();
    const result = await fcg(gateway, path.join(root, "sub/dir"), ["run", "test"]);
    expect(result.code).toBe(0);
    const files = entries(gateway);
    expect([...files.keys()].sort()).toEqual([...odd, ".gitignore", "real/inner.txt", "run.sh", "sub/dir/here", "tracked.txt", "untracked.txt"].sort());
    for (const name of odd) expect(files.get(name)?.text).toBe(`text of ${name}`);
    expect(files.get("tracked.txt")?.text).toBe("new");
    expect(files.get("run.sh")?.mode).toContain("755");
    expect(files.get("tracked.txt")?.mode).toContain("644");
    expect([...files.values()].every((f) => f.mtime === 946684800 && f.type === "0")).toBe(true);
    for (const name of ["link", "dangling", "moved/inner.txt"]) expect(result.err).toContain(`  ${name}\n`);
    expect(result.err).not.toContain("deleted.txt");

    const extracted = fs.mkdtempSync(path.join(scratch, "out-"));
    const tar = Bun.spawn(["tar", "-xzf", "-", "-C", extracted], { stdin: [...gateway.uploads.values()][0]! as Uint8Array<ArrayBuffer> });
    expect(await tar.exited).toBe(0);
    expect(fs.readFileSync(path.join(extracted, "back\\slash\\n"), "utf8")).toBe("text of back\\slash\\n");
  });

  test.skipIf(process.getuid?.() === 0)("refuses to leave out tracked files that it cannot read", async () => {
    const root = await repo({ "ok.txt": "ok", "tests/fails.txt": "x" });
    await git(root, "add", "-A");
    fs.chmodSync(path.join(root, "tests"), 0o000);
    try {
      const gateway = new FakeGateway();
      const result = await fcg(gateway, root, ["run", "test"]);
      expect([result.code, gateway.requests]).toEqual([4, []]);
      expect(result.err).toContain("Permission denied");
    } finally {
      fs.chmodSync(path.join(root, "tests"), 0o700);
    }
  });

  test("uses the same sensitive-name expression as farcast exec", () => {
    const expected = sensitiveName().replace(/^\^\(\?:/, "").replace(/\)\$$/, "").replaceAll("(?:", "(").replaceAll(".*", "[^/]*");
    expect(fs.readFileSync(client, "utf8").match(/^sensitive='(.*)'$/m)?.[1]).toBe(expected);
  });

  test.concurrent("leaves out the same names as farcast exec", async () => {
    const names = `.env .ENV.local .environment prod.env env env.ts .dev.vars .dev.vars.x dev.vars a.pem A.PEM pem a.pem.txt x.key monkey key.ts a.p12 a.pfx a.jks a.keystore a.crt a.secret a.secrets a.tfvars a.tfstate a.tfstate.backup a.sqlite a.sqlite3 a.sqlite4 a.db db id_rsa id_rsa.pub id_ed25519 id_ecdsa id_dsa my_id_rsa .npmrc npmrc .npmrc.bak .yarnrc .yarnrc.yml .pypirc .netrc .pgpass credentials .credentials credentials.json mycredentials my-service-account-1.json serviceaccount.json service_account.yaml secret.ts secrets.js .secret.x secret secrets mysecret.ts auth.json oauth.json oauth-x.json token.json tokens.json tokens.ts .git-credentials settings.local.json settings.json hosts.yml hosts.yaml .modal.toml é.pem sécret.ts K.key`.split(" ");
    const dirs = [".sail", ".ssh", ".aws", ".gnupg", ".config", ".kube", ".docker", ".claude", ".CODEX", ".farcast", ".gcloud", ".azure", ".github", ".vscode", "secret.d", "x.key", "a.db", "config"];
    const all = [...names.map((n) => `n/${n}/leaf`), ...names, ...names.map((n) => `deep/er/${n}`), ...dirs.map((d) => `dirs/${d}/ok.txt`)];
    const unique = [...new Map(all.map((n) => [n.toLowerCase(), n])).values()];
    const root = await repo(Object.fromEntries(unique.map((n) => [n, "x"])));
    const pattern = new RegExp(sensitiveName(), "i");
    const allowed = unique.filter((n) => !n.split("/").some((part) => pattern.test(part)));
    const gateway = new FakeGateway();
    const result = await fcg(gateway, root, ["run", "test"]);
    expect(result.code).toBe(0);
    expect([...entries(gateway).keys()].sort()).toEqual(allowed.sort());
    const left = unique.length - allowed.length;
    expect(result.err).toContain(`looks sensitive (${left}):`);
    expect(result.err).toContain(`... and ${left - 20} more`);
  });

  test.concurrent("gives the same code the same hash", async () => {
    const files = { "b.txt": "b", "a.txt": "a", "z/x": "z" };
    const [one, two] = await Promise.all([repo(files), repo(files)]);
    await git(two, "add", "-A");
    fs.utimesSync(path.join(two, "a.txt"), 1, 1);
    fs.chmodSync(path.join(two, "b.txt"), 0o600);
    const gateway = new FakeGateway();
    for (const root of [one, two]) expect((await fcg(gateway, root, ["run", "test"])).code).toBe(0);
    expect(gateway.uploads.size).toBe(1);
    write(two, "a.txt", "changed");
    await fcg(gateway, two, ["run", "test"]);
    expect(gateway.uploads.size).toBe(2);
  });

  test.concurrent("refuses an empty or oversize snapshot", async () => {
    const gateway = new FakeGateway();
    const empty = await fcg(gateway, await repo({}), ["run", "test"]);
    expect(empty.code).toBe(2);
    const root = await repo();
    const block = randomBytes(32 * 1024 * 1024);
    for (const name of ["1", "2", "3"]) fs.writeFileSync(path.join(root, name), block);
    const big = await fcg(gateway, root, ["run", "test"]);
    expect(big.code).toBe(4);
    expect(big.err).toContain("95 MiB");
    expect(gateway.requests).toHaveLength(0);
  }, 30_000);

  test.concurrent("does not run repository hooks or fsmonitor", async () => {
    const root = await repo();
    const marker = path.join(root, "../", `${path.basename(root)}-ran`);
    fs.writeFileSync(path.join(root, ".git/evil"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    await git(root, "config", "core.fsmonitor", path.join(root, ".git/evil"));
    expect((await fcg(new FakeGateway(), root, ["run", "test"])).code).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("job", () => {
  for (const [state, code, text] of [
    ["passed", 0, "passed"],
    ["failed", 1, "Exit code 7. Stopped at step 2 of 3."],
    ["timed_out", 5, "timed out"],
    ["cancelled", 6, "was cancelled"],
    ["provider_error", 4, "provider fault"],
    ["unknown", 4, "unknown result"],
  ] as const) {
    test.concurrent(`exits ${code} for ${state}`, async () => {
      const gateway = new FakeGateway();
      gateway.states = ["queued", "creating", "running", state];
      gateway.fields = "cleanup=unconfirmed\nreason=because $(id)\nexit_code=7\nstep=2\nsteps=3\n";
      gateway.log = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
      const result = await fcg(gateway, await repo(), ["run", "test"]);
      expect(result.code).toBe(code);
      expect(result.out.trimEnd().split("\n").at(-1)).toContain(text);
      if (state !== "passed") expect(result.out).toContain("because $(id)");
      expect(result.out.includes("Exit code")).toBe(state === "failed");
      expect(result.out).toContain("line 300\n");
      expect(result.out).toContain("\nline 101\n");
      expect(result.out).not.toContain("line 100\n");
      expect(result.err).toContain("sandbox was deleted");
    });
  }

  test.concurrent("exits 3 while running, then wait finishes and the next run is new", async () => {
    const gateway = new FakeGateway();
    gateway.states = ["running"];
    const root = await repo();
    const running = await fcg(gateway, root, ["run", "test"], { FCG_WAIT_SECONDS: "1" });
    expect(running.code).toBe(3);
    expect(running.out).toEndWith("fcg wait job_1\n");
    expect((await fcg(gateway, root, ["wait", "job_1"], { FCG_WAIT_SECONDS: "0" })).code).toBe(3);

    const again = await fcg(gateway, root, ["run", "test"], { FCG_WAIT_SECONDS: "0" });
    expect(again.code).toBe(3);
    expect(again.err).toContain("Reconnected to unfinished job job_1");
    expect(gateway.jobs).toHaveLength(1);

    gateway.states = ["failed"];
    expect((await fcg(gateway, root, ["wait", "job_1"])).code).toBe(1);
    gateway.states = ["passed"];
    expect((await fcg(gateway, root, ["run", "test"])).code).toBe(0);
    expect(gateway.jobs).toHaveLength(2);
    expect(gateway.jobs[0]!.key).not.toBe(gateway.jobs[1]!.key);
    expect(gateway.count("PUT", "/")).toBe(1);
  });

  test.concurrent("a run whose upload outlasts an identical run shares its job", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    const uploading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<undefined>();
    gateway.intercept = (request) => {
      if (request.method !== "PUT" || gateway.count("PUT", "/") > 1) return;
      uploading.resolve();
      return release.promise;
    };
    const slow = fcg(gateway, root, ["run", "test"]);
    await uploading.promise;
    expect((await fcg(gateway, root, ["run", "test"])).code).toBe(0);
    release.resolve(undefined);
    const result = await slow;
    expect([result.code, gateway.jobs.length]).toEqual([0, 1]);
    expect(result.err).toContain("result of the earlier job job_1");
  });

  test.concurrent("a lock file that cannot be opened changes no result", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    gateway.states = ["running"];
    await fcg(gateway, root, ["run", "test"], { FCG_WAIT_SECONDS: "0" });
    const lock = path.join(root, ".git/farcast-gateway/lock");
    fs.rmSync(lock);
    fs.mkdirSync(lock);
    gateway.states = ["passed"];
    expect((await fcg(gateway, root, ["wait", "job_1"])).code).toBe(0);
    const refused = await fcg(gateway, root, ["run", "other"]);
    expect([refused.code, gateway.jobs.length]).toEqual([4, 1]);
    expect(refused.err).toContain("no job was started");
  });

  test.concurrent("a 404 from something else than the gateway does not forget the job", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    gateway.states = ["running"];
    await fcg(gateway, root, ["run", "test"], { FCG_WAIT_SECONDS: "0" });
    gateway.intercept = (request) => request.method === "GET" ? new Response("<html>nothing here</html>", { status: 404 }) : undefined;
    expect((await fcg(gateway, root, ["run", "test"])).code).toBe(4);
    gateway.intercept = () => undefined;
    gateway.states = ["passed"];
    expect((await fcg(gateway, root, ["run", "test"])).code).toBe(0);
    expect(gateway.jobs).toHaveLength(1);
  });

  test.concurrent("uploads again only when the snapshot is what is missing", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    await fcg(gateway, root, ["run", "test"]);
    for (const status of [400, 404]) {
      gateway.intercept = (request) => request.method === "POST" ? error(status, "invalid", "This token has no job with that name.") : undefined;
      expect((await fcg(gateway, root, ["run", "typo"])).code).toBe(2);
    }
    expect(gateway.count("PUT", "/")).toBe(1);
  });

  test.concurrent("reuses the key after being killed before the response", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    const posted = Promise.withResolvers<void>();
    let hold = true;
    gateway.intercept = (request) => {
      if (request.method !== "POST" || !hold) return;
      posted.resolve();
      return new Response(new ReadableStream({ start() {} }));
    };
    const child = start(gateway, root, ["run", "test"]);
    await posted.promise;
    child.kill("SIGKILL");
    await child.exited;
    hold = false;
    const state = path.join(root, ".git/farcast-gateway");
    expect(fs.statSync(state).mode & 0o777).toBe(0o700);
    expect((await fcg(gateway, root, ["run", "test"])).code).toBe(0);
    const keys = gateway.requests.filter((r) => r.key).map((r) => r.key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]!);
    expect(gateway.jobs).toHaveLength(1);
  });

  test.concurrent("reconnects to a finished job that was never reported", async () => {
    const gateway = new FakeGateway();
    gateway.states = ["running"];
    const root = await repo();
    await fcg(gateway, root, ["run", "test"], { FCG_WAIT_SECONDS: "0" });
    gateway.states = ["failed"];
    const earlier = await fcg(gateway, root, ["run", "test"]);
    expect(earlier.code).toBe(1);
    expect(earlier.err).toContain("result of the earlier job job_1");
    expect(gateway.jobs).toHaveLength(1);
    await fcg(gateway, root, ["run", "other"], { FCG_WAIT_SECONDS: "0" });
    expect(gateway.jobs).toHaveLength(2);
  });

  test.concurrent("starts over when the job or the upload has expired", async () => {
    const gateway = new FakeGateway();
    gateway.states = ["running"];
    const root = await repo();
    await fcg(gateway, root, ["run", "test"], { FCG_WAIT_SECONDS: "0" });
    gateway.jobs = [];
    gateway.uploads.clear();
    gateway.states = ["passed"];
    expect((await fcg(gateway, root, ["run", "test"])).code).toBe(0);
    expect(gateway.count("PUT", "/")).toBe(2);
    expect(gateway.jobs).toHaveLength(1);
  });

  test.concurrent("removes temp files on success and on signals", async () => {
    const gateway = new FakeGateway();
    const root = await repo();
    const tmp = fs.mkdtempSync(path.join(scratch, "tmp-"));
    expect((await fcg(gateway, root, ["run", "test"], { TMPDIR: tmp })).code).toBe(0);
    expect(fs.readdirSync(tmp)).toEqual([]);
    for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
      gateway.states = ["running"];
      const reads = gateway.count("GET", "/v1/jobs");
      const child = start(gateway, root, ["run", "test"], { TMPDIR: tmp, FCG_POLL_SECONDS: "30" });
      while (gateway.count("GET", "/v1/jobs") === reads && gateway.jobs.length < 2) await Bun.sleep(5);
      await Bun.sleep(100);
      child.kill(signal);
      expect(await child.exited).toBe(code);
      expect(fs.readdirSync(tmp)).toEqual([]);
    }
  });

  test.concurrent("tolerates failures while polling", async () => {
    const gateway = new FakeGateway();
    let failures = 6;
    gateway.intercept = (request) =>
      request.method === "GET" && failures-- > 0 ? new Response("bad", { status: failures % 2 ? 502 : 429 }) : undefined;
    expect((await fcg(gateway, await repo(), ["run", "test"])).code).toBe(0);
  });

  test.concurrent("strips terminal controls and the token from logs", async () => {
    const gateway = new FakeGateway();
    gateway.log = `\x1b[1;31mred\x1b[0m\ttab\rcr\x07\x1b]0;title\x07 \u009b31m é ${token}x\n`;
    const result = await fcg(gateway, await repo(), ["run", "test"]);
    expect(result.out).toContain("red\ttabcr]0;title 31m é [redacted]x\n");
    expect(result.out).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  test.concurrent("prints whole logs and cancels", async () => {
    const gateway = new FakeGateway();
    gateway.states = ["running"];
    gateway.logPages = ["one\ntw", "o\n", "three\n"];
    const root = await repo();
    await fcg(gateway, root, ["run", "test"], { FCG_WAIT_SECONDS: "0" });
    const logs = await fcg(gateway, scratch, ["logs", "job_1"]);
    expect(logs).toMatchObject({ code: 0, out: "one\ntwo\nthree\n" });
    const cancel = await fcg(gateway, root, ["cancel", "job_1"]);
    expect(cancel.code).toBe(0);
    expect(cancel.out).toContain("state is cancelled");
    expect((await fcg(gateway, root, ["wait", "job_1"])).code).toBe(6);
    for (const command of ["logs", "wait", "cancel"]) expect((await fcg(gateway, root, [command, "nope"])).code).toBe(2);
  });
});
