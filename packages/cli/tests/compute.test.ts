import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeCompute, type ComputeProvider } from "../../core/src/compute.ts";
import { BunCommandRunner } from "../../core/src/exec.ts";
import { FarcastService } from "../../core/src/service.ts";
import { buildCliReproducer, parseCliArgs } from "../src/args.ts";
import { runCli } from "../src/commands.ts";
import { formatExecResult } from "../src/format.ts";

test("exec --help returns help for exec", () => {
  expect(parseCliArgs(["exec", "--help"])).toEqual({ kind: "help", command: "exec", json: false });
  expect(parseCliArgs(["exec", "-h", "--json"])).toEqual({ kind: "help", command: "exec", json: true });
});

test("exec parses repeatable --env KEY=VALUE and omits values from reproducer and formatted output", () => {
  const parsed = parseCliArgs([
    "exec",
    "--env",
    "NODE_ENV=test",
    "--env=API_URL=https://example.test?a=1&b=2",
    "--env",
    "EMPTY=",
    "--dry-run",
  ]);
  expect(parsed).toMatchObject({
    kind: "command",
    command: "exec",
    options: {
      env: {
        NODE_ENV: "test",
        API_URL: "https://example.test?a=1&b=2",
        EMPTY: "",
      },
      dryRun: true,
    },
  });

  expect(() => parseCliArgs(["exec", "--env", "NOEQUALS", "--dry-run"])).toThrow("Use --env KEY=VALUE");
  expect(() => parseCliArgs(["exec", "--env", "=value", "--dry-run"])).toThrow("Use --env KEY=VALUE");
  expect(() => parseCliArgs(["exec", "--env", " =value", "--dry-run"])).toThrow("Use --env KEY=VALUE");

  const reproFromArray = buildCliReproducer("exec", ["--env", "API_KEY=super-secret-value", "--", "true"]);
  const reproFromObj = buildCliReproducer("exec", {
    env: { API_KEY: "super-secret-value" },
    commands: ["echo hi"],
  });
  expect(reproFromArray).not.toContain("super-secret-value");
  expect(reproFromObj).not.toContain("super-secret-value");

  const formatted = formatExecResult({
    dryRun: true,
    steps: [],
    plan: {
      provider: "modal",
      files: ["package.json"],
      excluded: [],
      domains: ["registry.npmjs.org"],
      workdir: ".",
      timeoutSeconds: 900,
      image: "node:22-slim",
      setup: "",
      cpu: { min: 4, max: 16 },
      memoryGiB: { min: 16, max: 32 },
      keepGoing: false,
      envKeys: ["NODE_ENV", "DUMMY_URL"],
    },
  });
  expect(formatted).toContain("Env: NODE_ENV, DUMMY_URL");
  expect(formatted).not.toContain("secret-val-1");
  expect(formatted).not.toContain("secret-val-2");

  const protoParsed = parseCliArgs(["exec", "--env", "__proto__=demo", "--dry-run"]);
  expect(protoParsed.kind).toBe("command");
  if (protoParsed.kind === "command" && protoParsed.command === "exec") {
    expect(Object.keys(protoParsed.options.env ?? {})).toEqual(["__proto__"]);
  }
});

test("exec separates shell arguments from flags and omits payload from history", () => {
  const parsed = parseCliArgs([
    "exec",
    "--allow",
    "a.test",
    "--allow=b.test",
    "--memory",
    "32GiB",
    "--",
    "echo private",
    "--json",
  ]);
  expect(parsed).toMatchObject({
    json: false,
    options: {
      commands: ["echo private", "--json"],
      allow: ["a.test", "b.test"],
      memoryGiB: 32,
    },
  });
  expect(buildCliReproducer("exec", ["echo private"])).not.toContain("private");
  expect(() => parseCliArgs(["exec", "echo hello"])).toThrow();
  expect(() => parseCliArgs(["exec", "--workdir", "--dry-run", "--", "true"])).toThrow();
});

