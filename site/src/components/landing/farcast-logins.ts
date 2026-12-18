// Your logins stay on your machine; each cloud agent gets only the task and a branch name, and pushes with its own GitHub app.
// Adapted from ASCII Magic's "oauth-flow" piece (ascii-magic-art, MIT, Copyright (c) 2026 ASCII Magic).
import { clamp, Grid } from "ascii-magic-art/lib/kit.js";
import { TERMINAL_PALETTE } from "./terminal-palette";

export const meta = {
  name: "Farcast logins",
  cols: 100,
  rows: 22,
  fps: 24,
  // 0 text, 1 muted, 2 faint, 3 agy, 4 codex and ok, 5 claude, 6 failure, 7 kiro, 8 white, 9 you, a Farcast, b lines
  palette: TERMINAL_PALETTE,
};

type Pt = [number, number];

// name, colour, top row of its cloud box
const CLOUDS: [string, string, number][] = [
  ["claude", "5", 3],
  ["codex", "4", 7],
  ["agy", "3", 11],
  ["kiro", "7", 15],
];
const LOGINS: [string, string, string][] = [
  ["claude", "signed in", "5"],
  ["codex", "signed in", "4"],
  ["agy", "signed in", "3"],
  ["kiro", "signed in", "7"],
  ["gh", "login", "0"],
];
const COMMITS: [string, string][] = [
  ["4be19c2", "add rate limiter"],
  ["9d01e7a", "test 429 path"],
  ["c3f8a52", "docs: limits"],
];
const CAPTIONS = [
  "farcast start: each vendor CLI launches the task in its own cloud",
  "codex gets the task and one branch name: farcast/7f3a-codex",
  "codex pushes that branch with its own GitHub app. farcast gave it no login",
  "farcast pull: the commits land in a local worktree, hooks off",
  "farcast clean: branch deleted. your logins never moved",
];
// step start times (s); the loop resets at LOOP
const STEPS = [0, 3.5, 6.5, 10.5, 13.5];
const LOOP = 18;

// a point a fraction f of the way along a right-angled path
function along(pts: Pt[], f: number): Pt {
  const segs = pts.slice(1).map((p, i) => {
    const q = pts[i]!;
    return Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]);
  });
  let d = clamp(f) * segs.reduce((a, b) => a + b, 0);
  for (let i = 0; i < segs.length; i++) {
    const len = segs[i]!, a = pts[i]!, b = pts[i + 1]!;
    if (d <= len || i === segs.length - 1) {
      const k = len ? Math.min(d, len) / len : 1;
      return [Math.round(a[0] + (b[0] - a[0]) * k), Math.round(a[1] + (b[1] - a[1]) * k)];
    }
    d -= len;
  }
  return pts[pts.length - 1]!;
}

