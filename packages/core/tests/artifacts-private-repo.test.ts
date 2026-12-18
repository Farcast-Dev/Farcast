import { describe, expect, test } from "bun:test";
import {
  ArtifactsHandoffProvider,
  artifactsBaselineRepoName,
  artifactsRepoDescription,
  sanitizeArtifactsRepoName,
  type ArtifactsApi,
} from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/exec.ts";
import { FarcastError } from "../src/types.ts";

const PRIVATE_IMPORT_ERROR =
  'cf artifacts namespaces repos import failed (exit 1, status 422): [10106] Repository "https://github.com/acme/private.git" requires authentication (HTTP 401). Only public repositories can be imported.';

class RecordingRunner implements CommandRunner {
  calls: string[][] = [];
  envs: Array<CommandOptions["env"]> = [];
  constructor(private readonly failOn: string[] = []) {}
  which(): string | null {
    return "/usr/bin/git";
  }
  async run(cmd: string[], options?: CommandOptions): Promise<CommandResult> {
    this.calls.push(cmd);
    this.envs.push(options?.env);
    if (this.failOn.some((sub) => cmd.includes(sub))) {
      return { exitCode: 128, stdout: "", stderr: "fatal: could not read Username", timedOut: false };
    }
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }
}

function fakeClient(importError: Error | null) {
  const log: string[] = [];
  const requests: Record<string, unknown[]> = { createRepo: [], importRepo: [], forkRepo: [] };
  let tokenSeq = 0;
  const remote = (name: string) => `https://acct.artifacts.cloudflare.net/git/farcast/${name}.git`;
  const client: ArtifactsApi = {
    namespace: "farcast",
    async createRepo(req) {
      log.push(`createRepo:${req.name}:${req.default_branch}`);
      requests.createRepo!.push(req);
      return { id: "r1", name: req.name, description: req.description ?? null, default_branch: req.default_branch ?? "main", remote: remote(req.name), token: "art_v1_unused" };
    },
    async importRepo(name, req) {
      log.push(`importRepo:${name}`);
      requests.importRepo!.push(req);
      if (importError) throw importError;
      return { id: "r1", name, description: null, default_branch: "main", remote: remote(name), token: "art_v1_unused" };
    },
    async forkRepo(source, req) {
      log.push(`forkRepo:${source}->${req.name}`);
      requests.forkRepo!.push(req);
      return { id: `f_${req.name}`, name: req.name, description: req.description ?? null, default_branch: "main", remote: remote(req.name), token: "art_v1_unused", objects: 3 };
    },
    async getRepo() {
      return null;
    },
    async listRepos() {
      return { repos: [] };
    },
    async deleteRepo(name) {
      log.push(`deleteRepo:${name}`);
      return { deleted: true };
    },
    async getCommitLog(name) {
      log.push(`getCommitLog:${name}`);
      return [{ sha: "a".repeat(40) }];
    },
    async createToken(req) {
      tokenSeq++;
      log.push(`createToken:${req.repo}:${req.scope}:${req.ttl}`);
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
  return { client, log, requests };
}

const runParams = {
  runId: "run1",
  repo: "acme/private",
  baseBranch: "main",
  task: "Fix the login bug",
};

const params = {
  attemptId: "run1-codex",
  runId: "run1",
  agent: "codex" as const,
  repo: "acme/private",
  baseBranch: "main",
  task: "Fix the login bug",
};

const config = () => loadConfig({ farcastHome: "/tmp/farcast-test-home" }, {});

describe("ArtifactsHandoffProvider baseline + fork", () => {
  test("imports a public repo once as a read-only baseline and forks it per agent with descriptions", async () => {
    const { client, log, requests } = fakeClient(null);
    const runner = new RecordingRunner();
    const provider = new ArtifactsHandoffProvider({ client, config: config(), runner });

    const baseline = await provider.prepareRun({ ...runParams, repo: "acme/app" });
    expect(baseline).toEqual({ repoName: "base-run1", baseSha: "a".repeat(40) });
    const creds = await Promise.all(
      (["claude", "codex", "agy"] as const).map((agent) =>
        provider.prepare({ ...params, repo: "acme/app", attemptId: `run1-${agent}`, agent, baseline })
      )
    );

    expect(log.filter((l) => l.startsWith("importRepo"))).toEqual(["importRepo:base-run1"]);
    expect(requests.importRepo).toEqual([{ url: "https://github.com/acme/app.git", branch: "main", read_only: true }]);
    expect(log.filter((l) => l.startsWith("forkRepo")).sort()).toEqual([
      "forkRepo:base-run1->run-run1-agy",
      "forkRepo:base-run1->run-run1-claude",
      "forkRepo:base-run1->run-run1-codex",
    ]);
    expect(requests.forkRepo).toContainEqual({
      name: "run-run1-codex",
      description: "farcast run run1 · codex · acme/app@main · Fix the login bug",
      read_only: false,
      default_branch_only: true,
    });
    expect(log.filter((l) => l.startsWith("getCommitLog"))).toEqual(["getCommitLog:base-run1"]);
    // Visibility is checked anonymously, as Cloudflare's importer sees it: the user's git config is ignored.
    expect(runner.calls).toEqual([["git", "ls-remote", "--", "https://github.com/acme/app.git", "HEAD"]]);
    expect(runner.envs[0]).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    expect(creds.map((c) => c.repoName).sort()).toEqual(["run-run1-agy", "run-run1-claude", "run-run1-codex"]);
    expect(creds.every((c) => c.baseSha === "a".repeat(40))).toBe(true);
    expect(creds.find((c) => c.repoName === "run-run1-codex")?.remoteUrl).toBe(
      "https://acct.artifacts.cloudflare.net/git/farcast/run-run1-codex.git"
    );
    expect(log).toContain("createToken:run-run1-agy:write:86400");
    expect(log).toContain("createToken:run-run1-codex:write:7200");
  });

  test("prepare refuses to run without the run's baseline", async () => {
    const { client, log } = fakeClient(null);
    const provider = new ArtifactsHandoffProvider({ client, config: config(), runner: new RecordingRunner() });
    await expect(provider.prepare(params)).rejects.toThrow(/prepareRun/);
    expect(log).toEqual([]);
  });

  test("descriptions are redacted and capped", () => {
    const token = `ghp_${"A".repeat(36)}`;
    const description = artifactsRepoDescription({
      runId: "run1",
      agent: "claude",
      repo: "https://user:hunter2secret@github.com/acme/app.git",
      baseBranch: "main",
      task: `${"x".repeat(110)} ${token} ${"y".repeat(300)}`,
    });
    expect(description).not.toContain(token.slice(0, 20));
    expect(description).not.toContain("hunter2secret");
    expect(Array.from(description).length).toBeLessThanOrEqual(200);
    expect(description.startsWith("farcast run run1 · claude · ")).toBe(true);
    expect(artifactsRepoDescription({ runId: "r", repo: "o/r", baseBranch: "dev", task: "a\n  b" })).toBe(
      "farcast run r · o/r@dev · a b"
    );
  });

  test("repo names stay within Cloudflare's 63-character limit", () => {
    expect(artifactsBaselineRepoName("Run_1")).toBe("base-run-1");
    expect(sanitizeArtifactsRepoName("x".repeat(80))).toHaveLength(63);
  });

  test("cleanupRun deletes the baseline and gc lists stale base-* repos", async () => {
    const { client, log } = fakeClient(null);
    client.listRepos = async () => ({
      repos: ["run-old-claude", "base-old", "unrelated"].map((name) => ({
        id: name, name, description: null, default_branch: "main", created_at: "2020-01-01T00:00:00Z",
        updated_at: "2020-01-01T00:00:00Z", last_push_at: null, source: null, read_only: false, remote: "r",
      })),
    });
    const provider = new ArtifactsHandoffProvider({ client, config: config(), runner: new RecordingRunner() });

    expect(await provider.cleanupRun("run1")).toEqual({ artifactsDeleted: true, tokensRevoked: 0 });
    expect(log).toContain("deleteRepo:base-run1");
    expect((await provider.listStaleRepos(7)).map((r) => r.name)).toEqual(["run-old-claude", "base-old"]);
  });
});

describe("ArtifactsHandoffProvider with private GitHub repos", () => {
  test("seeds a repo that is not publicly readable by create + local push, never calling the importer, then forks", async () => {
    const { client, log, requests } = fakeClient(new FarcastError("ARTIFACTS_ERROR", PRIVATE_IMPORT_ERROR));
    const runner = new RecordingRunner(["ls-remote"]);
    const provider = new ArtifactsHandoffProvider({ client, config: config(), runner });

    const baseline = await provider.prepareRun(runParams);
    const creds = await provider.prepare({ ...params, baseline });
    await provider.prepare({ ...params, attemptId: "run1-claude", agent: "claude", baseline });

    expect(creds.remoteUrl).toBe("https://acct.artifacts.cloudflare.net/git/farcast/run-run1-codex.git");
    expect(log).toEqual([
      "createRepo:base-run1:main",
      "createToken:base-run1:write:900", // seed token for the local push
      "revoke:tok1", // seed token revoked straight after the push
      "getCommitLog:base-run1",
      "forkRepo:base-run1->run-run1-codex",
      "createToken:run-run1-codex:write:7200", // the agent's own token
      "forkRepo:base-run1->run-run1-claude",
      "createToken:run-run1-claude:write:7200",
    ]);
    expect(requests.createRepo).toEqual([
      { name: "base-run1", default_branch: "main", description: "farcast run run1 · acme/private@main · Fix the login bug" },
    ]);
    expect(runner.calls.filter((c) => c.includes("push"))).toHaveLength(1);
    const fetchCmd = runner.calls.find((c) => c.includes("fetch"));
    expect(fetchCmd).toContain("https://github.com/acme/private.git");
    const pushCmd = runner.calls.find((c) => c.includes("push"));
    expect(pushCmd).toContain("https://acct.artifacts.cloudflare.net/git/farcast/base-run1.git");
    expect(pushCmd).toContain("refs/heads/main:refs/heads/main");
    // The seed token travels in git's env config, never in world-readable argv.
    expect(pushCmd?.join(" ")).not.toContain("Bearer");
    const pushEnv = runner.envs[runner.calls.findIndex((c) => c.includes("push"))];
    expect(pushEnv?.GIT_CONFIG_KEY_0).toBe("credential.helper");
    expect(pushEnv?.GIT_CONFIG_VALUE_1).toMatch(/^Authorization: Bearer /);
  });

  test("pushes a branch over Artifacts' per-push size limit in pieces along its first-parent line", async () => {
    const tooLarge = "remote: artifacts_git_receive_pack_request_too_large: push is 74.4 MiB, limit is 64.0 MiB";
    const pushes: string[] = [];
    const rejectOnce = new Set(["refs/heads/main", "c2"]);
    const runner: CommandRunner = {
      which: () => "/usr/bin/git",
      run: async (cmd) => {
        const ok = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        if (cmd.includes("ls-remote")) return { ...ok, exitCode: 128 };
        if (cmd.includes("rev-list")) return { ...ok, stdout: "c1\nc2\nc3\nc4\n" };
        if (!cmd.includes("push")) return ok;
        const rev = cmd.at(-1)!.split(":")[0]!;
        pushes.push(rev);
        return rejectOnce.delete(rev) ? { ...ok, exitCode: 1, stderr: tooLarge } : ok;
      },
    };
    const { client } = fakeClient(null);
    const provider = new ArtifactsHandoffProvider({ client, config: config(), runner });

    await provider.prepareRun(runParams);
    // Whole branch refused, then half the line (c2) refused, then one commit at a time.
    expect(pushes).toEqual(["refs/heads/main", "c2", "c1", "c2", "c3", "c4"]);

    rejectOnce.add("refs/heads/main");
    runner.run = (async (cmd: string[]) => {
      if (cmd.includes("ls-remote")) return { exitCode: 128, stdout: "", stderr: "", timedOut: false };
      if (cmd.includes("rev-list")) return { exitCode: 0, stdout: "c1\n", stderr: "", timedOut: false };
      if (cmd.includes("push")) return { exitCode: 1, stdout: "", stderr: tooLarge, timedOut: false };
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }) as CommandRunner["run"];
    await expect(provider.prepareRun(runParams)).rejects.toThrow(/commit 1 of 1 on main.*limit is 64.0 MiB/);
  });

  test("surfaces a clear error (without the token) when the local fetch fails", async () => {
    const { client, log } = fakeClient(new FarcastError("ARTIFACTS_ERROR", PRIVATE_IMPORT_ERROR));
    const provider = new ArtifactsHandoffProvider({ client, config: config(), runner: new RecordingRunner(["ls-remote", "fetch"]) });

    const err = (await provider.prepareRun(runParams).then(() => null, (e: unknown) => e)) as FarcastError | null;
    expect(err?.code).toBe("ARTIFACTS_ERROR");
    expect(err?.message).toContain("baseline repo base-run1");
    expect(err?.message).toContain("git fetch from source");
    expect(err?.message).not.toContain("art_v1_secret");
    expect(log).toContain("revoke:tok1");
    expect(log.some((l) => l.startsWith("forkRepo"))).toBe(false);
  });

  test("other import errors are not swallowed", async () => {
    const { client, log } = fakeClient(new FarcastError("ARTIFACTS_ERROR", "status 500: internal error"));
    const provider = new ArtifactsHandoffProvider({ client, config: config(), runner: new RecordingRunner() });
    await expect(provider.prepareRun(runParams)).rejects.toThrow("internal error");
    expect(log).not.toContain("createRepo:base-run1:main");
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
