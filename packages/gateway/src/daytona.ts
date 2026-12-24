import { redactSecrets } from "../../core/src/redact.ts";
import {
  ProviderError,
  type ImageStatus,
  type LogPage,
  type ProcessStatus,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxStatus,
} from "./provider.ts";

const API = "https://api.daytona.com";
const JOB_LABEL = "farcast-job";
const CREATE_TIMEOUT_SECONDS = 600;
const MAX_LIFETIME_SECONDS = 86_400;
const MAX_NETWORK_ENTRIES = 128;
const LOG_PAGE_FRAMES = 500;
const MAX_SEARCH_PAGES = 20;

const RETRYABLE_STATUSES = new Set([408, 425, 429]);
/** 4xx codes that describe a passing state, so they do not prove that nothing exists. */
const RETRYABLE_CODES = new Set([
  "DELETE_LOCK_TIMEOUT",
  "IMAGE_NOT_READY",
  "NETWORK_POLICY_TRANSITION_IN_PROGRESS",
  "SANDBOX_NOT_RUNNING",
  "SANDBOX_TRANSITION_IN_PROGRESS",
]);
const ENDED = new Set(["pausing", "paused", "stopping", "stopped", "deleting", "deleted", "failed", "lost"]);
const SIGNAL_NUMBERS: Record<string, number> = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, SEGV: 11, PIPE: 13, ALRM: 14, TERM: 15,
};

const KNOWN_RULES = new Set(["version", "block_all", "allow_cidrs", "allow_domains", "outbound_proxy"]);

type Json = Record<string, unknown>;

class DaytonaError extends ProviderError {
  constructor(
    kind: ProviderError["kind"],
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly firstAvailableCursor: string | null,
  ) {
    super(kind, message);
  }
}

interface ProcessRecord {
  id: string;
  status: ProcessStatus;
  firstAvailableCursor: string | null;
}

interface SandboxRecord {
  status: string;
  error: string | null;
  toolboxUrl: string | null;
  lifecycle: unknown;
}

