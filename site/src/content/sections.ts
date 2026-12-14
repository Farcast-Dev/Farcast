import type { LandingContent } from "@/components/landing/types";

export const REPO_URL = "https://github.com/Farcast-Dev/Farcast";

export const farcastMore: Pick<
  LandingContent,
  "faq" | "closing" | "footer"
> = {
  faq: {
    title: "Questions before you install",
    description: "Find out which accounts you need, where your code goes and how to bring changes back.",
    docs: { label: "Read the setup guide", href: `${REPO_URL}#quick-install` },
    categories: [
      {
        category: "Agents & logins",
        items: [
          {
            question: "Do I have to copy my login tokens into a sandbox?",
            answer:
              "No. Sign in locally with claude, codex or agy. Farcast uses each official CLI to launch work in the provider’s cloud without copying your subscription credentials into a third-party sandbox.",
          },
          {
            question: "Which agents does it run?",
            answer:
              "Claude Code Cloud (claude), OpenAI Codex Cloud (codex) and Antigravity remote agents (agy). Farcast drives each vendor's own command-line tool, signed in with your account.",
          },
          {
            question: "Do the agents get my GitHub or Cloudflare credentials?",
            answer:
              "With the default Cloudflare Artifacts handoff, agents get an expiring token for one temporary repo. Farcast keeps your GitHub login and Cloudflare API token on your machine.",
          },
        ],
      },
      {
        category: "Repos & handoff",
        items: [
          {
            question: "Do I need a Cloudflare account?",
            answer:
              "For the default handoff, yes: results come back through Cloudflare Artifacts, and your cf CLI login is enough. Without one, pass --handoff github and agents push to a branch on GitHub instead.",
          },
          {
            question: "Does it work with private repositories?",
            answer:
              "Yes. Artifacts can't import a private repo, so Farcast creates an empty one and pushes your base branch from your machine with your own git credentials.",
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
              "farcast stop cancels Claude attempts in the cloud. The Codex and Antigravity CLIs have no remote cancel, so Farcast marks those attempts stopped locally and you cancel them on the vendor's site.",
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
    title: "One task. Three agents.",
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
          { label: "FAQ", href: "#faq" },
        ],
      },
      {
        title: "Docs",
        links: [
          { label: "Install", href: `${REPO_URL}#quick-install` },
          { label: "CLI reference", href: `${REPO_URL}#cli-reference` },
          { label: "Setup check", href: `${REPO_URL}#3-verify-your-setup-with-farcast-doctor` },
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
    legal: "Farcast is MIT licensed. Claude, Codex and Antigravity are trademarks of their owners.",
  },
};
