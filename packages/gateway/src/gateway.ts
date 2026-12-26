import { gatewayImageUses, validateGatewayCommands, validateGatewayConfig } from "../../core/src/gateway-config.ts";
import {
  GATEWAY_MAX_UPLOAD_BYTES,
  GATEWAY_PROVIDERS,
  GATEWAY_PROVIDER_NAMES,
  GATEWAY_SETUP_MINUTES,
  gatewayKeySecrets,
  gatewayProvider,
  isGatewayProvider,
  type GatewayBuiltImage,
  type GatewayConfig,
  type GatewayImageState,
  type GatewayImageStates,
  type GatewayPrepareRequest,
  type GatewayPrepareResponse,
  type GatewayProviderCheck,
  type GatewayProviderName,
  type GatewayLogChunk,
  type GatewayLogsResponse,
  type GatewayStatus,
  type GatewayTokenInfo,
  type GatewayTokenPolicy,
} from "../../core/src/gateway-protocol.ts";
import type { DurableState, Env } from "./bindings.ts";
import { createDaytonaProvider } from "./daytona.ts";
import {
  GatewayError,
  bearerToken,
  empty,
  errorResponse,
  jobResponse,
  json,
  notFound,
  readJson,
  record,
  sameHash,
  sha256Hex,
  text,
  unauthorized,
  wantsText,
} from "./http.ts";
import { lastLines } from "./logs.ts";
import { createModalProvider } from "./modal.ts";
import { ProviderError, type SandboxProvider } from "./provider.ts";
import { LEASE_MS, type Providers, Runner, SOURCE_MARGIN } from "./runner.ts";
import { createSailProvider } from "./sail.ts";
import { type JobRow, RESULT_TTL_MS, SNAPSHOT_TTL_MS, Store, type TokenRow, type UploadRow, publicJob } from "./store.ts";

const CREATE_PROVIDER: Record<GatewayProviderName, (options: { apiKey: string }) => SandboxProvider> = {
  daytona: createDaytonaProvider,
  modal: createModalProvider,
  sail: createSailProvider,
};
const CALL_TIMEOUT_MS = 60_000;
const UPLOAD_TTL_MS = 60 * 60_000;
/** Longer than wrangler may take to store a key. */
const KEY_CHANGE_MS = 6 * 60_000;
const MEGABYTE = 1024 * 1024;
const MAX_JOB_BODY = 512 * 1024;
const MAX_CONFIG_BODY = 1024 * 1024;
const MAX_IMAGE_ID = 1024;
const MAX_TOKEN_BODY = 4 * 1024;
const MAX_TAIL = 10_000;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** Answer of `/internal/uploads/reserve`. Without a reservation the snapshot is already stored. */
export interface UploadReservation {
  id: string;
  key: string;
}

/** While `keyId` is still the key in use, no job of its provider starts before `until`. */
interface KeyChange {
  keyId: string;
  nextKeyId: string;
  until: number;
}

export interface GatewayDependencies {
  providers?: Providers;
  now?: () => number;
  callTimeoutMs?: number;
  leaseMs?: number;
}

export class Gateway {
  private readonly store: Store;
  private readonly runner: Runner;
  private readonly providers: Providers;
  private readonly savedKeyIds = new Map<GatewayProviderName, Promise<string>>();

  constructor(
    state: DurableState,
    private readonly env: Env,
    dependencies: GatewayDependencies = {},
  ) {
    this.providers = dependencies.providers ?? configuredProviders(env);
    this.store = new Store(state.storage, dependencies.now ?? Date.now,
      GATEWAY_PROVIDER_NAMES.flatMap((name) => gatewayKeySecrets(providerKey(env, name))));
    this.runner = new Runner(this.store, this.providers, env.SNAPSHOTS, dependencies.callTimeoutMs ?? CALL_TIMEOUT_MS, {
      keyId: (provider) => this.keyId(provider),
      waitUntil: (work) => state.waitUntil(work),
      leaseMs: dependencies.leaseMs ?? LEASE_MS,
    });
  }

  /** Stored with each job, so the way it is derived must not change. */
  private keyId(provider: GatewayProviderName): Promise<string> {
    let id = this.savedKeyIds.get(provider);
    if (!id) this.savedKeyIds.set(provider, id = sha256Hex(providerKey(this.env, provider)).then((hash) => hash.slice(0, 16)));
    return id;
  }

