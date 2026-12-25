/** Protobuf and gRPC-Web, reduced to what the Modal adapter sends and reads. */

export type FieldValue = string | number | boolean | Uint8Array<ArrayBuffer> | undefined;
type Raw = bigint | Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const FLAG_COMPRESSED = 0x01;
const FLAG_TRAILERS = 0x80;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export const Code = {
  OK: 0, CANCELLED: 1, UNKNOWN: 2, INVALID_ARGUMENT: 3, DEADLINE_EXCEEDED: 4, NOT_FOUND: 5, ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7, RESOURCE_EXHAUSTED: 8, FAILED_PRECONDITION: 9, ABORTED: 10, OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12, INTERNAL: 13, UNAVAILABLE: 14, DATA_LOSS: 15, UNAUTHENTICATED: 16,
} as const;

export class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** Numbers are varints. Repeat a pair for a repeated field. An undefined value is left out. */
export function encode(...fields: [number, FieldValue][]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const [field, value] of fields) {
    if (value === undefined) continue;
    if (typeof value === "number" || typeof value === "boolean") {
      parts.push(varint(field * 8), varint(Number(value)));
    } else {
      const bytes = typeof value === "string" ? encoder.encode(value) : value;
      parts.push(varint(field * 8 + 2), varint(bytes.byteLength), bytes);
    }
  }
  return concat(parts);
}

/** A `float` field, already encoded. Join it to other fields with `concat`. */
export function float(field: number, value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setFloat32(0, value, true);
  return concat([varint(field * 8 + 5), bytes]);
}

export function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function varint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("A varint must be a whole, positive number.");
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 128) {
    bytes.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return Uint8Array.from(bytes);
}

/** A decoded message. A missing field reads as its protobuf default. */
export class Message {
  private readonly fields = new Map<number, Raw[]>();

  constructor(bytes: Uint8Array<ArrayBuffer>) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 0;
    const read = (): bigint => {
      let value = 0n;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        const byte = bytes[at++];
        if (byte === undefined) break;
        value |= BigInt(byte & 127) << shift;
        if (byte < 128) return BigInt.asIntN(64, value);
      }
      throw new RpcError(Code.INTERNAL, "The response is not valid protobuf.");
    };
    while (at < bytes.byteLength) {
      const tag = Number(read());
      const wire = tag % 8;
      let value: Raw;
      if (wire === 0) {
        value = read();
      } else {
        const size = wire === 1 ? 8 : wire === 5 ? 4 : wire === 2 ? Number(read()) : -1;
        if (size < 0 || at + size > bytes.byteLength) throw new RpcError(Code.INTERNAL, "The response is not valid protobuf.");
        value = wire === 2 ? bytes.subarray(at, at + size) : wire === 1 ? view.getBigUint64(at, true) : BigInt(view.getUint32(at, true));
        at += size;
      }
      const field = Math.floor(tag / 8);
      this.fields.set(field, [...(this.fields.get(field) ?? []), value]);
    }
  }

  has(field: number): boolean {
    return this.fields.has(field);
  }

  number(field: number): number {
    const value = this.fields.get(field)?.at(-1);
    return typeof value === "bigint" ? Number(value) : 0;
  }

  bytes(field: number): Uint8Array<ArrayBuffer> {
    const value = this.fields.get(field)?.at(-1);
    return value instanceof Uint8Array ? value : new Uint8Array();
  }

  string(field: number): string {
    return new TextDecoder().decode(this.bytes(field));
  }

  message(field: number): Message {
    return new Message(this.bytes(field));
  }

  /** Every value of a repeated string or bytes field. */
  raw(field: number): Uint8Array<ArrayBuffer>[] {
    return (this.fields.get(field) ?? []).filter((value) => value instanceof Uint8Array);
  }

  messages(field: number): Message[] {
    return this.raw(field).map((value) => new Message(value));
  }
}

export interface RpcCall {
  url: string;
  headers: Record<string, string>;
  /** One message, or the messages of a client stream. */
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
  signal: AbortSignal;
}

export function frame(message: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5 + message.byteLength);
  new DataView(out.buffer).setUint32(1, message.byteLength);
  out.set(message, 5);
  return out;
}

