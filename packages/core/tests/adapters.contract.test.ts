import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgyRemoteAdapter,
  ClaudeCloudAdapter,
  parseClaudeAttachTarget,
  CodexCloudAdapter,
  RECOMMENDED_CLAUDE_VERSION,
  RECOMMENDED_CODEX_VERSION,
  createAdapterRegistry,
  detectTrustPrompt,
  extractClaudeSession,
  extractDoneSha,
  parseAgyLog,
  isSafeTmuxVersion,
  parseCodexJsonl,
  KiroCloudAdapter,
  RECOMMENDED_KIRO_VERSION,
  findKiroSession,
  parseKiroStreamJson,
} from "../src/adapters/index.ts";
import { type CommandOptions, type CommandResult, type CommandRunner } from "../src/exec.ts";
import {
  EXIT_CODE,
  FarcastError,
  type AdapterLaunchContext,
  type AgentAdapter,
  type AgentName,
  type AttemptRecord,
  type RunRecord,
} from "../src/types.ts";

interface RecordedCall {
  cmd: string[];
  options?: CommandOptions;
}

type FakeHandler = (
  cmd: string[],
  options: CommandOptions | undefined,
  callIndex: number
) => CommandResult | Promise<CommandResult>;

class FakeCommandRunner implements CommandRunner {
  readonly calls: RecordedCall[] = [];
  private readonly binaries: Set<string>;
  private readonly handler: FakeHandler;

  constructor(binaries: string[], handler: FakeHandler) {
    this.binaries = new Set(binaries);
    this.handler = handler;
  }

  which(binary: string): string | null {
    return this.binaries.has(binary) ? `/usr/local/bin/${binary}` : null;
  }

  tmuxVersion = "tmux 3.4";

  async run(cmd: string[], options?: CommandOptions): Promise<CommandResult> {
    const idx = this.calls.length;
    this.calls.push({ cmd, options });
    if (cmd[0] === "tmux" && cmd[1] === "-V") return ok(this.tmuxVersion);
    return this.handler(cmd, options, idx);
  }
}

function ok(stdout = "", stderr = ""): CommandResult {
  return { exitCode: 0, stdout, stderr, timedOut: false };
}

function fail(exitCode = 1, stderr = "error", stdout = ""): CommandResult {
  return { exitCode, stdout, stderr, timedOut: false };
}

function kiroLaunchStream(sessionId: string): string {
  return (
    [
      { type: "runStarted", data: { payloadSchema: "acp", acpProtocolVersion: 1, engine: "v3" } },
      { type: "sandboxStatus", data: { sessionId, status: "active", backend: "bubblewrap", networkMode: "default_allowed" } },
      {
        type: "runError",
        data: { sessionId, stage: "interrupted", message: "the run was ended by a signal; the cloud session keeps running in its sandbox" },
      },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n"
  );
}

function kiroListSessions(sessionId: string, status = "running"): string {
  return JSON.stringify([
    {
      cwd: "/home/me/other",
      sessions: [{ sessionId: "other-session", source: "v3", title: "Private work", updatedAt: "2026-12-12T00:00:00Z", executionTarget: "local", status: "idle" }],
      complete: true,
    },
    {
      cwd: "/tmp/repo",
      sessions: [{ sessionId, source: "v3", title: "Farcast task", updatedAt: "2026-12-12T00:00:00Z", executionTarget: "cloud-sandbox", status }],
      complete: true,
    },
  ]);
}

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run_01",
    task: "Fix flaky retry backoff",
    repo: "acme/widget",
    baseBranch: "main",
    handoffMode: "artifacts",
    groupId: "grp_01",
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    ...overrides,
  };
}

