import { redactSecrets } from "../../core/src/redact.ts";
import { Code, Message, RpcError, call, concat, encode, float, frame, type FieldValue } from "./modal-rpc.ts";
import {
  ProviderError,
  type ImageStatus,
  type LogPage,
  type ProcessStatus,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxStatus,
} from "./provider.ts";

/**
 * Modal's gRPC API is not public and may change. Methods and field numbers come from the `modal` npm
 * package 0.12.0, and live/modal-check.ts tests them. Only a deployed Worker can reach the API, because
 * Cloudflare converts gRPC-Web to gRPC there and `wrangler dev` does not.
 */
const API = "https://api.modal.com/modal.client.ModalClient/";
const ROUTER = "/modal.task_command_router.TaskCommandRouter/";
const CLIENT_HEADERS = {
  "x-modal-client-type": "8",
  "x-modal-client-version": "1.0.0",
  "x-modal-libmodal-version": "modal-js/0.12.0",
};
const IMAGE_BUILDER = "2025.06";
const DEFAULT_APP = "farcast-gateway";
const JOB_TAG = "farcast-job";
const SPEC_TAG = "farcast-spec";

const MAX_LIFETIME_SECONDS = 86_400;
const MAX_NETWORK_ENTRIES = 128;
const TOKEN_MARGIN = 5 * 60_000;
const IMAGE_WAIT_SECONDS = 5;
const LOG_PAGE_BYTES = 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const UPLOAD_SECONDS = 600;
const READ_SECONDS = 60;

const IMAGE_BUILT = 1;
const STATE_READY = 4;
const STATE_TERMINATING = 5;
const STATE_TERMINATED = 6;

/** Modal has no separate code for a command it does not know. */
const FORGOTTEN = "exec not found";

const REJECTED = new Set<number>([
  Code.INVALID_ARGUMENT, Code.NOT_FOUND, Code.ALREADY_EXISTS, Code.FAILED_PRECONDITION, Code.OUT_OF_RANGE, Code.UNIMPLEMENTED,
]);

/**
 * Modal forgets a finished command and its output after 10 minutes, kills a command at its limit with an
 * ordinary exit code 137, and stalls after a log stream is cancelled. So this script keeps the output and
 * the result in files. The directory also makes a late duplicate start a no-op. The pipe is there because
 * a command that opens /dev/stdout again would truncate a plain file. The command runs in the foreground,
 * because a shell makes background jobs ignore SIGINT, and in its own session, so that its `kill 0`
 * does not reach this script. Without `setsid` in the image, only the second protection is missing. Its
 * input is empty, because Modal never closes the real one.
 */
const RUN = `d=$1
mkdir -p "\${d%/*}" && mkdir "$d" && mkfifo "$d/pipe" || exit 125
cat <"$d/pipe" >"$d/log" &
reader=$!
( sleep "$2" && : >"$d/timeout" && p=$(cat "$d/pid") && { kill -9 "-$p" || kill -9 "$p"; } ) &
timer=$!
session=setsid
command -v setsid >/dev/null || session=
$session /bin/sh -c 'echo $$ >"$1/pid"; cd "$2" && exec /bin/sh -c "$3"' sh "$d" "$3" "$4" </dev/null >"$d/pipe" 2>&1
code=$?
kill "$timer"
trap : USR1
( sleep 2; kill -USR1 $$ ) &
grace=$!
wait "$reader"
kill "$grace"
[ -e "$d/timeout" ] && code=timeout
echo "$code" >"$d/result"`;
/** The time the script gets beyond the command's own limit before Modal ends it. */
const RUN_MARGIN_SECONDS = 60;

const READ_RESULT = `if [ -s "$1/result" ]; then cat "$1/result"; elif [ -d "$1" ]; then echo none; else echo absent; fi`;
const READ_LOG = `f=$1/log
[ -f "$f" ] || { echo absent; exit; }
wc -c <"$f"
tail -c "+$2" "$f" | head -c "$3"`;
const WRITE_FILE = `mkdir -p "\${1%/*}/" && cat >"$2" && [ "$(wc -c <"$2")" -eq "$3" ] && mv -f "$2" "$1" || { rm -f "$2"; exit 1; }`;

