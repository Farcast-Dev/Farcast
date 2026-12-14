import { describe, expect, test } from "bun:test";
import { ArtifactsHandoffProvider, type ArtifactsApi } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/exec.ts";
import { FarcastError } from "../src/types.ts";

const PRIVATE_IMPORT_ERROR =
  'cf artifacts namespaces repos import failed (exit 1, status 422): [10106] Repository "https://github.com/acme/private.git" requires authentication (HTTP 401). Only public repositories can be imported.';

class RecordingRunner implements CommandRunner {
  calls: string[][] = [];
  envs: Array<CommandOptions["env"]> = [];
  constructor(private readonly failOn?: string) {}
  which(): string | null {
    return "/usr/bin/git";
  }
  async run(cmd: string[], options?: CommandOptions): Promise<CommandResult> {
    this.calls.push(cmd);
    this.envs.push(options?.env);
    if (this.failOn && cmd.includes(this.failOn)) {
      return { exitCode: 128, stdout: "", stderr: "fatal: could not read Username", timedOut: false };
    }
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }
}

function fakeClient(importError: Error | null) {
  const log: string[] = [];
  let tokenSeq = 0;
  const client: ArtifactsApi = {
    namespace: "farcast",
    async createRepo(req) {
      log.push(`createRepo:${req.name}:${req.default_branch}`);
      return { id: "r1", name: req.name, description: null, default_branch: req.default_branch ?? "main", remote: `https://acct.artifacts.cloudflare.net/git/farcast/${req.name}.git`, token: "art_v1_unused" };
    },
    async importRepo(name) {
      log.push(`importRepo:${name}`);
      if (importError) throw importError;
      return { id: "r1", name, description: null, default_branch: "main", remote: `https://acct.artifacts.cloudflare.net/git/farcast/${name}.git`, token: "art_v1_unused" };
    },
    async getRepo() {
      return null;
    },
    async listRepos() {
      return { repos: [] };
    },
    async deleteRepo() {
      return { deleted: true };
    },
    async getCommitLog() {
      return [{ sha: "a".repeat(40) }];
    },
    async createToken(req) {
      tokenSeq++;
      log.push(`createToken:${req.scope}:${req.ttl}`);
      return { id: `tok${tokenSeq}`, plaintext: `art_v1_secret${tokenSeq}`, scope: req.scope, expires_at: "2030-01-01T00:00:00Z" };
    },
    async listTokens() {
      return [];
    },
    async revokeToken(id) {
      log.push(`revoke:${id}`);
      return true;
    },
    async checkReachability() {
      return { ok: true, detail: "ok" };
    },
  };
  return { client, log };
}

const params = {
  attemptId: "run1-codex",
  runId: "run1",
  agent: "codex" as const,
  repo: "acme/private",
  baseBranch: "main",
};