function makeAttempt(agent: AgentName, overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: `att_${agent}_1234567890`,
    runId: "run_01",
    agent,
    sessionId: null,
    link: null,
    status: "queued",
    lastReportedStatus: null,
    artifactsRepo: "farcast-run_01-att",
    artifactsRemote: "https://artifacts.cloudflare.com/acme/farcast-run_01-att.git",
    artifactsTokenId: "tok_1",
    handoffBranch: "result",
    resultSha: null,
    baseSha: "1111111",
    worktreePath: null,
    prUrl: null,
    tmuxSession: null,
    logPath: null,
    error: null,
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

function makeLaunchContext(
  agent: AgentName,
  logPath: string,
  overrides: Partial<AdapterLaunchContext> = {}
): AdapterLaunchContext {
  return {
    run: makeRun(),
    attempt: makeAttempt(agent, { logPath }),
    prompt: "Implement fix and push to result branch",
    handoff: {
      mode: "artifacts",
      repoName: "farcast-run_01-att",
      remoteUrl: "https://artifacts.cloudflare.com/acme/farcast-run_01-att.git",
      writeToken: "art_v1_superSecretTokenValue99999?expires=1900000000",
      branch: "result",
    },
    repoLocalPath: "/tmp/repo",
    logPath,
    ...overrides,
  };
}

let tempDir = "";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "farcast-adapters-test-"));
});

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("Common AgentAdapter contract suite", () => {
  const agents: AgentName[] = ["claude", "codex", "agy", "kiro"];

  for (const agent of agents) {
    it(`[${agent}] throws FarcastError UNAVAILABLE (exitCode 4) when binary is missing`, async () => {
      const runner = new FakeCommandRunner([], () => ok());
      const registry = createAdapterRegistry(runner, {
        agy: { pollAttempts: 1, pollIntervalMs: 0 },
        claude: { pendingPromptDir: join(tempDir, "pending") },
      });
      const adapter = registry[agent];
      const ctx = makeLaunchContext(agent, join(tempDir, `${agent}-missing.log`));

      let caught: unknown;
      try {
        await adapter.launch(ctx);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FarcastError);
      const fe = caught as FarcastError;
      expect(fe.code).toBe("UNAVAILABLE");
      expect(fe.exitCode).toBe(EXIT_CODE.UNAVAILABLE);
      expect(fe.exitCode).toBe(4);

      const doctor = await adapter.doctor();
      expect(doctor.agent).toBe(agent);
      expect(doctor.installed).toBe(false);
    });

    it(`[${agent}] fulfills full 5-method contract + doctor()`, async () => {
      const logPath = join(tempDir, `${agent}-contract.log`);
      const runner = new FakeCommandRunner(["claude", "codex", "agy", "kiro-cli", "tmux"], (cmd) => {
        const key = cmd.slice(0, 3).join(" ");
        if (cmd[0] === "claude") {
          if (cmd[1] === "--version") return ok("2.1.346 (Claude Code)\n");
          if (cmd[1] === "--help") return ok("  --cloud [description]\n");
          if (cmd[1] === "agents") return ok("[]\n");
          if (cmd[1] === "-p") {
            return ok(JSON.stringify({ ok: true, session_id: "session_abc123", url: "https://claude.ai/code/session_abc123" }) + "\n");
          }
        }
        if (cmd[0] === "sh" && cmd[1] === "-c") {
          const script = cmd[2] ?? "";
          if (script.startsWith("# farcast:start")) return ok("FARCAST_PID 4242\n");
          if (script.startsWith("# farcast:status")) {
            return ok(
              [
                "FARCAST_ALIVE 0",
                "FARCAST_EXIT 0",
                "FARCAST_SECTION_OUT",
                JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Pushed. FARCAST_DONE deadbeef1234" }),
                "FARCAST_SECTION_ERR",
                "FARCAST_SECTION_END",
              ].join("\n")
            );
          }
          if (script.startsWith("# farcast:stop")) return ok("FARCAST_STOPPED\n");
        }

        if (cmd[0] === "claude") {
          if (cmd[1] === "auth" && cmd[2] === "status") return ok(JSON.stringify({ loggedIn: true }));
          if (key === "claude agents --json") {
            return ok(
              JSON.stringify([
                {
                  id: "session_abc123",
                  status: "completed",
                  url: "https://claude.ai/code/session_abc123",
                  summary: "Done. FARCAST_DONE deadbeef1234",
                },
              ])
            );
          }
          if (cmd[1] === "-p" && cmd.includes("--cloud")) {
            return ok(
              JSON.stringify({ ok: true, session_id: "session_abc123", url: "https://claude.ai/code/session_abc123" })
            );
          }
          if (key === "claude agents stop") {
            return fail(1, "unknown command: stop");
          }
          if (cmd[1] === "--version") return ok("2.1.112 (Claude Code)");
          if (cmd[1] === "--help") return ok("Options:\n  --cloud  Run in cloud\n");
        }

        if (cmd[0] === "codex") {
          if (cmd[1] === "exec" && cmd.includes("--cloud") && !cmd.includes("resume")) {
            return ok(
              [
                JSON.stringify({ type: "thread.started", thread_id: "task_codex_42" }),
                JSON.stringify({
                  type: "item.completed",
                  item: { type: "agent_message", text: "Pushed fix. FARCAST_DONE cafe1234" },
                }),
                JSON.stringify({ type: "turn.completed" }),
              ].join("\n") + "\n"
            );
          }
          if (key === "codex cloud status") {
            return ok(JSON.stringify({ status: "completed", summary: "FARCAST_DONE cafe1234" }));
          }
          if (cmd[1] === "exec" && cmd.includes("resume")) {
            return ok(
              JSON.stringify({
                type: "item.completed",
                item: { text: "Applied follow-up" },
              }) + "\n"
            );
          }
          if (key === "codex cloud cancel") return ok("cancelled");
          if (cmd[1] === "--version") return ok("codex-cli 0.177.4");
          if (key === "codex exec --help") return ok("  --cloud  Execute in Codex Cloud\n");
          if (key === "codex login status") return ok("Logged in as user@example.com");
        }

        if (cmd[0] === "tmux") {
          if (cmd[1] === "new-session") {
            writeFileSync(logPath, "Created conversation conv_agy_99\n", "utf8");
            return ok();
          }
          if (cmd[1] === "capture-pane") {
            return ok("Working...\nFARCAST_DONE aabbccdd\n");
          }
          if (cmd[1] === "kill-session") {
            return ok();
          }
        }

        if (cmd[0] === "kiro-cli") {
          if (cmd[1] === "--version") return ok("kiro-cli 3.11.0\n");
          if (key === "kiro-cli chat --help") return ok("      --cloud  Run in a Kiro cloud sandbox\n");
          if (cmd[1] === "whoami") return ok("someone@example.com\n");
          if (cmd.includes("--list-sessions")) return ok(kiroListSessions("d832b46c-0000-4000-8000-000000000001"));
          if (cmd[1] === "chat" && cmd.includes("--cloud")) return { ...ok(kiroLaunchStream("d832b46c-0000-4000-8000-000000000001")), stoppedEarly: true };
        }

        if (cmd[0] === "agy") {
          if (cmd[1] === "--version") return ok("agy 1.8.0");
          if (cmd[1] === "usage") return ok("Remote quota: 85% remaining");
        }
        return ok();
      });

      const registry = createAdapterRegistry(runner, {
        agy: { pollAttempts: 2, pollIntervalMs: 0 },
        claude: { pendingPromptDir: join(tempDir, "pending") },
      });
      const adapter: AgentAdapter = registry[agent];
      expect(adapter.name).toBe(agent);

      // 1. launch
      const ctx = makeLaunchContext(agent, logPath);
      const launched = await adapter.launch(ctx);
      // Claude's cloud session is started by the user; the attempt is linked to it with attach.
      if (agent === "claude") expect(launched.pendingCommand).toContain("claude --cloud");
      else expect(launched.sessionId).toBeTruthy();

      const attempt = makeAttempt(agent, {
        sessionId: agent === "claude" ? "session_abc123" : launched.sessionId,
        link: launched.link,
        tmuxSession: launched.tmuxSession ?? null,
        logPath,
      });

      // 2. link
      const link = adapter.link(attempt);
      if (agent === "claude") expect(link).toBe("https://claude.ai/code/session_abc123");
      if (agent === "codex") expect(link).toContain("https://chatgpt.com/local/");
      if (agent === "agy") expect(link).toBeNull();
      if (agent === "kiro") expect(link).toBe(`https://app.kiro.dev/session/${attempt.sessionId}`);

      // 3. status
      // Claude cloud completion is read from the handoff branch, not from a CLI.
      const st = await adapter.status(attempt);
      // Kiro detaches once its session ID is printed, so only the handoff branch reports completion.
      expect(st.state).toBe(agent === "claude" || agent === "kiro" ? "running" : "done");
      if (agent !== "claude" && agent !== "kiro") expect(st.doneSha).toBeTruthy();

      // 4. followup
      const fu = await adapter.followup(attempt, "Add a unit test too");
      expect(fu.message.length).toBeGreaterThan(0);

      // 5. stop
      const stopped = await adapter.stop(attempt);
      expect(typeof stopped.stopped).toBe("boolean");
      expect(stopped.message.length).toBeGreaterThan(0);

      // 6. doctor
      const doc = await adapter.doctor();
      expect(doc.agent).toBe(agent);
      expect(doc.installed).toBe(true);
      expect(doc.version).toBeTruthy();
      expect(doc.authenticated).toBe(true);
      expect(doc.cloudSupported).toBe(true);
    });
  }
});

