import { describe, expect, test } from "bun:test";
import {
  ArtifactsHandoffProvider,
  CloudflareArtifactsClient,
  type FetchLike,
} from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import type { AttemptRecord } from "../src/types.ts";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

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

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (method === "POST" && url.includes("/import")) {
        const repoName = url.split("/repos/")[1]!.split("/import")[0]!;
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
    const provider = new ArtifactsHandoffProvider({ client, config });

    const claudeCreds = await provider.prepare({
      attemptId: "att_claude",
      runId: "run_1",
      agent: "claude",
      repo: "acme/app",
      baseBranch: "main",
    });
    expect(claudeCreds.repoName).toBe("run-att-claude");
    // Tokens active right after import (the import's own token) are revoked before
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
      useNetworkSecret: true,
    });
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
