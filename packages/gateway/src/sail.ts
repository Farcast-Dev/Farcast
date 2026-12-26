import { GATEWAY_PROVIDERS } from "../../core/src/gateway-protocol.ts";
import { redactSecrets } from "../../core/src/redact.ts";
import {
  ProviderError,
  networkHosts,
  type ImageStatus,
  type LogPage,
  type ProcessStatus,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxStatus,
} from "./provider.ts";
import { LOG_PAGE_BYTES, READ_LOG, RUN, logOffset, logPage, processDirectory } from "./sandbox-script.ts";
import { withKnownLength } from "./streams.ts";

const API = "https://sailbox-api.sailresearch.com/v1";
const APPS_API = "https://api.sailresearch.com/v1";
const DEFAULT_APP = "farcast-gateway";

const MAX_LIFETIME_SECONDS = 86_400;
const MAX_VCPUS = 64;
const MAX_MEMORY_GIB = 256;
const LIST_PAGE = 100;
const MAX_LIST_PAGES = 20;
const EXEC_SECONDS = 50;
/** Sail reports whole seconds. */
const LIFETIME_ROUNDING_MS = 2000;

/** `<organization>:<reference with a digest>`, as packages/sail/src/gateway-image.ts builds it. */
const IMAGE_ID = /^([A-Za-z0-9_-]{1,128}):([a-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._-]+)+)@(sha256:[0-9a-f]{64})$/;

/**
 * Sail's own background mode reports no exit code, so the shared RUN script keeps the result and output in
 * files, and this script detaches it. `setsid -f` leaves SIGINT usable, which `&` does not. Every Sail image
 * is Debian or Ubuntu, so it has that option.
 *
 * `$1.pid` holds the ID of the detached script. The hard link creates it whole and only once, so it also
 * makes a repeated start a no-op. On a full disk the ID is empty, and then nothing runs.
 */
const START = `[ -s "$1.pid" ] && exit
mkdir -p "\${1%/*}" && setsid -f /bin/sh -c 'echo $$ >"$1.$$"
[ -s "$1.$$" ] && ln "$1.$$" "$1.pid"; claimed=$?
rm -f "$1.$$"
[ "$claimed" = 0 ] && exec /bin/sh -c "$5" sh "$1" "$2" "$3" "$4"' sh "$@" </dev/null >/dev/null 2>&1 || exit 1
tries=0
until [ -s "$1.pid" ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 200 ] || exit 1
  sleep 0.05
done`;

/** Without a result, the script must still run. After a reboot, another process can have its ID. */
const READ_STATE = `[ -s "$1.pid" ] || { echo absent; exit; }
[ -s "$1/result" ] && { cat "$1/result"; exit; }
grep -qF -- "$1" "/proc/$(cat "$1.pid")/cmdline" 2>/dev/null && { echo running; exit; }
[ -s "$1/result" ] && cat "$1/result" || echo none`;

/** The file moves into place only when it is whole. Afterwards nothing is left of broken uploads. */
const PLACE_FILE = `[ "$(wc -c <"$2")" -eq "$3" ] && mv -f "$2" "$1" && rm -f "$1".farcast-upload-*`;

type Json = Record<string, unknown>;

class SailError extends ProviderError {
  constructor(kind: ProviderError["kind"], message: string, readonly status: number, readonly type: string | null) {
    super(kind, message);
  }
}

interface Account {
  organization: string;
  /** Only a key that belongs to a person can make a private sandbox. */
  personal: boolean;
}