describe("ClaudeCloudAdapter specifics", () => {
  it("extracts session IDs and links from URL, session_ prefix, UUID, and JSON", () => {
    expect(
      extractClaudeSession("Created session https://claude.ai/code/session_01ABC_xyz.")
    ).toEqual({
      sessionId: "session_01ABC_xyz",
      link: "https://claude.ai/code/session_01ABC_xyz",
    });

    expect(extractClaudeSession("Session started: session_998877")).toEqual({
      sessionId: "session_998877",
      link: "https://claude.ai/code/session_998877",
    });

    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(extractClaudeSession(`Launched ${uuid}`)).toEqual({
      sessionId: uuid,
      link: `https://claude.ai/code/${uuid}`,
    });

    expect(
      extractClaudeSession(
        JSON.stringify({ session_id: "session_json1", url: "https://claude.ai/code/session_json1" })
      )
    ).toEqual({
      sessionId: "session_json1",
      link: "https://claude.ai/code/session_json1",
    });

    expect(extractDoneSha("step 1\nFARCAST_DONE 1234567\nFARCAST_DONE abcdef0123456789")).toBe(
      "abcdef0123456789"
    );
  });

  it("reports cloud sessions as running without calling any CLI (claude agents lists only local sessions)", async () => {
    const runner = new FakeCommandRunner(["claude"], () => ok("[]"));
    const adapter = new ClaudeCloudAdapter(runner);
    const attempt = makeAttempt("claude", { sessionId: "session_s1" });

    const r = await adapter.status(attempt);
    expect(r.state).toBe("running");
    expect(r.link).toBe("https://claude.ai/code/session_s1");
    expect(r.message).toContain("handoff branch");
    expect(runner.calls).toHaveLength(0);
  });

  it("sends follow-ups with -p and JSON output, message on stdin, and surfaces ok:false", async () => {
    const replies = [
      ok(JSON.stringify({ ok: true, session_id: "session_f1", url: "https://claude.ai/code/session_f1" })),
      fail(1, "", JSON.stringify({ ok: false, session_id: "session_f1", error: "session is archived" })),
    ];
    const runner = new FakeCommandRunner(["claude"], (_cmd, _opts, i) => replies[i] ?? fail());
    const adapter = new ClaudeCloudAdapter(runner);
    const attempt = makeAttempt("claude", { sessionId: "session_f1" });

    const sent = await adapter.followup(attempt, "--also add tests");
    expect(runner.calls[0]?.cmd).toEqual(["claude", "-p", "--output-format", "json", "--cloud", "session_f1"]);
    expect(runner.calls[0]?.options?.stdin).toBe("--also add tests");
    expect(sent.link).toBe("https://claude.ai/code/session_f1");

    const err = await adapter.followup(attempt, "again").catch((e) => e);
    expect(err).toBeInstanceOf(FarcastError);
    expect((err as FarcastError).message).toContain("session is archived");
  });

  it("cloud stop points to claude.ai without calling a CLI, and supports teleport", async () => {
    const runner = new FakeCommandRunner(["claude"], (cmd) => {
      if (cmd[1] === "agents" && cmd[2] === "stop") {
        return fail(2, "error: unknown command 'stop'");
      }
      if (cmd[1] === "--teleport") {
        return ok("Teleported session_tp1 into /tmp/worktree");
      }
      return ok();
    });
    const adapter = new ClaudeCloudAdapter(runner);
    const attempt = makeAttempt("claude", { sessionId: "session_tp1" });

    const stopRes = await adapter.stop(attempt);
    expect(stopRes.stopped).toBe(false);
    expect(stopRes.message).toContain("stop it at https://claude.ai/code/session_tp1");
    expect(runner.calls).toHaveLength(0);

    const tp = await adapter.teleport(attempt, "/tmp/worktree");
    expect(tp.output).toContain("Teleported session_tp1");
    expect(runner.calls[0]?.cmd).toEqual(["claude", "--teleport", "session_tp1"]);
    expect(RECOMMENDED_CLAUDE_VERSION).toBeTruthy();
  });
});

describe("ClaudeCloudAdapter pending session", () => {
  it("writes a 0600 prompt file, returns the command and never launches", async () => {
    const runner = new FakeCommandRunner(["claude"], () => fail(1, "should not run"));
    const PROMPT = "Do the task. Push with art_v1_promptSecretToken123456?expires=1900000000 then print FARCAST_DONE";
    const pendingPromptDir = join(tempDir, "pending");
    const adapter = new ClaudeCloudAdapter(runner, { pendingPromptDir });
    const ctx = makeLaunchContext("claude", join(tempDir, "claude-cloud.log"), {
      prompt: PROMPT,
      repoLocalPath: "/home/me/my repo",
    });

    const launched = await adapter.launch(ctx);
    expect(runner.calls).toHaveLength(0);
    expect(launched.sessionId).toBeNull();
    const promptPath = join(pendingPromptDir, `${ctx.attempt.id}.prompt.txt`);
    expect(readFileSync(promptPath, "utf8")).toBe(PROMPT);
    expect(statSync(promptPath).mode & 0o777).toBe(0o600);
    expect(launched.pendingCommand).toBe(`cd '/home/me/my repo' && claude --cloud "$(cat '${promptPath}')"`);
    expect(launched.initialOutput).toContain("farcast attach run_01");
    expect(launched.initialOutput).toContain("handoff branch");
    expect(launched.initialOutput).not.toContain("promptSecretToken");

    const cloudAttempt = makeAttempt("claude");
    expect(parseClaudeAttachTarget("session_01AbCd")).toEqual({
      sessionId: "session_01AbCd",
      link: "https://claude.ai/code/session_01AbCd",
    });
    expect(parseClaudeAttachTarget("https://claude.ai/code/cse_9999zz?x=1")?.sessionId).toBe("cse_9999zz");
    for (const bad of ["-session_x", "session_", "https://evil.example/code/session_abcd", "hello", "session_ab cd"]) {
      expect(parseClaudeAttachTarget(bad)).toBeNull();
    }
    const badAttach = await adapter.attach(cloudAttempt, "--oops").catch((e) => e);
    expect((badAttach as FarcastError).code).toBe("USAGE_ERROR");
    expect(existsSync(promptPath)).toBe(true);

    const attached = await adapter.attach(cloudAttempt, "https://claude.ai/code/session_01AbCd");
    expect(attached.sessionId).toBe("session_01AbCd");
    expect(existsSync(promptPath)).toBe(false);

    writeFileSync(promptPath, "x");
    expect((await adapter.cleanup(cloudAttempt)).message).toContain("Removed");
    expect(existsSync(promptPath)).toBe(false);
  });
});

