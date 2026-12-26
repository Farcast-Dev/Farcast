import { afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfigFilePath, loadConfig } from "../src/config.ts";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/exec.ts";
import { MemorySecretStore, SECRET_KEYS } from "../src/keyring.ts";
import type { GatewayImageBuilder } from "../src/gateway.ts";
import { FarcastService } from "../src/service.ts";
import { FarcastError } from "../src/types.ts";

const ACCOUNT = "a".repeat(32);
const NOT_FOUND = "This Worker does not exist on your account. [code: 10007]";
const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const bad = (stderr: string): CommandResult => ({ exitCode: 1, stdout: "", stderr, timedOut: false });

/** An in-memory Cloudflare account behind a fake wrangler and fetch. */
class Fake implements CommandRunner {
  calls: { args: string[]; stdin?: string; cwd?: string; env?: CommandOptions["env"] }[] = [];
  requests: { method: string; path: string; body?: unknown }[] = [];
  installed = true;
  worker: { config: Record<string, any>; source: string } | null = null;
  secrets: Record<string, string> = {};
  buckets = new Map<string, { objects: number; rules: string[] }>();
  config: any = null;
  tokens: any[] = [];
  jobs: any[] = [];
  active = 0;
  unconfirmed: any[] = [];
  images: Record<string, Record<string, string>> = {};
  dirMode = 0;
  keyWorks = true;
  paused: { provider: string; keyId: string }[] = [];
  activeModal = 0;
  sail = false;
  /** Replaces the result of the first command that starts with this text. */
  override = new Map<string, CommandResult | (() => CommandResult)>();

  which(binary: string) {
    return binary === "wrangler" && this.installed ? "/usr/bin/wrangler" : null;
  }