export function createDaytonaProvider(options: { apiKey: string; fetch?: typeof fetch }): SandboxProvider {
  const apiKey = options.apiKey.trim();
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new ProviderError("auth", "The Daytona API key is missing or malformed.");

  // Workers reject a fetch that is called as a method of another object.
  const customFetch = options.fetch;
  const send = (url: string, init: RequestInit): Promise<Response> =>
    customFetch ? customFetch(url, init) : fetch(url, init);

  const toolboxUrls = new Map<string, string>();
  const processIds = new Map<string, string>();

  const clean = (text: string): string =>
    redactSecrets(text, [apiKey]).replace(/\s+/g, " ").trim().slice(0, 200);

  async function failure(action: string, response: Response): Promise<DaytonaError> {
    let body: Json = {};
    try {
      const parsed: unknown = JSON.parse(await response.text());
      if (isObject(parsed)) body = parsed;
    } catch {}
    const { status } = response;
    const code = nonEmptyString(body.code);
    const detail = clean([code, nonEmptyString(body.message)].filter(Boolean).join(": "));
    const kind =
      status === 401 || status === 403
        ? "auth"
        : status < 400 ||
            status >= 500 ||
            RETRYABLE_STATUSES.has(status) ||
            (code !== null && RETRYABLE_CODES.has(code)) ||
            (status === 404 && code === null)
          ? "retryable"
          : "rejected";
    return new DaytonaError(
      kind,
      `Daytona could not ${action}: HTTP ${status}${detail ? ` ${detail}` : ""}`,
      status,
      code,
      nonEmptyString(body.firstAvailableCursor),
    );
  }

  async function request(action: string, url: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${apiKey}`);
    let response: Response;
    try {
      // A redirect must never carry the key to another host.
      response = await send(url, { ...init, headers, signal, redirect: "manual" });
    } catch {
      throw new ProviderError("retryable", `Daytona could not ${action}: ${signal.aborted ? "the request was aborted" : "no response"}`);
    }
    if (!response.ok) throw await failure(action, response);
    return response;
  }

  async function requestJson(action: string, url: string, signal: AbortSignal, body?: Json): Promise<Json> {
    const init: RequestInit = body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : {};
    const response = await request(action, url, signal, init);
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw malformed(action);
    }
    if (!isObject(parsed)) throw malformed(action);
    return parsed;
  }

  async function getSandbox(sandboxId: string, signal: AbortSignal): Promise<SandboxRecord | null> {
    const action = "read the sandbox";
    let body: Json;
    try {
      body = await requestJson(action, `${API}/sandboxes/${segment(sandboxId)}`, signal);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const status = nonEmptyString(body.status);
    if (body.id !== sandboxId || !status) throw malformed(action);
    return {
      status,
      error: nonEmptyString(body.error),
      toolboxUrl: nonEmptyString(body.toolbox_proxy_url),
      lifecycle: body.lifecycle_policy,
    };
  }

  async function toolbox(sandboxId: string, signal: AbortSignal): Promise<string> {
    const cached = toolboxUrls.get(sandboxId);
    if (cached) return cached;
    const sandbox = await getSandbox(sandboxId, signal);
    if (!sandbox) throw new ProviderError("rejected", "The Daytona sandbox no longer exists.");
    if (!sandbox.toolboxUrl) throw new ProviderError("retryable", "Daytona has not assigned a toolbox URL yet.");
    let parsed: URL;
    try {
      parsed = new URL(sandbox.toolboxUrl);
    } catch {
      throw malformed("read the toolbox URL");
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw malformed("read the toolbox URL");
    }
    const url = `${parsed.href.replace(/\/+$/, "")}/${segment(sandboxId)}`;
    toolboxUrls.set(sandboxId, url);
    return url;
  }

  // Names are only guaranteed to resolve while a process is live. Tags never change, so a finished
  // process is still found and a replayed start cannot run it again.
  async function findProcess(sandboxId: string, name: string, signal: AbortSignal): Promise<ProcessRecord | null> {
    const action = "list processes";
    const base = await toolbox(sandboxId, signal);
    const body = await requestJson(action, `${base}/processes?${new URLSearchParams({ tag: name, state: "all" })}`, signal);
    if (!Array.isArray(body.items)) throw malformed(action);
    const items: unknown[] = body.items;
    // A start request that arrives late adds a second record, which exits without running the command.
    const [item] = items
      .filter((entry): entry is Json => isObject(entry) && entry.tag === name)
      .sort((a, b) => Date.parse(String(a.createdAt)) - Date.parse(String(b.createdAt)));
    if (!item) return null;
    const record = parseProcess(item);
    processIds.set(`${sandboxId}/${name}`, record.id);
    return record;
  }

  return {
    async verify(signal) {
      await requestJson("check the key", `${API}/sandboxes/search?limit=1`, signal);
    },

    async prepareImage(alias, reference, signal): Promise<ImageStatus> {
      if (!alias || !reference) throw new ProviderError("rejected", "An image needs an alias and a reference.");
      // The reference is part of the name because Daytona refuses a name that has another source.
      const name = `farcast-${alias.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64)}-${await shortHash(reference)}`;
      const toStatus = (body: Json, action: string): ImageStatus => {
        const id = nonEmptyString(body.id);
        const status = nonEmptyString(body.status);
        if (!id || !status) throw malformed(action);
        if (status === "ready") return { status: "ready", id };
        if (status !== "failed") return { status: "pending", id };
        const reason = clean(nonEmptyString(body.error) ?? "no reason given");
        return { status: "failed", id, message: `Daytona could not prepare "${name}": ${reason}. Delete that image in Daytona to retry.` };
      };

      // Read before create: repeating the create restarts a failed import, which would hide the failure.
      try {
        const action = "read the image";
        return toStatus(await requestJson(action, `${API}/images/${segment(name)}`, signal), action);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      try {
        const action = "create the image";
        return toStatus(
          await requestJson(action, `${API}/images`, signal, { name, source: { type: "registry", ref: reference } }),
          action,
        );
      } catch (error) {
        if (error instanceof ProviderError && error.kind === "rejected") {
          return { status: "failed", id: null, message: error.message };
        }
        throw error;
      }
    },

    async create(spec, signal) {
      const body = createBody(spec);
      let created: Json;
      try {
        created = await requestJson("create the sandbox", `${API}/sandboxes`, signal, body);
      } catch (error) {
        // A reused idempotency key is also a 409, and then this job already has a sandbox. Only an
        // image error proves that nothing exists.
        if (error instanceof DaytonaError && error.status === 409 && !error.code?.startsWith("IMAGE_")) {
          throw new ProviderError("retryable", error.message);
        }
        throw error;
      }
      const sandboxId = nonEmptyString(created.id);
      if (!sandboxId) throw malformed("create the sandbox");
      return { sandboxId };
    },

    async status(sandboxId, spec, signal): Promise<SandboxStatus> {
      const allowed = networkPolicy(spec);
      const sandbox = await getSandbox(sandboxId, signal);
      if (!sandbox) return { status: "gone", message: "The sandbox no longer exists." };
      if (ENDED.has(sandbox.status)) {
        const reason = sandbox.error ? `: ${clean(sandbox.error)}` : ".";
        return { status: "gone", message: `The sandbox is ${sandbox.status}${reason}` };
      }
      if (sandbox.status !== "running") return { status: "pending" };

      const lifetime = checkLifetime(sandbox.lifecycle, spec.maxLifetimeSeconds);
      if (lifetime.status !== "ready") return lifetime;

      let policy: Json;
      try {
        policy = await requestJson("read the network policy", `${API}/sandboxes/${segment(sandboxId)}/network-policy`, signal);
      } catch (error) {
        if (isNotFound(error)) return { status: "gone", message: "The sandbox no longer exists." };
        throw error;
      }
      const result = checkNetwork(policy, allowed);
      return result.status === "policy_mismatch" ? { ...result, message: clean(result.message) } : result;
    },

    async findByJob(jobId, signal) {
      const action = "search for sandboxes";
      const found: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
        const query = new URLSearchParams({ labels: JSON.stringify({ [JOB_LABEL]: jobId }), limit: "200" });
        if (cursor) query.set("cursor", cursor);
        const body = await requestJson(action, `${API}/sandboxes/search?${query}`, signal);
        if (!Array.isArray(body.sandboxes)) throw malformed(action);
        const sandboxes: unknown[] = body.sandboxes;
        for (const entry of sandboxes) {
          if (!isObject(entry)) throw malformed(action);
          const id = nonEmptyString(entry.id);
          const status = nonEmptyString(entry.status);
          if (!id || !status) throw malformed(action);
          if (isObject(entry.labels) && entry.labels[JOB_LABEL] === jobId && status !== "deleted") found.push(id);
        }
        const next = nonEmptyString(body.next_cursor);
        if (!next) return [...new Set(found)];
        if (next === cursor) break;
        cursor = next;
      }
      throw new ProviderError("retryable", "Daytona's sandbox search did not finish.");
    },

    async upload(sandboxId, path, body, size, signal) {
      if (!path.startsWith("/") || !Number.isSafeInteger(size) || size < 0) {
        throw new ProviderError("rejected", "An upload needs an absolute path and a known size.");
      }
      let base: string;
      try {
        base = await toolbox(sandboxId, signal);
      } catch (error) {
        await body.cancel().catch(() => {});
        throw error;
      }
      const multipart = multipartFile(body, size);
      // `atomic` keeps a broken upload from leaving a partial file at the path.
      const query = new URLSearchParams({ path, atomic: "true" });
      // Bun and Node need `duplex` for a stream body; the DOM types do not know it.
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: { "Content-Type": multipart.contentType, "Content-Length": String(multipart.length) },
        body: multipart.stream,
        duplex: "half",
      };
      const response = await request("upload the file", `${base}/files/upload?${query}`, signal, init);
      await response.body?.cancel();
    },

    async start(sandboxId, process, signal) {
      if (!isProcessName(process.name)) throw new ProviderError("rejected", "The process name is not valid.");
      // Zero would mean no limit.
      if (!Number.isSafeInteger(process.timeoutSeconds) || process.timeoutSeconds < 1) {
        throw new ProviderError("rejected", "A process needs a timeout.");
      }
      if (await findProcess(sandboxId, process.name, signal)) return;
      const base = await toolbox(sandboxId, signal);
      let created: Json;
      try {
        created = await requestJson("start the process", `${base}/processes`, signal, {
          kind: "exec",
          shellCommand: runOnce(process.name, process.command),
          login: false,
          stdin: "closed",
          cwd: process.cwd,
          name: process.name,
          tag: process.name,
          keepLogs: "until_cleanup",
          timeoutMs: process.timeoutSeconds * 1000,
        });
      } catch (error) {
        if (error instanceof DaytonaError && error.status === 409 && error.code === "NAME_CONFLICT") return;
        throw error;
      }
      const id = nonEmptyString(created.id);
      if (!id) throw malformed("start the process");
      processIds.set(`${sandboxId}/${process.name}`, id);
    },

    async inspect(sandboxId, name, signal) {
      return (await findProcess(sandboxId, name, signal))?.status ?? null;
    },

    async logs(sandboxId, name, cursor, signal): Promise<LogPage> {
      const action = "read the logs";
      const key = `${sandboxId}/${name}`;
      const id = processIds.get(key) ?? (await findProcess(sandboxId, name, signal))?.id;
      if (!id) throw new ProviderError("rejected", "The process does not exist.");
      const base = await toolbox(sandboxId, signal);

      let position = cursor;
      let gap = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        // `text` keeps a character that is split between frames whole, also across pages.
        const query = new URLSearchParams({ limit: String(LOG_PAGE_FRAMES), encoding: "text" });
        if (position) query.set("cursor", position);
        let page: Json;
        try {
          page = await requestJson(action, `${base}/processes/${segment(id)}/logs?${query}`, signal);
        } catch (error) {
          if (!(error instanceof DaytonaError)) throw error;
          if (error.code === "PROCESS_NOT_FOUND") processIds.delete(key);
          if (error.code !== "CURSOR_EXPIRED") throw error;
          gap = true;
          position = error.firstAvailableCursor ?? (await findProcess(sandboxId, name, signal))?.firstAvailableCursor ?? null;
          if (!position) throw new ProviderError("retryable", "Daytona dropped the logs and named no position to resume from.");
          continue;
        }
        if (!Array.isArray(page.frames) || typeof page.eof !== "boolean" || typeof page.nextCursor !== "string" || typeof page.truncatedHead !== "boolean") {
          throw malformed(action);
        }
        const frames: unknown[] = page.frames;
        let text = "";
        for (const frame of frames) {
          if (!isObject(frame) || typeof frame.data !== "string" || typeof frame.channel !== "string") throw malformed(action);
          if (frame.channel === "stdout" || frame.channel === "stderr") text += frame.data;
        }
        return {
          text,
          cursor: page.nextCursor || position,
          more: !page.eof && frames.length > 0,
          // A valid cursor continues without loss, so an old truncation matters only from the start.
          gap: gap || (!position && page.truncatedHead),
        };
      }
      return { text: "", cursor: position, more: true, gap: true };
    },

    async destroy(sandboxId, signal) {
      try {
        const response = await request("delete the sandbox", `${API}/sandboxes/${segment(sandboxId)}`, signal, { method: "DELETE" });
        await response.body?.cancel();
      } catch (error) {
        if (!isNotFound(error)) {
          if (error instanceof DaytonaError && error.status === 409) throw new ProviderError("retryable", error.message);
          throw error;
        }
      }
      toolboxUrls.delete(sandboxId);
      for (const key of processIds.keys()) if (key.startsWith(`${sandboxId}/`)) processIds.delete(key);
    },

    async isGone(sandboxId, signal) {
      const sandbox = await getSandbox(sandboxId, signal);
      return sandbox === null || sandbox.status === "deleted";
    },
  };
}

function createBody(spec: SandboxSpec): Json {
  const domains = networkPolicy(spec);
  // 1 Daytona core is 2 vCPUs, in steps of half a core.
  const cores = spec.cpu / 2;
  const memoryMib = spec.memoryGiB * 1024;
  if (!Number.isInteger(spec.maxLifetimeSeconds) || spec.maxLifetimeSeconds < 1 || spec.maxLifetimeSeconds > MAX_LIFETIME_SECONDS) {
    throw new ProviderError("rejected", `A sandbox needs a maximum lifetime of 1 to ${MAX_LIFETIME_SECONDS} seconds.`);
  }
  if (!Number.isInteger(spec.cpu) || spec.cpu < 1) throw new ProviderError("rejected", "The vCPU count must be a whole number.");
  if (!Number.isInteger(memoryMib) || memoryMib < 512) throw new ProviderError("rejected", "The sandbox needs at least 0.5 GiB of memory.");
  if (!/^[\x21-\x7e]{1,256}$/.test(spec.jobId)) throw new ProviderError("rejected", "The job ID is not valid.");
  if (!spec.imageId) throw new ProviderError("rejected", "The sandbox needs an image.");
  return {
    image: spec.imageId,
    cpu: cores,
    cores_max: cores,
    memory_mib: memoryMib,
    memory_max_mib: memoryMib,
    persistent: false,
    spot: false,
    ports: [],
    env: spec.env,
    labels: { [JOB_LABEL]: spec.jobId },
    idempotency_key: spec.jobId,
    wait_seconds: 0,
    create_timeout_seconds: CREATE_TIMEOUT_SECONDS,
    lifecycle_policy: {
      timeout_seconds: spec.maxLifetimeSeconds,
      on_timeout: "delete",
      // A project default could otherwise delete a sandbox while its detached build runs.
      idle_expiry_seconds: -1,
    },
    network_policy: {
      block_all: true,
      allow_cidrs: [],
      ...(domains.length > 0 ? { allow_domains: domains } : {}),
    },
  };
}

function networkPolicy(spec: SandboxSpec): string[] {
  const hosts: unknown = spec.network;
  if (!Array.isArray(hosts)) throw new ProviderError("rejected", "A sandbox needs a network policy.");
  const domains = new Set<string>();
  for (const host of hosts as unknown[]) {
    const domain = typeof host === "string" ? normalizeHost(host) : "";
    const labels = domain.split(".");
    if (
      labels.length < 2 ||
      !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /^\d+$/.test(labels.at(-1) ?? "")
    ) {
      throw new ProviderError("rejected", "The network policy accepts only exact hostnames.");
    }
    domains.add(domain);
  }
  if (domains.size > MAX_NETWORK_ENTRIES) {
    throw new ProviderError("rejected", `The network policy accepts at most ${MAX_NETWORK_ENTRIES} hosts.`);
  }
  return [...domains].sort();
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

function checkLifetime(lifecycle: unknown, maxSeconds: number): SandboxStatus {
  if (!isObject(lifecycle) || typeof lifecycle.timeout_at !== "string") return { status: "pending" };
  const seconds = lifecycle.timeout_seconds;
  if (typeof seconds !== "number" || !(seconds > 0 && seconds <= maxSeconds) || lifecycle.on_timeout !== "delete") {
    return { status: "policy_mismatch", message: "The sandbox does not have the requested maximum lifetime." };
  }
  return { status: "ready" };
}

function checkNetwork(policy: Json, allowed: string[]): SandboxStatus {
  const mismatch = (message: string): SandboxStatus => ({ status: "policy_mismatch", message });
  const desiredProblem = ruleProblem(policy.desired, allowed);
  if (desiredProblem) return mismatch(`The requested network policy differs: ${desiredProblem}`);
  if (policy.status === "failed") {
    return mismatch(`The network policy could not be applied: ${nonEmptyString(policy.error) ?? "no reason given"}`);
  }
  if (
    policy.status !== "applied" ||
    typeof policy.desired_revision !== "number" ||
    policy.applied_revision !== policy.desired_revision
  ) {
    return { status: "pending" };
  }
  const appliedProblem = ruleProblem(policy.applied, allowed);
  return appliedProblem ? mismatch(`The applied network policy differs: ${appliedProblem}`) : { status: "ready" };
}

/** Null only when the rules are exactly the allowed hosts. An unreadable rule counts as a difference. */
function ruleProblem(rules: unknown, allowed: string[]): string | null {
  if (!isObject(rules)) return "it is open";
  if (rules.block_all !== true) return "it does not block other traffic";
  // Version 2 is the plain host and address format. A later one can hold rules this check does not know.
  if (rules.version !== 2) return "its format is unknown";
  if (rules.outbound_proxy !== undefined && rules.outbound_proxy !== null) return "it has an outbound proxy";
  // Passthrough hosts skip TLS inspection. A field we do not know may loosen the rules too.
  const unknown = Object.keys(rules).filter((key) => !KNOWN_RULES.has(key) && !isEmpty(rules[key]));
  if (unknown.length > 0) return `it also sets ${unknown.join(", ")}`;
  if (!Array.isArray(rules.allow_cidrs) || rules.allow_cidrs.length > 0) return "it allows addresses or does not list them";
  const listed: unknown = rules.allow_domains ?? [];
  if (!Array.isArray(listed)) return "its hosts are unreadable";
  const hosts = new Set<string>();
  for (const host of listed as unknown[]) {
    if (typeof host !== "string") return "its hosts are unreadable";
    hosts.add(normalizeHost(host));
  }
  const extra = [...hosts].filter((host) => !allowed.includes(host));
  if (extra.length > 0) return `it also allows ${extra.join(", ")}`;
  const missing = allowed.filter((host) => !hosts.has(host));
  return missing.length > 0 ? `it does not allow ${missing.join(", ")}` : null;
}

function parseProcess(item: Json): ProcessRecord {
  const id = nonEmptyString(item.id);
  if (!id) throw malformed("read the process");
  return { id, status: processStatus(item), firstAvailableCursor: nonEmptyString(item.firstAvailableCursor) };
}

function processStatus(item: Json): ProcessStatus {
  if (item.state === "starting" || item.state === "provisioning" || item.state === "running") return { state: "running" };
  if (item.state !== "terminal") throw malformed("read the process");
  const exitCode = typeof item.exitCode === "number" && Number.isInteger(item.exitCode) ? item.exitCode : null;
  if (item.reason === "timed_out") return { state: "timed_out" };
  if (item.reason === "exited" && exitCode !== null) return { state: "exited", exitCode };
  if (item.reason === "signaled") {
    if (exitCode) return { state: "exited", exitCode };
    const number = typeof item.signal === "string" ? SIGNAL_NUMBERS[item.signal.replace(/^SIG/, "")] : undefined;
    if (number) return { state: "exited", exitCode: 128 + number };
  }
  if (item.reason === "failed") return { state: "lost", message: "Daytona could not start or follow the process." };
  return { state: "lost", message: "Daytona lost track of the process." };
}

/** Daytona frees a name when its process ends, so a delayed duplicate request could run the command again. */
function runOnce(name: string, command: string): string {
  return `mkdir '/tmp/farcast-claim-${name}' || { echo 'farcast: this command already ran' >&2; exit 125; }\n${command}`;
}

function multipartFile(body: ReadableStream<Uint8Array>, size: number) {
  const boundary = `farcast-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const length = head.byteLength + size + tail.byteLength;
  const reader = body.getReader();
  let sent = 0;
  const framed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(head);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (!done) {
        sent += value.byteLength;
        if (sent > size) {
          await reader.cancel().catch(() => {});
          throw new Error("The upload is larger than its declared size.");
        }
        controller.enqueue(value);
        return;
      }
      if (sent !== size) throw new Error("The upload is smaller than its declared size.");
      controller.enqueue(tail);
      controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { contentType: `multipart/form-data; boundary=${boundary}`, length, stream: withKnownLength(framed, length) };
}

/** Workers send Content-Length for a stream only when it comes from their FixedLengthStream. */
function withKnownLength(stream: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const { FixedLengthStream } = globalThis as {
    FixedLengthStream?: new (length: number) => {
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
    };
  };
  if (!FixedLengthStream) return stream;
  const fixed = new FixedLengthStream(length);
  // A failure also breaks the readable side, so the request itself reports it.
  stream.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}

async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isProcessName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,128}$/.test(name) && ![".", "..", "entrypoint", "dockerd"].includes(name);
}

/** An empty or dotted segment would address a different resource, such as the whole collection. */
function segment(value: string): string {
  if (!value || value === "." || value === "..") throw new ProviderError("rejected", "The resource ID is not valid.");
  return encodeURIComponent(value);
}

/** Only Daytona's own error envelope proves absence. A bare 404 can come from anything in between. */
function isNotFound(error: unknown): boolean {
  return error instanceof DaytonaError && error.status === 404 && error.code !== null && error.code.endsWith("NOT_FOUND");
}

function malformed(action: string): ProviderError {
  return new ProviderError("retryable", `Daytona sent an unexpected response when asked to ${action}.`);
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === false || (Array.isArray(value) && value.length === 0);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
