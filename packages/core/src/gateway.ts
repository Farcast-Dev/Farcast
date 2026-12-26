import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FetchLike } from "./artifacts.ts";
import { saveGatewayDeployment, type FarcastConfig, type GatewayDeployment } from "./config.ts";
import type { CommandResult, CommandRunner } from "./exec.ts";
import { GatewayAdminClient } from "./gateway-client.ts";
import { gatewayImageUses, validateGatewayConfig } from "./gateway-config.ts";
import {
  GATEWAY_PROVIDERS,
  GATEWAY_PROVIDER_NAMES,
  gatewayKeySecrets,
  gatewayProvider,
  isGatewayProvider,
  type GatewayConfig,
  type GatewayImageStates,
  type GatewayJob,
  type GatewayPrepareRequest,
  type GatewayProviderCheck,
  type GatewayProviderName,
  type GatewayStatus,
  type GatewayTokenInfo,
} from "./gateway-protocol.ts";
import { SECRET_KEYS, type SecretStore } from "./keyring.ts";
import { redactSecrets } from "./redact.ts";
import { FarcastError } from "./types.ts";

export const DEFAULT_GATEWAY_NAME = "farcast-gateway";
export const GATEWAY_COMPATIBILITY_DATE = "2026-06-01";
const LIFECYCLE_RULE = "farcast-expire";
const VERIFY_ATTEMPTS = 20;
const VERIFY_INTERVAL_MS = 3_000;
const PREPARE_ATTEMPTS = 90;
const PREPARE_INTERVAL_MS = 10_000;
const PREPARE_MAX_FAILURES = 3;

type Wrangler = (args: string[], stdin?: string) => Promise<CommandResult>;
type Log = (line: string) => void;

export interface GatewayDeployOptions {
  name?: string;
  /** Bundled Worker module. */
  worker: string;
  version: string;
}

export interface GatewayDeployResult {
  name: string;
  url: string;
  bucket: string;
  accountId: string;
  version: string;
  redeployed: boolean;
}

export interface GatewayConnectResult {
  label: string;
  /** Shown once. Never log it or write it to disk. */
  token: string;
  url: string;
  host: string;
  rotated: boolean;
  warnings: string[];
}

export interface GatewayDoctorResult {
  ok: boolean;
  url: string | null;
  checks: { name: string; ok: boolean; detail: string }[];
}

export interface GatewayDestroyResult {
  dryRun: boolean;
  /** `foreign`: someone else created a Worker with this name, so it stays. */
  worker: { name: string; deleted: boolean; foreign?: true };
  bucket: { name: string; deleted: boolean };
  /** What the operator still has to do, or null when nothing is left. */
  remaining: string | null;
}

export interface GatewayApi {
  deploy(options: GatewayDeployOptions, log?: Log): Promise<GatewayDeployResult>;
  addProvider(provider: GatewayProviderName, key: string, log?: Log): Promise<{ provider: GatewayProviderName }>;
  pushConfig(input: unknown): Promise<{ images: number; jobs: number; tokens: number }>;
  prepareImages(log?: Log): Promise<{ ready: boolean; providers: GatewayImageStates }>;
  connect(label: string, log?: Log): Promise<GatewayConnectResult>;
  tokens(): Promise<GatewayTokenInfo[]>;
  revokeToken(label: string): Promise<{ label: string }>;
  jobs(): Promise<GatewayJob[]>;
  updateJob(id: string, action: "cancel" | "resolve"): Promise<GatewayJob>;
  doctor(version: string): Promise<GatewayDoctorResult>;
  destroy(options: { yes?: boolean }, log?: Log): Promise<GatewayDestroyResult>;
}

/** Builds an image with the user's own login and returns the ID that the provider's adapter expects. */
export type GatewayImageBuilder = (reference: string) => Promise<string>;

export interface GatewayDependencies {
  /** For providers whose images only an SDK can build. */
  imageBuilders?: Partial<Record<GatewayProviderName, GatewayImageBuilder>>;
  config: FarcastConfig;
  runner: CommandRunner;
  secretStore: SecretStore;
  fetch?: FetchLike;
  sleep: (ms: number) => Promise<void>;
}

function fail(code: ConstructorParameters<typeof FarcastError>[0], message: string): never {
  throw new FarcastError(code, message);
}

const outputOf = (result: CommandResult) =>
  Bun.stripANSI(`${result.stderr}\n${result.stdout}`).trim();
