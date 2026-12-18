import { describe, expect, test } from "bun:test";
import {
  CfCliArtifactsClient,
  parseCfErrorMessage,
  parseCfErrorStatus,
} from "../src/artifacts-cf-cli.ts";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/exec.ts";

const NOT_FOUND_STDERR = [
  "",
  "┌ APIError",
  "│ [10200] Repository not found",
  "│ 404 Not Found · HTTP /accounts/abc/artifacts/namespaces/default/repos/nope",
  "└",
].join("\n");

const CONFLICT_STDERR = [
  "┌ APIError",
  "│ [10409] Repository is busy",
  "│ 409 Conflict · HTTP /accounts/abc/artifacts/namespaces/default/repos/run-a/import",
  "└",
].join("\n");

type Handler = (cmd: string[], options?: CommandOptions) => Partial<CommandResult>;

class FakeRunner implements CommandRunner {
  calls: Array<{ cmd: string[]; options?: CommandOptions }> = [];
  constructor(private readonly handler: Handler) {}
  which(): string | null {
    return "/usr/bin/cf";
  }
  async run(cmd: string[], options?: CommandOptions): Promise<CommandResult> {
    this.calls.push({ cmd, options });
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...this.handler(cmd, options) };
  }
}

const ok = (data: unknown, stderr = ""): Partial<CommandResult> => ({
  exitCode: 0,
  stdout: JSON.stringify(data),
  stderr,
});

describe("cf error parsing", () => {
  test("extracts HTTP status and message", () => {
    expect(parseCfErrorStatus(NOT_FOUND_STDERR)).toBe(404);
    expect(parseCfErrorStatus("Aborted.")).toBeNull();
    expect(parseCfErrorMessage(NOT_FOUND_STDERR)).toContain("[10200] Repository not found");
  });
});

