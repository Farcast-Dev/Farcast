/**
 * Throwaway Worker for modal-check.ts. It runs the real Modal adapter in a Durable Object, because
 * Cloudflare turns gRPC-Web into gRPC only for a deployed Worker. Every route needs a random bearer token.
 */
import { createModalProvider } from "../src/modal.ts";
import { call, encode, type Message } from "../src/modal-rpc.ts";
import { ProviderError, type ProcessSpec, type SandboxProvider, type SandboxSpec } from "../src/provider.ts";

interface Env {
  APP: string;
  VERSION: string;
  BEARER_HASH?: string;
  MODAL_TOKEN?: string;
  BOX: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
}

export interface WorkerCall {
  method: keyof SandboxProvider | "uploadGenerated" | "stopApp";
  sandboxId?: string;
  spec?: SandboxSpec;
  process?: ProcessSpec;
  jobId?: string;
  name?: string;
  cursor?: string | null;
  alias?: string;
  reference?: string;
  path?: string;
  size?: number;
  wrongKey?: boolean;
}
export type Reply = { ms: number; requests: number } & ({ value: unknown } | { error: { kind: string; message: string } });

const CALL_LIMIT = 80_000;

async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function allowed(request: Request, env: Env): Promise<boolean> {
  if (!env.BEARER_HASH || env.BEARER_HASH.length !== 64) return false;
  const given = await sha256(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
  let difference = 0;
  for (let index = 0; index < 64; index += 1) difference |= given.charCodeAt(index) ^ env.BEARER_HASH.charCodeAt(index);
  return difference === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!(await allowed(request, env))) return new Response("Unauthorized", { status: 401 });
    if (!env.MODAL_TOKEN) return new Response("Not ready", { status: 503 });
    // Two objects are two adapter instances, so the second has no memory of the first.
    return env.BOX.get(env.BOX.idFromName(`${env.VERSION}-${new URL(request.url).pathname}`)).fetch(request);
  },
};

export class Box {
  private requests = 0;
  private readonly provider: SandboxProvider;

  constructor(_state: unknown, private readonly env: Env) {
    this.provider = this.create(env.MODAL_TOKEN ?? "");
  }

  private readonly send = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.requests += 1;
    return fetch(url, init);
  };

  private create(apiKey: string): SandboxProvider {
    return createModalProvider({ apiKey, appName: this.env.APP, fetch: this.send as typeof fetch });
  }

  async fetch(request: Request): Promise<Response> {
    const input = (await request.json()) as WorkerCall;
    const before = this.requests;
    const started = Date.now();
    let result: { value: unknown } | { error: { kind: string; message: string } };
    try {
      result = { value: (await this.run(input, AbortSignal.timeout(CALL_LIMIT))) ?? null };
    } catch (error) {
      result = { error: { kind: error instanceof ProviderError ? error.kind : "bug", message: error instanceof Error ? error.message : "?" } };
    }
    // The count is only exact when calls do not overlap.
    return Response.json({ ms: Date.now() - started, requests: this.requests - before, ...result } satisfies Reply);
  }

  private async run(input: WorkerCall, signal: AbortSignal): Promise<unknown> {
    const { sandboxId = "", name = "", jobId = "" } = input;
    const provider = input.wrongKey ? this.create("ak-wrongwrongwrongwrong:as-wrongwrongwrongwrong") : this.provider;
    switch (input.method) {
      case "verify":
        return provider.verify(signal);
      case "prepareImage":
        return provider.prepareImage(input.alias ?? "", input.reference ?? "", signal);
      case "create":
        return provider.create(input.spec as SandboxSpec, signal);
      case "status":
        return provider.status(sandboxId, input.spec as SandboxSpec, signal);
      case "findByJob":
        return provider.findByJob(jobId, signal);
      case "start":
        return provider.start(sandboxId, input.process as ProcessSpec, signal);
      case "inspect":
        return provider.inspect(sandboxId, name, signal);
      case "logs":
        return provider.logs(sandboxId, name, input.cursor ?? null, signal);
      case "destroy":
        return provider.destroy(sandboxId, signal);
      case "isGone":
        return provider.isGone(sandboxId, signal);
      case "uploadGenerated":
        return this.upload(sandboxId, input.path ?? "", input.size ?? 0, signal);
      case "stopApp":
        return this.stopApp(signal);
      case "upload":
        throw new Error("Use uploadGenerated.");
    }
  }

  /** Makes the bytes while they are sent, like a stream from R2, and returns their hash. */
  private async upload(sandboxId: string, path: string, size: number, signal: AbortSignal): Promise<string> {
    const { DigestStream } = crypto as unknown as {
      DigestStream: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };
    };
    const digest = new DigestStream("SHA-256");
    const writer = digest.getWriter();
    let left = size;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (left === 0) {
          await writer.close();
          return controller.close();
        }
        const part = crypto.getRandomValues(new Uint8Array(Math.min(left, 65_536)));
        left -= part.byteLength;
        await writer.write(part);
        controller.enqueue(part);
      },
    });
    await this.provider.upload(sandboxId, path, body, size, signal);
    return hex(await digest.digest);
  }

  /** The adapter never stops its app, so the check does it here. Returns the state, where 5 is stopped. */
  private async stopApp(signal: AbortSignal): Promise<number> {
    const [id = "", secret = ""] = (this.env.MODAL_TOKEN ?? "").split(":");
    const headers: Record<string, string> = {
      "x-modal-client-type": "8", "x-modal-client-version": "1.0.0", "x-modal-token-id": id, "x-modal-token-secret": secret,
    };
    const one = async (method: string, body: Uint8Array<ArrayBuffer>): Promise<Message> => {
      const url = `https://api.modal.com/modal.client.ModalClient/${method}`;
      for await (const message of call((target, init) => fetch(target, init), { url, headers, body, signal })) return message;
      throw new Error(`${method} gave no answer`);
    };
    headers["x-modal-auth-token"] = (await one("AuthTokenGet", encode())).string(1);
    const app = (await one("AppGetOrCreate", encode([1, this.env.APP], [3, 1]))).string(1);
    await one("AppStop", encode([1, app], [2, 1]));
    return (await one("AppGetLifecycle", encode([1, app]))).message(1).number(1);
  }
}
