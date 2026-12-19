import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeCompute, type ComputeConfig, type ExecOptions } from "../src/compute.ts";
import { loadConfig, readOptionalComputeConfig, saveConfig } from "../src/config.ts";
import type { CommandRunner } from "../src/exec.ts";
import { redactSecrets } from "../src/redact.ts";
import { FarcastError } from "../src/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "farcast-compute-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeRepo(files: Record<string, string> = { "README.md": "hello\n" }): {
  root: string;
  runner: CommandRunner;
} {
  const root = makeTempDir("farcast-compute-repo-");
  const fileNames: string[] = [];
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
    fileNames.push(relPath);
  }

  const runner: CommandRunner = {
    which: () => null,
    run: async (cmd) => {
      if (cmd[0] === "git" && cmd.includes("ls-files")) {
        // Hooks and fsmonitor are disabled before reading an untrusted checkout.
        expect(cmd.slice(0, 5)).toEqual(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);
        return {
          exitCode: 0,
          stdout: fileNames.map(name => (name.startsWith("untracked/") ? "? " : "H ") + name).join("\0") + "\0",
          stderr: "",
          timedOut: false,
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command", timedOut: false };
    },
  };

  return { root, runner };
}

test("only explicitly reviewed tracked source can override the secrets filename filter", async () => {
  const source = "packages/fakes/seed/secrets.ts";
  const denied = ["untracked/secrets.ts", ".aws/secrets.ts", "secrets.json", ".env", "secret.key"];
  const {root, runner} = makeFakeRepo(Object.fromEntries([source, ...denied].map(name => [name, "fixture"])));
  const preview = (includeSource: string[]) =>
    executeCompute({repo: root, commands: [], dryRun: true, includeSource}, {}, runner);
  expect((await preview([])).plan.files).toEqual([]);
  expect((await preview([source])).plan.files).toEqual([source]);
  for (const name of denied) await expectUsageError(() => preview([name]));
});

async function expectUsageError(fn: () => Promise<unknown>): Promise<FarcastError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(FarcastError);
    expect((err as FarcastError).code).toBe("USAGE_ERROR");
    return err as FarcastError;
  }
  throw new Error("Expected USAGE_ERROR to be thrown");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("executeCompute env validation", () => {
  test("defaults plan.envKeys to empty array when env is omitted", async () => {
    const { root, runner } = makeFakeRepo();
    const res = await executeCompute({ repo: root, dryRun: true, commands: ["echo hi"] }, {}, runner);
    expect(res.plan.envKeys).toEqual([]);
    expect("env" in res.plan).toBe(false);
  });

  test("accepts valid dummy build env entries and exposes only envKeys in plan", async () => {
    const { root, runner } = makeFakeRepo();
    const env = {
      NEXT_PUBLIC_API_URL: "https://example.test",
      DATABASE_URL: "postgres://localhost/test",
      _PRIVATE_FLAG_1: "true",
    };
    const res = await executeCompute(
      { repo: root, dryRun: true, env, commands: ["echo hi"] },
      {},
      runner,
    );
    expect(res.plan.envKeys).toEqual(["NEXT_PUBLIC_API_URL", "DATABASE_URL", "_PRIVATE_FLAG_1"]);
    expect(JSON.stringify(res.plan)).not.toContain("postgres://localhost/test");
  });

  test("passes validated env to provider and redacts env values from logs and errors", async () => {
    const { root, runner } = makeFakeRepo({ "package.json": "{}\n" });
    const tarRunner: CommandRunner = {
      which: () => null,
      run: async (cmd, opts) => {
        if (cmd[0] === "git") return runner.run(cmd, opts);
        if (cmd[0] === "tar") {
          fs.writeFileSync(cmd[2]!, "fake-tar");
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    };
    let receivedEnv: Record<string, string> | undefined;
    const logs: string[] = [];
    const res = await executeCompute(
      { repo: root, env: { DB_PASSWORD: "hunter2-secret" }, commands: ["echo hi"] },
      {},
      tarRunner,
      {
        configured: () => true,
        async run(_plan, _archive, _commands, log, env) {
          receivedEnv = env;
          log("echoed hunter2-secret");
          return [{ exitCode: 0, durationMs: 5 }];
        },
      },
      (line) => logs.push(line),
    );
    expect(receivedEnv?.DB_PASSWORD).toBe("hunter2-secret");
    expect(logs).toEqual(["echoed [REDACTED]"]);
    expect(res.plan.envKeys).toEqual(["DB_PASSWORD"]);

    await expect(
      executeCompute(
        { repo: root, env: { DB_PASSWORD: "hunter2-secret" }, commands: ["echo hi"] },
        {},
        tarRunner,
        {
          configured: () => true,
          async run() {
            throw new FarcastError("UNAVAILABLE", "provider leaked hunter2-secret");
          },
        },
      ),
    ).rejects.toThrow("provider leaked [REDACTED]");
  });

  test("rejects invalid env variable names", async () => {
    const { root, runner } = makeFakeRepo();
    for (const badKey of ["", "1INVALID", "BAD-NAME", "FOO BAR", "FOO=BAR"]) {
      await expectUsageError(() =>
        executeCompute(
          { repo: root, dryRun: true, env: { [badKey]: "ok" }, commands: ["echo hi"] },
          {},
          runner,
        ),
      );
    }
  });

  test("rejects reserved and sensitive env keys case-insensitively", async () => {
    const { root, runner } = makeFakeRepo();
    const rejectedKeys = [
      "PATH",
      "HOME",
      "SHELL",
      "USER",
      "NODE_OPTIONS",
      "node_options",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "COREPACK_ENABLE_DOWNLOAD_PROMPT",
      "CI",
      "HUSKY",
      "DO_NOT_TRACK",
      "TURBO_TELEMETRY_DISABLED",
      "NEXT_TELEMETRY_DISABLED",
      "__proto__",
      "constructor",
      "prototype",
      "MODAL_TOKEN_SECRET",
      "modal_token_id",
      "CLOUDFLARE_API_TOKEN",
      "FARCAST_HOME",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
    ];
    for (const key of rejectedKeys) {
      const env = Object.assign(Object.create(null), { [key]: "dummy" }) as Record<string, string>;
      await expectUsageError(() =>
        executeCompute(
          { repo: root, dryRun: true, env, commands: ["echo hi"] },
          {},
          runner,
        ),
      );
    }
  });

  test("rejects env values containing NUL bytes", async () => {
    const { root, runner } = makeFakeRepo();
    await expectUsageError(() =>
      executeCompute(
        { repo: root, dryRun: true, env: { APP_ENV: "dev\0prod" }, commands: ["echo hi"] },
        {},
        runner,
      ),
    );
  });

  test("rejects credential-looking env values and key=value pairs", async () => {
    const { root, runner } = makeFakeRepo();
    const cases: Array<Record<string, string>> = [
      { API_TOKEN: "ghp_12345678901234567890" },
      { AUTH_HEADER: "Authorization: Bearer supersecretvalue123" },
      { SERVICE_URL: "https://user:secretpass@example.test/api" },
      { KEY: "sk-ant-api03-12345678901234567890" },
      { ART: "art_v1_1234567890abcdef" },
      { GEMINI_API_KEY: "dummy-value" },
    ];
    for (const env of cases) {
      await expectUsageError(() =>
        executeCompute({ repo: root, dryRun: true, env, commands: ["echo hi"] }, {}, runner),
      );
    }
  });
});

describe("executeCompute workdir validation", () => {
  test("accepts default '.' and valid repo-relative subfolder", async () => {
    const { root, runner } = makeFakeRepo({
      "README.md": "root\n",
      "apps/web/package.json": '{"name":"web"}\n',
    });

    const defaultRes = await executeCompute(
      { repo: root, dryRun: true, commands: ["echo hi"] },
      {},
      runner,
    );
    expect(defaultRes.plan.workdir).toBe(".");

    const subRes = await executeCompute(
      { repo: root, workdir: "apps/web", dryRun: true, commands: ["echo hi"] },
      {},
      runner,
    );
    expect(subRes.plan.workdir).toBe("apps/web");
  });

  test("rejects missing directory and non-directory workdir", async () => {
    const { root, runner } = makeFakeRepo({ "README.md": "root\n" });

    for (const workdir of ["apps/missing", "README.md"]) {
      await expectUsageError(() =>
        executeCompute({ repo: root, workdir, dryRun: true, commands: ["echo hi"] }, {}, runner),
      );
    }
  });

  test("rejects escaping, absolute, and backslash workdir paths", async () => {
    const { root, runner } = makeFakeRepo({ "apps/web/index.ts": "export {};\n" });

    const invalidWorkdirs = [
      "",
      "..",
      "../",
      "../outside",
      "apps/../../outside",
      "/tmp",
      "apps\\web",
      "..\\",
    ];
    for (const workdir of invalidWorkdirs) {
      const opts: ExecOptions = { repo: root, workdir, dryRun: true, commands: ["echo hi"] };
      await expectUsageError(() => executeCompute(opts, {}, runner));
    }
  });

  test("rejects symlink workdir escaping repository root", async () => {
    const { root, runner } = makeFakeRepo({ "README.md": "root\n" });
    const outside = makeTempDir("farcast-compute-outside-");
    fs.symlinkSync(outside, path.join(root, "escape-link"));

    await expectUsageError(() =>
      executeCompute(
        { repo: root, workdir: "escape-link", dryRun: true, commands: ["echo hi"] },
        {},
        runner,
      ),
    );
  });

  test("rejects empty, gitignored, and in-repo symlink workdirs not present in uploaded files", async () => {
    const { root, runner } = makeFakeRepo({
      "README.md": "root\n",
      "apps/web/index.ts": "export {};\n",
    });
    fs.mkdirSync(path.join(root, "empty-dir"));
    fs.mkdirSync(path.join(root, "ignored-dir"));
    fs.writeFileSync(path.join(root, "ignored-dir", "file.txt"), "ignored\n");
    fs.symlinkSync(path.join(root, "apps", "web"), path.join(root, "web-link"));

    for (const workdir of ["empty-dir", "ignored-dir", "web-link"]) {
      await expectUsageError(() =>
        executeCompute({ repo: root, workdir, dryRun: true, commands: ["echo hi"] }, {}, runner),
      );
    }

    const normalized = await executeCompute(
      { repo: root, workdir: "./apps/web/", dryRun: true, commands: ["echo hi"] },
      {},
      runner,
    );
    expect(normalized.plan.workdir).toBe("apps/web");
  });
});

describe("config compute parsing", () => {
  test("parses valid full compute config via readOptionalComputeConfig and loadConfig", () => {
    const raw: ComputeConfig = {
      provider: "modal",
      network: "registry-only",
      timeoutSeconds: 1800,
      keepGoing: true,
      cpu: { min: 4, max: 16 },
      memoryGiB: { min: 16, max: 32 },
    };
    expect(readOptionalComputeConfig(raw)).toEqual(raw);

    const home = makeTempDir("farcast-config-home-");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ compute: raw }), "utf8");
    const loaded = loadConfig({ farcastHome: home }, {});
    expect(loaded.compute).toEqual(raw);
  });

  test("returns undefined when compute is omitted and records invalidReason for malformed values", async () => {
    expect(readOptionalComputeConfig(undefined)).toBeUndefined();

    for (const malformed of [null, "modal", 42, true, []]) {
      expect(readOptionalComputeConfig(malformed)?.invalidReason).toBeTruthy();
    }

    const home = makeTempDir("farcast-config-bad-");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ compute: "invalid" }), "utf8");
    const loaded = loadConfig({ farcastHome: home }, {});
    expect(loaded.compute?.invalidReason).toContain("expected an object");

    const { root, runner } = makeFakeRepo();
    await expectUsageError(() =>
      executeCompute({ repo: root, dryRun: true, commands: ["echo hi"] }, loaded.compute ?? {}, runner),
    );
  });

  test("fails closed on invalid compute fields instead of silently falling back to defaults", async () => {
    const { root, runner } = makeFakeRepo();
    const invalidConfigs: unknown[] = [
      { provider: "other" },
      { network: "none" },
      { timeoutSeconds: 0 },
      { timeoutSeconds: 86401 },
      { keepGoing: "yes" },
      { cpu: { min: 8, max: 4 } },
      { cpu: { min: 0, max: 4 } },
      { memoryGiB: { min: 1.5, max: 4 } },
      { timeoutSecond: 600 },
      { invalidReason: "tampered" },
    ];
    for (const raw of invalidConfigs) {
      const parsed = readOptionalComputeConfig(raw);
      expect(parsed?.invalidReason).toBeTruthy();
      await expectUsageError(() =>
        executeCompute({ repo: root, dryRun: true, commands: ["echo hi"] }, parsed ?? {}, runner),
      );
    }
  });

  test("saveConfig refuses to persist an invalid compute config", () => {
    const home = makeTempDir("farcast-config-save-");
    const configPath = path.join(home, "config.json");
    const original = JSON.stringify({ compute: { timeoutSeconds: 0, cpu: { min: 4, max: 8 } } });
    fs.writeFileSync(configPath, original, "utf8");
    const loaded = loadConfig({ farcastHome: home }, {});
    expect(() => saveConfig(loaded)).toThrow("Invalid compute.timeoutSeconds");
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
  });

  test("redactSecrets masks overlapping and multi-line extraSecrets longest-first", () => {
    expect(
      redactSecrets("val=abcdef-private-tail", ["abcdef", "abcdef-private-tail"]),
    ).toBe("val=[REDACTED]");
    expect(
      redactSecrets("line1=first-secret-line\nline2=second-secret-line", [
        "first-secret-line\nsecond-secret-line",
      ]),
    ).toBe("line1=[REDACTED]\nline2=[REDACTED]");
  });
});