export default function create() {
  const { cols, rows } = meta;
  const g = new Grid(cols, rows);
  const MX = 1, MW = 32, BOUND = 35, BUSX = 38, CX = 42, CW = 18, AX = 68, AW = 31, OUT = 9;
  const launch = CLOUDS.map(([, , y]): Pt[] => [[MX + MW, OUT], [BUSX, OUT], [BUSX, y + 2], [CX - 1, y + 2]]);
  const tokenPath: Pt[] = [[MX + MW, OUT], [CX - 1, OUT]];
  const pushPath: Pt[] = [[CX + CW, OUT], [AX - 1, OUT]];
  const pullPath: Pt[] = [[83, 14], [83, 19], [16, 19], [16, 15]];
  const T_LAUNCH = 0.4, T_TOKEN = 3.9, T_PUSH = [6.9, 7.9, 8.9], T_PULL = 10.9, T_DELETE = 14.4;
  const FLY = 1.1, PUSH_FLY = 0.7, PULL_FLY = 1.5;

  return (t: number) => {
    g.clear();
    const lt = t % LOOP;
    let cur = 0;
    STEPS.forEach((s, i) => {
      if (lt >= s) cur = i;
    });
    const arrived = lt >= T_LAUNCH + FLY;
    const tokenSent = lt >= T_TOKEN + FLY;
    const pushed = T_PUSH.filter((s) => lt >= s + PUSH_FLY).length;
    const pulled = lt >= T_PULL + PULL_FLY;
    const deleted = lt >= T_DELETE;

    // header
    g.text(1, 0, "farcast", "0");
    g.text(10, 0, "your logins stay home. agents push their own branch.", "1");
    g.text(83, 0, "step", "1");
    for (let k = 0; k < STEPS.length; k++) g.set(88 + k * 2, 0, "■", k <= cur ? "a" : "2");

    // lines
    g.hline(MX + MW, BUSX - 1, OUT, "─", "b");
    const last = CLOUDS[CLOUDS.length - 1]![2] + 2;
    g.vline(BUSX, CLOUDS[0]![2] + 2, last, "│", "b");
    CLOUDS.forEach(([, , y]) => g.hline(BUSX + 1, CX - 1, y + 2, "─", "b"));
    g.set(BUSX, CLOUDS[0]![2] + 2, "┌", "b");
    CLOUDS.slice(1, -1).forEach(([, , y]) => g.set(BUSX, y + 2, "├", "b"));
    g.set(BUSX, OUT, "┼", "b");
    g.set(BUSX, last, "└", "b");
    g.hline(CX + CW, AX - 1, OUT, "─", "b");
    const pullCo = cur === 3 ? "b" : "2";
    g.vline(83, 14, 18, "│", pullCo);
    g.hline(17, 82, 19, "─", pullCo);
    g.set(83, 19, "┘", pullCo);
    g.set(16, 19, "└", pullCo);
    g.vline(16, 15, 18, "│", pullCo);

    // the boundary
    g.vline(BOUND, 1, 19, "┊", "2");
    g.set(BOUND, OUT, "┼", "b");
    g.set(BOUND, 19, "┼", pullCo);
    g.text(BOUND + 2, 1, "your logins stop here", "6");

    // your machine
    g.box(MX, 2, MW, 13, cur === 3 && !pulled ? "heavy" : "round", "9");
    g.text(MX + 2, 2, " your machine ", "9");
    g.text(MX + 2, 3, "farcast", "8");
    g.text(MX + 10, 3, "start --agent", "1");
    g.text(MX + 4, 4, "claude,codex,agy,kiro", "1");
    const guard = cur <= 1;
    LOGINS.forEach(([name, what, co], i) => {
      const y = 5 + i;
      g.text(MX + 2, y, name, co);
      g.text(MX + 10, y, what, "1");
      g.text(MX + 21, y, "[locked]", guard ? "4" : "1");
    });
    g.set(MX + MW - 1, OUT, "├", "b");
    g.hline(MX + 2, MX + MW - 3, 10, "─", "2");
    g.text(MX + 2, 11, "worktree", "1");
    if (pulled) g.text(MX + 11, 11, "ready  4be19c2", "4");
    else g.text(MX + 11, 11, "waiting", "2");
    g.text(MX + 2, 12, "repo", "1");
    g.text(MX + 11, 12, "acme/api", "1");
    g.text(MX + 2, 13, "branch", "1");
    if (deleted) g.text(MX + 11, 13, "deleted", "6");
    else if (lt >= T_TOKEN) g.text(MX + 11, 13, "farcast/7f3a-codex", "a");
    else g.text(MX + 11, 13, "none yet", "2");
    g.set(16, 14, "┬", "9");

    // vendor clouds
    CLOUDS.forEach(([name, co, y]) => {
      const codex = name === "codex";
      const active = (cur === 0 && arrived) || (codex && (cur === 1 || cur === 2));
      g.box(CX, y, CW, 4, active ? "heavy" : "round", active || arrived ? co : "b");
      g.text(CX + 2, y + 1, name + " cloud", co);
      let s = "idle", sc = "2";
      if (arrived) [s, sc] = ["working", co];
      if (codex) {
        if (tokenSent) [s, sc] = ["task + branch", "a"];
        if (pushed === COMMITS.length) [s, sc] = ["pushed branch", "4"];
        if (deleted) [s, sc] = ["done", "1"];
      } else if (lt >= STEPS[2]! + 1.5) [s, sc] = ["done, pushed", "1"];
      g.text(CX + 2, y + 2, s, sc);
    });

    // handoff branch on your GitHub repo
    g.box(AX, 5, AW, 9, cur === 2 && !deleted ? "heavy" : "round", deleted ? "2" : "a");
    g.text(AX + 2, 5, " github ", deleted ? "2" : "a");
    g.text(AX + 2, 6, "acme/api", "1");
    g.text(AX + 2, 7, "farcast/7f3a-codex", deleted ? "2" : "a");
    if (deleted) g.text(AX + 21, 7, "deleted", "6");
    g.hline(AX + 2, AX + AW - 3, 8, "─", "2");
    if (!pushed) g.text(AX + 2, 9, "empty", "2");
    COMMITS.slice(0, pushed).forEach(([sha, msg], i) => {
      const fresh = T_PUSH[i]! + PUSH_FLY > lt - 0.5;
      g.text(AX + 2, 9 + i, sha, deleted ? "2" : "4");
      g.text(AX + 10, 9 + i, msg, deleted ? "2" : fresh ? "8" : "0");
    });
    g.text(AX + 2, 12, "via", "1");
    g.text(AX + 6, 12, "codex's own GitHub app", pushed ? "4" : "2");

    // packets
    if (lt >= T_LAUNCH && lt < T_LAUNCH + FLY) {
      launch.forEach((p) => {
        const [x, y] = along(p, (lt - T_LAUNCH) / FLY);
        g.set(x, y, "●", "9");
      });
    }
    if (lt >= T_TOKEN && lt < T_TOKEN + FLY) {
      const [x, y] = along(tokenPath, (lt - T_TOKEN) / FLY);
      g.set(x, y, "●", "a");
    }
    T_PUSH.forEach((s) => {
      if (lt >= s && lt < s + PUSH_FLY) {
        const [x, y] = along(pushPath, (lt - s) / PUSH_FLY);
        g.set(x, y, "●", "4");
      }
    });
    if (lt >= T_PULL && lt < T_PULL + PULL_FLY) {
      const [x, y] = along(pullPath, (lt - T_PULL) / PULL_FLY);
      g.set(x, y, "●", "4");
    }

    // caption and footer
    g.text(1, 20, String(cur + 1), "a");
    g.text(4, 20, CAPTIONS[cur]!, "0");
    g.text(1, rows - 1, "agents push their own branch with their own GitHub app. never your logins.", "b");
    return g.frame();
  };
}
