"use client";

import { useSyncExternalStore } from "react";

const QUERY = "(prefers-reduced-motion: reduce)";

function subscribe(onChange: () => void) {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

const getSnapshot = () => window.matchMedia(QUERY).matches;
// The server can't know the setting, so it renders the moving version.
const getServerSnapshot = () => false;

// Whether the visitor asked for reduced motion. While the page hydrates it answers "no", as the server did,
// then switches; motion's own useReducedMotion answers straight away, so anything rendered from it differs
// from the server's HTML for these visitors and React throws the page away to re-render it.
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

