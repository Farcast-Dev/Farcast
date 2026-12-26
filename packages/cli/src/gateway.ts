import fs from "node:fs";
import type { GatewayApi, GatewayConnectResult } from "../../core/src/gateway.ts";
import { GATEWAY_PROVIDERS, GATEWAY_PROVIDER_NAMES, type GatewayJob, type GatewayTokenInfo } from "../../core/src/gateway-protocol.ts";
import { EXIT_CODE, FarcastError, type ExitCode } from "../../core/src/types.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { CLI_VERSION, type GatewayCommand } from "./args.ts";
import { formatJson, formatTable } from "./format.ts";

export interface GatewayAssets {
  /** Bundled Worker from `bun run build:gateway`. */
  worker(): Promise<string>;
  client(): Promise<string>;
}

// Dynamic so that a checkout without a gateway build still runs every other command.
export const embeddedAssets: GatewayAssets = {
  async worker() {
    try {
      return (await import("../../gateway/dist/worker.js", { with: { type: "text" } })).default;
    } catch {
      throw new FarcastError("UNAVAILABLE", "The gateway Worker is not built. Run bun run build:gateway first.");
    }
  },
  async client() {
    return (await import("../../gateway/client/fcg", { with: { type: "text" } })).default;
  },
};

const URL_LINE = "DEFAULT_URL='__FARCAST_GATEWAY_URL__'";
const HEREDOC_END = "FCG_EOF";

/** A setup script that contains the whole client, so setup never has to call the gateway. */
export function buildSetupScript(client: string, url: string): string {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(url)) throw new FarcastError("INTERNAL_ERROR", "Unexpected gateway URL");
  if (!client.includes(URL_LINE) || client.split("\n").includes(HEREDOC_END))
    throw new FarcastError("INTERNAL_ERROR", "The embedded fcg client is not usable. Reinstall Farcast.");
  const configured = client.replace(URL_LINE, () => `DEFAULT_URL='${url}'`);
  return `#!/bin/sh
# Installs fcg, the Farcast Gateway client. Contains no secret.
set -eu
dir=\${FCG_INSTALL_DIR:-/usr/local/bin}
if ! { mkdir -p "$dir" && [ -w "$dir" ]; } 2>/dev/null; then
  dir=$HOME/.local/bin
  mkdir -p "$dir"
  case ":$PATH:" in
    *":$dir:"*) ;;
    *)
      for profile in "$HOME/.profile" "$HOME/.bashrc"; do
        grep -qs 'Farcast Gateway client' "$profile" ||
          printf '\\n# Farcast Gateway client\\nexport PATH="$HOME/.local/bin:$PATH"\\n' >> "$profile"
      done
      ;;
  esac
fi
tmp=$(mktemp "$dir/.fcg.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp" <<'${HEREDOC_END}'
${configured.endsWith("\n") ? configured : `${configured}\n`}${HEREDOC_END}
chmod 755 "$tmp"
mv -f "$tmp" "$dir/fcg"
trap - EXIT
echo "Installed $dir/fcg"
`;
}

export function setupSteps(agent: "claude" | "codex", { host, label }: GatewayConnectResult): string[] {
  const first = `Try it: ask the agent to run "fcg run <job>" with a job that "tokens.${label}" in your job file allows.`;
  return agent === "claude"
    ? [
        "At claude.ai/code, open the environment selector and edit the environment you use. Pick a private one: everyone who can use the environment can use this token.",
        `Open Network secrets, then Add secret. Keep the type Bearer, set Allowed websites to ${host}, keep the header Authorization with the prefix Bearer, and paste the token as the value.`,
        "Open Setup script and paste the script below. Save the environment.",
        "Start a new session. Sessions that already run do not change.",
        first,
      ]
    : [
        "In Codex, open Settings > Codex Cloud > Environments and edit your environment. Codex Cloud (Legacy) environments do not work.",
        `Under HTTP secrets, add a secret named FARCAST_GATEWAY_TOKEN with the token as its value and ${host} as its only domain. Saving it also allows access to that domain.`,
        "Paste the script below into the Install script. Save the changes.",
        "Publish the environment (Republish if it was published before), then start a new task.",
        first,
      ];
}

const time = (value: number | null) => value === null ? "-" : new Date(value).toISOString().slice(0, 16).replace("T", " ");