interface Router {
  taskId: string;
  url: string;
  jwt: string;
}

/** `apiKey` is `<token id>:<token secret>`. Throws when it is malformed. Only the live check sets `appName`. */
export function createModalProvider(options: { apiKey: string; fetch?: typeof fetch; appName?: string }): SandboxProvider {
  const apiKey = options.apiKey.trim();
  const [tokenId, tokenSecret, ...rest] = apiKey.split(":");
  if (!tokenId || !tokenSecret || rest.length > 0 || !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new ProviderError("auth", "The Modal key is missing or malformed. Expected <token id>:<token secret>.");
  }
  const appName = options.appName ?? DEFAULT_APP;

  // Workers reject a fetch that is called as a method of another object.
  const customFetch = options.fetch;
  const send = (url: string, init: RequestInit): Promise<Response> =>
    customFetch ? customFetch(url, init) : fetch(url, init);

  // Caches only. Everything in them can be read again from the IDs.
  let authToken: { value: string; expiresAt: number } | null = null;
  let appId: string | null = null;
  const routers = new Map<string, Router>();
  const imageIds = new Map<string, string>();

  const clean = (text: string): string =>
    redactSecrets(text, [apiKey, tokenId, tokenSecret, authToken?.value, ...[...routers.values()].map((router) => router.jwt)])
      .replace(/\s+/g, " ").trim().slice(0, 300);

  function failure(action: string, error: unknown): ProviderError {
    if (error instanceof ProviderError) return error;
    if (!(error instanceof RpcError)) return new ProviderError("retryable", `Modal could not ${action}: unexpected error`);
    const kind = error.code === Code.UNAUTHENTICATED || error.code === Code.PERMISSION_DENIED
      ? "auth"
      : REJECTED.has(error.code) ? "rejected" : "retryable";
    return new ProviderError(kind, `Modal could not ${action}: ${clean(error.message) || "no reason given"} (gRPC status ${error.code})`);
  }

  async function newToken(signal: AbortSignal): Promise<string> {
    const headers = { ...CLIENT_HEADERS, "x-modal-token-id": tokenId ?? "", "x-modal-token-secret": tokenSecret ?? "" };
    const value = (await last(call(send, { url: `${API}AuthTokenGet`, headers, body: encode(), signal }))).string(1);
    if (!value) throw new RpcError(Code.INTERNAL, "the answer has no token");
    authToken = { value, expiresAt: jwtExpiry(value) };
    return value;
  }

  /** One call to the control plane. A rejected session token is renewed once, so an auth error is about the key. */
  async function control<T>(
    method: string, body: Uint8Array<ArrayBuffer>, signal: AbortSignal, read: (messages: AsyncGenerator<Message, void>) => Promise<T>,
  ): Promise<T> {
    const attempt = async (token: string): Promise<T> => {
      const headers = {
        ...CLIENT_HEADERS, "x-modal-token-id": tokenId ?? "", "x-modal-token-secret": tokenSecret ?? "", "x-modal-auth-token": token,
      };
      return read(call(send, { url: API + method, headers, body, signal }));
    };
    const cached = authToken && authToken.expiresAt - TOKEN_MARGIN > Date.now() ? authToken.value : null;
    if (!cached) return attempt(await newToken(signal));
    try {
      return await attempt(cached);
    } catch (error) {
      if (!isCode(error, Code.UNAUTHENTICATED)) throw error;
    }
    return attempt(await newToken(signal));
  }

  const unary = (method: string, signal: AbortSignal, ...fields: [number, FieldValue][]): Promise<Message> =>
    control(method, encode(...fields), signal, last);

  async function app(signal: AbortSignal): Promise<string> {
    if (appId) return appId;
    const CREATE_IF_MISSING = 1;
    const id = (await unary("AppGetOrCreate", signal, [1, appName], [3, CREATE_IF_MISSING])).string(1);
    if (!id) throw new RpcError(Code.INTERNAL, "the answer has no app ID");
    appId = id;
    return id;
  }

  async function findByName(name: string, includeEnded: boolean, signal: AbortSignal): Promise<string | null> {
    try {
      const id = (await unary("SandboxGetFromNameV2", signal, [1, name], [3, appName], [4, includeEnded])).string(1);
      if (!id) throw new RpcError(Code.INTERNAL, "the answer has no sandbox ID");
      return id;
    } catch (error) {
      if (isCode(error, Code.NOT_FOUND)) return null;
      throw error;
    }
  }

  /** The state, or null when Modal does not know the sandbox. */
  async function sandboxState(sandboxId: string, signal: AbortSignal): Promise<{ state: number; message: string } | null> {
    try {
      const status = (await unary("SandboxGetStatus", signal, [1, sandboxId])).message(1);
      return { state: status.number(1), message: clean(status.string(8) || status.string(5) || "It ended.") };
    } catch (error) {
      if (isCode(error, Code.NOT_FOUND)) return null;
      throw error;
    }
  }

  async function connect(sandboxId: string, signal: AbortSignal): Promise<Router> {
    const cached = routers.get(sandboxId);
    if (cached) return cached;
    const wait = concat([encode([1, sandboxId]), float(2, 1)]);
    const task = await control("SandboxGetTaskIdV2", wait, signal, last);
    if (task.has(2)) throw new ProviderError("rejected", "The Modal sandbox has ended.");
    const taskId = task.string(1);
    if (!taskId) throw new ProviderError("retryable", "Modal has not started the sandbox yet.");
    const access = await unary("SandboxGetCommandRouterAccess", signal, [1, sandboxId]);
    const jwt = access.string(1);
    let url: URL;
    try {
      url = new URL(access.string(2));
    } catch {
      throw new RpcError(Code.INTERNAL, "the sandbox address is not valid");
    }
    if (!jwt || url.protocol !== "https:" || url.username || url.password) {
      throw new RpcError(Code.INTERNAL, "the sandbox address is not valid");
    }
    const router = { taskId, url: url.origin, jwt };
    routers.set(sandboxId, router);
    return router;
  }

  /** One call to the sandbox's own host. `body` runs again after an expired sandbox token is renewed. */
  async function inSandbox<T>(
    sandboxId: string, method: string, signal: AbortSignal, body: (taskId: string) => Uint8Array<ArrayBuffer>,
    read: (messages: AsyncGenerator<Message, void>) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const router = await connect(sandboxId, signal);
      try {
        return await read(call(send, {
          url: router.url + ROUTER + method, headers: { authorization: `Bearer ${router.jwt}` }, body: body(router.taskId), signal,
        }));
      } catch (error) {
        await explain(sandboxId, error, signal);
        if (!isRefused(error) || attempt > 0) throw fromSandbox(error);
      }
    }
  }

  /** Drops a sandbox token that no longer works, and turns an error from an ended sandbox into a clear one. */
  async function explain(sandboxId: string, error: unknown, signal: AbortSignal): Promise<void> {
    const lost = isCode(error, Code.NOT_FOUND);
    if (!lost && !isRefused(error)) return;
    routers.delete(sandboxId);
    if (!lost) return;
    const sandbox = await sandboxState(sandboxId, signal);
    if (!sandbox || sandbox.state === STATE_TERMINATED) throw new ProviderError("rejected", "The Modal sandbox has ended.");
    throw new ProviderError("retryable", "Modal cannot reach the sandbox right now.");
  }

  async function exec(
    sandboxId: string, execId: string, script: string, args: string[], seconds: number, stdout: boolean, signal: AbortSignal,
  ): Promise<void> {
    const command = ["/bin/sh", "-c", script, "sh", ...args];
    // Fields 4 and 5 choose whether Modal keeps stdout and stderr.
    await inSandbox(sandboxId, "TaskExecStart", signal, (taskId) => encode(
      [1, taskId], [2, execId], ...command.map((arg): [number, string] => [3, arg]), [4, stdout], [5, false], [6, seconds],
    ), last);
  }

  /** The exit code, null while it runs, or "absent". Exit codes outlive the command by 10 minutes. */
  async function poll(sandboxId: string, execId: string, signal: AbortSignal): Promise<number | null | "absent"> {
    try {
      const status = await inSandbox(sandboxId, "TaskExecPoll", signal, (taskId) => encode([1, taskId], [2, execId]), last);
      return status.has(1) ? status.number(1) : status.has(2) ? 128 + status.number(2) : null;
    } catch (error) {
      if (isCode(error, Code.FAILED_PRECONDITION) && error.message.includes(FORGOTTEN)) return "absent";
      throw error;
    }
  }

  /** Runs a short script and returns its first line and the bytes after it. */
  async function capture(sandboxId: string, script: string, args: string[], signal: AbortSignal) {
    const execId = `farcast-read-${crypto.randomUUID()}`;
    await exec(sandboxId, execId, script, args, READ_SECONDS, true, signal);
    const output = await inSandbox(sandboxId, "TaskExecStdioRead", signal, (taskId) => encode([1, taskId], [2, execId]), async (messages) => {
      const parts: Uint8Array[] = [];
      for await (const message of messages) parts.push(message.bytes(1));
      return concat(parts);
    });
    const end = output.indexOf(10);
    if (end < 0) throw new RpcError(Code.UNAVAILABLE, "the sandbox gave no answer");
    return { head: new TextDecoder().decode(output.subarray(0, end)).trim(), rest: output.subarray(end + 1) };
  }

  /** Gives every method the same error kinds and messages. */
  async function run<T>(action: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw failure(action, error);
    }
  }

  return {
    verify: (signal) => run("check the key", async () => {
      await newToken(signal);
    }),

    prepareImage: (alias, reference, signal) => run("prepare the image", async (): Promise<ImageStatus> => {
      // The reference becomes a line of a Dockerfile.
      if (!alias || !/^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/.test(reference)) {
        throw new ProviderError("rejected", "An image needs an alias and a valid reference.");
      }
      let id = imageIds.get(reference);
      if (!id) {
        // The same content always gives the same image ID and joins a running build. It also restarts a
        // failed one, so once the ID is known only the build itself is asked.
        const application = await app(signal);
        const image = await unary(
          "ImageGetOrCreate", signal, [2, encode([6, `FROM ${reference}`])], [4, application], [9, IMAGE_BUILDER],
        ).catch((error: unknown) => {
          appId = null;
          throw error;
        });
        id = image.string(1);
        if (!id) throw new RpcError(Code.INTERNAL, "the answer has no image ID");
        if (image.message(2).number(1) === IMAGE_BUILT) return { status: "ready", id };
        imageIds.set(reference, id);
      }
      const request = concat([encode([1, id], [4, true]), float(2, IMAGE_WAIT_SECONDS)]);
      const build = await control("ImageJoinStreaming", request, signal, async (messages) => {
        let log = "";
        for await (const message of messages) {
          for (const line of message.messages(2)) log = (log + line.string(1)).slice(-2000);
          const result = message.message(1);
          if (result.number(1)) return { status: result.number(1), reason: result.string(2) || log };
        }
        return null;
      });
      if (!build) return { status: "pending", id };
      imageIds.delete(reference);
      if (build.status === IMAGE_BUILT) return { status: "ready", id };
      return { status: "failed", id, message: `Modal could not prepare "${reference}": ${clean(build.reason.slice(-300)) || "no reason given"}` };
    }),

    create: (spec, signal) => run("create the sandbox", async () => {
      const { definition, environment, fingerprint } = await sandboxRequest(spec);
      const application = await app(signal);
      // Modal keeps a name unique only among running sandboxes, so a repeat must also find an ended one.
      const existing = await findByName(spec.jobId, true, signal);
      if (existing) return { sandboxId: existing };
      try {
        const tag = (name: string, value: string): [number, FieldValue] => [4, encode([1, name], [2, value])];
        const created = await unary(
          "SandboxCreateV2", signal, [1, application], [2, definition], tag(JOB_TAG, spec.jobId), tag(SPEC_TAG, fingerprint), [6, environment],
        );
        const sandboxId = created.string(1);
        if (!sandboxId) throw new RpcError(Code.UNKNOWN, "the answer has no sandbox ID");
        return { sandboxId };
      } catch (error) {
        // The app can be stopped in Modal's dashboard. The next attempt makes a new one.
        appId = null;
        if (!isCode(error, Code.ALREADY_EXISTS)) throw error;
      }
      const sandboxId = await findByName(spec.jobId, true, signal);
      if (!sandboxId) throw new RpcError(Code.UNAVAILABLE, "the name is taken, but its sandbox was not found");
      return { sandboxId };
    }),

    status: (sandboxId, spec, signal) => run("read the sandbox", async (): Promise<SandboxStatus> => {
      const { fingerprint } = await sandboxRequest(spec);
      const sandbox = await sandboxState(sandboxId, signal);
      if (!sandbox) return { status: "gone", message: "The sandbox no longer exists." };
      if (sandbox.state === STATE_TERMINATING || sandbox.state === STATE_TERMINATED) {
        return { status: "gone", message: `The sandbox ended: ${sandbox.message}` };
      }
      // Modal does not report a sandbox's network policy. The policy, the lifetime and this tag are parts of
      // one create request, and the tag is a hash of the other parts. So a sandbox with this tag was made
      // with exactly this policy, which Modal applies before the first command can run.
      const tags = (await unary("SandboxTagsGetV2", signal, [1, sandboxId])).messages(1);
      const value = (name: string) => tags.find((tag) => tag.string(1) === name)?.string(2);
      if (value(JOB_TAG) !== spec.jobId || value(SPEC_TAG) !== fingerprint) {
        return { status: "policy_mismatch", message: "The sandbox was not made with this job's network policy and limits." };
      }
      return { status: sandbox.state === STATE_READY ? "ready" : "pending" };
    }),

    findByJob: (jobId, signal) => run("search for the sandbox", async () => {
      // This is the index that keeps names unique, so there is at most one.
      const id = await findByName(jobId, false, signal);
      return id ? [id] : [];
    }),

    upload: (sandboxId, path, body, size, signal) => run("upload the file", async () => {
      const source = body.getReader();
      try {
        if (!/^\/.*[^/]$/.test(path) || !Number.isSafeInteger(size) || size < 0) {
          throw new ProviderError("rejected", "An upload needs an absolute path and a known size.");
        }
        const execId = `farcast-upload-${crypto.randomUUID()}`;
        // The script moves the file into place only after the whole size arrived.
        await exec(sandboxId, execId, WRITE_FILE, [path, `${path}.${execId}`, String(size)], UPLOAD_SECONDS, false, signal);
        const router = await connect(sandboxId, signal);
        const stdin = stdinStream(source, size, encode([1, router.taskId], [2, execId]));
        try {
          await last(call(send, {
            url: `${router.url}${ROUTER}TaskExecStdinWriteStream`, headers: { authorization: `Bearer ${router.jwt}` }, body: stdin.body, signal,
          }));
        } catch (error) {
          if (stdin.problem()) throw new RpcError(Code.UNAVAILABLE, stdin.problem() ?? "");
          await explain(sandboxId, error, signal);
          throw fromSandbox(error);
        }
        for (;;) {
          const code = await poll(sandboxId, execId, signal);
          if (code === 0) return;
          if (code !== null) throw new RpcError(Code.UNAVAILABLE, "the sandbox could not store the file");
          await sleep(250, signal);
        }
      } finally {
        await source.cancel().catch(() => {});
      }
    }),

    start: (sandboxId, process, signal) => run("start the process", async () => {
      const directory = processDirectory(process.name);
      const seconds = process.timeoutSeconds;
      if (!Number.isSafeInteger(seconds) || seconds < 1) throw new ProviderError("rejected", "A process needs a timeout.");
      // Modal ignores a second start with the same ID, and the script ignores one that comes after Modal forgot it.
      await exec(
        sandboxId, process.name, RUN, [directory, String(seconds), process.cwd, process.command], seconds + RUN_MARGIN_SECONDS, false, signal,
      );
    }),

    inspect: (sandboxId, name, signal) => run("read the process", async (): Promise<ProcessStatus | null> => {
      const directory = processDirectory(name);
      const exit = await poll(sandboxId, name, signal);
      if (exit === null) return { state: "running" };
      const { head } = await capture(sandboxId, READ_RESULT, [directory], signal);
      if (head === "timeout") return { state: "timed_out" };
      if (/^\d+$/.test(head)) return { state: "exited", exitCode: Number(head) };
      if (head === "absent" && exit === "absent") return null;
      if (head !== "none" && head !== "absent") throw new RpcError(Code.UNAVAILABLE, "the result is not readable");
      return { state: "lost", message: "The process ended without a result. Modal or the system killed it, or the disk is full." };
    }),

    logs: (sandboxId, name, cursor, signal) => run("read the logs", async (): Promise<LogPage> => {
      const directory = processDirectory(name);
      const offset = cursor === null ? 0 : /^\d{1,15}$/.test(cursor) ? Number(cursor) : -1;
      if (offset < 0) throw new ProviderError("rejected", "The log position is not valid.");
      const { head, rest } = await capture(sandboxId, READ_LOG, [directory, String(offset + 1), String(LOG_PAGE_BYTES)], signal);
      if (head === "absent") {
        if (await poll(sandboxId, name, signal) === "absent") throw new ProviderError("rejected", "The process does not exist.");
        return { text: "", cursor: String(offset), more: false, gap: false };
      }
      const size = /^\d+$/.test(head) ? Number(head) : -1;
      if (size < 0 || rest.byteLength < Math.min(LOG_PAGE_BYTES, size - offset)) {
        throw new RpcError(Code.UNAVAILABLE, "the page is incomplete");
      }
      // The cursor counts bytes and never points into a character, so any instance can continue from it.
      const whole = rest.subarray(0, completeUtf8(rest));
      const next = offset + whole.byteLength;
      return {
        text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(whole),
        cursor: String(next),
        more: whole.byteLength > 0 && next < size,
        gap: false,
      };
    }),

    destroy: (sandboxId, signal) => run("delete the sandbox", async () => {
      try {
        await unary("SandboxTerminateV2", signal, [1, sandboxId]);
      } catch (error) {
        if (!isCode(error, Code.NOT_FOUND)) throw error;
      }
      routers.delete(sandboxId);
    }),

    isGone: (sandboxId, signal) => run("read the sandbox", async () => {
      const sandbox = await sandboxState(sandboxId, signal);
      return sandbox === null || sandbox.state === STATE_TERMINATED;
    }),
  };
}