describe("ArtifactsHandoffProvider with private GitHub repos", () => {
  test("falls back to create + local push when Artifacts cannot import the repo", async () => {
    const { client, log } = fakeClient(new FarcastError("ARTIFACTS_ERROR", PRIVATE_IMPORT_ERROR));
    const runner = new RecordingRunner();
    const provider = new ArtifactsHandoffProvider({ client, config: loadConfig({ farcastHome: "/tmp/farcast-test-home" }, {}), runner });

    const creds = await provider.prepare(params);

    expect(creds.remoteUrl).toBe("https://acct.artifacts.cloudflare.net/git/farcast/run-run1-codex.git");
    expect(log).toEqual([
      "importRepo:run-run1-codex",
      "createRepo:run-run1-codex:main",
      "createToken:write:900", // seed token for the local push
      "revoke:tok1", // seed token revoked straight after the push
      "createToken:write:7200", // the agent's own token
    ]);
    const fetchCmd = runner.calls.find((c) => c.includes("fetch"));
    expect(fetchCmd).toContain("https://github.com/acme/private.git");
    const pushCmd = runner.calls.find((c) => c.includes("push"));
    expect(pushCmd).toContain("https://acct.artifacts.cloudflare.net/git/farcast/run-run1-codex.git");
    expect(pushCmd).toContain("refs/heads/main:refs/heads/main");
    // The seed token travels in git's env config, never in world-readable argv.
    expect(pushCmd?.join(" ")).not.toContain("Bearer");
    const pushEnv = runner.envs[runner.calls.findIndex((c) => c.includes("push"))];
    expect(pushEnv?.GIT_CONFIG_KEY_0).toBe("credential.helper");
    expect(pushEnv?.GIT_CONFIG_VALUE_1).toMatch(/^Authorization: Bearer /);
  });

  test("surfaces a clear error (without the token) when the local fetch fails", async () => {
    const { client, log } = fakeClient(new FarcastError("ARTIFACTS_ERROR", PRIVATE_IMPORT_ERROR));
    const provider = new ArtifactsHandoffProvider({
      client,
      config: loadConfig({ farcastHome: "/tmp/farcast-test-home" }, {}),
      runner: new RecordingRunner("fetch"),
    });

    const err = (await provider.prepare(params).then(() => null, (e: unknown) => e)) as Error | null;
    expect(err?.message).toContain("git fetch from source");
    expect(err?.message).not.toContain("art_v1_secret");
    expect(log).toContain("revoke:tok1");
  });

  test("other import errors are not swallowed", async () => {
    const { client, log } = fakeClient(new FarcastError("ARTIFACTS_ERROR", "status 500: internal error"));
    const provider = new ArtifactsHandoffProvider({ client, config: loadConfig({ farcastHome: "/tmp/farcast-test-home" }, {}), runner: new RecordingRunner() });
    await expect(provider.prepare(params)).rejects.toThrow("internal error");
    expect(log).not.toContain("createRepo:run-run1-codex:main");
  });
});

describe("ArtifactsHandoffProvider.cleanup", () => {
  test("still revokes the attempt token and deletes the repo when listing tokens fails", async () => {
    const { client, log } = fakeClient(null);
    const deleted: string[] = [];
    client.listTokens = async () => {
      throw new FarcastError("ARTIFACTS_ERROR", "listTokens 503");
    };
    client.deleteRepo = async (name) => {
      deleted.push(name);
      return { deleted: true };
    };
    const provider = new ArtifactsHandoffProvider({
      client,
      config: loadConfig({ farcastHome: "/tmp/farcast-test-home" }, {}),
      runner: new RecordingRunner(),
    });

    const attempt = { artifactsRepo: "run-run1-codex", artifactsTokenId: "tok_agent" } as Parameters<
      typeof provider.cleanup
    >[0]["attempt"];
    const err = await provider.cleanup({ attempt, repo: "acme/app" }).then(() => null, (e: unknown) => e);

    expect(err).toBeInstanceOf(FarcastError);
    expect((err as Error).message).toContain("listTokens 503");
    expect(log).toContain("revoke:tok_agent");
    expect(deleted).toEqual(["run-run1-codex"]);
  });

  test("gc's deleteRepoByName keeps going after a revoke fails", async () => {
    const { client } = fakeClient(null);
    const deleted: string[] = [];
    client.listTokens = async () => [
      { id: "tok_a", scope: "write", expires_at: "2030-01-01T00:00:00Z" },
      { id: "tok_b", scope: "read", expires_at: "2030-01-01T00:00:00Z" },
    ] as Awaited<ReturnType<ArtifactsApi["listTokens"]>>;
    const revoked: string[] = [];
    client.revokeToken = async (id) => {
      if (id === "tok_a") throw new FarcastError("ARTIFACTS_ERROR", "revoke 500");
      revoked.push(id);
      return true;
    };
    client.deleteRepo = async (name) => {
      deleted.push(name);
      return { deleted: true };
    };
    const provider = new ArtifactsHandoffProvider({
      client,
      config: loadConfig({ farcastHome: "/tmp/farcast-test-home" }, {}),
      runner: new RecordingRunner(),
    });

    await expect(provider.deleteRepoByName("run-old-claude")).rejects.toThrow(/revoke 500/);
    expect(revoked).toEqual(["tok_b"]);
    expect(deleted).toEqual(["run-old-claude"]);
  });
});