const workerMissing = (result: CommandResult) => hasCode(result, 10007) || hasCode(result, 10090);
const hasCode = (result: CommandResult, code: number) => new RegExp(`\\bcode"?: ?${code}\\b`).test(outputOf(result));

/** A newer gateway can name a provider that this CLI does not know. */
const titleOf = (provider: string) => isGatewayProvider(provider) ? GATEWAY_PROVIDERS[provider].title : provider;

const leftover = ({ jobId, provider, sandboxId }: GatewayStatus["unconfirmedCleanups"][number]) =>
  `${titleOf(provider)} sandbox ${sandboxId ?? "unknown"} (job ${jobId}): delete it in the ${titleOf(provider)} dashboard, then run farcast gateway jobs resolve ${jobId}`;

function assertSupported(status: GatewayStatus, provider: GatewayProviderName): void {
  if (!Object.hasOwn(status.providers, provider))
    fail("UNAVAILABLE", `The deployed gateway is version ${status.version} and does not support ${titleOf(provider)}. Run farcast gateway deploy to update it.`);
}

function checkName(value: string, what: string, pattern: RegExp): string {
  if (!pattern.test(value) || redactSecrets(value) !== value) fail("USAGE_ERROR", `Invalid ${what}`);
  return value;
}

export class GatewayOperator implements GatewayApi {
  constructor(private readonly deps: GatewayDependencies) {}

  private record(): GatewayDeployment {
    const record = this.deps.config.gateway;
    if (record?.invalidReason) fail("USAGE_ERROR", record.invalidReason);
    return record ?? fail("NOT_FOUND", "No gateway is deployed. Run farcast gateway deploy first.");
  }

  private save(record: GatewayDeployment | undefined): void {
    saveGatewayDeployment(this.deps.config.farcastHome, record);
    this.deps.config.gateway = record;
  }

