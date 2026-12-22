import { expect, test } from "bun:test";
import type { CampaignInput } from "../../core/src/campaign-types.ts";
import type { CommandResult, CommandRunner } from "../../core/src/exec.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { intakeIssues } from "../src/intake.ts";

const options = { author: "Alice", agent: "codex", apply: true } as const;

function issue(number: number) {
  return {
    number, state: "open", user: { login: "alice" }, labels: [{ name: "farcast" }],
    title: "Fix startup", body: "Check initialization", html_url: `https://github.com/acme/app/issues/${number}`,
  };
}

function fixture(issues: unknown, overrides = {}, result: Partial<CommandResult> = {}) {
  const calls: CampaignInput[] = [];
  const commands: string[][] = [];
  const tasks = [{ key: "issue-1" }];
  const service = {
    async campaign(input: CampaignInput) {
      calls.push(input);
      if (input.action === "add" && input.key) tasks.push({ key: input.key });
      return {
        campaign: { id: "c", repo: "git@github.com:Acme/App.git", maxTasks: 100, total: tasks.length, ...overrides },
        tasks,
      };
    },
  } as FarcastServiceApi;
  const runner: Pick<CommandRunner, "run"> = {
    async run(cmd) {
      commands.push(cmd);
      return { exitCode: 0, stdout: JSON.stringify(issues), stderr: "", timedOut: false, ...result };
    },
  };
  return { calls, commands, service, runner };
}

test("preview reads only the campaign repository and never adds a task", async () => {
  const { service, runner, commands, calls } = fixture([issue(2)]);
  const preview = await intakeIssues(service, "c", { ...options, apply: false }, runner);
  expect(commands).toEqual([[
    "gh", "api", "--hostname", "github.com", "repos/Acme/App/issues?state=open&labels=farcast&creator=Alice&per_page=50",
  ]]);
  expect(calls).toEqual([{ action: "status", campaignId: "c" }]);
  expect(preview.queued).toBe(0);
  expect(preview.candidates[0]?.key).toBe("issue-2");
});

test("apply rechecks trust, source, state, label and PR exclusion, and deduplicates edited issues", async () => {
  const valid = issue(2);
  const issues = [
    null, {}, issue(1), issue(-3), { ...valid, user: { login: "mallory" } },
    { ...valid, labels: [{ name: "farcast-other" }] }, { ...valid, state: "closed" },
    { ...valid, pull_request: {} }, { ...valid, html_url: "https://github.com/other/app/issues/2" },
    { ...valid, body: "x".repeat(65537) }, { ...valid, body: "GH_TOKEN=hidden" }, valid,
  ];
  const { service, runner, calls } = fixture(issues);
  const result = await intakeIssues(service, "c", options, runner);
  expect(result.queued).toBe(1);
  expect(calls[1]).toEqual({
    action: "add", campaignId: "c", key: "issue-2", agent: "codex",
    task: "Address https://github.com/Acme/App/issues/2: Fix startup\n\nGH_TOKEN=[REDACTED]",
  });
  expect((await intakeIssues(service, "c", options, runner)).queued).toBe(0);
  expect(calls.map((call) => call.action)).toEqual(["status", "add", "status"]);
});

test("intake respects both the page bound and remaining campaign capacity", async () => {
  const issues = Array.from({ length: 60 }, (_, i) => issue(i + 2));
  for (const [maxTasks, expected] of [[100, 50], [3, 2]] as const) {
    const { service, runner } = fixture(issues, { maxTasks, repo: "acme/app" });
    expect((await intakeIssues(service, "c", options, runner)).queued).toBe(expected);
  }
});

test("invalid author, foreign remote and closed intake fail before contacting GitHub", async () => {
  for (const overrides of [{ repo: "https://example.org/acme/app" }, { sealed: true }, { cancelled: true }, { maxTasks: 1 }, {}]) {
    const { service, runner, commands } = fixture([], overrides);
    const author = Object.keys(overrides).length ? "alice" : "alice&creator=mallory";
    await expect(intakeIssues(service, "c", { ...options, author }, runner)).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(commands).toEqual([]);
  }
});

test("failed, timed out or malformed gh responses cannot queue tasks", async () => {
  for (const result of [{ exitCode: 1 }, { timedOut: true }, { stdout: "{" }, { stdout: "{}" }]) {
    const { service, runner, calls } = fixture([issue(2)], {}, result);
    await expect(intakeIssues(service, "c", options, runner)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  }
});