/** Only the live check sets `appName`. */
export function createSailProvider(options: { apiKey: string; fetch?: typeof fetch; appName?: string }): SandboxProvider {
  const apiKey = options.apiKey.trim();
  if (!GATEWAY_PROVIDERS.sail.keyPattern.test(apiKey)) throw new ProviderError("auth", "The Sail API key is missing or malformed.");
  const appName = options.appName ?? DEFAULT_APP;

  // Workers reject a fetch that is called as a method of another object.
  const customFetch = options.fetch;
  const send = (url: string, init: RequestInit): Promise<Response> =>
    customFetch ? customFetch(url, init) : fetch(url, init);

  // Caches only.
  let knownAccount: Account | null = null;
  let knownApp: string | null = null;

  const clean = (text: string): string => redactSecrets(text, [apiKey]).replace(/\s+/g, " ").trim().slice(0, 300);

  async function failure(action: string, response: Response): Promise<SailError> {
    let error: Json = {};
    try {
      const body: unknown = JSON.parse(await response.text());
      if (isObject(body) && isObject(body.error)) error = body.error;
    } catch {}
    const { status } = response;
    const type = nonEmptyString(error.type);
    const detail = clean(nonEmptyString(error.message) ?? "");
    return new SailError(errorKind(status, type), `Sail could not ${action}: HTTP ${status}${detail ? ` ${detail}` : ""}`, status, type);
  }

  async function request(action: string, url: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${apiKey}`);
    let response: Response;
    try {
      // A redirect must never carry the key to another host.
      response = await send(url, { ...init, headers, signal, redirect: "manual" });
    } catch {
      throw new ProviderError("retryable", `Sail could not ${action}: ${signal.aborted ? "the request was aborted" : "no response"}`);
    }
    if (!response.ok) throw await failure(action, response);
    return response;
  }

  const post = (body: Json, headers: Record<string, string> = {}): RequestInit =>
    ({ method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  async function requestJson(action: string, url: string, signal: AbortSignal, init?: RequestInit): Promise<Json> {
    const response = await request(action, url, signal, init);
    const body: unknown = await response.json().catch(() => null);
    if (!isObject(body)) throw malformed(action);
    return body;
  }

  async function account(signal: AbortSignal): Promise<Account> {
    if (knownAccount) return knownAccount;
    const action = "check the key";
    const body = await requestJson(action, `${API}/whoami`, signal);
    const organization = nonEmptyString(body.org_id);
    if (!organization) throw malformed(action);
    return knownAccount = { organization, personal: nonEmptyString(body.user_id) !== null };
  }

  async function app(signal: AbortSignal): Promise<string> {
    if (knownApp) return knownApp;
    const action = "find the app";
    const id = nonEmptyString((await requestJson(action, `${APPS_API}/apps/find`, signal, post({ name: appName, mint_if_missing: true }))).id);
    if (!id) throw malformed(action);
    return knownApp = id;
  }

  /** Every sandbox made for this job, newest first. Ended ones are listed for at least a day. */
  async function listByJob(appId: string, jobId: string, signal: AbortSignal): Promise<{ id: string; status: string; started: boolean }[]> {
    const action = "search for the sandbox";
    const found: { id: string; status: string; started: boolean }[] = [];
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query = new URLSearchParams({
        app: appId, external_id: jobId, order: "newest_created", limit: String(LIST_PAGE), offset: String(page * LIST_PAGE),
      });
      const body = await requestJson(action, `${API}/sailboxes?${query}`, signal);
      if (!Array.isArray(body.data) || typeof body.has_more !== "boolean") throw malformed(action);
      for (const entry of body.data as unknown[]) {
        const id = isObject(entry) ? nonEmptyString(entry.sailbox_id) : null;
        const status = isObject(entry) ? nonEmptyString(entry.status) : null;
        if (!isObject(entry) || !id || !status) throw malformed(action);
        if (entry.external_id === jobId) found.push({ id, status, started: entry.started_at !== null });
      }
      if (!body.has_more) return found;
    }
    throw new ProviderError("retryable", "Sail's search did not finish.");
  }

  async function getSandbox(sandboxId: string, signal: AbortSignal): Promise<Json | null> {
    const action = "read the sandbox";
    try {
      const body = await requestJson(action, `${API}/sailboxes/${segment(sandboxId)}`, signal);
      if (body.sailbox_id !== sandboxId || !nonEmptyString(body.status)) throw malformed(action);
      return body;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** Runs a short script as root and returns its output. The image's own user may not write to the script's files. */
  async function exec(action: string, sandboxId: string, script: string, args: string[], signal: AbortSignal): Promise<Uint8Array> {
    let response: Response;
    try {
      response = await request(action, `${API}/sailboxes/${segment(sandboxId)}/exec`, signal, post({
        command: ["/bin/sh", "-c", script, "sh", ...args], user: "0:0", timeout: EXEC_SECONDS,
      }));
    } catch (error) {
      if (isNotFound(error)) throw new ProviderError("rejected", "The Sail sandbox has ended.");
      throw error;
    }
    const parts: Uint8Array[] = [];
    let exit: Json | null = null;
    try {
      for (const line of (await response.text()).split("\n")) {
        if (!line.trim()) continue;
        const event: unknown = JSON.parse(line);
        if (!isObject(event)) continue;
        if (event.type === "stdout" && typeof event.data === "string") parts.push(decodeBase64(event.data));
        if (event.type === "exit") exit = event;
      }
    } catch {
      throw new ProviderError("retryable", `Sail could not ${action}: the answer broke off`);
    }
    // The stream ends with an error event, or with nothing, when Sail loses the sandbox.
    if (exit?.return_code !== 0) {
      const reason = exit ? `the sandbox answered with exit code ${String(exit.return_code)}` : "the sandbox gave no answer";
      throw new ProviderError("retryable", `Sail could not ${action}: ${reason}`);
    }
    return concat(parts);
  }

  return {
    async verify(signal) {
      knownAccount = null;
      await account(signal);
    },

    async prepareImage(_alias, reference, signal, built): Promise<ImageStatus> {
      if (built === undefined) {
        const message = "Sail builds images only through its SDK, so your own machine has to do it. Update the Farcast CLI there, run sail auth login, then run farcast gateway image prepare.";
        return { status: "failed", id: null, message };
      }
      const image = parseImage(built);
      const wanted = canonicalReference(reference);
      if (!image || image.repository !== wanted.repository || (wanted.digest && image.digest !== wanted.digest)) {
        throw new ProviderError("rejected", `The Sail image that was handed over does not belong to "${reference}".`);
      }
      const { organization } = await account(signal);
      if (image.organization !== organization) return { status: "failed", id: null, message: OTHER_ORGANIZATION };
      return { status: "ready", id: built };
    },

    async create(spec, signal) {
      const action = "create the sandbox";
      const { image, limits } = sandboxRequest(spec);
      const [{ organization, personal }, appId] = await Promise.all([account(signal), app(signal)]);
      if (image.organization !== organization) throw new ProviderError("rejected", OTHER_ORGANIZATION);
      // Sail frees an external ID when its sandbox ends, so a repeat must look for an ended one first. One that
      // failed before it started ran nothing. Sail leaves one of those behind when a create is cut off.
      const existing = (await listByJob(appId, spec.jobId, signal)).find(({ status, started }) => status !== "failed" || started);
      if (existing) return booted(existing.id, existing.status);
      const body: Json = {
        app_id: appId,
        name: spec.jobId,
        external_id: spec.jobId,
        image: { oci: { ref: `${image.repository}@${image.digest}` } },
        ...limits,
        visibility: personal ? "private" : "org",
        self_sailbox_api_access: "root",
        env: spec.env,
      };
      let created: Json;
      try {
        // This waits for the boot. If it is cut off, Sail gives the sandbox up and a repeat starts another. The
        // external ID prevents duplicates. A key that lasts for the whole job would replay a stored error.
        created = await requestJson(action, `${API}/sailboxes`, signal, post(body, { "Idempotency-Key": crypto.randomUUID() }));
      } catch (error) {
        if (!(error instanceof SailError)) throw error;
        if (isNotFound(error)) knownApp = null;
        // No other request has this key, so a conflict is about the request itself and waiting cannot help.
        if (error.status === 409) {
          throw new ProviderError("rejected", `${error.message}. If the image is missing, run farcast gateway image prepare.`);
        }
        throw error;
      }
      const sandboxId = nonEmptyString(created.sailbox_id);
      if (!sandboxId) throw malformed(action);
      return booted(sandboxId, created.status);
    },

    async status(sandboxId, spec, signal): Promise<SandboxStatus> {
      const { limits } = sandboxRequest(spec);
      const sandbox = await getSandbox(sandboxId, signal);
      if (!sandbox) return { status: "gone", message: "The sandbox no longer exists." };
      if (sandbox.status === "terminating" || sandbox.status === "terminated" || sandbox.status === "failed") {
        const reason = [nonEmptyString(sandbox.reason), nonEmptyString(sandbox.error_message)].filter(Boolean).join(": ");
        return { status: "gone", message: `The sandbox is ${sandbox.status}${reason ? ` (${clean(reason)})` : ""}.` };
      }
      const problem = difference(sandbox, spec, limits);
      if (problem) return { status: "policy_mismatch", message: clean(`The sandbox differs from the job: ${problem}`) };
      return { status: sandbox.status === "running" ? "ready" : "pending" };
    },

    async findByJob(jobId, signal) {
      const found = await listByJob(await app(signal), jobId, signal);
      return found.filter(({ status }) => status !== "terminated").map(({ id }) => id);
    },

    async upload(sandboxId, path, body, size, signal) {
      const action = "upload the file";
      if (!/^\/.*[^/]$/.test(path) || !Number.isSafeInteger(size) || size < 0) {
        await body.cancel().catch(() => {});
        throw new ProviderError("rejected", "An upload needs an absolute path and a known size.");
      }
      const part = `${path}.farcast-upload-${crypto.randomUUID()}`;
      const source = exactSize(body, size);
      // Bun and Node need `duplex` for a stream body; the DOM types do not know it.
      const init: RequestInit & { duplex: "half" } = {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) },
        body: withKnownLength(source.stream, size),
        duplex: "half",
      };
      const url = `${API}/sailboxes/${segment(sandboxId)}/files?${new URLSearchParams({ path: part, user: "0:0" })}`;
      try {
        await requestJson(action, url, signal, init);
      } catch (error) {
        const problem = source.problem();
        if (problem) throw new ProviderError("retryable", `Sail could not ${action}: ${problem}`);
        if (isNotFound(error)) throw new ProviderError("rejected", "The Sail sandbox has ended.");
        throw error;
      } finally {
        await source.cancel();
      }
      await exec(action, sandboxId, PLACE_FILE, [path, part, String(size)], signal);
    },

    async start(sandboxId, process, signal) {
      const directory = processDirectory(process.name);
      if (!Number.isSafeInteger(process.timeoutSeconds) || process.timeoutSeconds < 1) {
        throw new ProviderError("rejected", "A process needs a timeout.");
      }
      await exec("start the process", sandboxId, START, [directory, String(process.timeoutSeconds), process.cwd, process.command, RUN], signal);
    },

    async inspect(sandboxId, name, signal): Promise<ProcessStatus | null> {
      const action = "read the process";
      const state = decode(await exec(action, sandboxId, READ_STATE, [processDirectory(name)], signal)).trim();
      if (state === "absent") return null;
      if (state === "running") return { state: "running" };
      if (state === "timeout") return { state: "timed_out" };
      if (/^\d+$/.test(state)) return { state: "exited", exitCode: Number(state) };
      if (state !== "none") throw malformed(action);
      return { state: "lost", message: "The process ended without a result. The system killed it, the sandbox restarted, or the disk is full." };
    },

    async logs(sandboxId, name, cursor, signal): Promise<LogPage> {
      const action = "read the logs";
      const directory = processDirectory(name);
      const offset = logOffset(cursor);
      const output = await exec(action, sandboxId, READ_LOG, [directory, String(offset + 1), String(LOG_PAGE_BYTES)], signal);
      const end = output.indexOf(10);
      const head = decode(output.subarray(0, Math.max(0, end))).trim();
      if (head === "absent") {
        if (decode(await exec(action, sandboxId, READ_STATE, [directory], signal)).trim() === "absent") {
          throw new ProviderError("rejected", "The process does not exist.");
        }
        return { text: "", cursor: String(offset), more: false, gap: false };
      }
      const page = logPage(head, output.subarray(end + 1), offset);
      if (!page) throw new ProviderError("retryable", `Sail could not ${action}: the page is incomplete`);
      return page;
    },

    async destroy(sandboxId, signal) {
      try {
        const response = await request("delete the sandbox", `${API}/sailboxes/${segment(sandboxId)}/terminate?wait=false`, signal, { method: "POST" });
        await response.body?.cancel();
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    },

    async isGone(sandboxId, signal) {
      const sandbox = await getSandbox(sandboxId, signal);
      return sandbox === null || sandbox.status === "terminated";
    },
  };
}

const OTHER_ORGANIZATION =
  "The local Sail login that built this image belongs to another Sail organization than the gateway's key. Sign in to the same organization with sail auth login, then run farcast gateway image prepare.";

/** Sail may still give up a sandbox that is booting for an earlier request, so its ID is not final yet. */
function booted(sandboxId: string, status: unknown): { sandboxId: string } {
  if (status === "creating") throw new ProviderError("retryable", "Sail is still starting the sandbox.");
  return { sandboxId };
}

function errorKind(status: number, type: string | null): ProviderError["kind"] {
  // Without credits every call fails until someone acts, as with a bad key.
  if (status === 401 || status === 402 || status === 403) return "auth";
  if (status === 404) return type === "not_found_error" ? "rejected" : "retryable";
  // A conflict can pass, for example while the sandbox moves to another machine.
  if (status < 400 || status >= 500 || status === 408 || status === 409 || status === 425 || status === 429) return "retryable";
  return "rejected";
}

/** Everything that must hold for the sandbox. `limits` is a part of the create request. */
function sandboxRequest(spec: SandboxSpec) {
  const reject = (message: string) => new ProviderError("rejected", message);
  const hosts = networkHosts(spec);
  const lifetime = spec.maxLifetimeSeconds;
  if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > MAX_LIFETIME_SECONDS) {
    throw reject(`A sandbox needs a maximum lifetime of 1 to ${MAX_LIFETIME_SECONDS} seconds.`);
  }
  if (!Number.isInteger(spec.cpu) || spec.cpu < 1 || spec.cpu > MAX_VCPUS) throw reject(`Sail accepts 1 to ${MAX_VCPUS} vCPUs.`);
  // Sail would raise a smaller limit without a word.
  const { minMemoryGiB } = GATEWAY_PROVIDERS.sail;
  if (!Number.isInteger(spec.memoryGiB) || spec.memoryGiB < minMemoryGiB || spec.memoryGiB > MAX_MEMORY_GIB) {
    throw reject(`Sail accepts ${minMemoryGiB} to ${MAX_MEMORY_GIB} GiB of memory in whole GiB.`);
  }
  if (!/^[\x21-\x7e]{1,128}$/.test(spec.jobId)) throw reject("The job ID is not valid.");
  const image = parseImage(spec.imageId);
  if (!image) throw reject("The sandbox needs an image that farcast gateway image prepare built.");
  const limits = {
    vcpu_count: spec.cpu,
    memory_limit_gib: spec.memoryGiB,
    max_lifetime_seconds: lifetime,
    // Sail could otherwise freeze a build that waits for something.
    auto_sleep: { automatic: false },
    // An empty allowlist would still allow Sail's own API.
    egress_policy: hosts.length > 0 ? { allowlist: hosts } : { no_network: true },
  };
  return { image, limits };
}

/** What Sail reports differently from the request, or null. An unreadable value counts as a difference. */
function difference(sandbox: Json, spec: SandboxSpec, limits: ReturnType<typeof sandboxRequest>["limits"]): string | null {
  if (sandbox.external_id !== spec.jobId) return "it belongs to another job";
  const lifetime = Date.parse(String(sandbox.expires_at)) - Date.parse(String(sandbox.created_at));
  if (!(lifetime <= limits.max_lifetime_seconds * 1000 + LIFETIME_ROUNDING_MS)) return "its lifetime is not limited as requested";
  if (!isObject(sandbox.auto_sleep) || sandbox.auto_sleep.automatic !== false) return "it can fall asleep";
  if (sandbox.vcpu_count !== limits.vcpu_count || sandbox.memory_mib !== limits.memory_limit_gib * 1024) return "its size is not the requested one";

  const policy = sandbox.egress_policy;
  if (!isObject(policy) || !isObject(policy.document)) return "its network policy is not readable";
  if (policy.policy_id !== null) return "it uses a saved network policy";
  const { allowlist, no_network: blocked, ...others } = policy.document;
  // A field that this version does not know may loosen the rules.
  const extra = Object.keys(others).filter((key) => !isEmpty(others[key]));
  if (extra.length > 0) return `its network policy also sets ${extra.join(", ")}`;
  const wanted = "allowlist" in limits.egress_policy ? limits.egress_policy.allowlist : null;
  if (!wanted) return blocked === true && isEmpty(allowlist) ? null : "its network is not blocked";
  if (!isEmpty(blocked) || !Array.isArray(allowlist)) return "its network policy has no allowlist";
  const listed = [...new Set((allowlist as unknown[]).map(String))].sort();
  return listed.join("\n") === wanted.join("\n") ? null : `its network policy allows ${listed.join(", ") || "nothing"}`;
}

function parseImage(id: string): { organization: string; repository: string; digest: string } | null {
  const [, organization, repository, digest] = IMAGE_ID.exec(id) ?? [];
  return organization && repository && digest ? { organization, repository, digest } : null;
}

/** Reads a reference the way `docker pull` does. */
function canonicalReference(reference: string): { repository: string; digest: string | null } {
  const [name = "", digest = null] = reference.split("@");
  const path = name.replace(/:[^/:]*$/, "").replace(/^(?:index\.)?docker\.io\//, "").split("/");
  const [first = ""] = path;
  const hasRegistry = path.length > 1 && (/[.:]/.test(first) || first === "localhost");
  if (hasRegistry) return { repository: path.join("/"), digest };
  return { repository: ["docker.io", ...(path.length === 1 ? ["library"] : []), ...path].join("/"), digest };
}

/** Passes the source on and breaks off when it has another size than declared. */
function exactSize(body: ReadableStream<Uint8Array>, size: number) {
  const reader = body.getReader();
  let sent = 0;
  let problem: string | null = null;
  const stop = (message: string): never => {
    problem = message;
    throw new Error(message);
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read().catch(() => stop("the source of the upload broke off"));
      if (done) {
        if (sent !== size) stop("the upload is smaller than its declared size");
        controller.close();
        return;
      }
      sent += value.byteLength;
      if (sent > size) stop("the upload is larger than its declared size");
      controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { stream, problem: () => problem, cancel: () => reader.cancel().catch(() => {}) };
}

function decodeBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.byteLength;
  }
  return all;
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** An empty or dotted segment would address a different resource, such as the whole collection. */
function segment(value: string): string {
  if (!value || value === "." || value === "..") throw new ProviderError("rejected", "The resource ID is not valid.");
  return encodeURIComponent(value);
}

/** Only Sail's own error proves absence. A bare 404 can come from anything in between. */
function isNotFound(error: unknown): boolean {
  return error instanceof SailError && error.status === 404 && error.type === "not_found_error";
}

function malformed(action: string): ProviderError {
  return new ProviderError("retryable", `Sail sent an unexpected response when asked to ${action}.`);
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === false || (Array.isArray(value) && value.length === 0) ||
    (isObject(value) && Object.keys(value).length === 0);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
