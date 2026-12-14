import type { LandingContent } from "@/components/landing/types";
import { farcastMore, REPO_URL } from "./sections";

export const farcastContent: LandingContent = {
  name: "Farcast",
  productMenu: {
    label: "Product",
    items: [
      { label: "How it works", href: "#features", note: "What stays local and what each agent gets" },
      { label: "Docs", href: `${REPO_URL}#readme`, note: "Install, setup and the full CLI reference" },
    ],
  },
  nav: [
    { label: "FAQ", href: "#faq" },
  ],
  login: { label: "GitHub", href: REPO_URL },
  action: { label: "Install Farcast", href: `${REPO_URL}#quick-install` },
  hero: {
    title: "Send tasks.",
    subtitle: "Keep logins",
    description:
      "Run Claude Code, Codex and Antigravity in parallel. Each agent works in its own cloud. Your logins stay on your machine.",
    install: "curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh",
    secondary: { label: "How it works", href: "#features" },
    note: "MIT licensed · macOS and Linux",
  },
  logos: {
    title: "Works with the agents and tools you already use",
    items: [
      { name: "Claude Code", icon: "/logos/claude-icon.svg" },
      { name: "Codex", icon: "/logos/codex-icon-light.svg", darkIcon: "/logos/codex-icon-dark.svg" },
      { name: "Antigravity", icon: "/logos/antigravity-icon.svg" },
      { name: "Cloudflare", icon: "/logos/cloudflare.svg" },
      { name: "GitHub", icon: "/logos/github-icon-light.svg", darkIcon: "/logos/github-icon-dark.svg" },
      { name: "MCP", icon: "/logos/mcp-icon-light.svg", darkIcon: "/logos/mcp-icon-dark.svg" },
    ],
  },
  bento: {
    title: "What leaves your machine?",
    description:
      "Farcast runs the official Claude Code, Codex and Antigravity CLIs locally. Each provider runs your task in its own cloud and sends back Git commits.",
    guardrails: {
      title: "One temporary repo per agent",
      body: "By default, Farcast gives each agent a copy of your code in Cloudflare Artifacts. The agent gets an expiring write token scoped to that repo. Your GitHub login stays local.",
    },
    review: {
      title: "Send a follow-up to any attempt",
      body: "Send a note with farcast followup. When the agent pushes a new commit, run farcast pull to review it locally.",
    },
    flaky: {
      title: "Test every attempt before you ship",
      body: "Run the same test in each worktree. This example runs a flaky test 200 times on main and 200 times on the proposed fix.",
    },
    repo: {
      title: "Compare changes and open a draft PR",
      body: "Run farcast compare to see each agent’s changes and test results. Review the diff in your editor, then open a draft pull request with farcast ship.",
    },
  },
  ...farcastMore,
};