describe("CodexCloudAdapter specifics", () => {
  it("hints at the full environment ID when Codex rejects --env with INVALID_ARGUMENT", async () => {
    const runner = new FakeCommandRunner(["codex"], () =>
      fail(1, "Error: thread/start failed: gRPC failed; request outcome may be unknown: RpcStatus { code: 3, .. } (code -32000)")
    );
    const adapter = new CodexCloudAdapter(runner);
    const ctx = makeLaunchContext("codex", join(tempDir, "codex-env.log"), { codexEnv: "asenvcfg_abc123" });
    const err = await adapter.launch(ctx).catch((e) => e);
    expect(err).toBeInstanceOf(FarcastError);
    expect((err as FarcastError).message).toContain("Codex rejected environment 'asenvcfg_abc123'");
    expect((err as FarcastError).message).toContain("<workspace-id>~asenvcfg_<hex>");
  });

  it("parseCodexJsonl parses thread.started, item.completed, FARCAST_DONE, turn.completed, turn.failed", () => {
    const successStream = [
      "non-json banner line",
      JSON.stringify({
        type: "thread.started",
        thread_id: "thr_01",
        url: "https://chatgpt.com/codex/tasks/thr_01",
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          content: [{ type: "output_text", text: "Fixed bug.\nFARCAST_DONE 0123456789ab" }],
        },
      }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n");

    const parsed = parseCodexJsonl(successStream);
    expect(parsed.sessionId).toBe("thr_01");
    expect(parsed.link).toBe("https://chatgpt.com/codex/tasks/thr_01");
    expect(parsed.state).toBe("done");
    expect(parsed.doneSha).toBe("0123456789ab");
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.error).toBeNull();

    const failStream = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_fail" }),
      JSON.stringify({ type: "turn.failed", error: { message: "Sandbox OOM" } }),
    ].join("\n");
    const parsedFail = parseCodexJsonl(failStream);
    expect(parsedFail.sessionId).toBe("thr_fail");
    expect(parsedFail.state).toBe("failed");
    expect(parsedFail.error).toBe("Sandbox OOM");
  });

  it("reports a failed cloud resume once without trying the interactive TUI", async () => {
    const runner = new FakeCommandRunner(["codex"], () => fail(1, "cloud session unavailable"));
    const adapter = new CodexCloudAdapter(runner);
    const attempt = makeAttempt("codex", { sessionId: "task_123" });
    await expect(adapter.followup(attempt, "retry")).rejects.toThrow("cloud session unavailable");
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.options?.stdin).toBe("retry");
  });

  it("forwards --env flag, masks secrets in JSONL log, and resumes non-interactively on stdin", async () => {
    const logPath = join(tempDir, "codex-env.jsonl");
    const runner = new FakeCommandRunner(["codex"], (cmd) => {
      if (cmd[1] === "exec" && cmd.includes("--cloud") && !cmd.includes("resume")) {
        return ok(
          [
            JSON.stringify({ type: "thread.started", thread_id: "task_env_7" }),
            JSON.stringify({
              type: "item.completed",
              item: { text: "Using art_v1_codexSecretLeak99999?expires=1999999999" },
            }),
          ].join("\n") + "\n"
        );
      }
      if (cmd[1] === "exec" && cmd.includes("resume")) {
        return ok("Resumed task_env_7 with follow-up");
      }
      if (cmd[1] === "cloud" && cmd[2] === "status") {
        return fail(1, "error: unrecognized subcommand 'cloud'");
      }
      return ok();
    });

    const adapter = new CodexCloudAdapter(runner);
    const ctx = makeLaunchContext("codex", logPath, { codexEnv: "prod-node22" });
    const launched = await adapter.launch(ctx);

    expect(runner.calls[0]?.cmd).toEqual([
      "codex",
      "exec",
      "--cloud",
      "--json",
      "--env",
      "prod-node22",
      "-",
    ]);
    // The prompt (with the write token) goes on stdin, never in argv.
    expect(runner.calls[0]?.options?.stdin).toBe(ctx.prompt);
    expect(launched.sessionId).toBe("task_env_7");
    expect(launched.link).toBe("https://chatgpt.com/local/task_env_7");

    const writtenLog = readFileSync(logPath, "utf8");
    expect(writtenLog).not.toContain("codexSecretLeak99999");
    expect(writtenLog).toContain("[REDACTED_ARTIFACTS_TOKEN]");

    // status falls back cleanly to masked JSONL log when `codex cloud status` is unavailable
    const attempt = makeAttempt("codex", { sessionId: "task_env_7", logPath });
    const st = await adapter.status(attempt);
    expect(st.state).toBe("unknown");
    expect(st.checkError).toBeUndefined();
    expect(st.message).toContain("handoff");
    await adapter.status(attempt);
    expect(runner.calls.filter(c => c.cmd[1] === "cloud")).toHaveLength(1);

    const fu = await adapter.followup(attempt, "--Re-run tests");
    expect(fu.message).toContain("Resumed task_env_7");
    expect(runner.calls.at(-1)?.cmd).toEqual(["codex", "exec", "resume", "--cloud", "--json", "task_env_7", "-"]);
    expect(runner.calls.at(-1)?.options?.stdin).toBe("--Re-run tests");
    expect(RECOMMENDED_CODEX_VERSION).toBe("0.177.4");
  });
});

