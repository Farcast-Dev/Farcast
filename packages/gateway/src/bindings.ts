import type { GatewayProviderSecret } from "../../core/src/gateway-protocol.ts";

// Structural subset of the Workers runtime, so this package needs no Workers types.

export type SqlValue = string | number | null;

export interface DurableStorage {
  sql: { exec(query: string, ...bindings: SqlValue[]): { toArray(): Record<string, SqlValue>[] } };
  transactionSync<T>(run: () => T): T;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableState {
  storage: DurableStorage;
  waitUntil(promise: Promise<unknown>): void;
}

export interface SnapshotBucket {
  put(key: string, body: ReadableStream<Uint8Array>, options: { sha256: string }): Promise<{ size: number } | null>;
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  delete(key: string): Promise<void>;
}

export interface GatewayStub {
  fetch(request: Request): Promise<Response>;
}

export interface GatewayNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): GatewayStub;
}

export interface Env extends Partial<Record<GatewayProviderSecret, string>> {
  GATEWAY: GatewayNamespace;
  SNAPSHOTS: SnapshotBucket;
  /** Lowercase hex SHA-256 of the admin token. */
  ADMIN_TOKEN_HASH: string;
  GATEWAY_VERSION: string;
}
