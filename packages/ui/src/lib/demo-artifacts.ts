import { createArtifactsClient } from "@cloudflare/artifacts";
import { createMockArtifactsTransport, type MockCommitFixture, type MockRepoFixture } from "@cloudflare/artifacts/mock";

export const DEMO_ARTIFACTS_NAMESPACE = "farcast";

const lines = (...rows: string[]) => `${rows.join("\n")}\n`;

const MAINTAINER = { name: "Relay Maintainers", email: "dev@relay-api.example" };

const README = lines(
  "# relay-api",
  "",
  "Auth relay for the sign-in flow. It checks the session token on every request and hands the user to the routes in `src/routes`.",
  "",
  "## Layout",
  "",
  "| Folder | What is in it |",
  "| --- | --- |",
  "| [src/middleware](src/middleware/) | Request guards, one file each |",
  "| [src/lib](src/lib/) | Token helpers |",
  "| [docs](docs/) | How it works, for people and agents |",
  "",
  "Start with [the architecture notes](docs/architecture.md), then read `src/index.ts`.",
  "",
  "## Run it",
  "",
  "```sh",
  "bun install",
  "bun run dev",
  "```",
  "",
  "> Agents work on a branch per run and a person merges the result.",
  "",
  "- [x] Bearer token check",
  "- [x] Session route",
  "- [ ] Refresh tokens",
  "",
  "Raw HTML stays text: <script>alert(\"hi\")</script>",
);

const BASE_FILES: Record<string, string> = {
  "README.md": README,
  "package.json": lines(
    "{",
    '  "name": "relay-api",',
    '  "private": true,',
    '  "type": "module",',
    '  "scripts": {',
    '    "dev": "bun --watch src/index.ts",',
    '    "test": "bun test"',
    "  }",
    "}",
  ),
  "docs/architecture.md": lines(
    "# Architecture",
    "",
    "1. `src/index.ts` builds the router.",
    "2. `requireAuth` in [auth.ts](../src/middleware/auth.ts) guards every private route.",
    "3. `verify` in `src/lib/jwt.ts` checks the signature and expiry.",
    "",
    "Tokens are never logged.",
  ),
  "src/index.ts": lines(
    'import { requireAuth } from "./middleware/auth";',
    'import { sessionRoute } from "./routes/session";',
    "",
    "export function routes(app) {",
    '  app.get("/health", (_req, res) => res.json({ ok: true }));',
    '  app.get("/session", requireAuth, sessionRoute);',
    "}",
  ),
  "src/lib/jwt.ts": lines(
    "export class TokenExpiredError extends Error {}",
    "",
    "export function verify(token: string) {",
    '  const [, payload] = token.split(".");',
    '  const claims = JSON.parse(atob(payload ?? ""));',
    "  if (claims.exp * 1000 < Date.now()) throw new TokenExpiredError();",
    "  return claims;",
    "}",
  ),
  "src/middleware/auth.ts": lines(
    'import { verify } from "../lib/jwt";',
    "",
    "export function requireAuth(req, res, next) {",
    "  const token = req.headers.authorization?.slice(7);",
    "  if (!token) return res.status(401).end();",
    "  req.user = verify(token);",
    "  next();",
    "}",
  ),
  "src/routes/session.ts": lines("export function sessionRoute(req, res) {", "  res.json({ user: req.user.sub });", "}"),
};

const { "src/routes/session.ts": _session, "src/index.ts": _index, ...FIRST_FILES } = BASE_FILES;

const nowSec = Math.floor(Date.now() / 1000);
const hoursAgo = (hours: number) => nowSec - Math.round(hours * 3600);

const BASE_COMMITS: MockCommitFixture[] = [
  { message: "Initial import", author: MAINTAINER, authoredAt: hoursAgo(74), files: FIRST_FILES },
  {
    message: "Add the session route\n\nServes the signed-in user's id to the dashboard.",
    author: MAINTAINER,
    authoredAt: hoursAgo(26),
    files: BASE_FILES,
  },
];

function agentCommits(author: string, steps: Array<{ message: string; files: Record<string, string> }>): MockCommitFixture[] {
  let files = BASE_FILES;
  return steps.map((step, index) => {
    files = { ...files, ...step.files };
    return {
      message: step.message,
      author: { name: author, email: `${author}@agents.farcast.example` },
      authoredAt: hoursAgo(0.25 * (steps.length - index)),
      files,
    };
  });
}

function demoRepo(commits: MockCommitFixture[]): MockRepoFixture {
  return {
    description: "Attempt repo for run sign-in-01",
    branch: "main",
    commits: BASE_COMMITS,
    tags: { "v0.1.0": 1 },
    branches: { result: { from: BASE_COMMITS.length - 1, commits } },
  };
}

const CLAUDE_AUTH = lines(
  'import { verify, TokenExpiredError } from "../lib/jwt";',
  "",
  "export function requireAuth(req, res, next) {",
  '  const header = req.headers.authorization ?? "";',
  '  if (!header.startsWith("Bearer ")) return res.status(401).end();',
  "  try {",
  "    req.user = verify(header.slice(7));",
  "  } catch (err) {",
  '    if (err instanceof TokenExpiredError) return res.status(401).json({ error: "token_expired" });',
  "    throw err;",
  "  }",
  "  next();",
  "}",
);

const CLAUDE_TEST = lines(
  'import { expect, test } from "bun:test";',
  'import { requireAuth } from "./auth";',
  "",
  'test("rejects a missing bearer prefix", () => {',
  "  const res = { status: (code: number) => ({ end: () => code }) };",
  '  expect(requireAuth({ headers: { authorization: "abc" } }, res, () => {})).toBe(401);',
  "});",
);

// Seeded under the demo attempts' repo names so the Changes panel and repository browser work offline.
export function createDemoArtifactsClient() {
  return createArtifactsClient({
    transport: createMockArtifactsTransport({
      includeDefaultData: false,
      latencyMs: 120,
      repos: {
        [DEMO_ARTIFACTS_NAMESPACE]: {
          "farcast-run-sign-in-01-claude": demoRepo(
            agentCommits("claude", [
              {
                message: "Refactor auth middleware and handle expired tokens",
                files: { "src/middleware/auth.ts": CLAUDE_AUTH },
              },
              {
                message: "Test the bearer prefix check",
                files: { "src/middleware/auth.test.ts": CLAUDE_TEST },
              },
            ]),
          ),
          "farcast-run-sign-in-01-codex": demoRepo(
            agentCommits("codex", [{ message: "Work in progress", files: {} }]),
          ),
          "farcast-run-sign-in-01-kiro": demoRepo(
            agentCommits("kiro", [{ message: "Work in progress", files: {} }]),
          ),
          "farcast-run-sign-in-01-agy": demoRepo(
            agentCommits("antigravity", [
              {
                message: "Return a JSON error for missing tokens",
                files: {
                  "src/middleware/auth.ts": (BASE_FILES["src/middleware/auth.ts"] ?? "").replace(
                    "if (!token) return res.status(401).end();",
                    'if (!token) return res.status(401).json({ error: "missing_token" });',
                  ),
                },
              },
            ]),
          ),
        },
      },
    }),
  });
}