test("preview excludes links and credentials, and execution archives only eligible files", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-fixture-"));
  const runner = new BunCommandRunner();
  let archivePath = "";
  try {
    await runner.run(["git", "init", "-q"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "package.json"), '{"packageManager":"pnpm@10.0.0"}');
    fs.writeFileSync(path.join(repo, ".nvmrc"), "v24");
    fs.writeFileSync(path.join(repo, ".env.local"), "dummy");
    fs.writeFileSync(path.join(repo, ".modal.toml"), "dummy");
    fs.symlinkSync(".env.local", path.join(repo, "linked"));
    const options = { repo, commands: ["false"] };
    const { plan } = await executeCompute({ ...options, dryRun: true }, {}, runner);
    expect(plan.files).toEqual([".nvmrc", "package.json"]);
    expect(plan.excluded).toEqual([".env.local", ".modal.toml", "linked"]);
    expect(plan.image).toBe("node:24-slim");
    expect(plan.setup).toContain("corepack");
    for (const bad of [{ workdir: "../" }, { allow: ["*.test"] }, { cpu: -1 }, { timeoutSeconds: 0 }]) {
      await expect(executeCompute({ ...options, ...bad, dryRun: true }, {}, runner)).rejects.toThrow();
    }
    const compute: ComputeProvider = {
      configured: () => true,
      async run(_plan, archive, _commands, log) {
        archivePath = archive;
        const listing = await runner.run(["tar", "-tzf", archive]);
        expect(listing.stdout).toContain("package.json");
        expect(listing.stdout).not.toContain(".env");
        log("MODAL_TOKEN_SECRET=dummy-value");
        return [{ exitCode: 7, durationMs: 10 }];
      },
    };
    const service = new FarcastService({
      compute,
      config: { farcastHome: path.join(repo, ".farcast"), dbPath: ":memory:" },
    });
    try {
      let out = "",
        err = "";
      const code = await runCli(
        ["exec", "--json", "--repo", repo, "--env", "DB_PASSWORD=hunter2", "--", "false"],
        {
          service,
          stdout: (s) => (out += s),
          stderr: (s) => (err += s),
        },
      );
      expect(err).not.toContain("dummy-value");
      expect(out).not.toContain("hunter2");
      expect(err).not.toContain("hunter2");
      expect(code).toBe(1);
      const parsedOut = JSON.parse(out);
      expect(parsedOut.steps[0].exitCode).toBe(7);
      expect(parsedOut.plan.envKeys).toEqual(["DB_PASSWORD"]);
      expect(parsedOut.plan.env).toBeUndefined();
      const snapshot = service.getMonitorSnapshot();
      expect(JSON.stringify(snapshot)).not.toContain("hunter2");
      expect(archivePath).toBeTruthy();
      expect(fs.existsSync(archivePath)).toBe(false);
    } finally {
      service.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("exec --run parses run selection, rejects --repo, and keeps commands out of the reproducer", () => {
  expect(parseCliArgs(["exec", "--run", "abc1", "--agent", "codex", "--", "bun test"])).toMatchObject({
    kind: "command",
    command: "exec",
    options: { runId: "abc1", agent: "codex", commands: ["bun test"] },
  });
  expect(() => parseCliArgs(["exec", "--run", "abc1", "--repo", ".", "--", "true"])).toThrow("mutually exclusive");
  expect(() => parseCliArgs(["exec", "--agent", "codex", "--", "true"])).toThrow("--agent requires --run");
  expect(() => parseCliArgs(["exec", "--run", "abc1", "--agent", "bogus", "--", "true"])).toThrow();
  const repro = buildCliReproducer("exec", { runId: "abc1", agent: "codex", commands: ["echo private"] });
  expect(repro).toBe("farcast exec --run abc1 --agent codex [commands omitted]");
});

test("compare --file parses and is reproduced", () => {
  expect(parseCliArgs(["compare", "run-1", "--file", "src/a.ts"])).toEqual({
    kind: "command",
    command: "compare",
    options: { runId: "run-1", file: "src/a.ts" },
    json: false,
  });
  expect(() => parseCliArgs(["compare", "run-1", "--file", " "])).toThrow();
  expect(buildCliReproducer("compare", { runId: "run-1", file: "src/a.ts" })).toBe(
    "farcast compare run-1 --file src/a.ts"
  );
});

test("exec --run prints per-attempt verdicts, records the run, and exits 1 on any failure", async () => {
  const invocations: Array<{ runId: string | null; argsSummary: string }> = [];
  const verdict = { passed: false, exitCode: 2, durationMs: 2500, headSha: "abcdef1234567890", checkedAt: "x" };
  const service = {
    exec: async () => ({
      runId: "run-full-id",
      attempts: [
        { attemptId: "a1", agent: "claude" as const, worktreePath: null, outcome: "skipped" as const, reason: "Not pulled; run farcast pull first" },
        { attemptId: "a2", agent: "codex" as const, worktreePath: "/wt/codex", outcome: "failed" as const, verdict },
      ],
    }),
    recordInvocation: (input: { runId: string | null; argsSummary: string }) => invocations.push(input),
  } as unknown as import("../../core/src/service-api.ts").FarcastServiceApi;
  let out = "";
  const code = await runCli(["exec", "--run", "run-f", "--", "bun test private-body"], {
    service,
    stdout: (s) => (out += s),
    stderr: () => {},
  });
  expect(code).toBe(1);
  expect(out).toContain("Exec run run-full-id");
  expect(out).toContain("skipped");
  expect(out).toContain("failed");
  expect(out).toContain("2.5s");
  expect(invocations[0]).toMatchObject({ runId: "run-full-id" });
  expect(invocations[0]!.argsSummary).not.toContain("private-body");
});