  async alarm(): Promise<void> {
    await this.runner.runDue();
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const [area, ...path] = url.pathname.slice(1).split("/");
      if (area === "v1") return await this.agent(request, url, path);
      if (area === "admin") return await this.admin(request, path);
      if (area === "internal") return await this.internal(request, path);
      throw notFound();
    } catch (error) {
      if (!(error instanceof GatewayError)) console.error(this.store.redact(error instanceof Error ? error.message : "Unexpected error."));
      return errorResponse(error, request);
    }
  }

  /** Reached only through the Worker's own calls, because the Worker forwards no public `/internal` path. */
  private async internal(request: Request, [area, action, id]: string[]): Promise<Response> {
    if (area === "tick") {
      this.store.pruneResults();
      await this.store.arm();
      return empty();
    }
    if (area !== "uploads" || !id) throw notFound();
    if (action === "reserve") return this.reserveUpload(request, id);
    if (action === "commit") return this.commitUpload(id);
    if (action === "release") return this.releaseUpload(id);
    throw notFound();
  }

  private async agent(request: Request, url: URL, [area, id, action, ...rest]: string[]): Promise<Response> {
    const hash = await sha256Hex(bearerToken(request));
    const { label } = this.authenticate(hash);
    const route = `${request.method} ${area ?? ""}`;
    if (rest.length) throw notFound();
    if (route === "PUT uploads" && id && !action) throw new GatewayError("invalid", "The path needs a lowercase hex SHA-256.");
    if (route === "POST jobs" && !id) return this.createJob(request, hash);
    if (!id || area !== "jobs") throw notFound();

    const job = this.findJob(id);
    if (job.label !== label) throw notFound();
    if (request.method === "GET" && !action) return jobResponse(publicJob(job), request);
    if (request.method === "GET" && action === "logs") return this.logs(request, url, job);
    if (request.method === "POST" && action === "cancel") {
      return jobResponse(publicJob(await this.cancel(job, "The agent cancelled the job.")), request);
    }
    throw notFound();
  }

  private async admin(request: Request, [area, id, action, ...rest]: string[]): Promise<Response> {
    if (!sameHash(await sha256Hex(bearerToken(request)), (this.env.ADMIN_TOKEN_HASH ?? "").trim().toLowerCase())) throw unauthorized();
    if (rest.length) throw notFound();
    switch ([request.method, area, id === undefined ? "" : area === "images" || area === "providers" ? id : ":id", action].filter(Boolean).join(" ")) {
      case "GET status":
        return json(await this.status());
      case "POST providers check":
        return json({ providers: await this.checkProviders() });
      case "POST providers pause":
        return this.pauseProvider(request);
      case "GET config": {
        const config = this.config();
        if (!config) throw new GatewayError("not_found", "No config has been pushed yet.");
        return json(config);
      }
      case "PUT config":
        return this.putConfig(request);
      case "POST images prepare":
        return this.prepareImages(builtImages(await readJson(request, MAX_CONFIG_BODY, {})));
      case "GET tokens":
        return json({ tokens: this.store.rows<TokenRow>("SELECT * FROM tokens ORDER BY label").map(tokenInfo) });
      case "POST tokens":
        return this.createToken(request);
      case "DELETE tokens :id":
        return this.revokeToken(id ?? "");
      case "GET jobs":
        return json({
          jobs: this.store
            .rows<JobRow>("SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT 100")
            .map((job) => publicJob(job, true)),
        });
      case "POST jobs :id cancel":
        return json(publicJob(await this.cancel(this.findJob(id ?? ""), "The operator cancelled the job."), true));
      case "POST jobs :id resolve":
        return json(publicJob(await this.resolve(this.findJob(id ?? "")), true));
      default:
        throw notFound();
    }
  }

  private authenticate(hash: string): { label: string; policy: GatewayTokenPolicy } {
    let match: TokenRow | undefined;
    for (const token of this.store.rows<TokenRow>("SELECT * FROM tokens")) if (sameHash(hash, token.hash)) match = token;
    const live = match && match.revoked_at === null;
    const policies = this.config()?.tokens ?? {};
    const policy = match && Object.hasOwn(policies, match.label) ? policies[match.label] : undefined;
    if (!match || !live || !policy) throw unauthorized();
    return { label: match.label, policy };
  }

  private config(): GatewayConfig | null {
    const saved = this.store.meta("config");
    return saved ? (JSON.parse(saved) as GatewayConfig) : null;
  }

  private findJob(id: string): JobRow {
    const job = this.store.job(id);
    if (!job || (job.phase === "done" && job.finished_at !== null && job.finished_at + RESULT_TTL_MS <= this.store.now())) throw notFound();
    return job;
  }

  private today(): string {
    return new Date(this.store.now()).toISOString().slice(0, 10);
  }

  private async createJob(request: Request, tokenHash: string): Promise<Response> {
    const key = request.headers.get("idempotency-key") ?? "";
    if (!/^[\x21-\x7e]{1,200}$/.test(key)) throw new GatewayError("invalid", "Send an Idempotency-Key of 1 to 200 visible characters.");
    const body = record(await readJson(request, MAX_JOB_BODY));
    const { job: name, source } = body;
    if (typeof name !== "string" || !name) throw new GatewayError("invalid", '"job" must be a job name.');
    if (typeof source !== "string" || !SHA256.test(source)) throw new GatewayError("invalid", '"source" must be a lowercase hex SHA-256.');
    const commands = body.commands === undefined ? null : checked(() => validateGatewayCommands(body.commands));
    const requestHash = await sha256Hex(JSON.stringify([name, source, commands]));

    const keyIds = Object.fromEntries(await Promise.all(
      GATEWAY_PROVIDER_NAMES.map(async (provider) => [provider, await this.keyId(provider)] as const),
    )) as Record<GatewayProviderName, string>;
    const job = this.store.transaction(() => this.admit({ tokenHash, key, requestHash, name, source, commands, keyIds }));
    await this.store.arm();
    return jobResponse(publicJob(job), request, 202);
  }

  /** Runs in one transaction without awaits, so no limit can be passed twice. */
  private admit(input: {
    tokenHash: string;
    key: string;
    requestHash: string;
    name: string;
    source: string;
    commands: string[] | null;
    keyIds: Record<GatewayProviderName, string>;
  }): JobRow {
    const { label, policy } = this.authenticate(input.tokenHash);
    const [existing] = this.store.rows<JobRow>("SELECT * FROM jobs WHERE label = ? AND idem_key = ?", label, input.key);
    if (existing) {
      if (existing.request_hash === input.requestHash) return existing;
      throw new GatewayError("conflict", "This Idempotency-Key was already used for a different request.");
    }

    const config = this.config();
    const definition = config && Object.hasOwn(config.jobs, input.name) ? config.jobs[input.name] : undefined;
    if (!config || !definition || !policy.jobs.includes(input.name)) throw new GatewayError("not_found", "This token has no job with that name.");
    if (definition.commands === "any" && !input.commands) throw new GatewayError("invalid", 'This job needs "commands".');
    if (definition.commands !== "any" && input.commands) throw new GatewayError("invalid", "This job has fixed commands.");
    const commands = definition.commands === "any" ? (input.commands ?? []) : definition.commands;

    if (!this.providers[definition.provider]) throw new GatewayError("unavailable", noKey(definition.provider));
    const providerKeyId = input.keyIds[definition.provider];
    const paused = this.keyChange(definition.provider);
    if (paused?.keyId === providerKeyId && this.store.now() < paused.until)
      throw new GatewayError("unavailable", `The operator is replacing the ${GATEWAY_PROVIDERS[definition.provider].title} key. Try again in a few minutes.`);
    const image = this.readyImage(definition.provider, providerKeyId, definition.image, config.images[definition.image] ?? "");
    if (!image) throw new GatewayError("unavailable", `Image "${definition.image}" is not prepared on ${GATEWAY_PROVIDERS[definition.provider].title} yet.`);

    const now = this.store.now();
    const day = this.today();
    const [source] = this.store.rows<UploadRow>(
      "SELECT * FROM uploads WHERE label = ? AND sha = ? AND state = 'stored' AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
      label,
      input.source,
      now + SOURCE_MARGIN,
    );
    if (!source) throw new GatewayError("not_found", "The snapshot is missing or expired. Upload it again.");

    const active = this.count("SELECT COUNT(*) AS total FROM jobs WHERE label = ? AND phase != 'done'", label);
    if (active >= policy.maxConcurrent)
      throw new GatewayError("limit", `${active} of ${policy.maxConcurrent} concurrent jobs are active or waiting for cleanup.`);
    const used = this.count("SELECT SUM(minutes) AS total FROM jobs WHERE label = ? AND day = ?", label, day);
    const reserved = definition.timeoutMinutes + GATEWAY_SETUP_MINUTES;
    if (used + reserved > policy.minutesPerDay) {
      throw new GatewayError(
        "limit",
        `This job reserves ${reserved} minutes, ${GATEWAY_SETUP_MINUTES} of them for setup, and ${Math.max(0, policy.minutesPerDay - used)} of ${policy.minutesPerDay} are left today. The limit resets at 00:00 UTC.`,
      );
    }

    const steps = commands.map((command) => ({
      command: this.store.redact(command),
      exitCode: null,
      startedAt: null,
      finishedAt: null,
    }));
    const [job] = this.store.rows<JobRow>(
      `INSERT INTO jobs (id, label, idem_key, request_hash, name, provider, provider_key, definition, image_id, commands, source_sha,
         source_key, source_size, day, minutes, state, cleanup, steps, phase, phase_at, due_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'none', ?, 'queued', ?, ?, ?) RETURNING *`,
      `job-${crypto.randomUUID()}`,
      label,
      input.key,
      input.requestHash,
      input.name,
      definition.provider,
      providerKeyId,
      JSON.stringify(definition),
      image,
      JSON.stringify(commands),
      source.sha,
      source.object_key,
      source.size,
      day,
      reserved,
      JSON.stringify(steps),
      now,
      now,
      now,
    );
    if (!job) throw new Error("The job was not saved.");
    return job;
  }

  private count(query: string, ...bindings: (string | number)[]): number {
    return this.store.rows<{ total: number | null }>(query, ...bindings)[0]?.total ?? 0;
  }

  private async cancel(job: JobRow, reason: string): Promise<JobRow> {
    const cancelled = job.finished_at === null ? this.store.finish(job, "cancelled", reason) : null;
    if (cancelled) await this.store.arm();
    return cancelled ?? job;
  }

  private async resolve(job: JobRow): Promise<JobRow> {
    if (job.phase === "done") return job;
    if (job.cleanup !== "unconfirmed") throw new GatewayError("conflict", "The gateway is still handling this job.");
    const resolved = this.store.release(job) ?? job;
    await this.store.arm();
    return resolved;
  }

  private logs(request: Request, url: URL, job: JobRow): Response {
    const number = (name: string, max: number): number | null => {
      const value = url.searchParams.get(name);
      if (value === null) return null;
      if (!/^\d{1,15}$/.test(value)) throw new GatewayError("invalid", `"${name}" must be a whole number.`);
      return Math.min(Number(value), max);
    };
    const tail = number("tail", MAX_TAIL);
    const after = tail === null ? (number("after", Number.MAX_SAFE_INTEGER) ?? 0) : 0;
    let chunks = this.store.rows<{ seq: number; text: string }>(
      "SELECT seq, text FROM logs WHERE job_id = ? AND seq > ? ORDER BY seq",
      job.id,
      after,
    ) satisfies GatewayLogChunk[];
    const next = chunks.at(-1)?.seq ?? (tail === null ? after : job.log_seq);
    const dropped = job.truncated === 1 && (chunks[0]?.seq ?? 0) > after + 1;
    if (tail !== null) {
      const end = tail === 0 ? "" : lastLines(chunks.map((chunk) => chunk.text).join(""), tail);
      chunks = end ? [{ seq: next, text: end }] : [];
    }
    if (!wantsText(request)) return json({ chunks, next, truncated: job.truncated === 1 } satisfies GatewayLogsResponse);
    const marker = dropped ? "[farcast: older output was dropped, logs are capped at 4 MB]\n" : "";
    return text(marker + chunks.map((chunk) => chunk.text).join(""), 200, { "X-Farcast-Next": String(next) });
  }

  private async reserveUpload(request: Request, sha: string): Promise<Response> {
    const { label, policy } = this.authenticate(await sha256Hex(bearerToken(request)));
    if (!SHA256.test(sha)) throw new GatewayError("invalid", "The path needs a lowercase hex SHA-256.");
    const length = request.headers.get("x-upload-length") ?? "";
    if (!/^[1-9]\d{0,14}$/.test(length)) throw new GatewayError("invalid", "Content-Length is required and must be above 0.");
    const size = Number(length);
    if (size > GATEWAY_MAX_UPLOAD_BYTES) throw new GatewayError("too_large", `A snapshot can be at most ${GATEWAY_MAX_UPLOAD_BYTES} bytes.`);

    const reservation = this.store.transaction((): UploadReservation | null => {
      const now = this.store.now();
      const stored = this.count(
        "SELECT COUNT(*) AS total FROM uploads WHERE label = ? AND sha = ? AND state = 'stored' AND expires_at > ?",
        label,
        sha,
        now + UPLOAD_TTL_MS,
      );
      if (stored) return null;
      const day = this.today();
      const used = this.count("SELECT SUM(size) AS total FROM uploads WHERE label = ? AND day = ? AND state != 'deleting'", label, day);
      if (used + size > policy.uploadMBPerDay * MEGABYTE)
        throw new GatewayError("limit", `This upload passes the daily limit of ${policy.uploadMBPerDay} MB. The limit resets at 00:00 UTC.`);
      const id = crypto.randomUUID();
      // One object per attempt, so deleting an abandoned attempt can never remove a good snapshot.
      const key = `uploads/${label}/${sha}/${id}`;
      this.store.rows(
        "INSERT INTO uploads (id, label, sha, object_key, size, day, state, expires_at, due_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
        id,
        label,
        sha,
        key,
        size,
        day,
        now + UPLOAD_TTL_MS,
        now + UPLOAD_TTL_MS,
      );
      return { id, key };
    });
    await this.store.arm();
    return json({ reservation });
  }

  private async commitUpload(id: string): Promise<Response> {
    const now = this.store.now();
    const expires = now + SNAPSHOT_TTL_MS;
    const stored = this.store.rows(
      "UPDATE uploads SET state = 'stored', expires_at = ?, due_at = ? WHERE id = ? AND state = 'pending' AND expires_at > ? RETURNING id",
      expires,
      expires,
      id,
      now,
    );
    if (!stored.length) throw new GatewayError("conflict", "The upload took too long. Upload it again.");
    await this.store.arm();
    return empty();
  }

  /** Refunds the quota at once. The alarm deletes whatever reached R2. */
  private async releaseUpload(id: string): Promise<Response> {
    this.store.rows("UPDATE uploads SET state = 'deleting', due_at = ? WHERE id = ? AND state = 'pending'", this.store.now(), id);
    await this.store.arm();
    return empty();
  }

  private async status(): Promise<GatewayStatus> {
    const config = this.config();
    const preparedImages: Record<string, Record<string, string>> = {};
    for (const provider of GATEWAY_PROVIDER_NAMES) {
      preparedImages[provider] = Object.fromEntries(this.store
        .rows<{ alias: string; reference: string; image_id: string }>(
          "SELECT alias, reference, image_id FROM images WHERE provider = ? AND provider_key = ? AND status = 'ready'",
          provider, await this.keyId(provider))
        .filter(({ alias, reference }) => config && Object.hasOwn(config.images, alias) && config.images[alias] === reference)
        .map(({ alias, image_id }) => [alias, image_id]));
    }
    return {
      version: this.env.GATEWAY_VERSION,
      configured: config !== null,
      providers: Object.fromEntries(GATEWAY_PROVIDER_NAMES.map((name) => [name, this.providers[name] !== undefined])),
      preparedImages,
      activeJobs: this.count("SELECT COUNT(*) AS total FROM jobs WHERE phase != 'done'"),
      unconfirmedCleanups: this.store
        .rows<Pick<JobRow, "id" | "provider" | "sandbox_id">>(
          "SELECT id, provider, sandbox_id FROM jobs WHERE cleanup = 'unconfirmed' ORDER BY created_at")
        .map(({ id, provider, sandbox_id }) => ({ jobId: id, provider, sandboxId: sandbox_id })),
    };
  }

  private async checkProviders(): Promise<Partial<Record<GatewayProviderName, GatewayProviderCheck>>> {
    const used = new Set(Object.values(this.config()?.jobs ?? {}).map((job) => job.provider));
    const names = GATEWAY_PROVIDER_NAMES.filter((name) => used.has(name) || providerKey(this.env, name));
    return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await this.checkProvider(name)] as const)));
  }

  private keyChange(provider: GatewayProviderName): KeyChange | null {
    return JSON.parse(this.store.meta(`paused:${provider}`) ?? "null") as KeyChange | null;
  }

  /** Refuses new jobs until another key arrives, so none can start between this check and the change. */
  private async pauseProvider(request: Request): Promise<Response> {
    const { provider, keyId: nextKeyId } = record(await readJson(request, MAX_TOKEN_BODY));
    if (!isGatewayProvider(provider)) throw new GatewayError("invalid", '"provider" is unknown.');
    if (typeof nextKeyId !== "string" || !/^[0-9a-f]{16}$/.test(nextKeyId)) throw new GatewayError("invalid", '"keyId" must name the new key.');
    const keyId = await this.keyId(provider);
    const now = this.store.now();
    const current = this.keyChange(provider);
    if (current?.keyId === keyId && now < current.until && current.nextKeyId !== nextKeyId)
      throw new GatewayError("conflict", `Another ${GATEWAY_PROVIDERS[provider].title} key is being stored. Try again in a few minutes.`);
    // The same key again changes nothing for running or new jobs.
    if (keyId === nextKeyId) return json({ activeJobs: 0 });
    const change: KeyChange = { keyId, nextKeyId, until: now + KEY_CHANGE_MS };
    const activeJobs = this.count("SELECT COUNT(*) AS total FROM jobs WHERE phase != 'done' AND provider = ?", provider);
    if (!activeJobs) this.store.setMeta(`paused:${provider}`, JSON.stringify(change));
    return json({ activeJobs });
  }

  private async checkProvider(name: GatewayProviderName): Promise<GatewayProviderCheck> {
    if (!providerKey(this.env, name)) return { keyId: null, ok: false, message: "No key is stored." };
    const provider = this.providers[name];
    const keyId = await this.keyId(name);
    if (!provider) return { keyId, ok: false, message: `The stored key is malformed. Expected ${GATEWAY_PROVIDERS[name].keyFormat}.` };
    try {
      await this.runner.call((signal) => provider.verify(signal));
      return { keyId, ok: true, message: null };
    } catch (error) {
      return { keyId, ok: false, message: this.store.redact(error instanceof Error ? error.message : "Unexpected error.") };
    }
  }

  private async putConfig(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_CONFIG_BODY);
    this.store.setMeta("config", JSON.stringify(checked(() => validateGatewayConfig(body))));
    return empty();
  }

  private async prepareImages(built: GatewayPrepareRequest["built"]): Promise<Response> {
    const config = this.config();
    const states = await Promise.all((config ? gatewayImageUses(config) : []).map(async ({ provider, alias }) =>
      ({ provider, alias, state: await this.prepareImage(provider, alias, config?.images[alias] ?? "", built[provider]?.[alias]) })));
    const providers: GatewayImageStates = {};
    for (const { provider, alias, state } of states) (providers[provider] ??= {})[alias] = state;
    return json({ providers } satisfies GatewayPrepareResponse);
  }

  private async prepareImage(name: GatewayProviderName, alias: string, reference: string, given?: GatewayBuiltImage): Promise<GatewayImageState> {
    const provider = this.providers[name];
    if (!provider) return { id: null, status: "failed", message: noKey(name) };
    if (given && given.reference !== reference)
      return { id: null, status: "failed", message: `The job file now has another reference for "${alias}". Run farcast gateway image prepare again.` };
    const keyId = await this.keyId(name);
    try {
      const built = gatewayProvider(name).localImages ? given?.id ?? this.readyImage(name, keyId, alias, reference) : undefined;
      const image = await this.runner.call((signal) => provider.prepareImage(alias, reference, signal, built));
      // A refused hand-over says nothing about the image that is already stored.
      if (given && image.status === "failed") return { ...image, message: this.store.redact(image.message) };
      this.store.rows(
        `INSERT INTO images (provider, provider_key, alias, reference, image_id, status) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (provider, provider_key, alias, reference) DO UPDATE SET image_id = excluded.image_id, status = excluded.status`,
        name,
        keyId,
        alias,
        reference,
        image.id,
        image.status,
      );
      return image.status === "failed" ? { ...image, message: this.store.redact(image.message) } : image;
    } catch (error) {
      // The saved status stays, because this says nothing about the image itself.
      const refused = error instanceof ProviderError && error.kind !== "retryable";
      const message = this.store.redact(error instanceof Error ? error.message : "Unexpected error.");
      return { id: null, status: refused ? "failed" : "pending", message };
    }
  }

  /** An image belongs to the account of the key that prepared it. */
  private readyImage(provider: GatewayProviderName, keyId: string, alias: string, reference: string): string | undefined {
    return this.store.rows<{ image_id: string }>(
      "SELECT image_id FROM images WHERE provider = ? AND provider_key = ? AND alias = ? AND reference = ? AND status = 'ready'",
      provider, keyId, alias, reference)[0]?.image_id;
  }

  private async createToken(request: Request): Promise<Response> {
    const { label } = record(await readJson(request, MAX_TOKEN_BODY));
    if (typeof label !== "string" || !LABEL.test(label))
      throw new GatewayError("invalid", '"label" must have 1 to 63 letters, digits, "-" or "_".');
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = `fgw_${btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
    const hash = await sha256Hex(token);
    const [row] = this.store.rows<TokenRow>(
      `INSERT INTO tokens (label, hash, created_at, revoked_at) VALUES (?, ?, ?, NULL)
       ON CONFLICT (label) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at, revoked_at = NULL RETURNING *`,
      label,
      hash,
      this.store.now(),
    );
    if (!row) throw new Error("The token was not saved.");
    return json({ token, info: tokenInfo(row) }, 201);
  }

  private revokeToken(label: string): Response {
    const revoked = this.store.rows(
      "UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE label = ? RETURNING label",
      this.store.now(),
      label,
    );
    if (!revoked.length) throw notFound();
    return empty();
  }
}

/** A malformed key counts as a missing one, so the other provider, status, cancel and logs keep working. */
function configuredProviders(env: Env): Providers {
  const providers: Providers = {};
  for (const name of GATEWAY_PROVIDER_NAMES) {
    const apiKey = providerKey(env, name);
    if (!apiKey) continue;
    try {
      providers[name] = CREATE_PROVIDER[name]({ apiKey });
    } catch {
      // checkProvider reports it.
    }
  }
  return providers;
}

function providerKey(env: Env, provider: GatewayProviderName): string {
  return env[GATEWAY_PROVIDERS[provider].secret] ?? "";
}

function noKey(provider: GatewayProviderName): string {
  return `The gateway has no usable key for ${GATEWAY_PROVIDERS[provider].title}.`;
}

/** Checks the shape only. Each provider's adapter checks its own IDs. */
function builtImages(body: unknown): GatewayPrepareRequest["built"] {
  const result: GatewayPrepareRequest["built"] = {};
  const { built = {} } = record(body);
  for (const name of GATEWAY_PROVIDER_NAMES) {
    const images = Object.entries(record(record(built)[name] ?? {}));
    if (!images.length) continue;
    if (!gatewayProvider(name).localImages) throw new GatewayError("invalid", `${GATEWAY_PROVIDERS[name].title} images are not built by the CLI.`);
    result[name] = Object.fromEntries(images.map(([alias, image]) => {
      const { reference, id } = record(image);
      if (typeof reference !== "string" || typeof id !== "string" || !id || id.length > MAX_IMAGE_ID)
        throw new GatewayError("invalid", "A built image needs a reference and an ID.");
      return [alias, { reference, id }];
    }));
  }
  return result;
}

function checked<T>(validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    throw new GatewayError("invalid", error instanceof Error ? error.message : "Invalid value.");
  }
}

function tokenInfo(row: TokenRow): GatewayTokenInfo {
  return { label: row.label, createdAt: row.created_at, revokedAt: row.revoked_at };
}