  async run([, ...args]: string[], options: CommandOptions = {}): Promise<CommandResult> {
    this.calls.push({ args, stdin: options.stdin, cwd: options.cwd, env: options.env });
    const line = args.join(" ");
    for (const [prefix, value] of this.override)
      if (line.startsWith(prefix)) return typeof value === "function" ? value() : value;
    if (line === "whoami --json") return ok(JSON.stringify({ loggedIn: true, accounts: [{ id: ACCOUNT, name: "x" }] }));
    if (line.startsWith("deployments list")) return this.worker ? ok(JSON.stringify([{ versions: [{ version_id: "v1", percentage: 100 }] }])) : bad(NOT_FOUND);
    if (line.startsWith("versions view v1")) return ok(JSON.stringify({ id: "v1", resources: { bindings: this.worker!.config.r2_buckets ?? [] } }));
    if (line.startsWith("r2 bucket create")) {
      if (this.buckets.has(args[3]!)) return bad("already exists, and you own it. [code: 10004]");
      this.buckets.set(args[3]!, { objects: 0, rules: [] });
      return ok();
    }
    if (line.startsWith("r2 bucket lifecycle list")) return ok(this.buckets.get(args[4]!)!.rules.join("\n"));
    if (line.startsWith("r2 bucket lifecycle add")) {
      this.buckets.get(args[4]!)!.rules.push(args[5]!);
      return ok();
    }
    if (line.startsWith("r2 bucket delete")) {
      const bucket = this.buckets.get(args[3]!);
      if (!bucket) return bad("The specified bucket does not exist. [code: 10006]");
      if (bucket.objects) return bad("The bucket you tried to delete is not empty. [code: 10008]");
      this.buckets.delete(args[3]!);
      return ok();
    }
    if (args[0] === "deploy") {
      this.dirMode = fs.statSync(options.cwd!).mode & 0o777;
      this.worker = {
        config: JSON.parse(fs.readFileSync(args[2]!, "utf8")),
        source: fs.readFileSync(path.join(options.cwd!, "worker.js"), "utf8"),
      };
      return ok(`Deployed\n  https://${this.worker.config.name}.me.workers.dev\n  schedule: */5 * * * *`);
    }
    if (line.startsWith("secret put")) {
      this.secrets[args[2]!] = options.stdin!;
      return ok();
    }
    if (args[0] === "delete") {
      this.worker = null;
      return ok();
    }
    throw new Error(`Unexpected wrangler call: ${line}`);
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ method: init.method!, path: url.pathname, body });
    expect(url.protocol).toBe("https:");
    expect(init.redirect).toBe("manual");
    if (!this.worker) return new Response("<html>nothing here</html>", { status: 404 });
    const token = (init.headers as Record<string, string>).Authorization!.slice("Bearer ".length);
    const error = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });
    if (crypto.createHash("sha256").update(token).digest("hex") !== this.secrets.ADMIN_TOKEN_HASH)
      return error(401, "unauthorized", `Bad token ${token}.`);
    switch (`${init.method} ${url.pathname}`) {
      case "GET /admin/status":
        return Response.json({
          version: this.worker.config.vars.GATEWAY_VERSION, configured: Boolean(this.config),
          providers: { daytona: Boolean(this.secrets.DAYTONA_API_KEY), modal: Boolean(this.secrets.MODAL_TOKEN), ...(this.sail ? { sail: Boolean(this.secrets.SAIL_API_KEY) } : {}) },
          preparedImages: this.images,
          activeJobs: this.active + this.activeModal, unconfirmedCleanups: this.unconfirmed,
        });
      case "POST /admin/providers/check": {
        const check = (key: string | undefined) => key
          ? { keyId: crypto.createHash("sha256").update(key).digest("hex").slice(0, 16), ok: this.keyWorks, message: this.keyWorks ? null : `HTTP 401 for ${key} ${key.split(":").join(" ")}` }
          : { keyId: null, ok: false, message: "No key is stored." };
        const usesModal = Object.values<any>(this.config?.jobs ?? {}).some((job) => job.provider === "modal");
        return Response.json({ providers: {
          daytona: check(this.secrets.DAYTONA_API_KEY),
          ...(this.secrets.MODAL_TOKEN || usesModal ? { modal: check(this.secrets.MODAL_TOKEN) } : {}),
          ...(this.sail && this.secrets.SAIL_API_KEY ? { sail: check(this.secrets.SAIL_API_KEY) } : {}),
        } });
      }
      case "POST /admin/providers/pause":
        this.paused.push(body);
        return Response.json({ activeJobs: body.provider === "modal" ? this.activeModal : this.active });
      case "GET /admin/config":
        return this.config ? Response.json(this.config) : error(404, "not_found", "Not found.");
      case "PUT /admin/config":
        this.config = body;
        return new Response(null, { status: 204 });
      case "GET /admin/tokens":
        return Response.json({ tokens: this.tokens });
      case "GET /admin/jobs":
        return Response.json({ jobs: this.jobs });
      case "POST /admin/tokens":
        return Response.json({ token: "fgw_" + "t".repeat(40), info: { label: body.label } }, { status: 201 });
    }
    return error(404, "not_found", "Not found.");
  };
}

let home: string;
let fake: Fake;
let secrets: MemorySecretStore;
let services: FarcastService[];
const options = { worker: "export default {}", version: "1.2.3" };

