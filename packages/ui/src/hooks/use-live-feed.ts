import * as React from "react";
import { EMPTY_LIVE_SNAPSHOT, createLiveFeed, type LiveFeed, type LiveFeedState } from "@/lib/live-feed";

const IDLE_STATE: LiveFeedState = { snapshot: EMPTY_LIVE_SNAPSHOT, sseState: "connecting", error: null };
const IDLE_FEED: LiveFeed = { subscribe: () => () => {}, getState: () => IDLE_STATE };

export function useLiveFeed(enabled: boolean, runId: string | null): LiveFeedState {
  const feed = React.useMemo(() => (enabled ? createLiveFeed(runId) : IDLE_FEED), [enabled, runId]);
  return React.useSyncExternalStore(feed.subscribe, feed.getState, () => IDLE_STATE);
}
