import type { GatewayConfig, GatewayJob, GatewayLogsResponse } from "../../core/src/gateway-protocol.ts";
import type { Env } from "../src/bindings.ts";
import worker, { Gateway } from "../src/index.ts";
import type { JobRow } from "../src/store.ts";
import { FakeBucket, FakeDisk } from "./fake-cloudflare.ts";
import { FakeProvider } from "./fake-provider.ts";

export const PROVIDER_KEY = "provider-key-0123456789";
// Built at run time so that secret scanners do not flag this file.
export const MODAL_HALVES = ["ak-" + "Id0".repeat(8), "as-" + "Se1".repeat(8)] as const;
export const MODAL_KEY = MODAL_HALVES.join(":");
export const SAIL_KEY = "sk_" + "Sa1l".repeat(5);
export const ADMIN_TOKEN = "admin-token-for-tests";
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export const sha256 = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

export function testConfig(): GatewayConfig {
  const base = { provider: "daytona" as const, image: "node22", cpu: 2, memoryGiB: 4, network: ["registry.npmjs.org"] };
  return {
    images: { node22: "node:22-bookworm", extra: "node:20-bookworm" },
    jobs: {
      test: { ...base, timeoutMinutes: 20, env: { NODE_ENV: "test" }, commands: ["install", "build", "check"] },
      adhoc: { ...base, timeoutMinutes: 10, commands: "any" },
      hidden: { ...base, timeoutMinutes: 10, commands: ["install"] },
    },
    tokens: {
      claude: { jobs: ["test", "adhoc"], maxConcurrent: 2, minutesPerDay: 60, uploadMBPerDay: 1 },
      codex: { jobs: ["test"], maxConcurrent: 1, minutesPerDay: 60, uploadMBPerDay: 1 },
    },
  };
}

/** `test` stays on Daytona. `modal` uses the same image alias on Modal. */
export function mixedConfig(): GatewayConfig {
  const config = testConfig();
  config.jobs.modal = { ...config.jobs.adhoc!, provider: "modal" };
  config.tokens.claude!.jobs.push("modal");
  return config;
}

export class Harness {
  clock = Date.UTC(2026, 0, 10, 10);
  readonly disk = new FakeDisk();
  readonly bucket = new FakeBucket();
  readonly provider = new FakeProvider(() => this.clock);
  readonly modal = new FakeProvider(() => this.clock);
  readonly sail = new FakeProvider(() => this.clock);
  readonly tokens: Record<string, string> = {};
  hasProvider = true;
  callTimeoutMs = 1000;
  crashes = 0;
  private gateway!: Gateway;
  private cut: () => void = () => {};

  readonly env: Env = {
    GATEWAY: { idFromName: (name) => name, get: () => ({ fetch: (request) => this.gateway.fetch(request) }) },
    SNAPSHOTS: this.bucket,
    ADMIN_TOKEN_HASH: sha256(ADMIN_TOKEN),
    DAYTONA_API_KEY: PROVIDER_KEY,
    GATEWAY_VERSION: "test",
  };

  constructor() {
    this.restart();
  }

  restart(): void {
    this.cut();
    const { state, cut } = this.disk.connect();
    this.cut = cut;
    this.gateway = new Gateway(state, this.env, {
      providers: {
        ...(this.hasProvider ? { daytona: this.provider } : {}),
        ...(this.env.MODAL_TOKEN ? { modal: this.modal } : {}),
        ...(this.env.SAIL_API_KEY ? { sail: this.sail } : {}),
      },
      now: () => this.clock,
      callTimeoutMs: this.callTimeoutMs,
    });
  }

  /** Kills the instance in the middle of a call. */
  crash = (): never => {
    this.crashes++;
    this.restart();
    throw new Error("crash");
  };

  static async ready(): Promise<Harness> {
    const harness = new Harness();
    await harness.admin("PUT", "/admin/config", testConfig());
    await harness.admin("POST", "/admin/images/prepare");
    for (const label of ["claude", "codex"]) harness.tokens[label] = await harness.issue(label);
    return harness;
  }

  /** A gateway with both keys, and an image that each provider prepared under its own ID. */
  static async mixed(): Promise<Harness> {
    const harness = await Harness.ready();
    harness.env.MODAL_TOKEN = MODAL_KEY;
    harness.modal.images.node22 = { status: "ready", id: "im-modal" };
    harness.restart();
    await harness.admin("PUT", "/admin/config", mixedConfig());
    await harness.admin("POST", "/admin/images/prepare");
    return harness;
  }

