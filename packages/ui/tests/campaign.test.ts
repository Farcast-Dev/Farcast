import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CampaignTasks, CampaignView } from "../src/components/CampaignView.tsx";
import { buildDemoSnapshot, demoTasks } from "../src/demo.ts";

test("campaign inbox prioritizes errors and marks previous revisions as historical", () => {
  const campaign = buildDemoSnapshot(0, 0).campaigns![0]!;
  const tasks = demoTasks.map(task => ({ ...task, headSha: "new-commit" }));
  const html = renderToStaticMarkup(createElement(CampaignTasks, { campaign, tasks, onSelectRun: () => {} }));
  expect(html).toContain("Remove redundant");
  expect(html.indexOf("Remove redundant")).toBeLessThan(html.indexOf("Reduce duplicate"));
  expect(html).toContain("Check evidence");
  expect(html).toContain("outdated");
  expect(html).toContain("historical");
  expect(html).not.toContain("Consider shipping");
});

test("campaigns show an empty state without claiming completion", () => {
  const html = renderToStaticMarkup(createElement(CampaignView, {
    campaigns: [], selectedId: null, live: true, onSelect: () => {}, onSelectRun: () => {}, warning: null,
  }));
  expect(html).toContain("Create a campaign");
});
