// `farcast compare` as animated ASCII: three attempts finish, their diff stats fill a table, the smallest
// passing change ships as a draft PR and the run is cleaned up. Adapted from ASCII Magic's "benchmark-table"
// piece (ascii-magic-art, MIT, Copyright (c) 2026 ASCII Magic).
import { clamp, Grid, palette } from "ascii-magic-art/lib/kit.js";

export const meta = {
  name: "Farcast compare",
  cols: 100,
  rows: 18,
  fps: 24,
  // 0 text, 1 muted, 2 faint, 3 agy, 4 codex and ok, 5 claude, 6 warning, 8 white, 9 you, a Farcast blue, b lines
  palette: palette(["#e6edf3", "#8b949e", "#30363d", "#79c0ff", "#7ee787", "#ffa657", "#ff7b72", "#d2a8ff", "#ffffff", "#56d4dd", "#4a83f7", "#6e7681"]),
};

// agent, colour, finishes at, files, added, removed, tests passed
const ROWS: [string, string, number, number, number, number, number][] = [
  ["claude", "5", 3.6, 5, 84, 12, 148],
  ["codex", "4", 2.4, 3, 41, 6, 148],
  ["agy", "3", 5.0, 7, 132, 40, 146],
];
const TESTS = 148;
const HEAD = ["agent", "status", "files", "+", "-", "tests", "diff", "worktree"];
const WIDTHS = [6, 9, 5, 4, 4, 7, 16, 20];
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const LOOP = 17, COUNT = 0.8, PICK = 6.4, SHIP = 7.6, CLEAN = 11.2;
const MAXLINES = Math.max(...ROWS.map(([, , , , add, del]) => add + del));

export default function create() {
  const { cols, rows } = meta;
  const g = new Grid(cols, rows);
  const X0 = 2;
  // left edge of each cell's content
  const xs: number[] = [];
  let x = X0 + 2;
  for (const w of WIDTHS) {
    xs.push(x);
    x += w + 3;
  }
  const X1 = x - 2;
  const border = (y: number, l: string, m: string, r: string) => {
    g.hline(X0, X1, y, "─", "b");
    g.set(X0, y, l, "b");
    g.set(X1, y, r, "b");
    xs.slice(1).forEach((cx) => g.set(cx - 2, y, m, "b"));
  };
  const cell = (i: number, y: number, s: string, co: string, right = false) =>
    g.text(xs[i]!, y, right ? s.padStart(WIDTHS[i]!) : s, co);
  // a command typed at ~40 chars/s from time t0
  const cmd = (y: number, t0: number, lt: number, s: string) => {
    if (lt < t0) return false;
    g.text(1, y, "$", "9");
    g.text(3, y, s.slice(0, Math.floor((lt - t0) * 40)), "0");
    if (lt - t0 < s.length / 40 + 0.3 && Math.floor(lt * 4) % 2 === 0) g.set(3 + Math.min(s.length, Math.floor((lt - t0) * 40)), y, "█", "1");
    return lt - t0 >= s.length / 40 + 0.3;
  };
  return (t: number) => {
    g.clear();
    const lt = t % LOOP;
    if (!cmd(0, 0.1, lt, "farcast compare 7f3a")) return g.frame();
    g.text(26, 0, "acme/api · base main · 3 attempts", "1");
    // the table
    border(1, "┌", "┬", "┐");
    border(3, "├", "┼", "┤");
    border(7, "└", "┴", "┘");
    [2, 4, 5, 6].forEach((y) => {
      g.set(X0, y, "│", "b");
      xs.forEach((cx, i) => g.set(cx + WIDTHS[i]! + 1, y, "│", "b"));
    });
    HEAD.forEach((h, i) => cell(i, 2, h, "1", i >= 2 && i <= 5));
    const picked = lt >= PICK;
    ROWS.forEach(([name, co, end, files, add, del, pass], r) => {
      const y = 4 + r;
      const win = picked && name === "codex";
      if (win) g.set(0, y, "▶", "4");
      cell(0, y, name, co);
      if (lt < end) {
        cell(1, y, "running " + SPIN[Math.floor(lt * 14 + r * 3) % SPIN.length], "a");
        [2, 3, 4, 5].forEach((i) => cell(i, y, "·", "2", true));
        g.text(xs[6]!, y, "░".repeat(WIDTHS[6]!), "2");
        cell(7, y, "·", "2");
        return;
      }
      const f = clamp((lt - end) / COUNT);
      const n = (v: number) => String(Math.round(v * f));
      cell(1, y, "pulled", win ? "4" : "0");
      cell(2, y, n(files), "0", true);
      cell(3, y, "+" + n(add), "4", true);
      cell(4, y, "-" + n(del), "6", true);
      const ok = Math.round(pass * f);
      cell(5, y, ok + "/" + TESTS, pass < TESTS && f >= 1 ? "6" : "0", true);
      const W = WIDTHS[6]!;
      const ga = Math.round((add / MAXLINES) * W * f), gd = Math.max(1, Math.round(((add + del) / MAXLINES) * W * f)) - ga;
      for (let k = 0; k < W; k++) g.set(xs[6]! + k, y, k < ga + gd ? "█" : "░", k < ga ? "4" : k < ga + gd ? "6" : "2");
      cell(7, y, ".farcast/7f3a-" + name, win ? "0" : "1");
    });
    if (lt < ROWS.reduce((m, row) => Math.max(m, row[2]), 0)) {
      const done = ROWS.filter((row) => row[2] <= lt).length;
      g.text(1, 8, `waiting for ${3 - done} of 3 attempts`, "1");
    } else if (picked) {
      g.text(1, 8, "▶ codex", "4");
      g.text(9, 8, "smallest change, all tests pass", "4");
      g.text(41, 8, "· agy fails 2 tests · claude touches 5 files", "1");
    } else g.text(1, 8, "3 of 3 attempts pulled", "1");
    // ship the winner
    if (cmd(10, SHIP, lt, "farcast ship 7f3a --agent codex")) {
      g.text(3, 11, "-> pushed farcast/7f3a-codex", "1");
      if (lt >= SHIP + 1.6) {
        g.text(3, 12, "-> draft PR #418 opened", "a");
        g.text(28, 12, "github.com/acme/api/pull/418", "4");
      }
    }
    // clean up
    if (cmd(14, CLEAN, lt, "farcast clean 7f3a") && lt >= CLEAN + 1) g.text(3, 15, "3 tokens revoked, 3 repos deleted", "1");
    g.text(1, rows - 1, "attempts are ordinary worktrees: git diff, your editor and your tests just work", "b");
    return g.frame();
  };
}
