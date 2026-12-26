import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureFarcastDirs, loadConfig, saveConfig } from "../src/config.ts";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/exec.ts";
import { MemorySecretStore, SECRET_KEYS, SystemKeyringStore } from "../src/keyring.ts";
import {
  buildArtifactsBasicAuthUrl,
  parseTokenExpiry,
  redactSecrets,
  stripTokenExpiry,
} from "../src/redact.ts";

describe("redactSecrets and token helpers", () => {
  test("redacts Cloudflare Artifacts v1 and v2 tokens with or without expiry", () => {
    const tokenV2 = "art_v2_x_0123456789abcdef0123456789abcdef01234567?expires=1760000000";
    const tokenV1 = "art_v1_abcdef0123456789abcdef0123456789abcdef01?expires=1760003600";
    const msg = `Failed push with ${tokenV2} and old ${tokenV1}`;

    const redacted = redactSecrets(msg);
    expect(redacted).not.toContain("0123456789abcdef");
    expect(redacted).not.toContain("abcdef0123456789");
    expect(redacted).toContain("[REDACTED_ARTIFACTS_TOKEN]");
  });

  test("redacts Anthropic API keys and Claude OAuth tokens", () => {
    const input = [
      "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
      "CLAUDE_CODE_OAUTH_TOKEN=plain_oauth_value_123",
      "ANTHROPIC_AUTH_TOKEN='auth_value_456'",
    ].join("\n");
    const redacted = redactSecrets(input);
    expect(redacted).not.toContain("AbCdEfGhIjKlMnOp");
    expect(redacted).not.toContain("plain_oauth_value_123");
    expect(redacted).not.toContain("auth_value_456");
    expect(redacted).toContain("[REDACTED_ANTHROPIC_TOKEN]");
  });

  test("redacts HTTP basic auth passwords, Bearer headers, GitHub tokens, and env assignments", () => {
    const input = [
      "remote: https://x:supersecretpassword@acct.artifacts.cloudflare.net/git/default/r.git",
      "Authorization: Bearer cf_live_very_secret_token_value",
      "ghp_1234567890abcdefghij1234567890abcdef",
      'CLOUDFLARE_API_TOKEN="my_cf_api_token_123"',
      "ARTIFACTS_TOKEN=art_raw_token_xyz",
    ].join("\n");

    const redacted = redactSecrets(input);
    expect(redacted).not.toContain("supersecretpassword");
    expect(redacted).not.toContain("cf_live_very_secret_token_value");
    expect(redacted).not.toContain("ghp_1234567890abcdefghij");
    expect(redacted).not.toContain("my_cf_api_token_123");
    expect(redacted).not.toContain("art_raw_token_xyz");
    expect(redacted).toContain("https://x:[REDACTED]@acct.artifacts.cloudflare.net");
    expect(redacted).toContain("Authorization: Bearer [REDACTED_TOKEN]");
    expect(redacted).toContain("[REDACTED_GH_TOKEN]");
  });

  test("redacts gateway provider keys, including each half of a Modal token", () => {
    const halves = ["ak-" + "Id0".repeat(8), "as-" + "Se1".repeat(8)];
    const sail = "sk_" + "Ab3x".repeat(5);
    for (const text of [halves.join(":"), ...halves, `MODAL_TOKEN=${halves.join(":")}`, "MODAL_TOKEN=ak-x1:as-x2", "DAYTONA_API_KEY=plainvalue", `sail said ${sail}`, "SAIL_API_KEY=sk_short"]) {
      const output = redactSecrets(`key ${text} end`);
      expect(output).toContain("[REDACTED");
      for (const secret of [...halves, "ak-x1", "as-x2", "plainvalue", sail, "sk_short"]) expect(output).not.toContain(secret);
    }
  });

  test("redacts URL passwords for any scheme, including passwords containing @", () => {
    const redacted = redactSecrets(
      "ssh://git:sshsecret1@host/o/r.git and https://user:p@ss@host/o/r.git and git+ssh://a:hunter22@h/x"
    );
    expect(redacted).toBe(
      "ssh://git:[REDACTED]@host/o/r.git and https://user:[REDACTED]@host/o/r.git and git+ssh://a:[REDACTED]@h/x"
    );
    // A URL next to an email in JSON is not a credential.
    const json = '{"url":"http://localhost:3000","email":"a@b.com"}';
    expect(redactSecrets(json)).toBe(json);
    // Glued to a word, with an apostrophe in the password, or with an empty username.
    expect(redactSecrets("x_https://u:sekret@h/o 1https://u:sekret@h 2024Thttps://u:sekret@h")).toBe(
      "x_https://u:[REDACTED]@h/o 1https://u:[REDACTED]@h 2024Thttps://u:[REDACTED]@h"
    );
    expect(redactSecrets("https://user:can't-guess@h/p https://:tok3n@h/p")).toBe(
      "https://user:[REDACTED]@h/p https://:[REDACTED]@h/p"
    );
    // An oversized password is still masked whole.
    const long = "s".repeat(5000);
    expect(redactSecrets(`https://user:${long}@host/o/r.git`)).toBe("https://user:[REDACTED]@host/o/r.git");
    // Stays linear on huge single-line logs.
    const started = performance.now();
    redactSecrets("a".repeat(1 << 20));
    redactSecrets("ab://cd:".repeat(1 << 17));
    redactSecrets("ab://cd:" + "e:".repeat(1 << 19));
    redactSecrets("ab://cd:e@".repeat(1 << 17));
    redactSecrets("a".repeat(1 << 20) + "://");
    redactSecrets("ab://" + "c".repeat(1 << 20));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("redacts explicit extraSecrets including stripped ?expires= variant", () => {
    const full = "opaque_secret_abc123456?expires=1999999999";
    const text = `Saw full=${full} and bare=opaque_secret_abc123456`;
    const redacted = redactSecrets(text, [full]);

    expect(redacted).not.toContain("opaque_secret_abc123456");
    expect(redacted).toBe("Saw full=[REDACTED] and bare=[REDACTED]");
  });

  test("buildArtifactsBasicAuthUrl strips ?expires= and sets x:<secret>", () => {
    const remote = "https://acct123.artifacts.cloudflare.net/git/default/run-abc.git";
    const token = "art_v2_x_deadbeefcafebabe0123456789abcdef01234567?expires=1760000000";

    const authed = buildArtifactsBasicAuthUrl(remote, token);
    expect(authed).toBe(
      "https://x:art_v2_x_deadbeefcafebabe0123456789abcdef01234567@acct123.artifacts.cloudflare.net/git/default/run-abc.git"
    );
    expect(stripTokenExpiry(token)).toBe("art_v2_x_deadbeefcafebabe0123456789abcdef01234567");
    expect(parseTokenExpiry(token)).toBe(new Date(1760000000 * 1000).toISOString());
    expect(parseTokenExpiry("no-expiry-here")).toBeNull();
  });
});

describe("SystemKeyringStore and MemorySecretStore", () => {
  test("MemorySecretStore stores, retrieves, and deletes secrets", async () => {
    const store = new MemorySecretStore({ [SECRET_KEYS.CLOUDFLARE_API_TOKEN]: "tok-1" });
    expect(store.backendName()).toBe("memory");
    expect(await store.get(SECRET_KEYS.CLOUDFLARE_API_TOKEN)).toBe("tok-1");
    await store.set("custom", "val-2");
    expect(await store.get("custom")).toBe("val-2");
    await store.delete("custom");
    expect(await store.get("custom")).toBeNull();
  });

  test("SystemKeyringStore prefers env var and falls back to linux secret-tool", async () => {
    const calls: Array<{ cmd: string[]; stdin?: string }> = [];
    const runner: CommandRunner = {
      which: (bin) => (bin === "secret-tool" ? "/usr/bin/secret-tool" : null),
      run: async (cmd: string[], opts?: CommandOptions): Promise<CommandResult> => {
        calls.push({ cmd, stdin: opts?.stdin });
        if (cmd[1] === "lookup") {
          return { exitCode: 0, stdout: "from-secret-tool\n", stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const envStore = new SystemKeyringStore(runner, {
      platform: "linux",
      env: { CLOUDFLARE_API_TOKEN: "from-env" },
    });
    expect(envStore.backendName()).toBe("linux-secret-service");
    expect(await envStore.get(SECRET_KEYS.CLOUDFLARE_API_TOKEN)).toBe("from-env");
    expect(calls.length).toBe(0);

    const keyringStore = new SystemKeyringStore(runner, {
      platform: "linux",
      env: {},
    });
    expect(await keyringStore.get(SECRET_KEYS.CLOUDFLARE_API_TOKEN)).toBe("from-secret-tool");
    await keyringStore.set(SECRET_KEYS.CLOUDFLARE_API_TOKEN, "super-secret-value");
    expect(calls[1]?.stdin).toBe("super-secret-value");
    expect(calls[1]?.cmd).not.toContain("super-secret-value");
  });

  test("SystemKeyringStore redacts secret values from error messages on failure", async () => {
    const secret = "art_v2_x_1111222233334444555566667777888899990000?expires=1770000000";
    const runner: CommandRunner = {
      which: (bin) => (bin === "security" ? "/usr/bin/security" : null),
      run: async (): Promise<CommandResult> => ({
        exitCode: 1,
        stdout: "",
        stderr: `keychain error while storing ${secret}`,
        timedOut: false,
      }),
    };

    const store = new SystemKeyringStore(runner, { platform: "darwin", env: {} });
    let errMessage = "";
    try {
      await store.set(SECRET_KEYS.CLOUDFLARE_API_TOKEN, secret);
    } catch (err) {
      errMessage = err instanceof Error ? err.message : String(err);
    }
    expect(errMessage).toContain("Failed to store secret");
    expect(errMessage).not.toContain("11112222333344445555");
  });
});

describe("config load/save", () => {
  test("loads defaults, persists config.json, and respects env + overrides", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-cfg-"));
    try {
      const cfg = loadConfig(
        { farcastHome: tmpDir, cloudflareAccountId: "acct-from-override" },
        {}
      );
      expect(cfg.farcastHome).toBe(tmpDir);
      expect(cfg.dbPath).toBe(path.join(tmpDir, "farcast.db"));
      expect(cfg.cloudflareNamespace).toBe("farcast");
      expect(cfg.defaultWriteTokenTtlSeconds).toBe(7200);
      expect(cfg.defaultReadTokenTtlSeconds).toBe(3600);
      expect(cfg.agyTokenTtlSeconds).toBe(86400);
      expect(cfg.gcMaxAgeDays).toBe(7);

      ensureFarcastDirs(cfg);
      saveConfig({
        ...cfg,
        defaultAgyProject: "proj-1",
        defaultAgyModel: "gemini-4-neon-low",
        defaultCodexEnv: "env-1",
      });

      const reloaded = loadConfig(
        { farcastHome: tmpDir },
        { CLOUDFLARE_ARTIFACTS_NAMESPACE: "prod-ns" }
      );
      expect(reloaded.cloudflareAccountId).toBe("acct-from-override");
      expect(reloaded.cloudflareNamespace).toBe("prod-ns");
      expect(reloaded.defaultAgyProject).toBe("proj-1");
      expect(reloaded.defaultAgyModel).toBe("gemini-4-neon-low");
      expect(reloaded.defaultCodexEnv).toBe("env-1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
