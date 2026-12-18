import { palette } from "ascii-magic-art/lib/kit.js";

// The animated terminals' ink, keyed "0".."b". The player paints a canvas and needs hex, so these are the site
// palette's tokens (styles.css) converted from oklch: dark-theme grays, the dark primary, and chart-2..5 and
// destructive for the agents and failures.
export const TERMINAL_PALETTE = palette([
  "#e5e6e9", // 0 text (light --muted)
  "#999ba0", // 1 muted (dark --muted-foreground)
  "#424345", // 2 faint (dark --input)
  "#c98500", // 3 agy (dark --chart-4)
  "#199e70", // 4 codex and ok (--chart-3)
  "#d95926", // 5 claude (--chart-2)
  "#ff5b5b", // 6 failure (dark --destructive)
  "#d55181", // 7 kiro (--chart-5)
  "#ffffff", // 8 white
  "#ffffff", // 9 you
  "#4591f7", // a Farcast (dark --primary)
  "#616368", // b lines (light --muted-foreground)
]);