  private async client(): Promise<GatewayAdminClient> {
    const { url } = this.record();
    if (!url) fail("UNAVAILABLE", "The last gateway deploy did not finish. Run farcast gateway deploy again.");
    const token = await this.deps.secretStore.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN);
    if (!token) fail("AUTH_ERROR", "The gateway admin token is missing from the keyring. Run farcast gateway deploy to set a new one.");
    return new GatewayAdminClient(url, token, this.deps.fetch);
  }

  /** Runs the user's wrangler from an empty private directory, so no project config or .env is picked up. */
  private async withWrangler<T>(
    accountId: string | undefined,
    use: (wrangler: Wrangler, dir: string) => Promise<T>,
  ): Promise<T> {
    const binary = this.deps.runner.which("wrangler") ??
      fail("UNAVAILABLE", "wrangler is not installed. Install it with npm install -g wrangler, then run wrangler login.");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-gateway-"));
    try {
      fs.chmodSync(dir, 0o700);
      return await use((args, stdin) => this.deps.runner.run([binary, ...args], {
        cwd: dir,
        ...(stdin !== undefined ? { stdin } : {}),
        timeoutMs: 300_000,
        env: {
          ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
          NO_COLOR: "1",
          FORCE_COLOR: "0",
          WRANGLER_SEND_METRICS: "false",
          WRANGLER_HIDE_BANNER: "true",
          // wrangler keeps debug logs of API requests; keep them sanitized and in the directory we delete.
          WRANGLER_LOG: "log",
          WRANGLER_LOG_SANITIZE: "true",
          WRANGLER_LOG_PATH: path.join(dir, "logs"),
          WRANGLER_OUTPUT_FILE_DIRECTORY: undefined,
          WRANGLER_OUTPUT_FILE_PATH: path.join(dir, "output.ndjson"),
          WRANGLER_CI_OVERRIDE_NAME: undefined,
          CLOUDFLARE_ENV: undefined,
        },
      }), dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private wranglerError(action: string, result: CommandResult, secrets: string[] = []): never {
    const output = outputOf(result);
    if (result.timedOut) fail("UNAVAILABLE", `wrangler timed out: ${action}. Run the command again.`);
    if (hasCode(result, 10042) || /enable R2/i.test(output))
      fail("UNAVAILABLE", "R2 is not activated on this Cloudflare account. Open R2 in the Cloudflare dashboard, activate it, then run this command again.");
    if (hasCode(result, 10000) || /not authenticated|not logged in|wrangler login|CLOUDFLARE_API_TOKEN environment variable/i.test(output))
      fail("AUTH_ERROR", `wrangler is not signed in, or its login lacks permission: ${action}. Run wrangler login, then try again.`);
    if (/register a workers\.dev subdomain/i.test(output))
      fail("UNAVAILABLE", "This Cloudflare account has no workers.dev subdomain. Open Workers & Pages in the Cloudflare dashboard once to register it, then try again.");
    const detail = redactSecrets(output, secrets).slice(-800).trim();
    fail("ADAPTER_ERROR", `wrangler failed: ${action} (exit ${result.exitCode})${detail ? `\n${detail}` : ""}`);
  }

  private async accountId(): Promise<string> {
    return this.withWrangler(undefined, async (wrangler) => {
      const result = await wrangler(["whoami", "--json"]);
      let user: { loggedIn?: boolean; accounts?: { id?: unknown }[] } | undefined;
      try {
        user = JSON.parse(result.stdout);
      } catch {
        user = undefined;
      }
      if (user?.loggedIn === false) fail("AUTH_ERROR", "wrangler is not signed in. Run wrangler login, then try again.");
      if (result.exitCode || !user?.loggedIn) this.wranglerError("check the login", result);
      const ids = (user.accounts ?? []).map((account) => account.id).filter((id) => typeof id === "string");
      const chosen = this.deps.config.cloudflareAccountId ?? (ids.length === 1 ? ids[0] : undefined);
      if (!chosen)
        fail("USAGE_ERROR", "wrangler can use more than one Cloudflare account, or none. Set CLOUDFLARE_ACCOUNT_ID to the account for the gateway.");
      return checkName(chosen, "Cloudflare account ID", /^[a-f0-9]{32}$/i);
    });
  }

  private async adminToken(): Promise<string> {
    const { secretStore } = this.deps;
    const existing = await secretStore.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN);
    if (existing) return existing;
    const token = `fgw_admin_${crypto.randomBytes(32).toString("base64url")}`;
    await secretStore.set(SECRET_KEYS.GATEWAY_ADMIN_TOKEN, token);
    if (await secretStore.get(SECRET_KEYS.GATEWAY_ADMIN_TOKEN) !== token)
      fail("AUTH_ERROR", "The keyring did not keep the gateway admin token. Unlock it, then run farcast gateway deploy again.");
    return token;
  }

  async deploy(options: GatewayDeployOptions, log: Log = () => {}): Promise<GatewayDeployResult> {
    const previous = this.deps.config.gateway ? this.record() : undefined;
    if (previous && options.name !== undefined && options.name !== previous.name)
      fail("USAGE_ERROR", `A gateway named ${previous.name} is already deployed. Run farcast gateway destroy before you deploy another.`);
    if (previous?.workerDeleted)
      fail("USAGE_ERROR", `The gateway ${previous.name} is partly deleted. Finish with farcast gateway destroy --yes, then deploy again.`);
    const name = previous?.name ??
      checkName(options.name ?? DEFAULT_GATEWAY_NAME, "gateway name. Use 2-40 lowercase letters, digits or \"-\"", /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/);
    const accountId = previous?.accountId ?? await this.accountId();

    return this.withWrangler(accountId, async (wrangler, dir) => {
      let record: GatewayDeployment;
      if (previous) {
        record = previous;
      } else {
        // The random bucket name means that a bucket found under it later can only be ours.
        record = { name, accountId, bucket: `${name}-snapshots-${crypto.randomBytes(4).toString("hex")}` };
      }
      if (await this.findWorker(wrangler, record) === "foreign")
        fail("USAGE_ERROR", `A Worker named ${name} already exists and Farcast did not create it. ${previous ? "Run farcast gateway destroy --yes, which leaves that Worker alone, then deploy" : "Deploy"} under another name with --name.`);
      // Both are saved before anything exists in Cloudflare, so an interrupted deploy can be repeated or destroyed.
      const token = await this.adminToken();
      if (!previous) this.save(record);

      log(`Preparing the R2 bucket ${record.bucket}`);
      const created = await wrangler(["r2", "bucket", "create", record.bucket]);
      if (created.exitCode && !hasCode(created, 10004) && !/already exists/i.test(outputOf(created)))
        this.wranglerError("create the R2 bucket", created);
      const rules = await wrangler(["r2", "bucket", "lifecycle", "list", record.bucket]);
      if (rules.exitCode) this.wranglerError("read the R2 lifecycle rules", rules);
      if (!outputOf(rules).includes(LIFECYCLE_RULE)) {
        const rule = await wrangler(["r2", "bucket", "lifecycle", "add", record.bucket, LIFECYCLE_RULE, "--expire-days", "1", "--force"]);
        if (rule.exitCode) this.wranglerError("add the R2 expiry rule", rule);
      }

      log(`Deploying the Worker ${name}`);
      fs.writeFileSync(path.join(dir, "worker.js"), options.worker, { mode: 0o600 });
      const configPath = path.join(dir, "wrangler.json");
      fs.writeFileSync(configPath, JSON.stringify(gatewayWranglerConfig(record, options.version), null, 2), { mode: 0o600 });
      const deployed = await wrangler(["deploy", "--config", configPath]);
      if (deployed.exitCode) this.wranglerError("deploy the Worker", deployed);
      const url = deployedUrl(name, path.join(dir, "output.ndjson"), deployed) ??
        fail("ADAPTER_ERROR", "wrangler deployed the Worker but did not report its workers.dev address. Run farcast gateway deploy again.");
      if (url !== record.url) this.save(record = { ...record, url });

      log("Setting the admin token");
      const hash = crypto.createHash("sha256").update(token).digest("hex");
      const secret = await wrangler(["secret", "put", "ADMIN_TOKEN_HASH", "--name", name], hash);
      if (secret.exitCode) this.wranglerError("set the admin token hash", secret, [hash, token]);

      log("Waiting for the gateway to answer");
      const client = await this.client();
      await this.verify(async () => (await client.status()).version === options.version,
        "The gateway is deployed but still reports another version. Run farcast gateway deploy again in a minute.");
      return { name, url, bucket: record.bucket, accountId, version: options.version, redeployed: Boolean(previous?.url) };
    });
  }

  /** Someone else can own this name after an interrupted deploy or a deletion. Only our Worker is bound to our randomly named bucket. */
  private async findWorker(wrangler: Wrangler, { name, bucket }: GatewayDeployment): Promise<"missing" | "ours" | "foreign"> {
    const listed = await wrangler(["deployments", "list", "--name", name, "--json"]);
    if (listed.exitCode) return workerMissing(listed) ? "missing" : this.wranglerError("look up the Worker", listed);
    let versions: string[];
    try {
      // wrangler lists the newest deployment last.
      const deployments = JSON.parse(listed.stdout) as { versions: { version_id: string }[] }[];
      versions = (deployments.at(-1)?.versions ?? []).map((version) => version.version_id);
    } catch {
      return this.wranglerError("read the Worker's deployments", listed);
    }
    for (const version of versions) {
      const viewed = await wrangler(["versions", "view", version, "--name", name, "--json"]);
      if (viewed.exitCode) this.wranglerError("read the Worker's bindings", viewed);
      if (!viewed.stdout.includes(`"${bucket}"`)) return "foreign";
    }
    return versions.length ? "ours" : "foreign";
  }

  /** New deployments and secrets take a few seconds to reach every Cloudflare location. */
  private async verify(done: () => Promise<boolean>, message: string): Promise<void> {
    let last: unknown;
    for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt++) {
      if (attempt) await this.deps.sleep(VERIFY_INTERVAL_MS);
      try {
        if (await done()) return;
        last = undefined;
      } catch (error) {
        last = error;
      }
    }
    if (last instanceof FarcastError)
      throw new FarcastError(last.code, `The change was sent, but the gateway did not confirm it. Run the command again. Last answer: ${last.message}`);
    fail("UNAVAILABLE", message);
  }

  async addProvider(provider: GatewayProviderName, key: string, log: Log = () => {}): Promise<{ provider: GatewayProviderName }> {
    const { title, secret, keyPattern, keyFormat } = GATEWAY_PROVIDERS[provider];
    if (!keyPattern.test(key)) fail("USAGE_ERROR", `That does not look like a ${title} key. Expected ${keyFormat}.`);
    const secrets = gatewayKeySecrets(key);
    const { name, accountId } = this.record();
    // wrangler creates a new, empty Worker when the name is missing, so check first that ours answers.
    const client = await this.client();
    const status = await client.status();
    assertSupported(status, provider);
    const keyId = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
    await this.withWrangler(accountId, async (wrangler) => {
      if (await client.pauseProvider(provider, keyId))
        fail("UNAVAILABLE", `The gateway still has active jobs or unconfirmed cleanups on ${title}, and a new key may not see their sandboxes. Wait or cancel them. If the old key no longer works, delete the sandboxes in the ${title} dashboard and run farcast gateway jobs resolve <id>, then try again.`);
      const result = await wrangler(["secret", "put", secret, "--name", name], key);
      if (result.exitCode) this.wranglerError(`store the ${title} key`, result, secrets);
    });
    log("Waiting for the gateway to see the key");
    let check: GatewayProviderCheck | undefined;
    await this.verify(async () => {
      check = (await client.checkProviders())[provider];
      return check?.keyId === keyId;
    }, `The ${title} key was stored, but the gateway does not see it yet. Check it with farcast gateway doctor.`);
    if (!check?.ok) fail("AUTH_ERROR", `The key was stored, but it does not work: ${redactSecrets(check?.message ?? "no answer", secrets)}`);
    return { provider };
  }

  async pushConfig(input: unknown): Promise<{ images: number; jobs: number; tokens: number }> {
    const config = validateGatewayConfig(input);
    const client = await this.client();
    const status = await client.status();
    for (const job of Object.values(config.jobs)) assertSupported(status, job.provider);
    await client.putConfig(config);
    return {
      images: Object.keys(config.images).length,
      jobs: Object.keys(config.jobs).length,
      tokens: Object.keys(config.tokens).length,
    };
  }

  /** Builds the images that the gateway cannot. A failure here does not hold up the other providers. */
  private async buildLocalImages(config: GatewayConfig | null, log: Log) {
    const built: GatewayPrepareRequest["built"] = {};
    const problems: GatewayImageStates = {};
    const builds = new Map<string, Promise<string>>();
    await Promise.all((config ? gatewayImageUses(config) : []).map(async ({ provider, alias }) => {
      if (!config || !gatewayProvider(provider).localImages) return;
      const reference = config.images[alias] ?? "";
      const build = this.deps.imageBuilders?.[provider];
      const key = `${provider} ${reference}`;
      try {
        if (!build) fail("UNAVAILABLE", `This Farcast build cannot prepare images for ${titleOf(provider)}.`);
        let work = builds.get(key);
        if (!work) {
          log(`Building ${alias} for ${titleOf(provider)} with your local login. The first build can take a few minutes`);
          builds.set(key, work = build(reference));
        }
        (built[provider] ??= {})[alias] = { reference, id: await work };
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : "Unexpected error.");
        (problems[provider] ??= {})[alias] = { id: null, status: "failed", message };
        log(`Could not build ${alias} for ${titleOf(provider)}: ${message}`);
      }
    }));
    return { built, problems };
  }

  async prepareImages(log: Log = () => {}): Promise<{ ready: boolean; providers: GatewayImageStates }> {
    const client = await this.client();
    const { built, problems } = await this.buildLocalImages(await client.config(), log);
    let failures = 0;
    let shown = "";
    for (let attempt = 0; attempt < PREPARE_ATTEMPTS; attempt++) {
      if (attempt) await this.deps.sleep(PREPARE_INTERVAL_MS);
      let providers: GatewayImageStates;
      try {
        providers = await client.prepareImages(Object.keys(built).length ? built : undefined);
        failures = 0;
      } catch (error) {
        if (!(error instanceof FarcastError) || error.code !== "UNAVAILABLE" || ++failures >= PREPARE_MAX_FAILURES) throw error;
        continue;
      }
      // An image that someone handed over earlier still counts. Otherwise the local problem says more.
      for (const provider of GATEWAY_PROVIDER_NAMES)
        for (const [alias, problem] of Object.entries(problems[provider] ?? {}))
          if (providers[provider]?.[alias]?.status !== "ready") (providers[provider] ??= {})[alias] = problem;
      const states = Object.entries(providers).flatMap(([provider, images]) =>
        Object.entries(images).map(([alias, { status }]) => ({ name: `${alias} on ${titleOf(provider)}`, status })));
      const pending = states.filter(({ status }) => status === "pending").map(({ name }) => name);
      if (!pending.length) return { ready: states.every(({ status }) => status === "ready"), providers };
      const line = `Still preparing: ${pending.join(", ")}`;
      if (line !== shown) log(shown = line);
    }
    fail("TIMEOUT", "Images are still being prepared after 15 minutes. Run farcast gateway image prepare again to keep waiting.");
  }

  async connect(label: string, log: Log = () => {}): Promise<GatewayConnectResult> {
    checkName(label, "token label", /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/);
    const client = await this.client();
    const [config, tokens] = await Promise.all([client.config(), client.tokens()]);
    const rotated = tokens.some((token) => token.label === label && token.revokedAt === null);
    if (rotated) log(`Replacing the token "${label}". The old one stops working now.`);
    const { token } = await client.createToken(label);
    const warnings: string[] = [];
    if (rotated) warnings.push(`This replaced the token "${label}". Update every environment that used the old one.`);
    if (!config || !Object.hasOwn(config.tokens, label))
      warnings.push(`The job file has no "tokens.${label}" entry, so this token cannot run anything yet. Add one and run farcast gateway config push.`);
    return { label, token, url: client.origin, host: new URL(client.origin).host, rotated, warnings };
  }

  async tokens(): Promise<GatewayTokenInfo[]> {
    return (await this.client()).tokens();
  }

  async revokeToken(label: string): Promise<{ label: string }> {
    checkName(label, "token label", /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/);
    await (await this.client()).revokeToken(label);
    return { label };
  }

  async jobs(): Promise<GatewayJob[]> {
    return (await this.client()).jobs();
  }

  async updateJob(id: string, action: "cancel" | "resolve"): Promise<GatewayJob> {
    checkName(id, "job ID", /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    return (await this.client()).updateJob(id, action);
  }

  async doctor(version: string): Promise<GatewayDoctorResult> {
    const checks: GatewayDoctorResult["checks"] = [];
    const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
    const url = this.deps.config.gateway?.url ?? null;
    const wrangler = this.deps.runner.which("wrangler");
    add("wrangler", Boolean(wrangler), wrangler ? "installed" : "not installed. Install it with npm install -g wrangler");
    try {
      const client = await this.client();
      const status = await client.status();
      add("gateway", true, `answers at ${client.origin}`);
      add("version", status.version === version, status.version === version
        ? version
        : `gateway ${status.version}, CLI ${version}. Run farcast gateway deploy`);
      const [keys, config, tokens] = await Promise.all([client.checkProviders(), client.config(), client.tokens()]);
      const uses = config ? gatewayImageUses(config) : [];
      // A provider without a key is only a problem when a job needs it.
      const relevant = Object.entries(keys).filter(([provider, check]) => check.keyId !== null || uses.some((use) => use.provider === provider));
      for (const [provider, check] of relevant)
        add(provider, check.ok, check.ok ? "key works" : `${check.message ?? "The key does not work."} Run farcast gateway provider add ${provider}`);
      if (!relevant.length)
        add("provider", false, `no key. Run farcast gateway ${GATEWAY_PROVIDER_NAMES.map((name) => `provider add ${name}`).join(" or ")}`);
      add("config", Boolean(config), config ? `${Object.keys(config.jobs).length} job(s)` : "missing. Run farcast gateway config push <file>");
      if (config) {
        const missing = uses.filter(({ provider, alias }) => !status.preparedImages[provider]?.[alias])
          .map(({ provider, alias }) => `${alias} on ${titleOf(provider)}`);
        add("images", !missing.length, missing.length
          ? `not ready: ${missing.join(", ")}. Run farcast gateway image prepare`
          : "ready");
        const live = tokens.filter((token) => token.revokedAt === null).map((token) => token.label);
        const unlisted = live.filter((label) => !Object.hasOwn(config.tokens, label));
        add("tokens", live.length > 0 && !unlisted.length, !live.length
          ? "no active token. Run farcast gateway connect claude or connect codex"
          : unlisted.length ? `no limits in the job file for: ${unlisted.join(", ")}. These tokens cannot run anything` : live.join(", "));
      }
      const stuck = status.unconfirmedCleanups;
      add("cleanup", !stuck.length, stuck.length
        ? stuck.map(leftover).join("; ")
        : `no leftover sandboxes, ${status.activeJobs} active job(s)`);
    } catch (error) {
      if (!(error instanceof FarcastError)) throw error;
      add("gateway", false, error.message);
    }
    return { ok: checks.every((check) => check.ok), url, checks };
  }

  private async assertIdle(client: GatewayAdminClient): Promise<void> {
    const [status, jobs] = await Promise.all([client.status(), client.jobs()]);
    if (status.activeJobs)
      fail("UNAVAILABLE", `${status.activeJobs} gateway job(s) are active. Cancel them with farcast gateway jobs cancel <id>, or wait, then try again.`);
    if (status.unconfirmedCleanups.length)
      fail("UNAVAILABLE", `The gateway cannot confirm that these sandboxes are gone. ${status.unconfirmedCleanups.map(leftover).join("; ")}.`);
    // A finished job can still be deleting its sandbox.
    const cleaning = jobs.filter((job) => !job.finishedAt || job.cleanup === "pending" || job.cleanup === "unconfirmed");
    if (cleaning.length)
      fail("UNAVAILABLE", `The gateway is still cleaning up ${cleaning.map((job) => `job ${job.id}`).join(", ")}. Wait a minute, then try again.`);
  }

  async destroy(options: { yes?: boolean }, log: Log = () => {}): Promise<GatewayDestroyResult> {
    let record = this.record();
    const { name, bucket, accountId } = record;
    let foreign = false;
    const result = (workerDeleted: boolean, bucketDeleted: boolean, remaining: string | null): GatewayDestroyResult => ({
      dryRun: !options.yes,
      worker: foreign ? { name, deleted: false, foreign } : { name, deleted: workerDeleted },
      bucket: { name: bucket, deleted: bucketDeleted },
      remaining,
    });

    return this.withWrangler(accountId, async (wrangler) => {
      if (!record.workerDeleted) {
        const found = await this.findWorker(wrangler, record);
        const missing = found !== "ours";
        foreign = found === "foreign";
        // Without a URL the admin token was never set, so no agent token and no job can exist.
        const client = !missing && record.url ? await this.client() : undefined;
        if (client) await this.assertIdle(client);
        if (!options.yes) return result(false, false, `Run farcast gateway destroy --yes to delete ${foreign ? "the bucket" : "both"}.`);
        // Close the gateway to agents before the last check, so no job can start in between.
        const config = await client?.config();
        if (client && config) await client.putConfig({ ...config, tokens: {} });
        try {
          if (client) await this.assertIdle(client);
          if (!missing) {
            log(`Deleting the Worker ${name}`);
            const deleted = await wrangler(["delete", name, "--force"]);
            if (deleted.exitCode && !workerMissing(deleted)) this.wranglerError("delete the Worker", deleted);
          }
        } catch (error) {
          // The Worker is probably still there: give agents their limits back.
          if (client && config) await client.putConfig(config).catch(() =>
            log("Could not restore the token limits. Run farcast gateway config push if you keep the gateway."));
          throw error;
        }
        this.save(record = { name, bucket, accountId, ...(foreign ? {} : { workerDeleted: true }) });
      }
      if (!options.yes) return result(true, false, "Run farcast gateway destroy --yes to delete the bucket.");
      await this.deps.secretStore.delete(SECRET_KEYS.GATEWAY_ADMIN_TOKEN);

      log(`Deleting the R2 bucket ${bucket}`);
      const deleted = await wrangler(["r2", "bucket", "delete", bucket]);
      if (deleted.exitCode && !hasCode(deleted, 10006)) {
        if (!hasCode(deleted, 10008) && !/not empty/i.test(outputOf(deleted))) this.wranglerError("delete the R2 bucket", deleted);
        return result(true, false,
          `The bucket still holds uploaded snapshots, and R2 only deletes empty buckets. They expire about a day after upload. Run farcast gateway destroy --yes again in two days, or empty the bucket ${bucket} in the Cloudflare dashboard first.`);
      }
      this.save(undefined);
      return result(true, true, null);
    });
  }
}

export function gatewayWranglerConfig(record: GatewayDeployment, version: string) {
  return {
    name: record.name,
    main: "worker.js",
    no_bundle: true,
    account_id: record.accountId,
    compatibility_date: GATEWAY_COMPATIBILITY_DATE,
    workers_dev: true,
    preview_urls: false,
    durable_objects: { bindings: [{ name: "GATEWAY", class_name: "Gateway" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Gateway"] }],
    r2_buckets: [{ binding: "SNAPSHOTS", bucket_name: record.bucket }],
    vars: { GATEWAY_VERSION: version },
    triggers: { crons: ["*/5 * * * *"] },
    observability: { enabled: false },
  };
}

function deployedUrl(name: string, outputFile: string, result: CommandResult): string | undefined {
  let text = outputOf(result);
  try {
    text = `${fs.readFileSync(outputFile, "utf8")}\n${text}`;
  } catch {
    // Older wrangler versions only print the address.
  }
  return text.match(new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`))?.[0];
}