async function sandboxRequest(spec: SandboxSpec) {
  const reject = (message: string) => new ProviderError("rejected", message);
  const hosts = networkHosts(spec);
  const lifetime = spec.maxLifetimeSeconds;
  if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > MAX_LIFETIME_SECONDS) {
    throw reject(`A sandbox needs a maximum lifetime of 1 to ${MAX_LIFETIME_SECONDS} seconds.`);
  }
  if (!Number.isInteger(spec.cpu) || spec.cpu < 1) throw reject("The vCPU count must be a whole number.");
  const memoryMib = spec.memoryGiB * 1024;
  if (!Number.isInteger(memoryMib) || memoryMib < 512) throw reject("The sandbox needs at least 0.5 GiB of memory.");
  if (!/^[A-Za-z0-9._-]{1,63}$/.test(spec.jobId)) throw reject("The job ID is not valid.");
  if (!spec.imageId) throw reject("The sandbox needs an image.");

  // Modal counts physical cores. One is 2 vCPUs.
  const milliCores = spec.cpu * 500;
  const block = encode([20, encode([1, encode()])]);
  const policy = encode(
    [1, encode([1, false])],
    // A TLS route matches the requested name on port 443 without decrypting.
    ...(hosts.length > 0 ? [[2, encode([2, encode(...hosts.map((host): [number, string] => [3, host]))])] satisfies [number, FieldValue]] : []),
    [2, encode([4, block])],
  );
  const definition = encode(
    [3, spec.imageId],
    [5, encode([2, memoryMib], [3, milliCores], [5, memoryMib], [7, milliCores])],
    [7, lifetime],
    [28, "vm"],
    [30, spec.jobId],
    [44, policy],
  );
  const variables = Object.entries(spec.env).sort(([a], [b]) => (a < b ? -1 : 1));
  const environment = variables.length > 0
    ? encode([2, encode(...variables.map(([name, value]): [number, FieldValue] => [1, encode([1, name], [2, value])]))])
    : undefined;
  const digest = await crypto.subtle.digest("SHA-256", encode([1, definition], [2, environment]));
  const fingerprint = [...new Uint8Array(digest).slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { definition, environment, fingerprint };
}