/** A new service reads config.json again, like a new CLI process. */
function gateway(sail?: GatewayImageBuilder) {
  const service = new FarcastService({
    config: { farcastHome: home, dbPath: ":memory:" },
    runner: fake, secretStore: secrets, fetch: fake.fetch, sleep: async () => {},
    ...(sail ? { gatewayImageBuilders: { sail } } : {}),
  });
  services.push(service);
  return service.gateway;
}
const stored = () => JSON.parse(fs.readFileSync(getConfigFilePath(home), "utf8")).gateway;
async function failure(promise: Promise<unknown>): Promise<FarcastError> {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(FarcastError);
  return error as FarcastError;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-gateway-test-"));
  fake = new Fake();
  secrets = new MemorySecretStore();
  services = [];
});
afterEach(() => {
  for (const service of services) service.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test("deploy creates the Worker, bucket and admin token without putting a secret in argv", async () => {
  const result = await gateway().deploy(options);
  expect(result).toMatchObject({ name: "farcast-gateway", url: "https://farcast-gateway.me.workers.dev", redeployed: false });
  const token = (await secrets.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN))!;
  expect(token.length).toBeGreaterThan(40);
  const hash = crypto.createHash("sha256").update(token).digest("hex");
  expect(fake.secrets.ADMIN_TOKEN_HASH).toBe(hash);
  expect(fake.worker!.source).toBe(options.worker);
  expect(fake.worker!.config).toMatchObject({
    account_id: ACCOUNT, workers_dev: true, observability: { enabled: false },
    vars: { GATEWAY_VERSION: "1.2.3" }, triggers: { crons: ["*/5 * * * *"] },
    durable_objects: { bindings: [{ name: "GATEWAY", class_name: "Gateway" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Gateway"] }],
    r2_buckets: [{ binding: "SNAPSHOTS", bucket_name: result.bucket }],
  });
  expect(fake.buckets.get(result.bucket)!.rules).toEqual(["farcast-expire"]);
  expect(fake.dirMode).toBe(0o700);
  for (const call of fake.calls) {
    expect(call.args.join(" ")).not.toContain(token);
    expect(call.args.join(" ")).not.toContain(hash);
    expect(JSON.stringify(call.env)).not.toContain(token);
    expect(fs.existsSync(call.cwd!)).toBe(false);
  }
  expect(fs.readFileSync(getConfigFilePath(home), "utf8")).not.toContain(token);
  expect(fs.statSync(getConfigFilePath(home)).mode & 0o777).toBe(0o600);
  expect(loadConfig({ farcastHome: home }, {}).gateway).toEqual(stored());
});

test("a repeated deploy keeps the admin token and the bucket", async () => {
  const first = await gateway().deploy(options);
  const token = await secrets.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN);
  const second = await gateway().deploy({ ...options, version: "2.0.0" });
  expect(second).toEqual({ ...first, version: "2.0.0", redeployed: true });
  expect(await secrets.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN)).toBe(token);
  expect(fake.buckets.size).toBe(1);
  expect((await failure(gateway().deploy({ ...options, name: "other" }))).message).toContain("already deployed");
});

test("a deploy that stops at any wrangler step can be repeated without losing access", async () => {
  await gateway().deploy(options);
  const steps = fake.calls.length;
  for (let stop = 0; stop < steps; stop++) {
    fs.rmSync(getConfigFilePath(home));
    fake = new Fake();
    secrets = new MemorySecretStore();
    const run = fake.run.bind(fake);
    let count = 0;
    // The command takes effect, then the process dies before Farcast sees the result.
    fake.run = async (cmd, opts) => {
      const result = await run(cmd, opts);
      if (count++ === stop) throw new Error("killed");
      return result;
    };
    await expect(gateway().deploy(options)).rejects.toThrow("killed");
    if (fake.secrets.ADMIN_TOKEN_HASH || fake.worker || fake.buckets.size) {
      expect(await secrets.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN)).toBeTruthy();
      expect(stored().bucket).toBe([...fake.buckets.keys()][0]);
    }
    expect((await gateway().deploy(options)).url).toContain("https://");
    expect(fake.buckets.size).toBe(1);
  }
});

test("nothing is created when the keyring does not keep the admin token", async () => {
  secrets.set = async () => {};
  expect((await failure(gateway().deploy(options))).code).toBe("AUTH_ERROR");
  expect(fake.worker).toBeNull();
  expect(fake.buckets.size).toBe(0);
});

test("deploy never overwrites a Worker it did not create", async () => {
  fake.worker = { config: { vars: {} }, source: "someone else's" };
  const error = await failure(gateway().deploy(options));
  expect(error.code).toBe("USAGE_ERROR");
  expect(error.message).toContain("already exists");
  expect(fake.worker.source).toBe("someone else's");
  expect(fs.existsSync(getConfigFilePath(home))).toBe(false);
});

test("deploy explains the common setup problems", async () => {
  fake.installed = false;
  expect(await failure(gateway().deploy(options))).toMatchObject({ code: "UNAVAILABLE", message: expect.stringContaining("npm install -g wrangler") });
  fake.installed = true;
  fake.override.set("whoami", { exitCode: 1, stdout: '\n{"loggedIn":false}', stderr: "", timedOut: false });
  expect(await failure(gateway().deploy(options))).toMatchObject({ code: "AUTH_ERROR", message: expect.stringContaining("wrangler login") });
  fake.override.set("whoami", ok(JSON.stringify({ loggedIn: true, accounts: [{ id: ACCOUNT }, { id: "b".repeat(32) }] })));
  expect((await failure(gateway().deploy(options))).message).toContain("CLOUDFLARE_ACCOUNT_ID");
  fake.override.clear();
  fake.override.set("r2 bucket create", bad("Please enable R2 through the Cloudflare Dashboard. [code: 10042]"));
  expect(await failure(gateway().deploy(options))).toMatchObject({ code: "UNAVAILABLE", message: expect.stringContaining("R2 is not activated") });
  fake.override.clear();
  fake.override.set("deploy ", bad("or register a workers.dev subdomain here:"));
  expect((await failure(gateway().deploy(options))).message).toContain("workers.dev subdomain");
});

test("errors never contain the admin token, its hash or a provider key", async () => {
  await gateway().deploy(options);
  const token = (await secrets.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN))!;
  const key = "plain-provider-key-000111222";
  fake.override.set("secret put", () => bad(`failed for ${fake.calls.at(-1)!.stdin} and ${key}`));
  expect((await failure(gateway().addProvider("daytona", key))).message).not.toContain(key);
  const deploy = await failure(gateway().deploy(options));
  expect(deploy.message).not.toContain(fake.secrets.ADMIN_TOKEN_HASH!);
  // The fake gateway echoes the token in its 401 message.
  fake.secrets.ADMIN_TOKEN_HASH = "0".repeat(64);
  const rejected = await failure(gateway().jobs());
  expect(rejected.code).toBe("AUTH_ERROR");
  expect(rejected.message).not.toContain(token);
});

