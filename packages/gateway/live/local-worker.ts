/**
 * Entry for local-e2e.ts only, never deployed. It is the product Worker with two additions:
 * the Daytona origin points at a local fake, and `/__live/*` exposes what tests cannot see from outside.
 */
import type { DurableState, Env } from "../src/bindings.ts";
import { createDaytonaProvider } from "../src/daytona.ts";
import product, { Gateway as ProductGateway } from "../src/index.ts";

interface LiveEnv extends Env {
  FAKE_DAYTONA: string;
}
type LiveState = DurableState & { storage: { getAlarm(): Promise<number | null> } };

const DAYTONA = "https://api.daytona.com";

export class Gateway extends ProductGateway {
  constructor(private readonly live: LiveState, env: LiveEnv) {
    const send = (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (!target.startsWith(`${DAYTONA}/`)) throw new Error(`Unexpected origin: ${target}`);
      return fetch(env.FAKE_DAYTONA + target.slice(DAYTONA.length), init);
    };
    super(live, env, {
      // The product waits 90 seconds. A shorter wait tests the same recovery sooner.
      leaseMs: 25_000,
      providers: { daytona: createDaytonaProvider({ apiKey: env.DAYTONA_API_KEY ?? "", fetch: send as typeof fetch }) },
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/__live/drop-alarm") await this.live.storage.deleteAlarm();
    if (pathname.startsWith("/__live/")) return Response.json({ alarm: await this.live.storage.getAlarm() });
    return super.fetch(request);
  }
}

export default {
  async fetch(request: Request, env: LiveEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/__live/r2-wrong-hash") {
      const body = new Response("not the hash").body as ReadableStream<Uint8Array>;
      const error: unknown = await env.SNAPSHOTS.put("live/wrong-hash", body, { sha256: "0".repeat(64) }).then(() => null, (reason: unknown) => reason);
      return Response.json({ error: error instanceof Error ? `${error.name}: ${error.message}` : null });
    }
    if (pathname.startsWith("/__live/")) return env.GATEWAY.get(env.GATEWAY.idFromName("gateway")).fetch(request);
    return product.fetch(request, env);
  },
  scheduled: (event: unknown, env: LiveEnv) => product.scheduled(event, env),
};