function networkHosts(spec: SandboxSpec): string[] {
  const hosts: unknown = spec.network;
  if (!Array.isArray(hosts)) throw new ProviderError("rejected", "A sandbox needs a network policy.");
  const found = new Set<string>();
  for (const entry of hosts as unknown[]) {
    const host = typeof entry === "string" ? entry.trim().toLowerCase().replace(/\.$/, "") : "";
    const labels = host.split(".");
    if (
      labels.length < 2 ||
      !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /^\d+$/.test(labels.at(-1) ?? "")
    ) {
      throw new ProviderError("rejected", "The network policy accepts only exact hostnames.");
    }
    found.add(host);
  }
  if (found.size > MAX_NETWORK_ENTRIES) {
    throw new ProviderError("rejected", `The network policy accepts at most ${MAX_NETWORK_ENTRIES} hosts.`);
  }
  return [...found].sort();
}

function processDirectory(name: string): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(name)) throw new ProviderError("rejected", "The process name is not valid.");
  // Not in /tmp, which builds sometimes empty.
  return `/var/lib/farcast/${name}`;
}

/** The messages of one TaskExecStdinWriteStream call: where to write, the data, then the end of the file. */
function stdinStream(source: ReadableStreamDefaultReader<Uint8Array>, size: number, target: Uint8Array<ArrayBuffer>) {
  let sent = 0;
  let problem: string | null = null;
  const stop = (message: string): never => {
    problem = message;
    throw new Error(message);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame(encode([1, target])));
    },
    async pull(controller) {
      const { done, value } = await source.read().catch(() => stop("the source of the upload broke off"));
      if (!done) {
        sent += value.byteLength;
        if (sent > size) stop("the upload is larger than its declared size");
        for (let at = 0; at < value.byteLength; at += UPLOAD_CHUNK_BYTES) {
          controller.enqueue(frame(encode([2, new Uint8Array(value.subarray(at, at + UPLOAD_CHUNK_BYTES))])));
        }
        // A pull that adds nothing is not repeated.
        if (value.byteLength === 0) controller.enqueue(frame(encode([2, new Uint8Array()])));
        return;
      }
      if (sent !== size) stop("the upload is smaller than its declared size");
      controller.enqueue(frame(encode([3, encode()])));
      controller.close();
    },
  });
  return { body, problem: () => problem };
}