test("provider keys go to wrangler on stdin only", async () => {
  await gateway().deploy(options);
  const key = "plain-provider-key-000111222";
  await gateway().addProvider("daytona", key);
  expect(fake.secrets.DAYTONA_API_KEY).toBe(key);
  for (const call of fake.calls) expect(call.args.join(" ")).not.toContain(key);
  expect((await failure(gateway().addProvider("daytona", "has a space in it"))).message).not.toContain("space in it");
});

test("a provider key is refused while a job may still have a sandbox, and reported when it does not work", async () => {
  await gateway().deploy(options);
  const key = "k".repeat(32);
  fake.active = 1;
  expect((await failure(gateway().addProvider("daytona", key))).message).toContain("active jobs");
  expect(fake.secrets.DAYTONA_API_KEY).toBeUndefined();
  fake.active = 0;
  fake.keyWorks = false;
  const error = await failure(gateway().addProvider("daytona", key));
  expect(error.code).toBe("AUTH_ERROR");
  expect(error.message).not.toContain(key);
  const { checks } = await gateway().doctor("1.2.3");
  expect(checks.find((check) => check.name === "daytona")?.ok).toBe(false);
});

test("a first deploy that never uploaded does not claim a Worker that appears later", async () => {
  fake.override.set("r2 bucket create", bad("Please enable R2 through the Cloudflare Dashboard. [code: 10042]"));
  await failure(gateway().deploy(options));
  fake.override.clear();
  const foreign = { config: { name: "farcast-gateway" }, source: "someone else's" };
  fake.worker = foreign;
  expect((await failure(gateway().deploy(options))).message).toContain("already exists");
  expect(fake.worker).toBe(foreign);
  await gateway().destroy({ yes: true });
  expect(fake.worker).toBe(foreign);
  expect(stored()).toBeUndefined();
});

test("a page that is not from the gateway is not reported as not found", async () => {
  await gateway().deploy(options);
  fake.worker = null;
  expect((await failure(gateway().jobs())).code).toBe("UNAVAILABLE");
});

test("a hand-edited gateway entry fails closed", async () => {
  for (const entry of [
    { name: "x-y", bucket: "abc", accountId: ACCOUNT, url: "http://x-y.me.workers.dev" },
    { name: "x-y", bucket: "abc", accountId: ACCOUNT, url: "https://u:p@x-y.me.workers.dev" },
    { name: "--force", bucket: "abc", accountId: ACCOUNT },
    "nope",
  ]) {
    fs.writeFileSync(getConfigFilePath(home), JSON.stringify({ gateway: entry }));
    expect((await failure(gateway().jobs())).code).toBe("USAGE_ERROR");
    expect((await failure(gateway().deploy(options))).code).toBe("USAGE_ERROR");
  }
  expect(fake.calls).toEqual([]);
});

