import * as React from "react";

function subscribe(listener: () => void) {
  const timer = window.setInterval(listener, 1000);
  return () => window.clearInterval(timer);
}

// The current time, rounded to the second, for live timers and the demo replay.
export function useNow(): number {
  return React.useSyncExternalStore(subscribe, () => Math.floor(Date.now() / 1000) * 1000, () => 0);
}
