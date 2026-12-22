import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InboxView } from "../src/components/InboxView.tsx";
import { buildDemoSnapshot, demoTasks } from "../src/demo.ts";
import { workflow } from "../src/lib/workflow.ts";

const snapshot = buildDemoSnapshot(0, 5000);
const campaign = snapshot.campaigns![0]!;
const run = snapshot.runs[0]!;
const task = { ...demoTasks[0]!, runId: run.id };
const empty = { ...snapshot, runs: [], agents: [], events: [], campaigns: [] };

test("an uncertain campaign submission takes precedence over the run summary", () => {
  const other = { ...run, id: "other", counts: { ...run.counts, ready: 2 } };
  const { inbox } = workflow({ ...empty, runs: [other, { ...run, counts: { ...run.counts, failed: 1 } }] },
    [{ campaign, tasks: [{ ...task, status: "uncertain" }] }]);
  expect(inbox[0]).toMatchObject({ label: "Uncertain", taskKey: task.key, runId: run.id, campaignId: campaign.id });
  expect(inbox[0]?.detail).toContain("before any retry");
  expect(inbox.filter(row => row.runId === run.id)).toHaveLength(1);
  expect(inbox.some(row => row.runId === "other" && row.label === "2 ready")).toBeTrue();
});

test("post-merge health keeps the task and run, and healthy checks leave the action queue", () => {
  const actions = ["healthy", "pending", "unknown", "regression"].map(state =>
    ({ action: `monitor/${run.id}/abc123/${state}`, state }));
  actions.push({ action: "monitor/broken", state: "regression" });
  const { inbox, healthy } = workflow(empty, [{ campaign: { ...campaign, actions }, tasks: [{ ...task, prUrl: "draft" }] }]);
  expect(inbox.map(row => row.label)).toEqual(["Regression", "Health unknown", "Health pending"]);
  expect(inbox.every(row => row.runId === run.id && row.taskKey === task.key)).toBeTrue();
  expect(healthy).toBe(1);
});

test("a ship decision with missing current evidence calls for verification", () => {
  expect(workflow(empty, [{ campaign, tasks: [task] }]).inbox[0]?.label).toBe("Check evidence");
  expect(workflow(empty, [{ campaign: { ...campaign, cancelled: true }, tasks: [task] }]).inbox).toEqual([]);
});

test("manual sessions show prepared instructions and active runs surface input requests", () => {
  const agent = snapshot.agents[0]!;
  const sync = { phase: "needs_input", lastCheckedAt: "", lastProgressAt: "", nextCheckAt: null,
    consecutiveFailures: 0, error: null, providerState: "", lastProviderCheckAt: null };
  const { inbox } = workflow({ ...empty, runs: [run], agents: [{ ...agent, runId: run.id, awaitingAttach: false, sync }] },
    [{ campaign, tasks: [{ ...task, runId: null, status: "manual", instructions: "Open the prepared session" }] }]);
  expect(inbox.some(row => row.detail?.includes("Open the prepared session"))).toBeTrue();
  expect(inbox.some(row => row.runId === run.id && row.label === "Needs input")).toBeTrue();
});

test("timeline merges recorded checks and calls by time, without inventing a finish or repeating calls", () => {
  const event = { ...snapshot.events[0]!, runId: run.id, at: 2000, source: "cli" as const };
  const job = { started: new Date(1000).toISOString(), finished: new Date(3000).toISOString(),
    mode: "verify", profile: "default", status: "passed", headSha: "abc", baseSha: "def", members: [] };
  const { timeline } = workflow({ ...empty, events: [event] }, [{ campaign, tasks: [{ ...task,
    history: [job, { ...job, started: new Date(4000).toISOString(), finished: null, status: "running" }] }] }]);
  expect(timeline.map(row => row.at)).toEqual([4000, 3000, 2000, 1000]);
  expect(timeline[2]).toMatchObject({ taskKey: task.key, campaignId: campaign.id, title: event.text });
});

test("the inbox renders navigation, next steps, and honest loading and empty states", () => {
  const render = (data: typeof snapshot, live = true) => renderToStaticMarkup(createElement(InboxView, {
    live, snapshot: data, warning: null, onSelectCampaign() {}, onSelectRun() {},
  }));
  expect(render(empty)).toContain("No pending actions");
  expect(render({ ...empty, updatedAt: 0 })).not.toContain("No pending actions");
  const html = render(snapshot, false);
  expect(html).toContain("Task redirects");
  expect(html).toContain("Campaign demo");
  expect(html).toContain("Workflow timeline");
  expect(html).toContain("Check the run logs");
  expect(html).not.toContain("<form");
});