test("image preparation repeats until nothing is pending and stops at its limit", async () => {
  await gateway().deploy(options);
  const answers = ["pending", "error", "pending", "ready"];
  const inner = fake.fetch;
  let calls = 0;
  fake.fetch = async (input, init) => {
    if (!String(input).endsWith("/prepare")) return inner(input, init);
    const status = answers[Math.min(calls++, answers.length - 1)]!;
    return status === "error"
      ? Response.json({ error: { code: "unavailable", message: "busy" } }, { status: 503 })
      : Response.json({ providers: { daytona: { node22: { id: status === "ready" ? "img" : null, status } } } });
  };
  expect(await gateway().prepareImages()).toEqual({ ready: true, providers: { daytona: { node22: { id: "img", status: "ready" } } } });
  expect(calls).toBe(4);
  answers.splice(0, answers.length, "pending");
  calls = 0;
  expect((await failure(gateway().prepareImages())).code).toBe("TIMEOUT");
  expect(calls).toBeLessThanOrEqual(100);
});

test("connect warns about rotation and about a label without limits", async () => {
  await gateway().deploy(options);
  expect(await gateway().connect("claude")).toMatchObject({ rotated: false, host: "farcast-gateway.me.workers.dev", warnings: [expect.stringContaining("tokens.claude")] });
  fake.tokens = [{ label: "claude", createdAt: 1, revokedAt: null }];
  fake.config = { images: {}, jobs: {}, tokens: { claude: {} } };
  expect(await gateway().connect("claude")).toMatchObject({ rotated: true, warnings: [expect.stringContaining("replaced")] });
});

test("doctor reports problems instead of failing", async () => {
  expect(await gateway().doctor("1.2.3")).toMatchObject({ ok: false, url: null });
  await gateway().deploy(options);
  fake.unconfirmed = [{ jobId: "job1", provider: "daytona", sandboxId: "box1" }];
  const { checks } = await gateway().doctor("9.9.9");
  const detail = (name: string) => checks.find((check) => check.name === name)?.detail;
  expect(detail("version")).toContain("gateway 1.2.3, CLI 9.9.9");
  expect(detail("daytona")).toBeUndefined();
  expect(detail("provider")).toContain("provider add daytona or provider add modal");
  expect(detail("cleanup")).toContain("Daytona sandbox box1 (job job1): delete it in the Daytona dashboard");
});

test("a deploy interrupted after its address was saved never replaces or deletes a Worker that someone else created since", async () => {
  fake.override.set("secret put ADMIN_TOKEN_HASH", bad("connection lost"));
  await failure(gateway().deploy(options));
  fake.override.clear();
  expect(stored().url).toBeDefined();
  const foreign = { config: { name: "farcast-gateway", r2_buckets: [{ bucket_name: "theirs" }] }, source: "someone else's" };
  fake.worker = foreign;
  expect((await failure(gateway().deploy(options))).message).toContain("already exists");
  const kept = { name: "farcast-gateway", deleted: false, foreign: true };
  expect(await gateway().destroy({})).toMatchObject({ dryRun: true, worker: kept });
  expect(await gateway().destroy({ yes: true })).toMatchObject({ worker: kept, bucket: { deleted: true } });
  expect(fake.worker).toBe(foreign);
  expect(stored()).toBeUndefined();
});