describe("AgyRemoteAdapter specifics", () => {
  it("only takes Antigravity URLs from agy output as the session link", () => {
    expect(parseAgyLog("see https://evil.example/phish\nCreated conversation c1").link).toBeNull();
    expect(parseAgyLog("open https://antigravity.google/conv/c1 now").link).toBe(
      "https://antigravity.google/conv/c1"
    );
    expect(parseAgyLog("https://antigravity.google.evil.example/x").link).toBeNull();
  });

  it("refuses to launch on tmux older than 3.0, which runs new-session commands through sh", async () => {
    const runner = new FakeCommandRunner(["agy", "tmux"], () => ok());
    runner.tmuxVersion = "tmux 2.9a";
    const adapter = new AgyRemoteAdapter(runner, { pollAttempts: 1, pollIntervalMs: 0 });
    const ctx = makeLaunchContext("agy", join(tempDir, "old-tmux.log"));
    await expect(adapter.launch(ctx)).rejects.toThrow(/tmux 3\.0 or newer/);
    expect(runner.calls.some((c) => c.cmd[1] === "new-session")).toBe(false);

    // Unrecognizable version output fails closed too
    runner.tmuxVersion = "";
    await expect(adapter.launch(ctx)).rejects.toThrow(/tmux 3\.0 or newer/);
    expect(isSafeTmuxVersion("tmux 3.4")).toBe(true);
    expect(isSafeTmuxVersion("tmux next-3.6")).toBe(true);
    expect(isSafeTmuxVersion("tmux master")).toBe(true);
    expect(isSafeTmuxVersion("tmux 2")).toBe(false);
  });

  it("parseAgyLog and detectTrustPrompt parse conversation IDs, FARCAST_DONE, and trust prompts", () => {
    expect(detectTrustPrompt("Do you trust the authors of the files in this folder? (y/N)")).toBe(
      true
    );
    expect(detectTrustPrompt("Trust this folder to continue? [Enter]")).toBe(true);
    expect(detectTrustPrompt("Compiling TypeScript workspace...")).toBe(false);

    const parsed = parseAgyLog(
      [
        "INFO Starting remote agent",
        "INFO Created conversation conv-2026-xyz123",
        "INFO Push token art_v1_shouldBeMasked8888",
        "FARCAST_DONE fedcba9876",
      ].join("\n")
    );
    expect(parsed.conversationId).toBe("conv-2026-xyz123");
    expect(parsed.doneSha).toBe("fedcba9876");
    expect(parsed.error).toBeNull();
  });

  it("reports an agy conversation ID that appears after launch stopped waiting", async () => {
    const logPath = join(tempDir, "agy-late.log");
    const runner = new FakeCommandRunner(["agy", "tmux"], (cmd) =>
      cmd[1] === "-V" ? ok("tmux 3.4") : cmd[1] === "capture-pane" ? ok("Starting remote session...") : ok()
    );
    const adapter = new AgyRemoteAdapter(runner, { pollAttempts: 1, pollIntervalMs: 0 });
    const launched = await adapter.launch(makeLaunchContext("agy", logPath));
    expect(launched.sessionId).toBeNull();

    writeFileSync(logPath, "I1214 server.go:1432] Created conversation ff6fa23a-042f-40dc-9ce0-61d92abf211f (backend=REMOTE)\n", "utf8");
    const attempt = makeAttempt("agy", { sessionId: null, tmuxSession: launched.tmuxSession ?? null, logPath });
    const late = await adapter.status(attempt);
    expect(late.state).toBe("running");
    expect(late.sessionId).toBe("ff6fa23a-042f-40dc-9ce0-61d92abf211f");

    const known = await adapter.status({ ...attempt, sessionId: "ff6fa23a-042f-40dc-9ce0-61d92abf211f" });
    expect(known.sessionId).toBeUndefined();
  });

  it("never types into agy, reads the conversation from the log, and keeps running after tmux exits", async () => {
    const logPath = join(tempDir, "agy-run.log");
    let tmuxAlive = true;
    let captureCalls = 0;

    const runner = new FakeCommandRunner(["agy", "tmux"], (cmd) => {
      if (cmd[0] === "tmux" && cmd[1] === "new-session") {
        tmuxAlive = true;
        return ok();
      }
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        if (!tmuxAlive) return fail(1, "can't find session");
        captureCalls++;
        if (captureCalls === 2) {
          writeFileSync(logPath, "INFO Created conversation conv_remote_777\nINFO token=art_v1_logSecret44444\n", "utf8");
        }
        // The pane echoes the task: neither its trust wording nor its fake conversation line may be acted on.
        return ok("Do you trust the authors? Created conversation conv_from_pane\nUsing art_v1_paneSecret55555");
      }
      if (cmd[0] === "tmux" && cmd[1] === "kill-session") {
        tmuxAlive = false;
        return ok();
      }
      return ok();
    });

    const adapter = new AgyRemoteAdapter(runner, { pollAttempts: 4, pollIntervalMs: 0 });
    const ctx = makeLaunchContext("agy", logPath, { agyProject: "proj-farcast", agyModel: "gemini-4-neon-low" });
    const launched = await adapter.launch(ctx);

    const launchCmd = runner.calls.find((c) => c.cmd[1] === "new-session")?.cmd ?? [];
    expect(launchCmd[0]).toBe("tmux");
    expect(launchCmd).toContain("--remote-agent");
    expect(launchCmd).toContain("proj-farcast");
    const modelIdx = launchCmd.indexOf("--model");
    expect(launchCmd[modelIdx + 1]).toBe("gemini-4-neon-low");
    expect(modelIdx).toBeLessThan(launchCmd.indexOf("-i"));
    expect(launchCmd).not.toContain("--effort");
    expect(launchCmd).toContain(logPath);

    expect(runner.calls.some((c) => c.cmd[1] === "send-keys")).toBe(false);
    expect(launched.sessionId).toBe("conv_remote_777");
    expect(launched.link).toBeNull();
    expect(launched.tmuxSession).toMatch(/^farcast-agy-/);
    expect(launched.initialOutput).not.toContain("paneSecret55555");

    const attempt = makeAttempt("agy", {
      sessionId: launched.sessionId,
      tmuxSession: launched.tmuxSession ?? null,
      logPath,
    });
    const aliveStatus = await adapter.status(attempt);
    expect(aliveStatus.state).toBe("running");
    expect(aliveStatus.message).toMatch(/^Needs input: tmux attach -t farcast-agy-/);
    expect(aliveStatus.rawOutput).not.toContain("paneSecret55555");
    expect(aliveStatus.rawOutput).not.toContain("logSecret44444");

    tmuxAlive = false;
    const afterTmuxExitStatus = await adapter.status(attempt);
    expect(afterTmuxExitStatus.state).toBe("running");
    expect(afterTmuxExitStatus.message).toContain("continues in cloud");

    // Follow-ups replace the TUI under the attempt's own session name, so repeats never collide.
    for (const text of ["Please also update docs", "And the changelog"]) {
      const fu = await adapter.followup(attempt, text);
      expect(fu.message).toContain("conv_remote_777");
    }
    const fuCalls = runner.calls.filter((c) => c.cmd[1] === "new-session" && c.cmd.includes("-r"));
    expect(fuCalls).toHaveLength(2);
    for (const call of fuCalls) expect(call.cmd).toContain(launched.tmuxSession!);
    expect(fuCalls[1]!.cmd).toContain("And the changelog");
    // tmux treats a bare `-t name` as a prefix match; every target must be exact.
    for (const call of runner.calls.filter((c) => c.cmd[0] === "tmux" && c.cmd.includes("-t"))) {
      expect(call.cmd[call.cmd.indexOf("-t") + 1]).toMatch(/^=farcast-agy-/);
    }
    const killIdx = runner.calls.findIndex((c) => c.cmd[1] === "kill-session");
    expect(killIdx).toBeGreaterThan(-1);
    expect(killIdx).toBeLessThan(runner.calls.indexOf(fuCalls[0]!));

    const stopRes = await adapter.stop(attempt);
    expect(stopRes.stopped).toBe(false);
    expect(stopRes.message).toContain("cannot be forcefully cancelled");
  });

  it("fails launch at once when agy exits before creating a conversation", async () => {
    const logPath = join(tempDir, "agy-dead.log");
    const runner = new FakeCommandRunner(["agy", "tmux"], (cmd) => {
      if (cmd[1] === "new-session") {
        writeFileSync(logPath, "E1214 auth.go:12] You are not logged into Antigravity. token=art_v1_deadSecret777\n", "utf8");
        return ok();
      }
      if (cmd[1] === "capture-pane") return fail(1, "can't find session");
      return ok();
    });
    const adapter = new AgyRemoteAdapter(runner, { pollAttempts: 50, pollIntervalMs: 0 });
    const ctx = makeLaunchContext("agy", logPath);
    const err = await adapter.launch(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FarcastError);
    expect((err as FarcastError).message).toContain("not logged into Antigravity");
    expect((err as FarcastError).message).not.toContain("deadSecret777");
    expect(runner.calls.filter((c) => c.cmd[1] === "capture-pane")).toHaveLength(1);
  });

  it("fails a follow-up when agy exits instead of resuming, and ignores the previous turn's FARCAST_DONE", async () => {
    const logPath = join(tempDir, "agy-fu-dead.log");
    const prevSha = "a".repeat(40);
    writeFileSync(logPath, `Created conversation conv_1\nFARCAST_DONE ${prevSha.slice(0, 12).toUpperCase()}\n`, "utf8");
    const runner = new FakeCommandRunner(["agy", "tmux"], (cmd) =>
      cmd[1] === "-V" ? ok("tmux 3.4") : cmd[1] === "capture-pane" ? fail(1, "can't find session") : ok()
    );
    const adapter = new AgyRemoteAdapter(runner, { pollIntervalMs: 0 });
    const attempt = makeAttempt("agy", { sessionId: "conv_1", logPath, resultSha: prevSha, tmuxSession: "farcast-agy-x" });
    await expect(adapter.followup(attempt, "More")).rejects.toThrow(/exited instead of resuming conversation conv_1/);

    const st = await adapter.status(attempt);
    expect(st.state).toBe("running");
    expect(st.doneSha).toBeNull();
  });

  it("sends a follow-up using the conversation ID from the log when none was saved", async () => {
    const logPath = join(tempDir, "agy-fu.log");
    writeFileSync(logPath, "I1214 server.go:1432] Created conversation ff6fa23a-042f-40dc-9ce0-61d92abf211f (backend=REMOTE)\n", "utf8");
    const runner = new FakeCommandRunner(["agy", "tmux"], () => ok());
    const adapter = new AgyRemoteAdapter(runner);
    const res = await adapter.followup(makeAttempt("agy", { sessionId: null, logPath }), "Keep going");
    expect(res.sessionId).toBe("ff6fa23a-042f-40dc-9ce0-61d92abf211f");
    const fu = runner.calls.find((c) => c.cmd.includes("-r"))?.cmd ?? [];
    expect(fu[fu.indexOf("-r") + 1]).toBe("ff6fa23a-042f-40dc-9ce0-61d92abf211f");
  });

  it("throws UNAVAILABLE (exitCode 4) when tmux is missing for agy tmux driver", async () => {
    const runner = new FakeCommandRunner(["agy"], () => ok());
    const adapter = new AgyRemoteAdapter(runner, { pollAttempts: 1, pollIntervalMs: 0 });
    const ctx = makeLaunchContext("agy", join(tempDir, "no-tmux.log"));

    let caught: unknown;
    try {
      await adapter.launch(ctx);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FarcastError);
    expect((caught as FarcastError).code).toBe("UNAVAILABLE");
    expect((caught as FarcastError).exitCode).toBe(4);
  });

  it("doctor reports version, quota, and tmux readiness", async () => {
    const runner = new FakeCommandRunner(["agy", "tmux"], (cmd) => {
      if (cmd[1] === "--version") return ok("agy 1.8.0");
      if (cmd[1] === "usage") return ok("Quota: 120/200 runs remaining");
      return ok();
    });
    const doc = await new AgyRemoteAdapter(runner).doctor();
    expect(doc.installed).toBe(true);
    expect(doc.version).toBe("agy 1.8.0");
    expect(doc.quota).toContain("120/200");
    expect(doc.cloudSupported).toBe(true);
    expect(runner.calls.some((c) => c.cmd[1] === "acp")).toBe(false);
  });
});

