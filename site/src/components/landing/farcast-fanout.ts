// A Farcast run as animated ASCII: each task you start is copied to claude, codex and agy, and each agent
// works through its copies at its own pace. Adapted from ASCII Magic's "pubsub-fanout" piece
// (ascii-magic-art, MIT, Copyright (c) 2026 ASCII Magic).
import { clamp, Grid, palette } from "ascii-magic-art/lib/kit.js";

export const meta = {
  name: "Farcast fan-out",
  cols: 100,
  rows: 26,
  fps: 24,
  // 0 text, 1 muted, 2 faint, 3 agy, 4 codex and ok, 5 claude, 6 warning, 8 white, 9 you, a Farcast blue, b lines
  palette: palette(["#e6edf3", "#8b949e", "#30363d", "#79c0ff", "#7ee787", "#ffa657", "#ff7b72", "#d2a8ff", "#ffffff", "#56d4dd", "#4a83f7", "#6e7681"]),
};

// agent, seconds per task, colour, row of its box, logo
const AGENTS: [string, number, string, number, string][] = [
  ["claude cloud", 1.3, "5", 2, "/logos/claude-icon.svg"],
  ["codex cloud", 1.1, "4", 10, "/logos/codex-icon-dark.svg"],
  ["agy cloud", 1.7, "3", 18, "/logos/antigravity-icon.svg"],
];

// Each agent's logo, laid over the two blank cells at the start of its box title (the canvas draws text only).
export const logos = AGENTS.map(([, , , y, src]) => ({ src, col: 78, row: y, cells: 2 }));
const TASKS = [
  "rate-limit api",
  "flaky test",
  "pagination",
  "temporal dates",
  "rename tier",
  "retry jobs",
  "fix n+1 query",
  "csv export",
  "audit log",
  "split config",
  "dark mode",
  "bump deps",
];

export default function create() {
  const { cols, rows } = meta;
  const g = new Grid(cols, rows);
  const LOOP = 30, START = 1.6, FLY = 0.7, FIRST = 212;
  const tasks = TASKS.map((name, i) => ({ id: FIRST + i, name, tp: 0.5 + i * START }));
  // each agent works through its copies in order
  const sched = AGENTS.map(([, dur]) => {
    let free = 0;
    return tasks.map((task) => {
      const arrive = task.tp + 0.5 + FLY;
      const start = Math.max(arrive, free);
      free = start + dur;
      return { arrive, start, end: free };
    });
  });
  const BUSX = 62;
  const firstY = AGENTS[0][3] + 2, lastY = AGENTS[AGENTS.length - 1][3] + 2;
  return (t: number) => {
    g.clear();
    const lt = t % LOOP;
    // you, starting tasks
    const sending = tasks.some((task) => lt >= task.tp - 0.3 && lt < task.tp);
    g.box(1, 9, 18, 6, sending ? "heavy" : "round", "9");
    g.text(3, 10, "farcast start", "0");
    g.text(3, 11, "--agent all", "1");
    const last = tasks.filter((task) => task.tp <= lt).pop();
    g.text(3, 12, last ? "sent #" + last.id : "starting", "1");
    g.hline(19, 25, 12, "─", "b");
    // the run
    g.box(26, 7, 26, 11, "heavy", "a");
    g.text(28, 7, " run ", "a");
    g.text(28, 8, "acme/api", "0");
    g.text(28, 9, "base main · artifacts", "b");
    g.hline(28, 49, 10, "─", "2");
    tasks
      .filter((task) => task.tp + 0.5 <= lt)
      .slice(-6)
      .forEach((task, i) => {
        const y = 11 + i;
        const fresh = lt - (task.tp + 0.5) < 0.5;
        g.text(28, y, "#" + task.id, fresh ? "8" : "1");
        g.text(33, y, task.name, fresh ? "a" : "0");
        g.text(48, y, "x3", "b");
      });
    // fan out to the agents
    g.hline(52, BUSX, 12, "─", "b");
    g.vline(BUSX, firstY, lastY, "│", "b");
    AGENTS.forEach(([, , , y]) => g.hline(BUSX + 1, 74, y + 2, "─", "b"));
    g.set(BUSX, firstY, "┌", "b");
    g.set(BUSX, lastY, "└", "b");
    AGENTS.slice(1, -1).forEach(([, , , y]) => g.set(BUSX, y + 2, y + 2 === 12 ? "┼" : "├", "b"));
    if (!AGENTS.some(([, , , y]) => y + 2 === 12)) g.set(BUSX, 12, "┤", "b");
    for (const task of tasks) {
      // you -> run
      if (lt >= task.tp && lt < task.tp + 0.5) g.set(Math.round(19 + ((lt - task.tp) / 0.5) * 6), 12, "●", "9");
      // run -> one copy per agent
      const t0 = task.tp + 0.5;
      if (lt >= t0 && lt < t0 + FLY) {
        const f = (lt - t0) / FLY;
        AGENTS.forEach(([, , co, y]) => {
          const ty = y + 2;
          const L1 = BUSX - 52, L2 = Math.abs(ty - 12), L3 = 74 - BUSX;
          const d = f * (L1 + L2 + L3);
          let x: number, yy: number;
          if (d < L1) [x, yy] = [52 + d, 12];
          else if (d < L1 + L2) [x, yy] = [BUSX, 12 + Math.sign(ty - 12) * (d - L1)];
          else [x, yy] = [BUSX + (d - L1 - L2), ty];
          g.set(Math.round(x), Math.round(yy), "●", co);
        });
      }
    }
    // the agents
    let maxWait = 0;
    AGENTS.forEach(([name, dur, co, y], a) => {
      const S = sched[a]!;
      const working = S.findIndex((q) => q.start <= lt && q.end > lt);
      const waiting = S.filter((q) => q.arrive <= lt && q.start > lt).length;
      const done = S.filter((q) => q.end <= lt).length;
      maxWait = Math.max(maxWait, waiting);
      g.box(75, y, 24, 5, working >= 0 ? "heavy" : "round", working >= 0 ? co : "b");
      g.text(77, y, "    " + name + " ", co);
      g.text(77, y + 1, "queue", "1");
      for (let k = 0; k < 8; k++) g.set(83 + k * 2, y + 1, k < waiting ? "■" : "·", k < waiting ? (waiting > 3 ? "6" : co) : "2");
      if (working >= 0) {
        const q = S[working]!, f = clamp((lt - q.start) / dur);
        g.text(77, y + 2, "#" + tasks[working]!.id, "0");
        const W = 13, n = Math.round(f * W);
        for (let k = 0; k < W; k++) g.set(83 + k, y + 2, k < n ? "█" : "░", k < n ? co : "2");
      } else g.text(77, y + 2, "idle", "1");
      g.text(77, y + 3, "done " + done, "1");
      g.text(88, y + 3, "wait " + waiting, waiting > 3 ? "6" : waiting ? "a" : "4");
    });
    // header and footer
    g.text(1, 0, "farcast", "0");
    g.text(10, 0, "3 agents, the same task, every result kept", "1");
    g.text(1, 20, "max wait", "1");
    g.text(10, 20, String(maxWait).padEnd(3), maxWait > 3 ? "6" : "4");
    g.text(1, rows - 2, "each agent gets its own copy of the task and its own handoff repo", "b");
    g.text(1, rows - 1, "a slow agent never blocks the others: pull and compare when they finish", "b");
    return g.frame();
  };
}
