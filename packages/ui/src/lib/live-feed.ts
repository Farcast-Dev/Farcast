import type { MonitorSnapshot } from "@/types";

export type SseState = "connecting" | "connected" | "disconnected";

export interface LiveFeedState {
  snapshot: MonitorSnapshot;
  sseState: SseState;
  error: string | null;
}

export interface LiveFeed {
  subscribe: (listener: () => void) => () => void;
  getState: () => LiveFeedState;
}

const FEED_UNAVAILABLE =
  "Local Farcast feed unavailable. Start `farcast ui` or switch to Demo replay.";

export const EMPTY_LIVE_SNAPSHOT: MonitorSnapshot = {
  thread: "Connecting to Farcast…",
  activeRunId: null,
  runs: [],
  agents: [],
  events: [],
  invocations: [],
  updatedAt: 0,
  dbPath: "",
};

function isValidSnapshot(value: unknown): value is MonitorSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<MonitorSnapshot>;
  return (
    typeof candidate.updatedAt === "number" &&
    Array.isArray(candidate.agents) &&
    Array.isArray(candidate.events) &&
    Array.isArray(candidate.runs) &&
    Array.isArray(candidate.invocations)
  );
}

// The last snapshot any feed received, so switching runs keeps showing data until the new one arrives.
let lastSnapshot = EMPTY_LIVE_SNAPSHOT;

// The local `farcast ui` server's snapshot: an SSE stream, polled every 5s while the stream is down. It connects
// with its first subscriber and closes with its last, so React owns no fetch or timer.
export function createLiveFeed(runId: string | null): LiveFeed {
  const query = runId ? `?runId=${encodeURIComponent(runId)}` : "";
  const listeners = new Set<() => void>();
  let state: LiveFeedState = { snapshot: lastSnapshot, sseState: "connecting", error: null };
  let disconnect: (() => void) | null = null;

  const update = (patch: Partial<LiveFeedState>) => {
    state = { ...state, ...patch };
    lastSnapshot = state.snapshot;
    for (const listener of listeners) listener();
  };

  const connect = () => {
    let closed = false;
    const controller = new AbortController();

    const fetchOnce = async () => {
      try {
        const res = await fetch(`/api/status${query}`, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload: unknown = await res.json();
        if (!isValidSnapshot(payload)) throw new Error("Invalid snapshot payload");
        if (!closed) update({ snapshot: payload, error: null });
      } catch {
        if (!closed) update({ error: FEED_UNAVAILABLE });
      }
    };

    const onSnapshot = (event: MessageEvent<string>) => {
      try {
        const payload: unknown = JSON.parse(event.data);
        if (!closed && isValidSnapshot(payload)) {
          update({ snapshot: payload, sseState: "connected", error: null });
        }
      } catch {
        // Ignore malformed event payloads.
      }
    };

    void fetchOnce();
    const source = typeof EventSource === "undefined" ? null : new EventSource(`/api/stream${query}`);
    source?.addEventListener("open", () => !closed && update({ sseState: "connected", error: null }));
    source?.addEventListener("error", () => !closed && update({ sseState: "disconnected" }));
    source?.addEventListener("snapshot", onSnapshot);

    const poll = window.setInterval(() => {
      if (!source || source.readyState !== EventSource.OPEN) void fetchOnce();
    }, 5000);

    return () => {
      closed = true;
      controller.abort();
      source?.close();
      window.clearInterval(poll);
    };
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      disconnect ??= connect();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          disconnect?.();
          disconnect = null;
        }
      };
    },
    getState: () => state,
  };
}