test("destroy previews, refuses while anything runs, and restores the token limits", async () => {
  const { bucket } = await gateway().deploy(options);
  const config = { images: {}, jobs: {}, tokens: { claude: { jobs: ["x"] } } };
  fake.config = config;
  expect(await gateway().destroy({})).toMatchObject({ dryRun: true, worker: { deleted: false }, bucket: { name: bucket, deleted: false } });
  expect(fake.worker).not.toBeNull();

  fake.active = 1;
  expect((await failure(gateway().destroy({ yes: true }))).message).toContain("active");
  fake.active = 0;
  fake.unconfirmed = [{ jobId: "job1", provider: "daytona", sandboxId: "box1" }];
  expect((await failure(gateway().destroy({ yes: true }))).message).toContain("box1 (job job1)");
  fake.unconfirmed = [{ jobId: "job1", provider: "modal", sandboxId: "sb-1" }];
  expect((await failure(gateway().destroy({ yes: true }))).message).toContain("Modal sandbox sb-1 (job job1): delete it in the Modal dashboard");
  fake.unconfirmed = [];
  fake.jobs = [{ id: "job2", state: "passed", cleanup: "pending", finishedAt: 5 }];
  expect((await failure(gateway().destroy({ yes: true }))).message).toContain("job2");
  fake.jobs = [];

  // A job that starts after the first check must still block the deletion.
  const inner = fake.fetch;
  fake.fetch = async (input, init) => {
    if (init?.method === "PUT") fake.active = 1;
    return inner(input, init);
  };
  expect((await failure(gateway().destroy({ yes: true }))).message).toContain("active");
  expect(fake.requests.filter((r) => r.method === "PUT").map((r) => (r.body as any).tokens)).toEqual([{}, config.tokens]);
  expect(fake.config).toEqual(config);
  expect(fake.worker).not.toBeNull();
  expect(fake.buckets.size).toBe(1);
  expect(await secrets.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN)).toBeTruthy();
});

test("destroy refuses when it cannot ask the gateway", async () => {
  await gateway().deploy(options);
  await secrets.delete(SECRET_KEYS.GATEWAY_ADMIN_TOKEN);
  expect((await failure(gateway().destroy({ yes: true }))).code).toBe("AUTH_ERROR");
  expect(fake.worker).not.toBeNull();
});

test("destroy leaves a bucket with snapshots for a second run", async () => {
  const { bucket, name } = await gateway().deploy(options);
  fs.writeFileSync(getConfigFilePath(home), JSON.stringify({ gcMaxAgeDays: 3, gateway: stored() }));
  fake.buckets.get(bucket)!.objects = 2;
  expect(await gateway().destroy({ yes: true })).toMatchObject({
    worker: { deleted: true }, bucket: { deleted: false }, remaining: expect.stringContaining("again in two days"),
  });
  expect(fake.worker).toBeNull();
  expect((await failure(gateway().deploy(options))).message).toContain("partly deleted");
  fake.buckets.get(bucket)!.objects = 0;
  expect(await gateway().destroy({ yes: true })).toMatchObject({ bucket: { deleted: true }, remaining: null });
  expect(fake.calls.filter((call) => call.args[0] === "delete").map((call) => call.args)).toEqual([["delete", name, "--force"]]);
  expect(JSON.parse(fs.readFileSync(getConfigFilePath(home), "utf8"))).toEqual({ gcMaxAgeDays: 3 });
  expect(await secrets.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN)).toBeNull();
  expect((await failure(gateway().destroy({ yes: true }))).code).toBe("NOT_FOUND");
});

const MODAL_KEY = `ak-${"Id0".repeat(8)}:as-${"Se1".repeat(8)}`;
const jobOn = (provider: string) => ({
  provider, image: "node22", cpu: 1, memoryGiB: 1, timeoutMinutes: 5, network: [], commands: ["x"],
});
const mixed = { images: { node22: "node:22" }, jobs: { a: jobOn("daytona"), b: jobOn("modal") }, tokens: {} };
const checksOf = async () => Object.fromEntries((await gateway().doctor("1.2.3")).checks.map((check) => [check.name, check]));

test("the Modal token goes to its own secret on stdin, and no half of it is shown", async () => {
  await gateway().deploy(options);
  const parts = [MODAL_KEY, ...MODAL_KEY.split(":")];
  expect(await gateway().addProvider("modal", MODAL_KEY)).toEqual({ provider: "modal" });
  expect(fake.secrets.MODAL_TOKEN).toBe(MODAL_KEY);
  expect(fake.secrets.DAYTONA_API_KEY).toBeUndefined();
  for (const call of fake.calls) for (const part of parts) expect(call.args.join(" ") + JSON.stringify(call.env)).not.toContain(part);

  // Halves this short match no general pattern, so only the exact value can mask them.
  const short = "ak-short1:as-short2";
  fake.override.set("secret put MODAL_TOKEN", bad(`failed for ${short} / ak-short1 / as-short2`));
  const wrangler = (await failure(gateway().addProvider("modal", short))).message;
  fake.override.clear();
  fake.keyWorks = false;
  const refused = (await failure(gateway().addProvider("modal", short))).message;
  expect(refused).toContain("does not work");
  for (const part of ["ak-short1", "as-short2"]) expect(wrangler + refused).not.toContain(part);
});