describe("ClaudeCloudAdapter scheduled task launch", () => {
  const TOKEN = "sk-ant-oat01-routineFireTokenValue1234567890";

  it("fires the scheduled task with the prompt and records the returned session", async () => {
    const runner = new FakeCommandRunner([], () => fail(1, "should not run"));
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          type: "routine_fire",
          claude_code_session_id: "session_01Fire",
          claude_code_session_url: "https://claude.ai/code/session_01Fire",
        }),
        { status: 200 }
      );
    };
    const pendingPromptDir = join(tempDir, "pending");
    const adapter = new ClaudeCloudAdapter(runner, { pendingPromptDir, fetch: fetchImpl });
    const ctx = makeLaunchContext("claude", join(tempDir, "claude-fire.log"), {
      prompt: "Do the task",
      claudeRoutine: { id: "trig_01Abc", token: TOKEN },
    });

    const launched = await adapter.launch(ctx);
    expect(runner.calls).toHaveLength(0);
    expect(launched.sessionId).toBe("session_01Fire");
    expect(launched.link).toBe("https://claude.ai/code/session_01Fire");
    expect(launched.pendingCommand).toBeUndefined();
    expect(existsSync(join(pendingPromptDir, `${ctx.attempt.id}.prompt.txt`))).toBe(false);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://api.anthropic.com/v1/claude_code/routines/trig_01Abc/fire");
    const headers = requests[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers["anthropic-beta"]).toBe("experimental-cc-routine-2026-04-01");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ text: "Do the task" });
    expect(readFileSync(ctx.logPath, "utf8")).not.toContain(TOKEN);
  });

  it("maps a rejected token to AUTH_ERROR without leaking it, and rejects bad task IDs", async () => {
    const runner = new FakeCommandRunner([], () => fail(1, "should not run"));
    const fetchImpl = async () => new Response(`invalid token ${TOKEN}`, { status: 401 });
    const adapter = new ClaudeCloudAdapter(runner, { pendingPromptDir: join(tempDir, "p"), fetch: fetchImpl });

    const err = (await adapter
      .launch(makeLaunchContext("claude", join(tempDir, "a.log"), { claudeRoutine: { id: "trig_01Abc", token: TOKEN } }))
      .catch((e) => e)) as FarcastError;
    expect(err.code).toBe("AUTH_ERROR");
    expect(err.message).toContain("HTTP 401");
    expect(err.message).not.toContain(TOKEN);

    const bad = (await adapter
      .launch(makeLaunchContext("claude", join(tempDir, "b.log"), { claudeRoutine: { id: "../x", token: TOKEN } }))
      .catch((e) => e)) as FarcastError;
    expect(bad.code).toBe("USAGE_ERROR");
  });
});