/** Yields the response messages. Throws `RpcError` unless the call ends with status OK. */
export async function* call(send: (url: string, init: RequestInit) => Promise<Response>, request: RpcCall): AsyncGenerator<Message, void> {
  const { body, signal } = request;
  // `cf` makes a deployed Worker turn gRPC-Web into native gRPC. `duplex` is for Bun and Node.
  const init: RequestInit & { cf: { grpcWeb: "convert" }; duplex?: "half" } = {
    method: "POST",
    headers: { ...request.headers, "content-type": "application/grpc-web+proto", "x-grpc-web": "1", te: "trailers", "grpc-accept-encoding": "identity,gzip" },
    body: body instanceof Uint8Array ? frame(body) : body,
    redirect: "manual",
    signal,
    cf: { grpcWeb: "convert" },
    ...(body instanceof Uint8Array ? {} : { duplex: "half" }),
  };
  let response: Response;
  try {
    response = await send(request.url, init);
  } catch {
    throw new RpcError(Code.UNAVAILABLE, signal.aborted ? "the request was aborted" : "no response");
  }
  const reader = response.body?.getReader();
  let ended = false;
  try {
    // Without messages, the status can be in the headers.
    const early = response.headers.get("grpc-status");
    if (early !== null) checkStatus(early, response.headers.get("grpc-message"));
    if (response.status !== 200) throw new RpcError(Code.UNAVAILABLE, `HTTP ${response.status}`);
    if (!reader) throw new RpcError(Code.UNAVAILABLE, "the response is empty");

    const pending: Uint8Array[] = [];
    let buffered = 0;
    const take = async (size: number): Promise<Uint8Array<ArrayBuffer> | null> => {
      while (buffered < size) {
        const next = await reader.read().catch(() => {
          throw new RpcError(Code.UNAVAILABLE, signal.aborted ? "the request was aborted" : "the response broke off");
        });
        if (next.done) {
          ended = true;
          return null;
        }
        pending.push(next.value);
        buffered += next.value.byteLength;
      }
      const all = pending.length === 1 && pending[0] ? pending[0] : concat(pending);
      pending.length = 0;
      buffered = all.byteLength - size;
      if (buffered > 0) pending.push(all.subarray(size));
      return new Uint8Array(all.subarray(0, size));
    };

    for (;;) {
      const head = await take(5);
      if (!head) {
        if (early !== null && buffered === 0) return;
        throw new RpcError(Code.UNAVAILABLE, "the response broke off");
      }
      const flags = head[0] ?? 0;
      const size = new DataView(head.buffer).getUint32(1);
      if (size > MAX_FRAME_BYTES) throw new RpcError(Code.INTERNAL, "a response message is too large");
      let payload = await take(size);
      if (!payload) throw new RpcError(Code.UNAVAILABLE, "the response broke off");
      if (flags & FLAG_COMPRESSED) payload = await decompress(payload, response.headers.get("grpc-encoding"));
      if (flags & FLAG_TRAILERS) {
        const trailers = new Map(new TextDecoder().decode(payload).split("\r\n").map((line) => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()] as const;
        }));
        checkStatus(trailers.get("grpc-status") ?? String(Code.UNKNOWN), trailers.get("grpc-message") ?? null);
        return;
      }
      yield new Message(payload);
    }
  } finally {
    if (!ended) await reader?.cancel().catch(() => {});
  }
}

function checkStatus(status: string, message: string | null): void {
  if (status === "0") return;
  let text = message ?? "";
  try {
    text = decodeURIComponent(text);
  } catch {}
  const code = Number(status);
  throw new RpcError(Number.isInteger(code) ? code : Code.UNKNOWN, text);
}

async function decompress(bytes: Uint8Array<ArrayBuffer>, encoding: string | null): Promise<Uint8Array<ArrayBuffer>> {
  if (encoding !== "gzip" && encoding !== "deflate") throw new RpcError(Code.INTERNAL, "a response message has an unknown encoding");
  try {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(encoding))).arrayBuffer());
  } catch {
    throw new RpcError(Code.INTERNAL, "a response message could not be decompressed");
  }
}