test("a malformed Modal token is explained without repeating it or calling wrangler", async () => {
  await gateway().deploy(options);
  const [id, secret] = MODAL_KEY.split(":") as [string, string];
  const calls = fake.calls.length;
  for (const value of [id, secret, `${secret}:${id}`, `${id} ${secret}`, `${MODAL_KEY}:x`, "plain-provider-key-000111222"]) {
    const error = await failure(gateway().addProvider("modal", value));
    expect(error.code).toBe("USAGE_ERROR");
    expect(error.message).toContain("ak-...:as-...");
    for (const part of [value, id, secret]) expect(error.message).not.toContain(part);
  }
  expect(fake.calls).toHaveLength(calls);
});

test("a new key waits only for jobs of its own provider", async () => {
  await gateway().deploy(options);
  fake.active = 1;
  await gateway().addProvider("modal", MODAL_KEY);
  fake.active = 0;
  fake.activeModal = 1;
  await gateway().addProvider("daytona", "k".repeat(32));
  const keyId = (key: string) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  expect(fake.paused).toEqual([{ provider: "modal", keyId: keyId(MODAL_KEY) }, { provider: "daytona", keyId: keyId("k".repeat(32)) }]);
  expect((await failure(gateway().addProvider("modal", MODAL_KEY))).message).toContain("Modal dashboard");
});

test("doctor asks for a key and an image only where a job needs them", async () => {
  await gateway().deploy(options);
  await gateway().addProvider("daytona", "k".repeat(32));
  await gateway().pushConfig({ ...mixed, jobs: { a: jobOn("daytona") } });
  fake.images = { daytona: { node22: "img" }, modal: {} };
  let checks = await checksOf();
  expect(checks).toMatchObject({ daytona: { ok: true }, images: { ok: true } });
  expect(checks).not.toHaveProperty("modal");

  await gateway().pushConfig(mixed);
  checks = await checksOf();
  expect(checks).toMatchObject({ daytona: { ok: true }, modal: { ok: false }, images: { ok: false } });
  expect(checks.modal!.detail).toContain("provider add modal");
  expect(checks.images!.detail).toContain("not ready: node22 on Modal.");

  delete fake.secrets.DAYTONA_API_KEY;
  await gateway().addProvider("modal", MODAL_KEY);
  await gateway().pushConfig({ ...mixed, jobs: { b: jobOn("modal") } });
  fake.images = { daytona: {}, modal: { node22: "im-1" } };
  checks = await checksOf();
  expect(checks).toMatchObject({ modal: { ok: true }, images: { ok: true } });
  expect(checks).not.toHaveProperty("daytona");
});

test("image preparation waits for every provider and reports each result", async () => {
  await gateway().deploy(options);
  const inner = fake.fetch;
  const failed = { id: null, status: "failed", message: "no such tag" };
  let calls = 0;
  fake.fetch = async (input, init) => {
    if (!String(input).endsWith("/prepare")) return inner(input, init);
    const modal = calls++ ? { id: "im-1", status: "ready" } : { id: null, status: "pending" };
    return Response.json({ providers: { daytona: { node22: failed }, modal: { node22: modal } } });
  };
  const lines: string[] = [];
  expect(await gateway().prepareImages((line) => lines.push(line))).toEqual({
    ready: false, providers: { daytona: { node22: failed as any }, modal: { node22: { id: "im-1", status: "ready" } } },
  });
  expect(lines).toEqual(["Still preparing: node22 on Modal"]);
});

const SAIL_KEY = "sk_" + "Ab3x".repeat(5);
const sailJob = { ...jobOn("sail"), memoryGiB: 2 };
const three = { images: { node22: "node:22", other: "node:24" }, jobs: { ...mixed.jobs, c: sailJob, d: { ...jobOn("daytona"), image: "other" } }, tokens: {} };

