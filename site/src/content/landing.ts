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
    { label: "Cloud compute", href: "#compute" },
    { label: "FAQ", href: "#faq" },
  ],
  login: { label: "GitHub", href: REPO_URL },
  action: { label: "Install Farcast", href: `${REPO_URL}#quick-install` },
  hero: {
    title: "You already paid for the cloud.",
    subtitle: "Use it",
    description:
      "Farcast is free. Run Claude Code, Codex, Antigravity and Kiro side by side using the cloud access included in your plans. Compare the diffs and ship your pick.",
    install: "curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh",
    secondary: { label: "How it works", href: "#features" },
    note: "Free · Apache 2.0 · macOS and Linux",
  },
  logos: {
    title: "Works with the agents and tools you already use",
    items: [
      { name: "Claude Code", icon: "/logos/claude-icon.svg" },
      { name: "Codex", icon: "/logos/codex-icon-light.svg", darkIcon: "/logos/codex-icon-dark.svg" },
      { name: "Antigravity", icon: "/logos/antigravity-icon.svg" },
      { name: "Kiro", icon: "/logos/kiro-icon.svg" },
      { name: "Modal", icon: "/logos/modal.svg" },
      { name: "Cloudflare", icon: "/logos/cloudflare.svg" },
      { name: "GitHub", icon: "/logos/github-icon-light.svg", darkIcon: "/logos/github-icon-dark.svg" },
      { name: "MCP", icon: "/logos/mcp-icon-light.svg", darkIcon: "/logos/mcp-icon-dark.svg" },
    ],
  },
  bento: {
    title: "What leaves your machine?",
    description:
      "Each provider runs your task in its own cloud. By default, results come back on separate GitHub branches. Your logins stay on your machine.",
    guardrails: {
      title: "One GitHub branch per agent",
      body: "Each agent pushes its work to its own branch with its provider’s GitHub app. Farcast never hands over your GitHub login. For stricter isolation, try the experimental --handoff artifacts: a temporary Cloudflare repo per agent.",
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