describe("CfCliArtifactsClient", () => {
  test("builds cf commands for the handoff lifecycle", async () => {
    const runner = new FakeRunner((cmd) => {
      const sub = cmd.slice(3, 5).join(" ");
      if (sub === "repos import") return ok({ name: "run-a", remote: "https://x.artifacts.cloudflare.net/git/default/run-a.git" });
      if (sub === "tokens create") return ok({ id: "tok1", plaintext: "art_v1_secret", scope: "write", expires_at: "2030-01-01T00:00:00Z" });
      if (sub === "repos logs") return ok([{ hash: "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d", message: "m", author: { name: "a" } }]);
      if (sub === "repos tokens") return ok([{ id: "tok1", state: "active" }], 'result_info: {"page":1,"total_pages":1}');
      if (sub === "tokens revoke") return ok({ id: "tok1" });
      if (sub === "repos delete") return ok({ id: "repo1" });
      throw new Error(`unexpected ${cmd.join(" ")}`);
    });
    const client = new CfCliArtifactsClient({ runner, accountId: "acct", namespace: "ns1", profile: "work" });

    const imported = await client.importRepo("run-a", { url: "https://github.com/o/r.git", branch: "main" });
    expect(imported.remote).toContain("run-a.git");
    const token = await client.createToken({ repo: "run-a", scope: "write", ttl: 60 });
    expect(token.plaintext).toBe("art_v1_secret");
    const log = await client.getCommitLog("run-a", "result", 1);
    expect(log?.[0]?.sha).toBe("7fd1a60b01f91b314f59955a4e4d4e80d8edf11d");
    expect(await client.listTokens("run-a")).toHaveLength(1);
    expect(await client.revokeToken("tok1")).toBe(true);
    expect(await client.deleteRepo("run-a")).toEqual({ deleted: true, id: "repo1" });

    const cmds = runner.calls.map((c) => c.cmd);
    expect(cmds[0]).toEqual([
      "cf", "artifacts", "namespaces", "repos", "import", "run-a",
      "--namespace", "ns1", "--body", JSON.stringify({ url: "https://github.com/o/r.git", branch: "main" }),
      "--profile", "work",
    ]);
    expect(cmds[1]?.slice(3, 6)).toEqual(["tokens", "create", "ns1"]);
    expect(cmds[2]).toContain("--ref");
    // Destructive commands must pass --force, since cf refuses them non-interactively otherwise.
    expect(cmds[4]).toContain("--force");
    expect(cmds[5]).toContain("--force");
    expect(runner.calls.every((c) => c.options?.env?.CLOUDFLARE_ACCOUNT_ID === "acct")).toBe(true);
  });

  test("forks with the source repo positional and the new repo's fields in --body, retrying 409", async () => {
    let forkTries = 0;
    const runner = new FakeRunner((cmd) => {
      forkTries++;
      return forkTries < 2
        ? { exitCode: 1, stderr: CONFLICT_STDERR }
        : ok({ name: "run-r1-codex", remote: "https://x.artifacts.cloudflare.net/git/ns1/run-r1-codex.git", objects: 12 });
    });
    const client = new CfCliArtifactsClient({ runner, namespace: "ns1", sleep: async () => {} });
    const req = { name: "run-r1-codex", description: "farcast run r1 · codex", read_only: false, default_branch_only: true };

    const forked = await client.forkRepo("base-r1", req);

    expect(forked.remote).toContain("run-r1-codex.git");
    expect(forkTries).toBe(2);
    expect(runner.calls[1]?.cmd).toEqual([
      "cf", "artifacts", "namespaces", "repos", "fork", "base-r1",
      "--namespace", "ns1", "--body", JSON.stringify(req),
    ]);
  });

  test("maps 404 to null/false and retries 409", async () => {
    let importTries = 0;
    const runner = new FakeRunner((cmd) => {
      const sub = cmd.slice(3, 5).join(" ");
      if (sub === "repos import") {
        importTries++;
        return importTries < 3 ? { exitCode: 1, stderr: CONFLICT_STDERR } : ok({ name: "run-a", remote: "r" });
      }
      return { exitCode: 1, stderr: NOT_FOUND_STDERR };
    });
    const client = new CfCliArtifactsClient({ runner, sleep: async () => {} });

    expect(await client.getRepo("nope")).toBeNull();
    expect(await client.getCommitLog("nope", "result")).toBeNull();
    expect(await client.revokeToken("aaaaaaaaaaaaaaaa")).toBe(false);
    expect(await client.deleteRepo("nope")).toEqual({ deleted: false });
    expect(await client.listTokens("nope")).toEqual([]);
    await client.importRepo("run-a", { url: "u" });
    expect(importTries).toBe(3);
  });

  test("a fork retry that finds the repo its earlier try made reads it back; a first-try clash fails", async () => {
    const exists = CONFLICT_STDERR.replace("[10409] Repository is busy", "[10201] repo already exists: run-r1-codex");
    let forkTries = 0;
    const runner = new FakeRunner((cmd) => {
      if (cmd[4] === "fork") return { exitCode: 1, stderr: forkTries++ === 0 ? CONFLICT_STDERR : exists };
      if (cmd[4] === "get") return ok({ id: "repo_2", name: "run-r1-codex", description: null, default_branch: "main", remote: "rem" });
      return { exitCode: 1, stderr: NOT_FOUND_STDERR };
    });
    const client = new CfCliArtifactsClient({ runner, namespace: "ns1", sleep: async () => {} });
    const req = { name: "run-r1-codex", read_only: false, default_branch_only: true };

    expect(await client.forkRepo("base-r1", req)).toMatchObject({ name: "run-r1-codex", remote: "rem", token: "" });
    expect(forkTries).toBe(2);

    forkTries = 1;
    const calls = runner.calls.length;
    await expect(client.forkRepo("base-r1", req)).rejects.toThrow("10201");
    expect(runner.calls.length).toBe(calls + 1);
  });

  test("auth failures surface as AUTH_ERROR without leaking tokens", async () => {
    const runner = new FakeRunner(() => ({
      exitCode: 1,
      stderr: "┌ APIError\n│ [9109] Unauthorized art_v1_leakedsecret123456\n│ 403 Forbidden · HTTP /accounts/x\n└",
    }));
    const client = new CfCliArtifactsClient({ runner });
    const err = (await client.listRepos().then(
      () => null,
      (e: unknown) => e
    )) as { code?: string; message?: string } | null;
    expect(err?.code).toBe("AUTH_ERROR");
    expect(err?.message).not.toContain("art_v1_leakedsecret123456");
    const reach = await client.checkReachability();
    expect(reach.ok).toBe(false);
  });
});