/** How many bytes remain when a character that is cut off at the end is left for the next page. */
function completeUtf8(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.byteLength); back += 1) {
    const byte = bytes[bytes.byteLength - back] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? bytes.byteLength - back : bytes.byteLength;
  }
  return bytes.byteLength;
}

async function last(messages: AsyncGenerator<Message, void>): Promise<Message> {
  let found: Message | null = null;
  for await (const message of messages) found = message;
  if (!found) throw new RpcError(Code.INTERNAL, "the answer is empty");
  return found;
}

function isCode(error: unknown, code: number): error is RpcError {
  return error instanceof RpcError && error.code === code;
}

function isRefused(error: unknown): boolean {
  return isCode(error, Code.UNAUTHENTICATED) || isCode(error, Code.PERMISSION_DENIED);
}

/** From a sandbox's own host, a refused token says nothing about the user's key, and a refused state can pass. */
function fromSandbox(error: unknown): unknown {
  if (isRefused(error)) {
    return new ProviderError("retryable", "The Modal sandbox refused its access token.");
  }
  if (isCode(error, Code.FAILED_PRECONDITION) && !error.message.includes(FORGOTTEN)) return new RpcError(Code.UNAVAILABLE, error.message);
  return error;
}

function jwtExpiry(token: string): number {
  try {
    const claims: unknown = JSON.parse(atob((token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof claims === "object" && claims !== null && "exp" in claims && typeof claims.exp === "number") return claims.exp * 1000;
  } catch {}
  return Date.now() + 2 * TOKEN_MARGIN;
}

function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(new RpcError(Code.CANCELLED, "the request was aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, milliseconds);
    if (signal.aborted) aborted();
    else signal.addEventListener("abort", aborted, { once: true });
  });
}
