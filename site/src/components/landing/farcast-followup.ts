// A follow-up as a sequence diagram: you send a note, codex resumes and pushes a new commit, and farcast pull
// checks it out. Adapted from ASCII Magic's "sequence-diagram" piece (ascii-magic-art, MIT, Copyright (c) 2026 ASCII Magic).
import { clamp, Grid, palette } from "ascii-magic-art/lib/kit.js";

export const meta = {
  name: "Farcast follow-up",
  cols: 64,
  rows: 20,
  fps: 24,
  // 0 text, 1 muted, 2 faint, 3 agy, 4 codex and ok, 5 claude, 6 warning, 8 white, 9 you, a Farcast blue, b lines
  palette: palette(["#e6edf3", "#8b949e", "#30363d", "#79c0ff", "#7ee787", "#ffa657", "#ff7b72", "#d2a8ff", "#ffffff", "#56d4dd", "#4a83f7", "#6e7681"]),
};

// name, colour, lifeline x
const PARTS: [string, string, number][] = [
  ["you", "9", 2],
  ["farcast", "a", 22],
  ["codex cloud", "4", 34],
  ["artifacts", "b", 47],
  ["worktree", "8", 59],
];

// from, to, dashed reply, label pieces [x, text]
const MSGS: [number, number, boolean, [number, string][]][] = [
  [0, 1, false, [[3, 'followup "IP+email"']]],
  [1, 2, false, [[23, "exec resume"]]],
  [2, 2, false, [[23, "edit + test"]]],
  [2, 3, false, [[35, "push 4be19c2"]]],
  [0, 1, false, [[6, "farcast pull"]]],
  [1, 3, false, [[35, "fetch result"]]],
  [3, 1, true, [[37, "4be19c2"]]],
  [1, 4, false, [[23, "checked out"], [50, "4be19c2"]]],
];

export default function create() {
  const { cols, rows } = meta;
  const g = new Grid(cols, rows);
  const START = 0.5, STEP = 1.6, FLY = 0.7;
  const LOOP = START + MSGS.length * STEP + 2.5;
  const x = (i: number) => PARTS[i]![2];
  return (t: number) => {
    g.clear();
    const lt = t % LOOP;
    const cur = Math.floor((lt - START) / STEP);
    const done = cur >= MSGS.length;
    const live = !done && cur >= 0 ? MSGS[cur] : undefined;
    const finished = done || (cur === MSGS.length - 1 && lt - START - cur * STEP >= FLY);
    const on = (i: number) => !!live && (live[0] === i || live[1] === i);
    // lifelines and headers
    PARTS.forEach(([name, co, px], i) => {
      for (let y = 3; y < rows - 1; y++) g.set(px, y, on(i) ? "┃" : "┊", on(i) ? co : "2");
      const w = name.length + 2, bx = px - Math.floor(w / 2);
      const lit = on(i) || (i === 4 && finished);
      g.box(bx, 0, w, 3, lit ? "heavy" : "round", lit ? (i === 4 ? "4" : co) : "b");
      g.text(bx + 1, 1, name, lit ? "8" : co);
    });
    // messages, one by one; older ones dim to muted
    for (let i = 0; i <= Math.min(cur, MSGS.length - 1); i++) {
      const [f, to, dash, labels] = MSGS[i]!;
      const y = 4 + i * 2;
      const active = i === cur;
      const last = i === MSGS.length - 1;
      const prog = active ? clamp((lt - START - i * STEP) / FLY) : 1;
      const co = last && finished ? "4" : active ? PARTS[f]![1] : "1";
      const lco = last && finished ? "4" : active ? "8" : "1";
      if (f === to) {
        // self note: a small loop beside the lifeline
        const px = x(f);
        if (prog > 0.2) g.text(px + 1, y - 1, "─╮", co);
        if (prog > 0.6) g.text(px + 1, y, "◀╯", co);
        if (prog > 0.4) for (const [lx, s] of labels) g.text(lx, y - 1, s, active ? "4" : lco);
        continue;
      }
      const x0 = x(f), x1 = x(to), dir = Math.sign(x1 - x0);
      const len = Math.abs(x1 - x0) - 1;
      const n = Math.round(len * prog);
      for (let k = 1; k <= n; k++) g.set(x0 + dir * k, y, dash ? "╌" : "─", co);
      if (n >= 1) g.set(x0 + dir * n, y, prog < 1 ? "●" : dir > 0 ? "▶" : "◀", co);
      if (prog > 0.35) for (const [lx, s] of labels) g.text(lx, y - 1, s, lco);
    }
    g.text(1, rows - 1, "the agent keeps its context; you get a new commit", "b");
    return g.frame();
  };
}