  async issue(label: string, expiresAt?: number): Promise<string> {
    const response = await this.admin("POST", "/admin/tokens", { label, expiresAt });
    return ((await response.json()) as { token: string }).token;
  }

  request(method: string, path: string, options: { token?: string; body?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
    const headers = { ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}), ...options.headers };
    return worker.fetch(new Request(`https://gateway.test${path}`, { method, headers, body: options.body }), this.env);
  }

  admin(method: string, path: string, body?: unknown): Promise<Response> {
    return this.request(method, path, { token: ADMIN_TOKEN, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  agent(method: string, path: string, options: { label?: string; body?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
    return this.request(method, path, { ...options, token: this.tokens[options.label ?? "claude"] });
  }

  upload(content = "source", { label = "claude", sha = sha256(content), length = String(Buffer.byteLength(content)) } = {}): Promise<Response> {
    return this.agent("PUT", `/v1/uploads/${sha}`, { label, body: content, headers: { "Content-Length": length } });
  }

  post(body: unknown, { key = crypto.randomUUID() as string, label = "claude", accept = "application/json" } = {}): Promise<Response> {
    return this.agent("POST", "/v1/jobs", {
      label,
      body: JSON.stringify(body),
      headers: { "Idempotency-Key": key, Accept: accept },
    });
  }

  /** Uploads and starts a job, and expects both to work. */
  async submit(job = "test", { label = "claude", commands = undefined as string[] | undefined } = {}): Promise<string> {
    const uploaded = await this.upload("source", { label });
    if (!uploaded.ok) throw new Error(await uploaded.text());
    const response = await this.post({ job, source: sha256("source"), commands }, { label });
    if (response.status !== 202) throw new Error(await response.text());
    return ((await response.json()) as GatewayJob).id;
  }

  async job(id: string, label = "claude"): Promise<GatewayJob> {
    return (await (await this.agent("GET", `/v1/jobs/${id}`, { label })).json()) as GatewayJob;
  }

  async logText(id: string): Promise<string> {
    const body = (await (await this.agent("GET", `/v1/jobs/${id}/logs`)).json()) as GatewayLogsResponse;
    return body.chunks.map((chunk) => chunk.text).join("");
  }

  cancel(id: string): Promise<Response> {
    return this.agent("POST", `/v1/jobs/${id}/cancel`);
  }

  row(id: string): JobRow {
    const row = this.disk.db.query<JobRow, [string]>("SELECT * FROM jobs WHERE id = ?").get(id);
    if (!row) throw new Error("No such job.");
    return row;
  }

  /** Fires the next alarm, moving the clock to it. */
  async alarm(): Promise<void> {
    if (this.disk.alarmAt === null) throw new Error("No alarm is set.");
    this.clock = Math.max(this.clock, this.disk.alarmAt);
    this.disk.alarmAt = null;
    const before = this.crashes;
    try {
      await this.gateway.alarm();
      await this.disk.settle();
    } catch (error) {
      if (this.crashes === before) throw error;
    }
  }

  /** Fires the alarm and leaves its work running. */
  async alarmOnly(): Promise<void> {
    if (this.disk.alarmAt === null) throw new Error("No alarm is set.");
    this.clock = Math.max(this.clock, this.disk.alarmAt);
    this.disk.alarmAt = null;
    await this.gateway.alarm();
  }

  async until(id: string, condition: (row: JobRow) => boolean): Promise<JobRow> {
    for (let turn = 0; turn < 3000; turn++) {
      const row = this.row(id);
      if (condition(row)) return row;
      await this.alarm();
    }
    throw new Error(`The job never got there: ${JSON.stringify(this.row(id))}`);
  }

  done(id: string): Promise<JobRow> {
    return this.until(id, (row) => row.phase === "done");
  }

  uploadedBytes(label = "claude"): number {
    return this.disk.db
      .query<{ total: number | null }, [string]>("SELECT SUM(size) AS total FROM uploads WHERE label = ? AND state != 'deleting'")
      .get(label)?.total ?? 0;
  }

  async scheduled(): Promise<void> {
    await worker.scheduled(null, this.env);
  }
}
