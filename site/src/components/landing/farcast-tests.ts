// A flaky test rerun 200 times on main, then 200 times in the worktree of the attempt you picked.
// Adapted from ASCII Magic's "test-runner-dots" piece (ascii-magic-art, MIT, Copyright (c) 2026 ASCII Magic).
import { clamp, Grid, palette } from "ascii-magic-art/lib/kit.js";

export const meta = {
  name: "Farcast tests",
  cols: 64,
  rows: 20,
  fps: 24,
  // 0 text, 1 muted, 2 faint, 3 agy, 4 codex and ok, 5 claude, 6 warning, 8 white, 9 you, a Farcast blue, b lines
  palette: palette(["#e6edf3", "#8b949e", "#30363d", "#79c0ff", "#7ee787", "#ffa657", "#ff7b72", "#d2a8ff", "#ffffff", "#56d4dd", "#4a83f7", "#6e7681"]),
};

const RUNS = 200, PER_ROW = 50;
const FAILS = new Set([14, 47, 83, 120, 158, 191]);
const CMD = "bun test e2e/checkout --rerun-each 200";
const LOOP = 16.5, TYPE = 0.9, STEP = 0.02;

// prompt, first row, start time, failures shown
const BLOCKS: [string, number, number, boolean][] = [
  ["~/acme/api (main) $ ", 1, 0.3, true],
  ["worktree 7f3a-codex $ ", 9, 6.7, false],
];

export default function create() {
  const { cols, rows } = meta;
  const g = new Grid(cols, rows);
  const RUN = RUNS * STEP;
  return (t: number) => {
    g.clear();
    const lt = t % LOOP;
    let cursor: [number, number] | null = null;
    for (const [prompt, y, t0, flaky] of BLOCKS) {
      if (lt < t0) break;
      cursor = null;
      g.text(1, y, prompt, "9");
      const typed = Math.floor(clamp((lt - t0) / TYPE) * CMD.length);
      g.text(1 + prompt.length, y, CMD.slice(0, typed), "0");
      if (typed < CMD.length) {
        cursor = [1 + prompt.length + typed, y];
        continue;
      }
      const start = t0 + TYPE + 0.3;
      const done = Math.floor(clamp((lt - start) / RUN) * RUNS);
      let failed = 0;
      for (let i = 0; i < done; i++) {
        const fail = flaky && FAILS.has(i);
        if (fail) failed++;
        g.set(2 + (i % PER_ROW), y + 2 + Math.floor(i / PER_ROW), fail ? "F" : ".", fail ? "6" : "4");
      }
      if (done < RUNS) {
        const row = y + 2 + Math.floor(done / PER_ROW);
        g.text(54, row, String(done).padStart(3) + "/" + RUNS, failed ? "6" : "1");
        continue;
      }
      g.text(54, y + 5, RUNS + "/" + RUNS, failed ? "6" : "1");
      if (lt < start + RUN + 0.2) continue;
      const s = y + 6;
      g.text(1, s, RUNS + " runs", "0");
      g.text(11, s, RUNS - failed + " passed", "4");
      g.text(23, s, failed + " failed", failed ? "6" : "4");
      g.text(33, s, flaky ? "in 41.8s" : "in 40.6s", "1");
      cursor = [1, s + 2];
      if (!flaky && lt >= start + RUN + 0.8) {
        g.text(1, s + 2, "picked attempt is clean", "4");
        g.text(25, s + 2, "→", "1");
        g.text(27, s + 2, "farcast ship 7f3a --agent codex", "a");
        cursor = null;
      }
    }
    if (cursor && Math.floor(lt * 3) % 2 === 0) g.set(cursor[0], cursor[1], "_", "0");
    g.text(1, rows - 1, "same command, every worktree, as often as you like", "b");
    return g.frame();
  };
}
