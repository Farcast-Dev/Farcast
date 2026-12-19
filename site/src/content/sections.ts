import type { LandingContent } from "@/components/landing/types";

export const REPO_URL = "https://github.com/Farcast-Dev/Farcast";

export const farcastMore: Pick<
  LandingContent,
  "faq" | "closing" | "footer"
> = {
  faq: {
    title: "Questions before you install",
    description: "Find out which accounts you need, where your code goes and how to bring changes back.",
    docs: { label: "Read the setup guide", href: `${REPO_URL}/blob/main/setup.md` },
    categories: [
      {
        category: "Agents & logins",
        items: [
          {
            question: "Do I have to copy my login tokens into a sandbox?",
            answer:
              "No. Sign in locally with your provider. For Claude, set up a scheduled task with an API trigger for automatic launches, or start the cloud session yourself.",
          },
          {
            question: "Which agents does it run?",
            answer:
              "Claude Code Cloud (claude), OpenAI Codex Cloud (codex), Antigravity remote agents (agy) and Kiro cloud sessions (kiro). --agent all runs Claude and Codex. Add agy and kiro by name. You need access to each cloud service you choose.",
          },
          {
            question: "Can remote Claude run build checks on Modal?",
            answer:
              "Remote Claude runs in Anthropic’s cloud. Once it pushes a commit, run farcast pull on your machine, then use farcast exec --repo with the worktree path to build and test on Modal. Your Modal login stays local. You can send Claude a summary of failures with farcast followup.",
          },
          {
            question: "Do the agents get my GitHub or Cloudflare credentials?",
            answer:
              "By default, agents push through their provider’s GitHub connection. With the experimental Cloudflare Artifacts handoff, each gets an expiring token for one temporary repo. Farcast keeps your GitHub login and Cloudflare API token on your machine.",
          },
        ],
      },
      {
        category: "Repos & handoff",
        items: [
          {
            question: "Do I need a Cloudflare account?",
            answer:
              "No. GitHub is the default. You only need Cloudflare if you choose the experimental --handoff artifacts.",
          },
          {
            question: "Does it work with private repositories?",
            answer:
              "Yes. Give each provider access to your private GitHub repository. If you choose Artifacts, Farcast pushes the base branch from your machine.",
          },
          {
            question: "Does it merge anything on its own?",
            answer:
              "No. farcast ship opens a draft pull request by default, using your gh login. You review and merge it like any other pull request.",
          },
        ],
      },
      {
        category: "Running Farcast",
        items: [
          {
            question: "Can I stop an attempt that's going wrong?",
            answer:
              "Run farcast stop to stop tracking the attempt locally. Cancel the cloud session on the provider’s site.",
          },
          {
            question: "Which systems does it run on?",
            answer:
              "Linux and macOS, on x64 and arm64. The installer downloads one prebuilt binary, checks its SHA-256 and puts it in ~/.local/bin. No Bun or Node needed.",
          },
        ],
      },
    ],
  },
  closing: {
    title: "One task. Pick your agents.",
    body: "Compare the diffs locally. Test each result. Ship the best one as a pull request.",
    primary: { label: "Install Farcast", href: `${REPO_URL}#quick-install` },
    secondary: { label: "Read the docs", href: `${REPO_URL}#readme` },
  },
  footer: {
    tagline: "Run cloud coding agents side by side, with your logins kept on your machine.",
    columns: [
      {
        title: "Product",
        links: [
          { label: "How it works", href: "#features" },
          { label: "Cloud compute", href: "#compute" },
          { label: "FAQ", href: "#faq" },
        ],
      },
      {
        title: "Docs",
        links: [
          { label: "Install", href: `${REPO_URL}#quick-install` },
          { label: "CLI reference", href: `${REPO_URL}#cli-reference` },
          { label: "Setup check", href: `${REPO_URL}/blob/main/setup.md#4-verify-your-setup` },
        ],
      },
      {
        title: "Project",
        links: [
          { label: "GitHub", href: REPO_URL },
          { label: "Releases", href: `${REPO_URL}/releases` },
          { label: "Report an issue", href: `${REPO_URL}/issues` },
        ],
      },
    ],
    contact: { label: "Open an issue on GitHub", href: `${REPO_URL}/issues` },
    legalLinks: [
      { label: "License", href: `${REPO_URL}/blob/main/LICENSE` },
      { label: "Terms", href: "/terms" },
    ],
    legal: "Farcast is licensed under the Apache License 2.0. All third-party trademarks belong to their respective owners.",
  },
};