/** Answers preparation requests as a gateway that accepts every hand-over, and returns what it was sent. */
function acceptImages(ready = false): { body?: any }[] {
  const inner = fake.fetch;
  const sent: { body?: any }[] = [];
  fake.fetch = async (input, init) => {
    if (!String(input).endsWith("/prepare")) return inner(input, init);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ body });
    const id = body?.built.sail?.node22?.id ?? (ready ? "earlier" : null);
    const sail = { node22: id ? { id, status: "ready" } : { id, status: "failed", message: "not built" } };
    return Response.json({ providers: { daytona: { node22: { id: "img", status: "ready" } }, sail } });
  };
  return sent;
}

test("a Sail key goes to its own secret on stdin, and a malformed one is explained", async () => {
  fake.sail = true;
  await gateway().deploy(options);
  await gateway().addProvider("sail", SAIL_KEY);
  expect(fake.secrets).toMatchObject({ SAIL_API_KEY: SAIL_KEY });
  expect(JSON.stringify(fake.calls.map(({ args, env }) => [args, env]))).not.toContain(SAIL_KEY);
  const calls = fake.calls.length;
  for (const value of ["Ab3x".repeat(6), `${SAIL_KEY} x`, MODAL_KEY]) {
    const error = await failure(gateway().addProvider("sail", value));
    expect([error.code, error.message.includes("sk_..."), error.message.includes(value)]).toEqual(["USAGE_ERROR", true, false]);
  }
  expect(fake.calls).toHaveLength(calls);
});

test("Sail images are built here, once per reference, only where a Sail job uses them, and handed over", async () => {
  fake.sail = true;
  await gateway().deploy(options);
  await gateway().pushConfig({ ...three, images: { ...three.images, twin: "node:22" }, jobs: { ...three.jobs, e: { ...sailJob, image: "twin" } } });
  const sent = acceptImages();
  const built: string[] = [];
  const result = await gateway(async (reference) => { built.push(reference); return `org_1:${reference}`; }).prepareImages();
  expect(built).toEqual(["node:22"]);
  const image = { reference: "node:22", id: "org_1:node:22" };
  expect(sent).toEqual([{ body: { built: { sail: { node22: image, twin: image } } } }]);
  expect(result).toMatchObject({ ready: true, providers: { sail: { node22: { status: "ready" } } } });
});

test("a gateway without Sail jobs never calls the builder and sends no body", async () => {
  await gateway().deploy(options);
  await gateway().pushConfig(mixed);
  const sent = acceptImages(true);
  await gateway(async () => { throw new Error("called"); }).prepareImages();
  expect(sent).toEqual([{ body: undefined }]);
});

test("a build that fails here is reported for Sail alone, unless the gateway still has the image", async () => {
  fake.sail = true;
  await gateway().deploy(options);
  await gateway().pushConfig(three);
  acceptImages();
  const failing: GatewayImageBuilder = async () => { throw new FarcastError("AUTH_ERROR", `Sail is not signed in ${SAIL_KEY}`); };
  const lines: string[] = [];
  const result = await gateway(failing).prepareImages((line) => lines.push(line));
  expect(result).toMatchObject({ ready: false, providers: {
    daytona: { node22: { status: "ready" } }, sail: { node22: { id: null, status: "failed", message: expect.stringContaining("not signed in") } },
  } });
  expect(JSON.stringify([result, lines])).not.toContain(SAIL_KEY);
  // A service without a builder, such as the MCP server's.
  expect((await gateway().prepareImages()).providers.sail?.node22?.message).toContain("cannot prepare images for Sail");

  acceptImages(true);
  expect(await gateway(failing).prepareImages((line) => lines.push(line))).toMatchObject({ ready: true, providers: { sail: { node22: { id: "earlier" } } } });
  expect(lines.at(-1)).toContain("Could not build node22 for Sail");
});

test("a gateway that does not know a provider asks for an update and gets no key or job for it", async () => {
  await gateway().deploy(options);
  for (const attempt of [gateway().addProvider("sail", SAIL_KEY), gateway().pushConfig(three)])
    expect(await failure(attempt)).toMatchObject({ code: "UNAVAILABLE", message: expect.stringContaining("Run farcast gateway deploy to update it") });
  expect(fake.secrets.SAIL_API_KEY).toBeUndefined();
  expect(fake.config).toBeNull();
});