function formatTokens(tokens: GatewayTokenInfo[]): string {
  if (!tokens.length) return "No tokens. Create one with farcast gateway connect claude or connect codex.";
  return formatTable(["LABEL", "CREATED (UTC)", "STATE"], tokens.map((token) =>
    [token.label, time(token.createdAt), token.revokedAt === null ? "active" : "revoked"]));
}

function formatJobs(jobs: GatewayJob[]): string {
  if (!jobs.length) return "No jobs.";
  return formatTable(["ID", "JOB", "PROVIDER", "TOKEN", "STATE", "CLEANUP", "CREATED (UTC)", "REASON"], jobs.map((job) =>
    [job.id, job.job, job.provider, job.tokenLabel, job.state, job.cleanup, time(job.createdAt), job.reason ?? "-"]));
}

/** Reads one line without echoing it, or all of stdin when it is not a terminal. */
export async function readSecret(prompt: string): Promise<string> {
  const { stdin } = process;
  if (!stdin.isTTY) return Bun.stdin.text();
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  const decoder = new TextDecoder();
  let value = "";
  try {
    for await (const chunk of stdin) {
      for (const char of decoder.decode(chunk as Uint8Array, { stream: true })) {
        if (char === "\r" || char === "\n" || char === "\u0004") return value;
        if (char === "\u0003") throw new FarcastError("USAGE_ERROR", "Cancelled");
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    }
    return value;
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    process.stderr.write("\n");
  }
}

/** Bracketed paste wraps the value in ESC[200~ and ESC[201~. */
function cleanSecret(value: string): string {
  return value.replace(/\u001b\[20[01]~/g, "").trim();
}

function readJobFile(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new FarcastError("USAGE_ERROR", `Cannot read the job file: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
  }
  try {
    return Bun.JSONC.parse(text);
  } catch {
    // The parser's own message can quote the file.
    throw new FarcastError("USAGE_ERROR", "The job file is not valid JSON. Comments and trailing commas are allowed.");
  }
}

export interface GatewayCommandDeps {
  service: FarcastServiceApi;
  log: (line: string) => void;
  readSecret?: (prompt: string) => Promise<string>;
  assets?: GatewayAssets;
}

export interface GatewayOutcome {
  exitCode: ExitCode;
  /** For telemetry: must never contain a token or key. */
  summary: string;
  output: string;
}

export async function runGateway(command: GatewayCommand, json: boolean, deps: GatewayCommandDeps): Promise<GatewayOutcome> {
  const gateway: GatewayApi = deps.service.gateway ?? (() => { throw new FarcastError("UNAVAILABLE", "Gateway commands unavailable"); })();
  const assets = deps.assets ?? embeddedAssets;
  const done = (summary: string, data: unknown, text: string, ok = true): GatewayOutcome =>
    ({ exitCode: ok ? EXIT_CODE.OK : EXIT_CODE.FAILED, summary, output: json ? formatJson(data) : text });

  switch (command.action) {
    case "deploy": {
      const worker = await assets.worker();
      const result = await gateway.deploy({ worker, version: CLI_VERSION, ...(command.name !== undefined ? { name: command.name } : {}) }, deps.log);
      return done(`${result.redeployed ? "Redeployed" : "Deployed"} gateway ${result.name}`, result, [
        `${result.redeployed ? "Redeployed" : "Deployed"} ${result.name} at ${result.url}`,
        ...(result.redeployed ? [] : [
          "Next:",
          `  farcast gateway provider add ${GATEWAY_PROVIDER_NAMES[0]}   (or: ${GATEWAY_PROVIDER_NAMES.slice(1).map((name) => `provider add ${name}`).join(", ")})`,
          "  farcast gateway config push <file>",
          "  farcast gateway image prepare",
          "  farcast gateway connect claude   (or: connect codex)",
        ]),
      ].join("\n"));
    }
    case "provider-add": {
      const { title, keyFormat } = GATEWAY_PROVIDERS[command.provider];
      const key = cleanSecret(await (deps.readSecret ?? readSecret)(`${title} key, ${keyFormat} (hidden): `));
      if (!key) throw new FarcastError("USAGE_ERROR", "No key was given. Type it at the prompt or pipe it on stdin.");
      const result = await gateway.addProvider(command.provider, key, deps.log);
      return done(`Stored the ${title} key`, result, `Stored the ${title} key as a Worker secret. Images belong to a key, so run farcast gateway image prepare.`);
    }
    case "config-push": {
      const result = await gateway.pushConfig(readJobFile(command.file));
      const text = `Pushed ${result.jobs} job(s), ${result.images} image(s) and ${result.tokens} token limit(s)`;
      return done(text, result, `${text}.\nRun farcast gateway image prepare if you changed an image.`);
    }
    case "image-prepare": {
      const result = await gateway.prepareImages(deps.log);
      const rows = Object.entries(result.providers).flatMap(([provider, images]) =>
        Object.entries(images).map(([alias, image]) => [alias, provider, image.status, image.message ?? image.id ?? "-"]));
      return done(result.ready ? "Images ready" : "Some images failed", result,
        rows.length ? formatTable(["IMAGE", "PROVIDER", "STATUS", "DETAIL"], rows) : "No job in the job file uses an image.", result.ready);
    }
    case "connect": {
      const client = await assets.client();
      // The token is shown once and may replace a working one, so find a broken client before creating it.
      buildSetupScript(client, "https://gateway.invalid");
      const result = await gateway.connect(command.label, deps.log);
      const setupScript = buildSetupScript(client, result.url);
      const steps = setupSteps(command.agent, result);
      return done(`Created a gateway token for ${result.label}`, { agent: command.agent, ...result, steps, setupScript }, [
        ...result.warnings.map((warning) => `Warning: ${warning}`),
        `Token for "${result.label}". It is shown only now and is not saved on this machine:`,
        "",
        `  ${result.token}`,
        "",
        ...steps.map((step, index) => `${index + 1}. ${step}`),
        "",
        "----- setup script: copy everything below this line -----",
        setupScript,
      ].join("\n"));
    }
    case "token-list": {
      const tokens = await gateway.tokens();
      return done(`Listed ${tokens.length} gateway token(s)`, { tokens }, formatTokens(tokens));
    }
    case "token-revoke": {
      const result = await gateway.revokeToken(command.label);
      return done(`Revoked gateway token ${result.label}`, { ...result, revoked: true },
        `Revoked "${result.label}". Jobs it already started keep running. Cancel them with farcast gateway jobs cancel <id>.`);
    }
    case "jobs": {
      const jobs = await gateway.jobs();
      return done(`Listed ${jobs.length} gateway job(s)`, { jobs }, formatJobs(jobs));
    }
    case "jobs-cancel":
    case "jobs-resolve": {
      const job = await gateway.updateJob(command.id, command.action === "jobs-cancel" ? "cancel" : "resolve");
      return done(`Gateway job ${job.id}: ${job.state}`, job, `Job ${job.id}: ${job.state}, cleanup ${job.cleanup}`);
    }
    case "doctor": {
      const result = await gateway.doctor(CLI_VERSION);
      return done(result.ok ? "Gateway checks passed" : "Gateway doctor found issues", result, [
        `Farcast Gateway: ${result.ok ? "[OK]" : "[ISSUES FOUND]"}`,
        ...result.checks.map((check) => `  ${check.ok ? "[PASS]" : "[FAIL]"} ${check.name}: ${check.detail}`),
      ].join("\n"), result.ok);
    }
    case "destroy": {
      const result = await gateway.destroy({ yes: command.yes }, deps.log);
      const { foreign } = result.worker;
      const complete = (foreign || result.worker.deleted) && result.bucket.deleted;
      const state = (deleted: boolean) => deleted ? "deleted" : result.dryRun ? "will be deleted" : "not deleted";
      return done(result.dryRun ? "Previewed gateway deletion" : complete ? "Deleted the gateway" : foreign ? "The gateway bucket remains" : "Deleted the gateway Worker; the bucket remains", result, [
        foreign
          ? `Worker ${result.worker.name}: not created by Farcast, so it stays`
          : `Worker ${result.worker.name} with its jobs, tokens and provider keys: ${state(result.worker.deleted)}`,
        `R2 bucket ${result.bucket.name} with uploaded snapshots: ${state(result.bucket.deleted)}`,
        ...(result.remaining ? [result.remaining] : []),
        ...(complete ? ["Remove the token and setup script from your Claude and Codex environments."] : []),
      ].join("\n"), result.dryRun || complete);
    }
  }
}
