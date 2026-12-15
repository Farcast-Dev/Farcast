import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeCompute, type ComputeProvider } from "../../core/src/compute.ts";
import { BunCommandRunner } from "../../core/src/exec.ts";
import { FarcastService } from "../../core/src/service.ts";
import { buildCliReproducer, parseCliArgs } from "../src/args.ts";
import { runCli } from "../src/commands.ts";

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
      const code = await runCli(["exec", "--json", "--repo", repo, "--", "false"], {
        service,
        stdout: (s) => (out += s),
        stderr: (s) => (err += s),
      });
      expect(err).not.toContain("dummy-value");
      expect(code).toBe(1);
      expect(JSON.parse(out).steps[0].exitCode).toBe(7);
      expect(archivePath).toBeTruthy();
      expect(fs.existsSync(archivePath)).toBe(false);
    } finally {
      service.close();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
