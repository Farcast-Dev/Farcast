import { Database } from "bun:sqlite";
import type { DurableState, DurableStorage, SnapshotBucket, SqlValue } from "../src/bindings.ts";

/** Survives a crash. `connect` gives each Durable Object instance its own handle, which a crash cuts off. */
export class FakeDisk {
  readonly db = new Database(":memory:");
  alarmAt: number | null = null;
  setAlarmError: Error | null = null;
  private readonly background = new Set<Promise<unknown>>();

  /** Waits for work that the alarm left running. */
  async settle(): Promise<void> {
    while (this.background.size) await Promise.all(this.background);
  }

  connect(): { state: DurableState; cut: () => void } {
    let alive = true;
    const check = () => {
      if (!alive) throw new Error("This instance has crashed.");
    };
    const storage: DurableStorage = {
      sql: {
        exec: (query: string, ...bindings: SqlValue[]) => {
          check();
          let rows: Record<string, SqlValue>[] = [];
          if (!bindings.length && query.includes(";")) this.db.exec(query);
          else rows = this.db.query<Record<string, SqlValue>, SqlValue[]>(query).all(...bindings);
          return { toArray: () => rows };
        },
      },
      transactionSync: <T>(run: () => T): T => {
        check();
        return this.db.transaction(run)();
      },
      setAlarm: async (time) => {
        check();
        if (this.setAlarmError) throw this.setAlarmError;
        this.alarmAt = time;
      },
      deleteAlarm: async () => {
        check();
        this.alarmAt = null;
      },
    };
    const waitUntil = (work: Promise<unknown>) => {
      this.background.add(work);
      void work.finally(() => this.background.delete(work));
    };
    return { state: { storage, waitUntil }, cut: () => { alive = false; } };
  }
}

export class FakeBucket implements SnapshotBucket {
  readonly objects = new Map<string, Uint8Array<ArrayBuffer>>();
  putError: Error | null = null;
  deleteError: Error | null = null;
  duringPut: (() => Promise<void>) | null = null;

  async put(key: string, body: ReadableStream<Uint8Array>, options: { sha256: string }): Promise<{ size: number }> {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    await this.duringPut?.();
    if (this.putError) throw this.putError;
    if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== options.sha256)
      throw new Error("put: The SHA-256 checksum you specified did not match what we received. (10037)");
    this.objects.set(key, bytes);
    return { size: bytes.byteLength };
  }

  async get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null> {
    const bytes = this.objects.get(key);
    return bytes ? { body: new Blob([bytes]).stream(), size: bytes.byteLength } : null;
  }

  async delete(key: string): Promise<void> {
    if (this.deleteError) throw this.deleteError;
    this.objects.delete(key);
  }
}
