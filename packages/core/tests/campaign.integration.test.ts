import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createFarcastMcpServer } from "../../mcp/src/server.ts";
import { runCli } from "../../cli/src/commands.ts";
import type { CampaignResult } from "../src/campaign-types.ts";
import { BunCommandRunner, type CommandRunner } from "../src/exec.ts";
import { MemorySecretStore } from "../src/keyring.ts";
import { FarcastService } from "../src/service.ts";
import type { AgentAdapter } from "../src/types.ts";

test.each([
  "review",
  "repair",
  "repair recovery",
  "repair interrupted",
  "repair uncertain",
  "repair delayed",
  "repair approval changed",
  "repair verification interrupted",
  "repair drift",
  "interrupted",
  "base drift",
  "manual",
  "automated",
  "budget",
  "verification budget",
  "discovery drift",
  "cancel",
  "bad panel",
  "bad runner",
  "bad stage",
  "delivery interrupted",
  "delivery paused",
  "delivery monitor",
])("campaign integration • %s", async (scenario) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-campaign-"));
  const automated = scenario.startsWith("delivery ") || ["automated", "budget", "verification budget", "discovery drift", "bad panel", "bad runner", "bad stage"].includes(scenario);
  const origin = path.join(root, "origin.git");
  const repo = automated ? "test/demo" : origin;
  let merged = false;
  let merges = 0;
  let health = "PENDING";
  let afterCanary: (() => void) | undefined;
  const mergeSha = "c".repeat(40);
  let tip = mergeSha;
  let baseSha = "";
  let headSha = "";
  const stages: string[] = [];
  const calls: string[] = [];
  const reply = (value: unknown) => ({
    exitCode: 0,
    timedOut: false,
    stdout: JSON.stringify(value),
    stderr: "",
  });
  const source = path.join(root, "source");
  const real = new BunCommandRunner();
  let clock = Date.now();
  let launches = 0;
  let checks = 0;
  let repairs = 0;
  const repairing = scenario.startsWith("repair");
  let changedProfile = false;
  let campaignId = "";
  let handoffBranch = "";
  const drafts: string[][] = [];
  const runner: CommandRunner = {
    which: (binary) =>
      binary === "gh" ? "/mock/gh" : ["git", "tar"].includes(binary) ? real.which(binary) : null,
    async run(argv, options) {
      if (argv[0] === "gh" && argv[2] === "graphql") {
        expect(argv).toContain(`oid=${mergeSha}`);
        const oid = health === "WRONG" ? headSha : mergeSha;
        const state = health === "WRONG" ? "FAILURE" : health;
        return reply({ data: { repository: { object: { oid, statusCheckRollup: { state } } } } });
      }
      if (argv[0] === "gh" && argv[2]?.endsWith("/commits/main")) return reply({ sha: tip });
      if (argv[0] === "gh" && argv[1] === "api") return reply({ parents: [{ sha: baseSha }] });
      if (argv[0] === "gh" && argv[2] === "view")
        return reply({
          state: merged ? "MERGED" : "OPEN",
          headRefOid: headSha,
          baseRefOid: baseSha,
          baseRefName: "main",
          isDraft: false,
          isCrossRepository: false,
          reviewDecision: "APPROVED",
          mergeStateStatus: "CLEAN",
          mergeCommit: { oid: mergeSha },
        });
      if (argv[0] === "gh" && argv[2] === "checks") return reply([{ bucket: "pass" }]);
      if (argv[0] === "gh" && argv[2] === "merge") {
        expect(argv.at(-1)).toBe(headSha);
        merged = true;
        merges++;
        if (scenario === "delivery interrupted") return { ...reply({}), timedOut: true };
        return reply({});
      }
      if (argv[0] === "/fixture") {
        const data = JSON.parse(options!.stdin!);
        calls.push(data.action);
        if (data.action === "discover")
          return reply({ baseSha: data.baseSha, tasks: [{ key: "discovered", task: "Write result.txt" }] });
        if (data.action === "verify") {
          expect(fs.existsSync(data.archive)).toBe(true);
          return reply({
            archiveDigest: data.archiveDigest,
            platform: data.platform,
            headSha: scenario === "bad runner" ? "wrong" : data.headSha,
            exitCode: 0,
            durationMs: 5,
          });
        }
        if (data.action === "review") {
          expect(data.packet.diff).toContain("result.txt");
          expect(data.reviews).toBeUndefined();
          return reply({
            baseSha,
            headSha: scenario === "bad panel" ? "wrong" : headSha,
            win: "high",
            risk: "low",
            recommendation: "ship",
            complete: true,
            findings: "Reviewed",
          });
        }
        if (data.action === "release") {
          stages.push(data.stage);
          if (data.stage === "canary") afterCanary?.();
          return reply({ healthy: scenario !== "bad stage", mergeSha: data.mergeSha, stage: data.stage });
        }
        throw new Error("Unexpected automation");
      }
      if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "create") {
        drafts.push(argv);
        return {
          exitCode: 0,
          timedOut: false,
          stdout: "https://github.com/test/demo/pull/1\n",
          stderr: "",
        };
      }
      if (argv[0] !== "git" && argv[0] !== "tar") throw new Error("Unexpected external command");
      return real.run(
        argv.map((a) =>
          a === "https://github.com/test/demo.git" || a === "https://github.com/test/demo" ? origin : a,
        ),
        {
          ...options,
          env: {
            ...options?.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_ALLOW_PROTOCOL: "file",
            GIT_CONFIG_COUNT: "0",
          },
        },
      );
    },
  };
  const git = async (...args: string[]) => {
    const result = await runner.run(
      [
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        ...args,
      ],
      { cwd: source },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected provider call");
  };
  const codex: AgentAdapter = {
    name: "codex",
    async launch({ attempt }) {
      launches++;
      handoffBranch = attempt.handoffBranch;
      if (scenario === "manual")
        return { pendingCommand: "claude --cloud fixture", sessionId: null, link: null };
      await git("checkout", "--detach", "main");
      fs.writeFileSync(path.join(source, "result.txt"), "change\n");
      await git("add", "result.txt");
      await git("commit", "-m", "Change");
      await git("push", origin, `HEAD:refs/heads/${attempt.handoffBranch}`);
      headSha = await git("rev-parse", "HEAD");
      if (scenario === "interrupted") throw new Error("Lost response after vendor accepted");
      return { sessionId: "test-session", link: null };
    },
    status: unexpected,
    stop: async () => ({ stopped: false, message: "Check provider" }),
    async followup(attempt) {
      repairs++;
      await git("commit", "--allow-empty", "-m", "Repair");
      if (scenario === "repair delayed") throw new Error("Lost follow-up response");
      await git("push", origin, `HEAD:refs/heads/${attempt.handoffBranch}`);
      if (scenario === "repair uncertain") throw new Error("Lost follow-up response");
      return { message: "sent" };
    },
    doctor: unexpected,
    link: () => null,
  };
  const open = () =>
    new FarcastService({
      config: {
        claudeRoutineId: "",
        farcastHome: path.join(root, "home"),
        worktreesDir: path.join(root, "worktrees"),
        automation: {
          full: {
            repo,
            base: "main",
            discovery: { agent: "codex", command: ["/fixture"], rounds: 1 },
            reviewers: { first: ["/fixture", "a"], second: ["/fixture", "b"] },
            delivery: {
              monitor: scenario === "delivery monitor",
              stages: [
                { name: "canary", command: ["/fixture"] },
                { name: "stable", command: ["/fixture"] },
              ],
            },
          },
        },
        verification: {
          profiles: {
            lint: { repo, image: "node:22-slim", commands: ["npm run lint"] },
            default: {
              repo,
              image: "node:22-slim",
              commands: [changedProfile ? "npm run changed" : "npm test"],
              auto: true,
              ...(automated
                ? {
                    native: {
                      macos: ["/fixture"],
                      ios: ["/fixture"],
                      windows: ["/fixture"],
                      android: ["/fixture"],
                    },
                  }
                : {}),
              includePaths: ["package.json", "result.txt"],
            },
          },
        },
      },
      runner,
      adapters: { codex, claude: { ...codex, name: "claude" } },
      secretStore: new MemorySecretStore(),
      compute: {
        configured: () => true,
        async run(plan, archive) {
          expect(plan.files).toContain("result.txt");
          expect(fs.existsSync(archive)).toBe(true);
          checks++;
          if (checks === 1 && ["repair recovery", "repair approval changed", "repair verification interrupted"].includes(scenario))
            await service.campaign({ action: "pause", campaignId });
          if (scenario === "repair drift") {
            await git("commit", "--allow-empty", "-m", "Branch changed");
            await git("push", origin, `HEAD:refs/heads/${handoffBranch}`);
          }
          return [{ exitCode: repairing && (checks === 1 || scenario === "repair") ? 1 : 0, durationMs: 3 }];
        },
      },
      now: () => new Date(clock),
      sleep: async (ms) => {
        clock += ms;
      },
    });
  let service = open();
  async function cli(...args: string[]): Promise<CampaignResult> {
    let text = "";
    const code = await runCli([...args, "--json"], {
      service,
      stdout: (line) => {
        text += line;
      },
      stderr: (line) => {
        text += line;
      },
    });
    if (code !== 0) throw new Error(`${args[0]} exited ${code}: ${text}`);
    return JSON.parse(text);
  }
  try {
    fs.mkdirSync(source);
    await git("init", "-b", "main");
    fs.writeFileSync(path.join(source, "package.json"), "{}\n");
    await git("add", ".");
    await git("commit", "-m", "Base");
    const base = await git("rev-parse", "HEAD");
    await git("clone", "--bare", ".", origin);
    baseSha = base;
    const created = await cli(
      "campaign",
      "create",
      "--repo",
      repo,
      "--max-active",
      "1",
      ...(automated
        ? ["--automation", "full", "--profile", "default", "--max-calls", scenario === "budget" ? "1" : scenario === "verification budget" ? "2" : "12"]
        : []),
      ...(repairing ? ["--profile", "default", "--max-repairs", "1"] : []),
      "Improve a fixture",
    );
    const id = created.campaign!.id;
    campaignId = id;
    const trial = await cli("campaign", "trial", id);
    expect(trial.trial?.campaignId).toBe(id);
    expect(trial.trial?.capacity.activeSlots).toBe(created.campaign!.maxActive);
    expect(trial.trial?.delivery.blockers).toContain("Campaign paused");
    expect(launches).toBe(0);
    const add = [
      "campaign",
      "add",
      id,
      "--key",
      "change",
      "--agent",
      scenario === "manual" ? "claude" : "codex",
      "Write result.txt",
    ];
    if (automated) {
      await cli("campaign", "resume", id);
      const tick = () => cli("campaign", "tick", id);
      if (scenario === "discovery drift") {
        await git("commit", "--allow-empty", "-m", "Change base");
        await git("push", origin, "HEAD:refs/heads/main");
        expect((await tick()).campaign?.paused).toBe(true);
        expect(calls).toEqual([]);
        return;
      }
      if (scenario === "budget") {
        await expect(tick()).rejects.toThrow("budget exhausted");
        expect(launches).toBe(0);
        return;
      }
      await tick();
      clock += 150000;
      if (scenario === "verification budget") {
        await expect(tick()).rejects.toThrow("budget exhausted");
        expect((await cli("campaign", "status", id)).campaign?.paused).toBe(true);
        expect(checks).toBe(0);
        return;
      }
      if (scenario === "bad panel") {
        await expect(tick()).rejects.toThrow("Incomplete automated panel");
        expect((await cli("campaign", "status", id)).tasks![0]!.reviews).toHaveLength(0);
        return;
      }
      await tick();
      if (scenario === "bad runner") {
        expect(calls).not.toContain("review");
        expect((await cli("campaign", "status", id)).tasks![0]!.evidence?.eligible).toBe(false);
        return;
      }
      await tick();
      expect(calls).toEqual(["discover", "verify", "verify", "verify", "verify", "review", "review"]);
      const result = await cli("sweep", id);
      expect(result.tasks![0]!.decision).toBe("ship");
      expect(result.campaign?.calls).toBe(9);
      await cli("campaign", "seal", id);
      await cli("campaign", "ship", id, "--key", "discovered", "--title", "Example", "--head-sha", headSha);
      const deliver = ["campaign", "deliver", id, "--key", "discovered", "--head-sha", headSha];
      await cli(...deliver, "--dry-run");
      expect(merged).toBe(false);
      if (scenario === "bad stage") {
        await expect(cli(...deliver)).rejects.toThrow("Stage health");
        await cli("campaign", "resume", id);
        await expect(cli(...deliver)).rejects.toThrow("already submitted");
        expect(stages).toEqual(["canary"]);
        return;
      }
      if (scenario === "delivery paused" || scenario === "delivery interrupted") {
        const paused = scenario === "delivery paused";
        if (paused) afterCanary = () => {
          service.db.db.query("UPDATE campaigns SET paused=1 WHERE id=?").run(id);
        };
        await expect(cli(...deliver)).rejects.toThrow(paused ? "Campaign changed" : "GitHub operation failed");
        expect(stages).toEqual(paused ? ["canary"] : []);
        service.close();
        service = open();
        await cli("campaign", "resume", id);
        if (!paused) {
          merged = false;
          await expect(cli(...deliver, "--dry-run")).rejects.toThrow("Merge unconfirmed");
          merged = true;
          tip = headSha;
          await expect(cli(...deliver, "--dry-run")).rejects.toThrow("Base moved");
          tip = mergeSha;
        }
        expect((await cli(...deliver, "--dry-run")).stages).toEqual(paused ? ["stable"] : ["canary", "stable"]);
      }
      await cli(...deliver);
      expect(merged).toBe(true);
      expect(stages).toEqual(["canary", "stable"]);
      expect(merges).toBe(1);
      expect((await cli("campaign", "status", id)).campaign?.calls).toBe(12);
      if (scenario === "delivery monitor") {
        health = "WRONG";
        expect((await cli(...deliver)).health).toBe("unknown");
        health = "SUCCESS";
        expect((await cli(...deliver)).health).toBe("healthy");
        health = "FAILURE";
        await expect(cli(...deliver)).rejects.toThrow("human approval");
        const status = await cli("campaign", "status", id);
        expect(status.campaign?.paused).toBe(true);
        expect(status.actions).toContainEqual(expect.objectContaining({ state: "regression" }));
        health = "SUCCESS";
        expect((await cli(...deliver)).health).toBe("healthy");
        expect((await cli("campaign", "status", id)).campaign?.paused).toBe(true);
        expect(merges).toBe(1);
        expect(stages).toEqual(["canary", "stable"]);
        return;
      }
      await expect(cli(...deliver)).rejects.toThrow();
      return;
    }
    await cli(...add);
    service.close();
    service = open();
    await cli(...add);
    const initial = await cli("campaign", "status", id);
    expect(initial.campaign).toMatchObject({ paused: true, total: 1, queued: 1, baseSha: base });
    expect(launches).toBe(0);
    await cli("campaign", "resume", id);
    await expect(cli(...add.slice(0, -1), "different brief")).rejects.toThrow("Key already used");
    if (scenario === "base drift") {
      await git("commit", "--allow-empty", "-m", "Change base");
      await git("push", origin, "HEAD:refs/heads/main");
      expect((await cli("campaign", "tick", id)).campaign?.paused).toBe(true);
      expect(launches).toBe(0);
      await expect(cli("campaign", "resume", id)).rejects.toThrow("base changed");
      return;
    }
    const ticks = await Promise.all([cli("campaign", "tick", id), cli("campaign", "tick", id)]);
    expect(ticks.some((t) => t.busy)).toBe(true);
    if (scenario === "cancel") {
      await cli("campaign", "add", id, "--key", "other", "--agent", "codex", "Next");
      const cancel = await cli("campaign", "cancel", id);
      expect(cancel.results).toMatchObject([{ remote: "unconfirmed" }]);
      await expect(cli("campaign", "resume", id)).rejects.toThrow("cancelled");
      expect(cancel.campaign?.queued).toBe(0);
      return;
    }
    if (scenario === "interrupted") {
      expect((await cli("campaign", "status", id)).tasks?.[0]?.status).toBe("uncertain");
      service.close();
      service = open();
    }
    if (scenario === "manual")
      await cli("campaign", "add", id, "--key", "next", "--agent", "codex", "second brief");
    clock += 150_000;
    await cli("campaign", "tick", id);
    expect(launches).toBe(1);
    const completed = await cli("campaign", "status", id);
    const task = completed.tasks![0]!;
    if (scenario === "manual") {
      expect(task).toMatchObject({ status: "manual" });
      expect(completed.campaign).toMatchObject({ active: 1, queued: 1 });
      await cli("campaign", "pause", id);
      await cli("campaign", "resolve", id, "--key", "change");
      expect((await cli("campaign", "tick", id)).campaign?.queued).toBe(1);
      expect(launches).toBe(1);
      return;
    }
    if (repairing) {
      const tick = () => cli("campaign", "tick", id);
      if (scenario === "repair drift") {
        expect(task.error).toContain("handoff changed");
        expect(repairs).toBe(0);
        return;
      }
      if (scenario === "repair uncertain") expect(task.status).toBe("uncertain");
      if (scenario === "repair interrupted") {
        service.db.db.query("UPDATE attempts SET status='done' WHERE run_id=?").run(task.runId);
        service.db.db.query("UPDATE campaign_tasks SET phase='repairing' WHERE runId=?").run(task.runId);
      }
      if (scenario === "repair verification interrupted")
        service.db.db.exec(`UPDATE verification_jobs SET status='running',steps=NULL;
          UPDATE verification_jobs SET finished=NULL`);
      changedProfile = scenario === "repair approval changed";
      service.close();
      service = open();
      if (scenario === "repair delayed") {
        clock += 150_000;
        expect((await tick()).campaign).toMatchObject({ active: 1, blocked: 1 });
        expect((await cli("campaign", "status", id)).tasks![0]!.status).toBe("uncertain");
        await git("push", origin, `HEAD:refs/heads/${handoffBranch}`);
      }
      if (completed.campaign?.paused) {
        expect(repairs).toBe(0);
        await cli("campaign", "seal", id);
        const wait = await service.campaign({ action: "wait", campaignId, subscriber: "repair", timeoutSeconds: 0 });
        expect(wait.drained).toBe(false);
        await cli("campaign", "resume", id);
        await tick();
        if (changedProfile || scenario === "repair verification interrupted") {
          expect((await tick()).idle).toBe(true);
          expect((await cli("campaign", "status", id)).tasks![0]!.error).toContain(changedProfile ? "approval" : "interrupted");
          expect(repairs).toBe(0);
          expect(checks).toBe(1);
          return;
        }
      }
      expect(repairs).toBe(1);
      expect(checks).toBe(1);
      clock += 150_000;
      await cli("campaign", "tick", id);
      await cli("campaign", "tick", id);
      expect(checks).toBe(2);
      expect(repairs).toBe(1);
      const final = await cli("sweep", id);
      expect(final.campaign?.calls).toBe(4);
      if (scenario === "repair") {
        expect(final.tasks?.[0]?.decision).toBe("fix");
        expect(final.tasks?.[0]?.error).toContain("Repair limit reached");
        expect(final.campaign?.blocked).toBe(1);
        const events = await service.campaign({ action: "wait", campaignId: id, subscriber: "repair", timeoutSeconds: 0 });
        expect(events.events?.filter((e) => e.kind === "verification.escalated")).toHaveLength(1);
      } else {
        expect(final.tasks?.[0]?.evidence?.eligible).toBe(true);
        expect(final.campaign?.blocked).toBe(0);
      }
      return;
    }
    expect(task.status).toBe("done");
    if (scenario === "interrupted") {
      expect(task.error).toBeNull();
      return;
    }
    const runId = task.runId!;
    const head = await git("rev-parse", "HEAD");
    expect(task.headSha).toBe(head);
    await cli("pull", runId);
    const preview = await cli("verify", runId, "--dry-run");
    expect(checks).toBe(0);
    const result = await cli("verify", runId, "--approval", String(preview.approval));
    expect(result.status).toBe("passed");
    expect(checks).toBe(1);
    const lint = await cli("verify", runId, "--profile", "lint", "--dry-run");
    await cli("verify", runId, "--profile", "lint", "--approval", String(lint.approval));
    const server = createFarcastMcpServer(service);
    const client = new Client({ name: "campaign-test", version: "1.0" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(remote), client.connect(local)]);
      const packet = await client.callTool({
        name: "farcast_campaign_packet",
        arguments: { campaignId: id, key: "change" },
      });
      expect(packet.isError).not.toBe(true);
      expect(JSON.stringify(packet.structuredContent)).toContain("result.txt");
      const resource = await client.readResource({ uri: `farcast://campaigns/${id}` });
      expect(JSON.stringify(resource.contents)).toContain(head);
    } finally {
      await client.close();
      await server.close();
    }
    await cli(
      "review",
      id,
      "--key",
      "change",
      "--reviewer",
      "host",
      "--win",
      "high",
      "--risk",
      "low",
      "--recommendation",
      "ship",
      "--findings",
      "Checked fixture",
      "--complete",
      "--base-sha",
      base,
      "--head-sha",
      head,
    );
    const sweep = await cli("sweep", id);
    expect(sweep.tasks![0]!.reviews[0]).toMatchObject({ reviewer: "host", complete: true });
    expect(sweep.tasks![0]!.evidence?.eligible).toBe(true);
    expect(sweep.tasks![0]!.decision).toBe("ship");
    const publish = ["campaign", "ship", id, "--key", "change", "--title", "Update fixture", "--head-sha"];
    await expect(cli(...publish, base)).rejects.toThrow();
    expect(drafts).toHaveLength(0);
    await cli(...publish, head);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toContain("--draft");
    const branch = drafts[0]![drafts[0]!.indexOf("--head") + 1]!;
    expect(await git("--git-dir", repo, "rev-parse", branch)).toBe(head);
    await cli("campaign", "seal", id);
    const pending = await cli("campaign", "wait", id, "--subscriber", "first", "--timeout", "1");
    const event = pending.events![0]!.id;
    await cli("campaign", "ack", id, "--subscriber", "first", "--event", String(event));
    for (const subscriber of ["first", "second"]) {
      const next = await cli("campaign", "wait", id, "--subscriber", subscriber, "--timeout", "1");
      expect(next.events?.some((e) => e.id === event)).toBe(subscriber === "second");
    }
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