describe("KiroCloudAdapter specifics", () => {
  const SESSION = "d832b46c-1111-4222-8333-444455556666";
  const TOKEN = "art_v1_superSecretTokenValue99999?expires=1900000000";

  it("parseKiroStreamJson reads session, chunks, final text, DONE sha and errors", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const stream = [
      "banner that is not json",
      JSON.stringify({ type: "runStarted", data: { payloadSchema: "acp", acpProtocolVersion: 1, engine: "v3" } }),
      JSON.stringify({ type: "sandboxStatus", data: { sessionId: SESSION, status: "active" } }),
      JSON.stringify({ type: "sessionUpdate", data: { sessionId: SESSION, update: { sessionUpdate: "tool_call", title: "git push" } } }),
      JSON.stringify({ type: "sessionUpdate", data: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Pushed.\nFARCAST_" } } } }),
      JSON.stringify({ type: "sessionUpdate", data: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `DONE ${sha}` } } } }),
      JSON.stringify({ type: "metadata", data: { sessionId: SESSION, meteringUsage: [{ value: 0.0185, unit: "credit" }], turnDurationMs: 1118 } }),
      JSON.stringify({ type: "runFinished", data: { sessionId: SESSION, status: "success", stopReason: "end_turn", finalText: `Pushed.\nFARCAST_DONE ${sha}`, finalTextTruncated: false } }),
    ].join("\n");
    const parsed = parseKiroStreamJson(stream);
    expect(parsed.sessionId).toBe(SESSION);
    expect(parsed.state).toBe("done");
    expect(parsed.doneSha).toBe(sha);
    expect(parsed.finalText).toBe(`Pushed.\nFARCAST_DONE ${sha}`);
    expect(parsed.messages).toEqual([`Pushed.\nFARCAST_DONE ${sha}`]);
    expect(parsed.error).toBeNull();
    expect(parsed.interrupted).toBe(false);

    const interrupted = parseKiroStreamJson(kiroLaunchStream(SESSION));
    expect(interrupted.state).toBe("running");
    expect(interrupted.interrupted).toBe(true);
    expect(interrupted.error).toBeNull();

    const failed = parseKiroStreamJson(
      JSON.stringify({ type: "runError", data: { sessionId: SESSION, stage: "sandbox", message: "Sandbox could not start" } })
    );
    expect(failed.state).toBe("failed");
    expect(failed.error).toBe("Sandbox could not start");

    expect(parseKiroStreamJson("").state).toBe("unknown");

    const followupAfterFailure = parseKiroStreamJson(
      [
        JSON.stringify({ type: "runError", data: { sessionId: SESSION, stage: "cloud", message: "earlier follow-up failed" } }),
        kiroLaunchStream(SESSION),
      ].join("\n")
    );
    expect(followupAfterFailure.state).toBe("running");
    expect(followupAfterFailure.error).toBeNull();
  });

  it("launches with the prompt on stdin, --repo from the run, and detaches on the session ID", async () => {
    const runner = new FakeCommandRunner(["kiro-cli"], () => ({ ...ok(kiroLaunchStream(SESSION), `warn ${TOKEN}`), exitCode: 143, stoppedEarly: true }));
    const adapter = new KiroCloudAdapter(runner, { launchTimeoutMs: 1234 });
    const logPath = join(tempDir, "kiro.log");
    const ctx = makeLaunchContext("kiro", logPath, {
      run: makeRun({ repo: "https://github.com/acme/widget.git" }),
      prompt: `Push with ${TOKEN}`,
    });
    const launched = await adapter.launch(ctx);

    expect(launched.sessionId).toBe(SESSION);
    expect(launched.link).toBe(`https://app.kiro.dev/session/${SESSION}`);
    expect(adapter.link(makeAttempt("kiro", { sessionId: SESSION + "/../bad" }))).toBeNull();
    const call = runner.calls[0];
    expect(call?.cmd).toEqual([
      "kiro-cli", "chat", "--v3", "--no-interactive", "--cloud", "--output-format", "stream-json", "--repo", "acme/widget",
    ]);
    expect(call?.cmd.join(" ")).not.toContain(TOKEN);
    expect(call?.options?.stdin).toBe(`Push with ${TOKEN}`);
    expect(call?.options?.timeoutMs).toBe(1234);
    expect(call?.options?.stopOnStdout?.test(`{"sessionId":"${SESSION}"}`)).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain(SESSION);
    expect(launched.initialOutput).not.toContain(TOKEN);
  });

  it("rejects a non-GitHub repo before launching an empty Kiro sandbox", async () => {
    const runner = new FakeCommandRunner(["kiro-cli"], () => ({ ...ok(kiroLaunchStream(SESSION)), stoppedEarly: true }));
    const adapter = new KiroCloudAdapter(runner);
    const ctx = makeLaunchContext("kiro", join(tempDir, "k.log"), {
      run: makeRun({ repo: "/srv/git/local.git" }),
    });
    await expect(adapter.launch(ctx)).rejects.toThrow("--repo owner/name");
    expect(runner.calls).toHaveLength(0);
  });

  it("maps launch failures: timeout, auth, run errors", async () => {
    const timeoutRunner = new FakeCommandRunner(["kiro-cli"], () => ({ exitCode: 124, stdout: "", stderr: "", timedOut: true }));
    const timeoutErr = (await new KiroCloudAdapter(timeoutRunner)
      .launch(makeLaunchContext("kiro", join(tempDir, "t.log")))
      .catch((e) => e)) as FarcastError;
    expect(timeoutErr.code).toBe("TIMEOUT");

    const authRunner = new FakeCommandRunner(["kiro-cli"], () => fail(1, "error: You are not logged in, please log in with kiro-cli login"));
    const authErr = (await new KiroCloudAdapter(authRunner)
      .launch(makeLaunchContext("kiro", join(tempDir, "a.log")))
      .catch((e) => e)) as FarcastError;
    expect(authErr.code).toBe("AUTH_ERROR");
    expect(authErr.exitCode).toBe(EXIT_CODE.UNAVAILABLE);

    const runErrRunner = new FakeCommandRunner(["kiro-cli"], () =>
      fail(1, "", JSON.stringify({ type: "runError", data: { stage: "start", message: `Cloud sessions need Kiro Pro+ ${TOKEN}` } }))
    );
    const runErr = (await new KiroCloudAdapter(runErrRunner)
      .launch(makeLaunchContext("kiro", join(tempDir, "r.log")))
      .catch((e) => e)) as FarcastError;
    expect(runErr.code).toBe("ADAPTER_ERROR");
    expect(runErr.message).toContain("Kiro Pro+");
    expect(runErr.message).not.toContain(TOKEN);
  });

  it("status reads the session from --list-sessions without exposing other sessions", async () => {
    const logPath = join(tempDir, "status.log");
    writeFileSync(logPath, kiroLaunchStream(SESSION));
    let listStatus = "idle";
    const runner = new FakeCommandRunner(["kiro-cli"], () => ok(kiroListSessions(SESSION, listStatus)));
    const adapter = new KiroCloudAdapter(runner);
    const attempt = makeAttempt("kiro", { sessionId: SESSION, logPath });

    const idle = await adapter.status(attempt);
    expect(runner.calls[0]?.cmd).toEqual(["kiro-cli", "chat", "--cloud", "--list-sessions", "--format", "json"]);
    expect(idle.state).toBe("stopped");
    expect(idle.message).toContain("idle without a new handoff commit");
    expect(idle.rawOutput).not.toContain("Private work");

    listStatus = "failed";
    expect((await adapter.status(attempt)).state).toBe("failed");
    listStatus = "completed";
    expect((await adapter.status(attempt)).state).toBe("done");

    const missing = await adapter.status(makeAttempt("kiro", { sessionId: "gone", logPath: null }));
    expect(missing.state).toBe("unknown");
    expect(missing.checkError).toContain("did not list");
    expect(findKiroSession("not json", SESSION)).toBeNull();
  });

  it("follow-up resumes the session on stdin and appends to the log; stop is unsupported", async () => {
    const logPath = join(tempDir, "fu.log");
    writeFileSync(logPath, kiroLaunchStream(SESSION));
    const runner = new FakeCommandRunner(["kiro-cli"], () => ({ ...ok(kiroLaunchStream(SESSION)), exitCode: 143, stoppedEarly: true }));
    const adapter = new KiroCloudAdapter(runner);
    const attempt = makeAttempt("kiro", { sessionId: SESSION, logPath });

    const fu = await adapter.followup(attempt, "Add a test");
    expect(runner.calls[0]?.cmd).toEqual([
      "kiro-cli", "chat", "--v3", "--no-interactive", "--resume-id", SESSION, "--output-format", "stream-json",
    ]);
    expect(runner.calls[0]?.options?.stdin).toBe("Add a test");
    expect(fu.message).toContain(SESSION);
    expect(readFileSync(logPath, "utf8").split(SESSION).length).toBeGreaterThan(4);

    const stopped = await adapter.stop(attempt);
    expect(stopped.stopped).toBe(false);
    expect(stopped.message).toContain("Kiro CLI cannot cancel a cloud session");
    expect(runner.calls).toHaveLength(1);
  });

  it("doctor reports login without echoing whoami output", async () => {
    const runner = new FakeCommandRunner(["kiro-cli"], (cmd) => {
      if (cmd[1] === "--version") return ok("kiro-cli 3.11.0\n");
      if (cmd[1] === "chat") return ok("  --cloud\n");
      return fail(1, "Not logged in");
    });
    const doc = await new KiroCloudAdapter(runner).doctor();
    expect(doc.version).toBe("kiro-cli 3.11.0");
    expect(doc.cloudSupported).toBe(true);
    expect(doc.authenticated).toBe(false);
    expect(doc.notes.join("\n")).toContain("kiro-cli login");
    expect(doc.notes.join("\n")).toContain(RECOMMENDED_KIRO_VERSION);

    const loggedIn = new FakeCommandRunner(["kiro-cli"], (cmd) =>
      cmd[1] === "whoami" ? ok("someone@example.com") : ok("kiro-cli 3.11.0 --cloud")
    );
    const docOk = await new KiroCloudAdapter(loggedIn).doctor();
    expect(docOk.authenticated).toBe(true);
    expect(JSON.stringify(docOk)).not.toContain("someone@example.com");
  });
});
