import type { Env, GatewayStub } from "./bindings.ts";
import type { UploadReservation } from "./gateway.ts";
import { GatewayError, errorResponse, notFound, text, json, wantsText } from "./http.ts";

export { Gateway } from "./gateway.ts";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const { pathname } = new URL(request.url);
      if (!/^\/(?:v1|admin)\//.test(pathname)) throw notFound();
      const upload = request.method === "PUT" ? /^\/v1\/uploads\/([0-9a-f]{64})$/.exec(pathname)?.[1] : undefined;
      return upload ? await storeSnapshot(request, env, upload) : await gateway(env).fetch(request);
    } catch (error) {
      return errorResponse(error, request);
    }
  },

  async scheduled(_event: unknown, env: Env): Promise<void> {
    await internal(gateway(env), "tick");
  },
};

function gateway(env: Env): GatewayStub {
  return env.GATEWAY.get(env.GATEWAY.idFromName("gateway"));
}

function internal(stub: GatewayStub, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return stub.fetch(new Request(`https://gateway/internal/${path}`, { method: "POST", headers }));
}

/**
 * The body goes straight to R2. If the Worker dies before the commit, the reservation expires after
 * an hour and the Durable Object deletes the object and refunds the quota.
 */
async function storeSnapshot(request: Request, env: Env, sha256: string): Promise<Response> {
  const stub = gateway(env);
  const size = request.headers.get("content-length") ?? "";
  const reserved = await internal(stub, `uploads/reserve/${sha256}`, {
    Authorization: request.headers.get("authorization") ?? "",
    Accept: request.headers.get("accept") ?? "",
    "X-Upload-Length": size,
  });
  if (!reserved.ok) return reserved;
  const { reservation } = (await reserved.json()) as { reservation: UploadReservation | null };
  if (!reservation) {
    // Cancelling the body would reset the connection before the client reads the answer.
    await request.body?.pipeTo(new WritableStream());
    return stored(request, sha256, 200);
  }

  try {
    if (!request.body) throw new GatewayError("invalid", "The request has no body.");
    const object = await env.SNAPSHOTS.put(reservation.key, request.body, { sha256 });
    if (object?.size !== Number(size)) throw new GatewayError("invalid", "The body does not match Content-Length.");
  } catch (error) {
    // If the release is lost too, the reservation's expiry does the same.
    await internal(stub, `uploads/release/${reservation.id}`).catch(() => undefined);
    if (error instanceof GatewayError) throw error;
    if (error instanceof Error && /sha-?256|digest|checksum/i.test(error.message))
      throw new GatewayError("invalid", "The body does not match the SHA-256 in the path.");
    throw new GatewayError("unavailable", "The snapshot could not be stored. Upload it again.");
  }

  const committed = await internal(stub, `uploads/commit/${reservation.id}`);
  if (committed.ok) return stored(request, sha256, 201);
  // Only a conflict proves that the row will never point to this object. After any other failure the row
  // may be stored, and otherwise the reservation's expiry deletes the object.
  if (committed.status === 409) await env.SNAPSHOTS.delete(reservation.key);
  throw new GatewayError("unavailable", "The upload was not confirmed. Upload it again.");
}

function stored(request: Request, sha256: string, status: number): Response {
  return wantsText(request) ? text(`source=${sha256}\n`, status) : json({ source: sha256 }, status);
}
