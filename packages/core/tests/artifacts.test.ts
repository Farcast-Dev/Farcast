import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ArtifactsHandoffProvider,
  CloudflareArtifactsClient,
  GitHubHandoffProvider,
  type FetchLike,
} from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { BunCommandRunner, type CommandOptions, type CommandResult, type CommandRunner } from "../src/exec.ts";
import { FarcastError, type AttemptRecord } from "../src/types.ts";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("CloudflareArtifactsClient token verification", () => {
  const listOk = jsonResponse({ result: [], success: true, errors: [], messages: [], result_info: { total_count: 0 } });

  function clientWith(handler: (url: string) => Response) {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      return url.includes("/artifacts/") ? listOk.clone() : handler(url);
    };
    const client = new CloudflareArtifactsClient({ accountId: "acct", apiToken: "cf-secret-token-123456", fetch: fetchImpl });
    return { client, urls };
  }

  test("reports an active account-owned token and its expiry", async () => {
    const { client, urls } = clientWith((url) =>
      url.endsWith("/accounts/acct/tokens/verify")
        ? jsonResponse({ success: true, result: { id: "t1", status: "active", expires_on: "2999-01-01T00:00:00Z" } })
        : jsonResponse({ success: false }, 404),
    );
    const reach = await client.checkReachability();
    expect(reach.ok).toBe(true);
    expect(reach.detail).toContain("token active, expires 2999-01-01T00:00:00Z");
    expect(urls.some((u) => u.endsWith("/user/tokens/verify"))).toBe(false);
  });

  test("falls back to the user-token endpoint and fails a disabled token", async () => {
    const { client } = clientWith((url) =>
      url.endsWith("/user/tokens/verify")
        ? jsonResponse({ success: true, result: { id: "t1", status: "disabled" } })
        : jsonResponse({ success: false }, 401),
    );
    const reach = await client.checkReachability();
    expect(reach.ok).toBe(false);
    expect(reach.detail).toContain("API token status is disabled");
    expect(reach.detail).not.toContain("cf-secret-token-123456");
  });

  test("keeps the check passing when the token cannot be verified", async () => {
    const { client } = clientWith(() => jsonResponse({ success: false }, 403));
    const reach = await client.checkReachability();
    expect(reach.ok).toBe(true);
    expect(reach.detail).toContain("token status unknown");
  });
});

