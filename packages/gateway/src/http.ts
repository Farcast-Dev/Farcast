import type { GatewayErrorBody, GatewayErrorCode, GatewayJob } from "../../core/src/gateway-protocol.ts";

const STATUS: Record<GatewayErrorCode, number> = {
  unauthorized: 401,
  not_found: 404,
  invalid: 400,
  conflict: 409,
  limit: 429,
  too_large: 413,
  unavailable: 503,
};

export class GatewayError extends Error {
  constructor(
    readonly code: GatewayErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const unauthorized = () => new GatewayError("unauthorized", "Missing or invalid token.");
export const notFound = () => new GatewayError("not_found", "Not found.");

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

export function text(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8", ...headers } });
}

export function empty(): Response {
  return new Response(null, { status: 204, headers: HEADERS });
}

export function wantsText(request: Request): boolean {
  return (request.headers.get("accept") ?? "").toLowerCase().includes("text/plain");
}

function lines(fields: Record<string, string | number | null>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value ?? "").replace(/[\r\n]+/g, " ")}\n`)
    .join("");
}

export function errorResponse(error: unknown, request: Request): Response {
  const known = error instanceof GatewayError ? error : new GatewayError("unavailable", "The gateway failed. Try again.");
  const status = STATUS[known.code];
  if (wantsText(request)) return text(lines({ code: known.code, message: known.message }), status);
  return json({ error: { code: known.code, message: known.message } } satisfies GatewayErrorBody, status);
}

export function jobResponse(job: GatewayJob, request: Request, status = 200): Response {
  if (!wantsText(request)) return json(job, status);
  return text(
    lines({
      id: job.id,
      state: job.state,
      cleanup: job.cleanup,
      reason: job.reason,
      exit_code: job.steps.findLast((step) => step.exitCode !== null)?.exitCode ?? null,
      step: job.steps.filter((step) => step.startedAt !== null).length,
      steps: job.steps.length,
    }),
    status,
  );
}

/** `empty` stands for a missing body. The Workers runtime can give a request without one an empty stream. */
export async function readJson(request: Request, maxBytes: number, empty?: unknown): Promise<unknown> {
  const tooLarge = () => new GatewayError("too_large", `The request body is over ${maxBytes} bytes.`);
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  if (request.body) {
    // Leaving the loop early cancels the stream.
    for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw tooLarge();
      body += decoder.decode(chunk, { stream: true });
    }
  }
  if (size === 0 && empty !== undefined) return empty;
  try {
    return JSON.parse(body + decoder.decode());
  } catch {
    throw new GatewayError("invalid", "The request body is not valid JSON.");
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new GatewayError("invalid", "The request body must be a JSON object.");
  return value as Record<string, unknown>;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function bearerToken(request: Request): string {
  return /^Bearer ([\x21-\x7e]{1,512})$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
}

/** Compares two hex digests without an early exit. */
export function sameHash(actual: string, expected: string): boolean {
  if (actual.length !== 64 || expected.length !== 64) return false;
  let difference = 0;
  for (let index = 0; index < 64; index++) difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  return difference === 0;
}