describe("CloudflareArtifactsClient", () => {
  test("constructs exact Cloudflare v4 URLs, retries 409 on import, mints/revokes tokens, checks log, and deletes repo", async () => {
    const recorded: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    let importCalls = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const auth = headers.get("Authorization");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      recorded.push({ method, url, auth, body });

      if (method === "POST" && url.endsWith("/repos/run-att1/import")) {
        importCalls++;
        if (importCalls < 3) {
          return jsonResponse(
            {
              result: null,
              success: false,
              errors: [{ code: 10409, message: "Import in progress" }],
              messages: [],
            },
            409,
            { "Retry-After": "0" }
          );
        }
        return jsonResponse(
          {
            result: {
              id: "repo_1",
              name: "run-att1",
              description: null,
              default_branch: "main",
              remote: "https://acct_xyz.artifacts.cloudflare.net/git/default/run-att1.git",
              token: "art_v2_x_initial00000000000000000000000000000000?expires=1770000000",
            },
            success: true,
            errors: [],
            messages: [],
          },
          201
        );
      }

      if (method === "POST" && url.endsWith("/tokens")) {
        return jsonResponse(
          {
            result: {
              id: "tok_abc",
              plaintext: "art_v2_x_1111111111111111111111111111111111111111?expires=1770007200",
              scope: (body as { scope: string }).scope,
              expires_at: "2026-12-13T02:00:00.000Z",
            },
            success: true,
            errors: [],
            messages: [],
          },
          201
        );
      }

      if (method === "GET" && url.includes("/repos/run-att1/log?")) {
        if (url.includes("ref=missing")) {
          return jsonResponse(
            {
              result: null,
              success: false,
              errors: [{ code: 10200, message: "Ref not found" }],
              messages: [],
            },
            404
          );
        }
        return jsonResponse({
          result: [
            {
              sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              message: "Agent commit",
            },
          ],
          success: true,
          errors: [],
          messages: [],
        });
      }

      if (method === "DELETE" && url.endsWith("/tokens/tok_abc")) {
        return jsonResponse({
          result: { id: "tok_abc" },
          success: true,
          errors: [],
          messages: [],
        });
      }

      if (method === "DELETE" && url.endsWith("/repos/run-att1")) {
        return jsonResponse(
          {
            result: { id: "repo_1" },
            success: true,
            errors: [],
            messages: [],
          },
          202
        );
      }

      return jsonResponse({ result: null, success: false, errors: [{ code: 500, message: "Unhandled" }], messages: [] }, 500);
    };

    const sleepCalls: number[] = [];
    const client = new CloudflareArtifactsClient({
      accountId: "acct_xyz",
      apiToken: "cf_secret_token_999",
      namespace: "default",
      fetch: mockFetch,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      conflictRetryBaseDelayMs: 10,
    });

    const imported = await client.importRepo("run-att1", {
      url: "https://github.com/acme/app.git",
      branch: "main",
    });
    expect(importCalls).toBe(3);
    expect(sleepCalls.length).toBe(2);
    expect(imported.remote).toBe(
      "https://acct_xyz.artifacts.cloudflare.net/git/default/run-att1.git"
    );
    expect(recorded[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct_xyz/artifacts/namespaces/default/repos/run-att1/import"
    );
    expect(recorded[0]?.auth).toBe("Bearer cf_secret_token_999");

    const tok = await client.createToken({ repo: "run-att1", scope: "write", ttl: 7200 });
    expect(tok.id).toBe("tok_abc");
    expect(tok.scope).toBe("write");

    const log = await client.getCommitLog("run-att1", "result", 1);
    expect(log?.[0]?.sha).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(await client.getCommitLog("run-att1", "missing", 1)).toBeNull();

    expect(await client.revokeToken("tok_abc")).toBe(true);
    const deleted = await client.deleteRepo("run-att1");
    expect(deleted).toEqual({ deleted: true, id: "repo_1" });
  });

  test("redacts API token from thrown errors", async () => {
    const apiToken = "cf_super_secret_token_abcdef";
    const client = new CloudflareArtifactsClient({
      accountId: "acct_1",
      apiToken,
      fetch: async () =>
        jsonResponse(
          {
            result: null,
            success: false,
            errors: [{ code: 9109, message: `Invalid token Authorization: Bearer ${apiToken}` }],
            messages: [],
          },
          401
        ),
    });

    let errMsg = "";
    try {
      await client.listRepos();
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("status 401");
    expect(errMsg).not.toContain(apiToken);
  });
});

describe("ArtifactsHandoffProvider", () => {
  test("prepares repo with 7200s TTL for claude, 86400s TTL for agy, checks result head, mints 3600s read token, and cleans up", async () => {
    const createdTokenBodies: Array<{ repo: string; scope: string; ttl: number }> = [];
    const revokedTokens: string[] = [];
    const deletedRepos: string[] = [];
    const imports: Array<{ url: string; body: unknown }> = [];
    const forks: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (method === "POST" && (url.includes("/import") || url.endsWith("/fork"))) {
        const isFork = url.endsWith("/fork");
        if (isFork) forks.push({ url, body: body as Record<string, unknown> });
        else imports.push({ url, body });
        const repoName = isFork ? (body as { name: string }).name : url.split("/repos/")[1]!.split("/import")[0]!;
        return jsonResponse({
          result: {
            id: `id_${repoName}`,
            name: repoName,
            description: null,
            default_branch: "main",
            remote: `https://acct_1.artifacts.cloudflare.net/git/default/${repoName}.git`,
            token: "art_v2_x_init000000000000000000000000000000000000?expires=1770000000",
          },
          success: true,
          errors: [],
          messages: [],
        });
      }

      if (method === "POST" && url.endsWith("/tokens")) {
        const req = body as { repo: string; scope: string; ttl: number };
        createdTokenBodies.push(req);
        return jsonResponse({
          result: {
            id: `tok_${createdTokenBodies.length}`,
            plaintext: `art_v2_x_${String(createdTokenBodies.length).padStart(40, "0")}?expires=1770007200`,
            scope: req.scope,
            expires_at: "2026-12-13T00:00:00.000Z",
          },
          success: true,
          errors: [],
          messages: [],
        });
      }

      if (method === "GET" && url.includes("/log?")) {
        if (url.includes("ref=main")) {
          return jsonResponse({
            result: [{ sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }],
            success: true,
            errors: [],
            messages: [],
          });
        }
        return jsonResponse({
          result: [{ sha: "cccccccccccccccccccccccccccccccccccccccc" }],
          success: true,
          errors: [],
          messages: [],
        });
      }

      if (method === "GET" && url.includes("/tokens?")) {
        return jsonResponse({
          result: [
            {
              id: "tok_1",
              scope: "write",
              state: "active",
              created_at: "2026-12-12T00:00:00.000Z",
              expires_at: "2026-12-13T00:00:00.000Z",
            },
            {
              id: "tok_3",
              scope: "read",
              state: "active",
              created_at: "2026-12-12T01:00:00.000Z",
              expires_at: "2026-12-12T02:00:00.000Z",
            },
          ],
          success: true,
          errors: [],
          messages: [],
        });
      }

      if (method === "DELETE" && url.includes("/tokens/")) {
        const id = url.split("/tokens/")[1]!;
        revokedTokens.push(id);
        return jsonResponse({ result: { id }, success: true, errors: [], messages: [] });
      }

      if (method === "DELETE" && url.includes("/repos/")) {
        const name = url.split("/repos/")[1]!;
        deletedRepos.push(name);
        return jsonResponse({ result: { id: "repo_1" }, success: true, errors: [], messages: [] }, 202);
      }

      return jsonResponse({ result: [], success: true, errors: [], messages: [] });
    };

    const config = loadConfig({ farcastHome: "/tmp/farcast-test-home" }, {});
    const client = new CloudflareArtifactsClient({
      accountId: "acct_1",
      apiToken: "cf_token_123",
      fetch: mockFetch,
      sleep: async () => {},
    });
    const publicRepoRunner: CommandRunner = {
      which: () => "/usr/bin/git",
      run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
    };
    const provider = new ArtifactsHandoffProvider({ client, config, runner: publicRepoRunner });

    const baseline = await provider.prepareRun({ runId: "run_1", repo: "acme/app", baseBranch: "main", task: "Add tests" });
    expect(baseline).toEqual({ repoName: "base-run-1", baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" });
    expect(imports).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/acct_1/artifacts/namespaces/default/repos/base-run-1/import",
        body: { url: "https://github.com/acme/app.git", branch: "main", read_only: true },
      },
    ]);
    // The import's own write token is revoked; the baseline never gets one of Farcast's.
    expect(revokedTokens.sort()).toEqual(["tok_1", "tok_3"]);
    expect(createdTokenBodies).toHaveLength(0);
    revokedTokens.length = 0;

    const claudeCreds = await provider.prepare({
      attemptId: "att_claude",
      runId: "run_1",
      agent: "claude",
      repo: "acme/app",
      baseBranch: "main",
      task: "Add tests",
      baseline,
    });
    expect(claudeCreds.repoName).toBe("run-att-claude");
    expect(forks).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/acct_1/artifacts/namespaces/default/repos/base-run-1/fork",
        body: {
          name: "run-att-claude",
          description: "farcast run run_1 · claude · acme/app@main · Add tests",
          read_only: false,
          default_branch_only: true,
        },
      },
    ]);
    expect(claudeCreds.remoteUrl).toBe("https://acct_1.artifacts.cloudflare.net/git/default/run-att-claude.git");
    // Tokens active right after the fork (the fork's own token) are revoked before
    // the attempt's write token is minted.
    expect(revokedTokens.sort()).toEqual(["tok_1", "tok_3"]);
    expect(createdTokenBodies).toHaveLength(1);
    expect(claudeCreds.baseSha).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(createdTokenBodies[0]).toEqual({
      repo: "run-att-claude",
      scope: "write",
      ttl: 7200,
    });

    await provider.prepare({
      attemptId: "att_agy",
      runId: "run_1",
      agent: "agy",
      repo: "acme/app",
      baseBranch: "main",
      baseline,
      useNetworkSecret: true,
    });
    expect(imports).toHaveLength(1);
    expect(forks.map((f) => f.body.name)).toEqual(["run-att-claude", "run-att-agy"]);
    expect(createdTokenBodies[1]).toEqual({
      repo: "run-att-agy",
      scope: "write",
      ttl: 86400,
    });

    const attempt: AttemptRecord = {
      id: "att_claude",
      runId: "run_1",
      agent: "claude",
      sessionId: null,
      link: null,
      status: "running",
      lastReportedStatus: null,
      artifactsRepo: claudeCreds.repoName,
      artifactsRemote: claudeCreds.remoteUrl,
      artifactsTokenId: claudeCreds.tokenId ?? null,
      handoffBranch: "result",
      resultSha: null,
      baseSha: claudeCreds.baseSha ?? null,
      worktreePath: null,
      prUrl: null,
      tmuxSession: null,
      logPath: null,
      error: null,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
      startedAt: null,
      finishedAt: null,
    };

    const head = await provider.checkResultHead({ attempt, repo: "acme/app" });
    expect(head).toBe("cccccccccccccccccccccccccccccccccccccccc");

    const readAccess = await provider.mintReadAccess(attempt, "acme/app");
    expect(readAccess.readToken).toBeDefined();
    expect(createdTokenBodies[2]).toEqual({
      repo: "run-att-claude",
      scope: "read",
      ttl: 3600,
    });

    revokedTokens.length = 0;
    const cleaned = await provider.cleanup({ attempt, repo: "acme/app" });
    expect(cleaned).toEqual({ artifactsDeleted: true, tokensRevoked: 2 });
    expect(revokedTokens.sort()).toEqual(["tok_1", "tok_3"]);
    expect(deletedRepos).toEqual(["run-att-claude"]);
  });
});

describe("GitHubHandoffProvider.cleanup", () => {
  const attempt: AttemptRecord = {
    id: "run1-codex",
    runId: "run1",
    agent: "codex",
    sessionId: null,
    link: null,
    status: "done",
    lastReportedStatus: null,
    artifactsRepo: null,
    artifactsRemote: null,
    artifactsTokenId: null,
    handoffBranch: "farcast/run1-codex",
    resultSha: null,
    baseSha: null,
    worktreePath: null,
    prUrl: null,
    tmuxSession: null,
    logPath: null,
    error: null,
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
  };
  const pushResult = (result: Partial<CommandResult>, calls: Array<{ cmd: string[]; options?: CommandOptions }> = []): CommandRunner => ({
    which: () => "/usr/bin/git",
    run: async (cmd, options) => {
      calls.push({ cmd, options });
      const ok = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      return cmd[1] === "init" ? ok : { ...ok, ...result };
    },
  });

  test("pushes the deletion from a private empty repo, with a lease when the expected head is known", async () => {
    const calls: Array<{ cmd: string[]; options?: CommandOptions }> = [];
    const provider = new GitHubHandoffProvider(pushResult({}, calls));
    await provider.cleanup({ attempt, repo: "acme/app" });
    await provider.cleanup({ attempt, repo: "acme/app", expectedSha: "b".repeat(40) });
    expect(calls.filter((c) => c.cmd[1] === "init")).toHaveLength(1);
    const gitDir = calls[0]!.cmd.at(-1)!;
    const [plain, leased] = calls.slice(1);
    expect(plain!.cmd).toEqual([
      "git", `--git-dir=${gitDir}`, "-c", "core.hooksPath=/dev/null", "push", "--no-verify",
      "--delete", "--", "https://github.com/acme/app.git", "refs/heads/farcast/run1-codex",
    ]);
    expect(plain!.options).toEqual({ env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, timeoutMs: 60_000 });
    expect(leased!.cmd).toContain(`--force-with-lease=refs/heads/farcast/run1-codex:${"b".repeat(40)}`);
  });

  test("deletes a branch from outside any git checkout, and a lease keeps a newer push", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-gh-cleanup-"));
    try {
      const real = new BunCommandRunner();
      const remote = path.join(root, "remote.git");
      const outside = path.join(root, "not-a-repo");
      fs.mkdirSync(outside);
      const git = async (...args: string[]) => {
        const res = await real.run(["git", ...args], {
          env: { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
        });
        if (res.exitCode !== 0) throw new Error(res.stderr);
        return res.stdout.trim();
      };
      await git("init", "-q", "--bare", remote);
      const work = path.join(root, "work");
      await git("init", "-q", work);
      await git("-C", work, "commit", "-q", "--allow-empty", "-m", "one");
      const first = await git("-C", work, "rev-parse", "HEAD");
      await git("-C", work, "commit", "-q", "--allow-empty", "-m", "two");
      const second = await git("-C", work, "rev-parse", "HEAD");
      await git("-C", work, "push", "-q", remote, `${second}:refs/heads/${attempt.handoffBranch}`);
      // Every command runs in a directory that is not a git checkout, as `farcast clean` from $HOME would.
      const runner: CommandRunner = {
        which: (bin) => real.which(bin),
        run: (cmd, options) => real.run(cmd, { ...options, cwd: outside }),
      };
      const provider = new GitHubHandoffProvider(runner);
      const has = async () =>
        (await real.run(["git", "--git-dir", remote, "rev-parse", "--verify", "--quiet", `refs/heads/${attempt.handoffBranch}`]))
          .exitCode === 0;

      const stale = await provider.cleanup({ attempt, repo: remote, expectedSha: first }).catch((e: unknown) => e);
      expect(stale).toBeInstanceOf(FarcastError);
      expect(await has()).toBe(true);

      expect(await provider.cleanup({ attempt, repo: remote, expectedSha: second })).toEqual({
        artifactsDeleted: true,
        tokensRevoked: 0,
      });
      expect(await has()).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("deletes the branch, and treats an already-absent branch as cleaned", async () => {
    expect(await new GitHubHandoffProvider(pushResult({})).cleanup({ attempt, repo: "acme/app" })).toEqual({
      artifactsDeleted: true,
      tokensRevoked: 0,
    });
    const absent = pushResult({
      exitCode: 1,
      stderr: "error: unable to delete 'farcast/run1-codex': remote ref does not exist\n",
    });
    expect(await new GitHubHandoffProvider(absent).cleanup({ attempt, repo: "acme/app" })).toEqual({
      artifactsDeleted: false,
      tokensRevoked: 0,
    });
  });

  test("throws a redacted error when the push fails for another reason", async () => {
    const failing = pushResult({
      exitCode: 128,
      stderr: "fatal: Authentication failed for 'https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/app.git'\n",
    });
    const err = await new GitHubHandoffProvider(failing)
      .cleanup({ attempt, repo: "acme/app" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FarcastError);
    expect((err as FarcastError).message).toContain("Authentication failed");
    expect((err as FarcastError).message).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("GitHubHandoffProvider", () => {
  const SHA = "a".repeat(40);
  const providerWith = (result: Partial<CommandResult> | Error) => {
    const calls: Array<{ cmd: string[]; options?: CommandOptions }> = [];
    const runner: CommandRunner = {
      which: () => "/usr/bin/git",
      async run(cmd, options) {
        calls.push({ cmd, options });
        if (result instanceof Error) throw result;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...result };
      },
    };
    return { provider: new GitHubHandoffProvider(runner), calls };
  };
  const params = {
    runId: "run1",
    attemptId: "run1-codex",
    agent: "codex" as const,
    repo: "acme/app",
    baseBranch: "main",
  };

  test("prepare returns the base SHA without prompting for credentials", async () => {
    const { provider, calls } = providerWith({ stdout: `${SHA}\trefs/heads/main\n` });
    const creds = await provider.prepare(params);
    expect(creds).toMatchObject({ mode: "github", branch: "farcast/run1-codex", baseSha: SHA });
    expect(calls[0]?.cmd).toEqual(["git", "ls-remote", "--", "https://github.com/acme/app.git", "refs/heads/main"]);
    expect(calls[0]?.options?.env).toEqual({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });
  });

  test("prepare fails fast on an unreachable repo, a missing base branch, or a git error", async () => {
    const token = "ghp_" + "x".repeat(36);
    const notFound = providerWith({
      exitCode: 128,
      stderr: `remote: Repository not found.\nfatal: repository 'https://${token}@github.com/acme/app.git/' not found`,
    });
    const err1 = (await notFound.provider.prepare(params).catch((e) => e)) as FarcastError;
    expect(err1).toBeInstanceOf(FarcastError);
    expect(err1.code).toBe("NOT_FOUND");
    expect(err1.message).toContain("Repository not found");
    expect(err1.message).not.toContain(token);

    const auth = providerWith({ exitCode: 128, stderr: "fatal: could not read Username for 'https://github.com'" });
    expect(((await auth.provider.prepare(params).catch((e) => e)) as FarcastError).code).toBe("UNAVAILABLE");

    const missingBase = providerWith({ stdout: "" });
    const err3 = (await missingBase.provider.prepare(params).catch((e) => e)) as FarcastError;
    expect(err3.code).toBe("NOT_FOUND");
    expect(err3.message).toContain(`Base branch "main" does not exist`);

    const spawnFail = providerWith(new Error("git: not found"));
    expect(((await spawnFail.provider.prepare(params).catch((e) => e)) as FarcastError).code).toBe("UNAVAILABLE");
  });

  test("checkResultHead stays tolerant of ls-remote failures", async () => {
    const { provider } = providerWith({ exitCode: 128, stderr: "fatal: unable to access" });
    const attempt = { handoffBranch: "farcast/run1-codex" } as AttemptRecord;
    expect(await provider.checkResultHead({ attempt, repo: "acme/app" })).toBeNull();
  });
});

describe("loadConfig worktreesDir", () => {
  test("defaults under farcastHome; config.json and FARCAST_WORKTREES_DIR override it", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-cfg-"));
    try {
      expect(loadConfig({ farcastHome: home }, {}).worktreesDir).toBe(path.join(home, "worktrees"));
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ worktreesDir: path.join(home, "wt-file") }));
      expect(loadConfig({ farcastHome: home }, {}).worktreesDir).toBe(path.join(home, "wt-file"));
      expect(
        loadConfig({ farcastHome: home }, { FARCAST_WORKTREES_DIR: path.join(home, "wt-env") }).worktreesDir
      ).toBe(path.join(home, "wt-env"));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("CloudflareArtifactsClient create retries", () => {
  const busy = { result: null, success: false, errors: [{ code: 10409, message: "Import in progress" }], messages: [] };
  const exists = { result: null, success: false, errors: [{ code: 10201, message: "repo already exists: base-r1" }], messages: [] };
  const repo = {
    id: "repo_1", name: "base-r1", description: null, default_branch: "main", created_at: "", updated_at: "",
    last_push_at: null, source: null, read_only: true, remote: "https://x.artifacts.cloudflare.net/git/default/base-r1.git",
  };

  function clientWith(importReplies: Array<() => Response>) {
    let imports = 0;
    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === "POST" && url.endsWith("/repos/base-r1/import")) {
        return importReplies[Math.min(imports++, importReplies.length - 1)]!();
      }
      if ((init?.method ?? "GET") === "GET" && url.endsWith("/repos/base-r1")) {
        return jsonResponse({ result: repo, success: true, errors: [], messages: [] });
      }
      return jsonResponse({ success: false }, 500);
    };
    const client = new CloudflareArtifactsClient({
      accountId: "acct", apiToken: "cf_secret_token_999", fetch: fetchImpl, sleep: async () => {},
    });
    return { client, importCount: () => imports };
  }

  test("a retry that finds the repo already made by its earlier try reads it back", async () => {
    const { client, importCount } = clientWith([
      () => jsonResponse(busy, 409, { "Retry-After": "0" }),
      () => jsonResponse(exists, 409),
    ]);
    const result = await client.importRepo("base-r1", { url: "https://github.com/o/r.git" });
    expect(importCount()).toBe(2);
    expect(result).toMatchObject({ name: "base-r1", remote: repo.remote, token: "" });
  });

  test("already exists on the first try still fails", async () => {
    const { client, importCount } = clientWith([() => jsonResponse(exists, 409)]);
    const err = await client.importRepo("base-r1", { url: "https://github.com/o/r.git" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FarcastError);
    expect((err as FarcastError).message).toContain("10201");
    expect(importCount()).toBe(1);
  });
});
