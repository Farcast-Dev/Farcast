import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GatewayApi } from "../../core/src/gateway.ts";
import type { GatewayProviderName } from "../../core/src/gateway-protocol.ts";
import type { FarcastServiceApi } from "../../core/src/service-api.ts";
import { FarcastError, type RecordInvocationInput } from "../../core/src/types.ts";
import { buildCliReproducer, parseCliArgs } from "../src/args.ts";
import { runCli } from "../src/commands.ts";
import { buildSetupScript, embeddedAssets } from "../src/gateway.ts";

const URL_ = "https://farcast-gateway.me.workers.dev";
const TOKEN = "agent-token-value-0123456789abcdef";
const KEY = "plain-provider-key-000111222";
const clientFile = path.resolve(import.meta.dir, "../../gateway/client/fcg");

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-gateway-cli-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function cli(argv: string[], api: Partial<GatewayApi> = {}, readSecret: (prompt: string) => Promise<string> = async () => KEY) {
  const invocations: RecordInvocationInput[] = [];
  let out = "";
  let err = "";
  const exitCode = await runCli(argv, {
    service: { gateway: api, recordInvocation: (input: RecordInvocationInput) => invocations.push(input) } as unknown as FarcastServiceApi,
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    readSecret,
    gatewayAssets: { worker: async () => "worker source", client: async () => fs.readFileSync(clientFile, "utf8") },
  });
  return { exitCode, out, err, telemetry: JSON.stringify(invocations), invocations };
}

const connected = async (label: string) => ({
  label, token: TOKEN, url: URL_, host: new URL(URL_).host, rotated: true, warnings: ["This replaced the token."],
});

test("parses every gateway command", () => {
  const options = (...argv: string[]) => {
    const parsed = parseCliArgs(["gateway", ...argv]);
    return parsed.kind === "command" ? parsed.options as object : parsed;
  };
  expect(options("deploy", "--name", "mine")).toEqual({ action: "deploy", name: "mine" });
  expect(options("provider", "add", "daytona")).toEqual({ action: "provider-add", provider: "daytona" });
  expect(options("provider", "add", "modal")).toEqual({ action: "provider-add", provider: "modal" });
  expect(options("provider", "add", "sail")).toEqual({ action: "provider-add", provider: "sail" });
  expect(options("config", "push", "jobs.jsonc")).toEqual({ action: "config-push", file: "jobs.jsonc" });
  expect(options("image", "prepare")).toEqual({ action: "image-prepare" });
  expect(options("connect", "codex")).toEqual({ action: "connect", agent: "codex", label: "codex" });
  expect(options("connect", "claude", "--label=work")).toEqual({ action: "connect", agent: "claude", label: "work" });
  expect(options("token", "list")).toEqual({ action: "token-list" });
  expect(options("token", "revoke", "work")).toEqual({ action: "token-revoke", label: "work" });
  expect(options("jobs")).toEqual({ action: "jobs" });
  expect(options("jobs", "cancel", "j1")).toEqual({ action: "jobs-cancel", id: "j1" });
  expect(options("jobs", "resolve", "j1")).toEqual({ action: "jobs-resolve", id: "j1" });
  expect(options("destroy", "--yes")).toEqual({ action: "destroy", yes: true });
  expect(parseCliArgs(["gateway", "deploy", "--help"])).toEqual({ kind: "help", command: "gateway", json: false });
});

test("usage errors exit with 2 and never repeat an extra argument", async () => {
  for (const argv of [
    [], ["nope"], ["provider", "add"], ["provider", "add", "e2b"], ["provider", "add", "toString"], ["config", "push"], ["connect", "agy"],
    ["token", "revoke"], ["jobs", "cancel"], ["jobs", "nope"], ["deploy", "--yes"], ["image", "prepare", "--label", "x"],
    ["provider", "add", "daytona", KEY], ["provider", "add", KEY], ["provider", "add", "daytona", "--name", KEY], [KEY],
  ]) {
    const { exitCode, err } = await cli(["gateway", ...argv]);
    expect(exitCode).toBe(2);
    expect(err).not.toContain(KEY);
  }
});

test("the reproducer records only the action", () => {
  expect(buildCliReproducer("gateway", { action: "connect", agent: "claude", label: "claude" })).toBe("farcast gateway connect claude");
  expect(buildCliReproducer("gateway", { action: "token-revoke", label: KEY })).toBe("farcast gateway token revoke [arguments omitted]");
  expect(buildCliReproducer("gateway", { action: "destroy", yes: true })).toBe("farcast gateway destroy --yes");
});

test("provider add reads the key from the prompt and does not show or record it", async () => {
  let received = "";
  const api = { addProvider: async (provider: GatewayProviderName, key: string) => { received = key; return { provider }; } };
  for (const typed of [`${KEY}\n`, `\u001b[200~${KEY}\u001b[201~`]) {
    const result = await cli(["gateway", "provider", "add", "daytona", "--json"], api, async () => typed);
    expect(result.exitCode).toBe(0);
    expect(received).toBe(KEY);
    expect(JSON.parse(result.out)).toEqual({ provider: "daytona" });
    expect(result.out + result.err + result.telemetry).not.toContain(KEY);
  }
  expect((await cli(["gateway", "provider", "add", "daytona"], api, async () => " \n")).exitCode).toBe(2);
  const token = `ak-${"a1".repeat(12)}:as-${"b2".repeat(12)}`;
  let prompt = "";
  const modal = await cli(["gateway", "provider", "add", "modal"], api, async (text?: string) => { prompt = text ?? ""; return `${token}\n`; });
  expect(modal.exitCode).toBe(0);
  expect(received).toBe(token);
  expect(prompt).toContain("ak-...:as-...");
  expect(modal.out).toContain("Stored the Modal key");
  for (const part of [token, ...token.split(":")]) expect(modal.out + modal.err + modal.telemetry).not.toContain(part);
});

test("a piped key reaches the command on stdin", async () => {
  const script = path.join(dir, "read.ts");
  fs.writeFileSync(script, `import { readSecret } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/gateway.ts"))};\nconsole.log((await readSecret("x")).trim());`);
  const proc = Bun.spawn([process.execPath, script], { stdin: new Blob([`${KEY}\n`]), stdout: "pipe" });
  expect((await new Response(proc.stdout).text()).trim()).toBe(KEY);
});

test("config push accepts comments and does not quote a broken file", async () => {
  const file = path.join(dir, "jobs.jsonc");
  let pushed: unknown;
  const api = { pushConfig: async (input: unknown) => { pushed = input; return { images: 1, jobs: 0, tokens: 0 }; } };
  fs.writeFileSync(file, '{\n  // images\n  "images": { "a": "node:22" }, /* none */ "jobs": {}, "tokens": {},\n}');
  const result = await cli(["gateway", "config", "push", file, "--json"], api);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.out)).toEqual({ images: 1, jobs: 0, tokens: 0 });
  expect(pushed).toEqual({ images: { a: "node:22" }, jobs: {}, tokens: {} });
  expect(result.telemetry).not.toContain(dir);
  fs.writeFileSync(file, `{ "images": ${KEY} }`);
  const broken = await cli(["gateway", "config", "push", file], api);
  expect(broken.exitCode).toBe(2);
  expect(broken.err).not.toContain(KEY);
  expect((await cli(["gateway", "config", "push", path.join(dir, "missing")], api)).exitCode).toBe(2);
});

test("connect shows the token once with the steps for each agent, and records none of it", async () => {
  for (const [agent, words] of [
    ["claude", ["Network secrets", "Bearer", "Authorization", "Setup script", "new session"]],
    ["codex", ["FARCAST_GATEWAY_TOKEN", "HTTP secrets", "Install script", "Publish"]],
  ] as const) {
    const text = await cli(["gateway", "connect", agent], { connect: connected });
    expect(text.exitCode).toBe(0);
    expect(text.out.split(TOKEN)).toHaveLength(2);
    for (const word of [...words, "farcast-gateway.me.workers.dev", "Warning: This replaced the token."]) expect(text.out).toContain(word);
    expect(text.err + text.telemetry).not.toContain(TOKEN);
    const json = await cli(["gateway", "connect", agent, "--json"], { connect: connected });
    const data = JSON.parse(json.out);
    expect(data).toMatchObject({ agent, token: TOKEN, rotated: true, url: URL_ });
    expect(data.setupScript).not.toContain(TOKEN);
    // Terminal escaping must not alter the script that people copy.
    expect(text.out).toContain(data.setupScript);
  }
});

test("a broken client is found before a token is created", async () => {
  let created = false;
  const code = await runCli(["gateway", "connect", "claude"], {
    service: { gateway: { connect: async () => { created = true; } } } as unknown as FarcastServiceApi,
    stdout: () => {}, stderr: () => {},
    gatewayAssets: { worker: async () => "", client: async () => "#!/bin/sh\n" },
  });
  expect(code).toBe(1);
  expect(created).toBe(false);
});

test("the setup script installs the exact client with only the first placeholder replaced", async () => {
  const client = `${fs.readFileSync(clientFile, "utf8")}# $HOME \`id\` \\ $& __FARCAST_GATEWAY_URL__\n`;
  const script = buildSetupScript(client, URL_);
  const expected = client.replace("DEFAULT_URL='__FARCAST_GATEWAY_URL__'", () => `DEFAULT_URL='${URL_}'`);
  expect(expected.match(/__FARCAST_GATEWAY_URL__/g)?.length).toBe(client.match(/__FARCAST_GATEWAY_URL__/g)!.length - 1);
  const run = async (env: Record<string, string>) => {
    const proc = Bun.spawn(["sh"], { stdin: new Blob([script]), env: { PATH: process.env.PATH!, HOME: dir, ...env }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(err).toBe("");
    expect(code).toBe(0);
    return out.trim();
  };

  const bin = path.join(dir, "bin");
  expect(await run({ FCG_INSTALL_DIR: bin })).toBe(`Installed ${bin}/fcg`);
  expect(fs.readFileSync(path.join(bin, "fcg"), "utf8")).toBe(expected);
  expect(fs.statSync(path.join(bin, "fcg")).mode & 0o777).toBe(0o755);
  expect(fs.readdirSync(bin)).toEqual(["fcg"]);

  // A file in place of the directory cannot be written to, even as root.
  const blocked = path.join(dir, "blocked");
  fs.writeFileSync(blocked, "");
  const fallback = path.join(dir, ".local/bin/fcg");
  expect(await run({ FCG_INSTALL_DIR: blocked })).toBe(`Installed ${fallback}`);
  await run({ FCG_INSTALL_DIR: blocked });
  expect(fs.readFileSync(fallback, "utf8")).toBe(expected);
  for (const profile of [".profile", ".bashrc"])
    expect(fs.readFileSync(path.join(dir, profile), "utf8").match(/export PATH/g)).toHaveLength(1);
  const found = Bun.spawnSync(["sh", "-c", '. "$HOME/.profile"; command -v fcg'], { env: { PATH: "/usr/bin:/bin", HOME: dir } });
  expect(found.stdout.toString().trim()).toBe(fallback);
});

test("the setup script rejects an unsafe URL and an unusable client", () => {
  const client = fs.readFileSync(clientFile, "utf8");
  expect(() => buildSetupScript(client, "https://x'; id #")).toThrow();
  expect(() => buildSetupScript(`${client}FCG_EOF\n`, URL_)).toThrow();
});

test("exit codes and JSON follow the outcome", async () => {
  const doctor = { doctor: async () => ({ ok: false, url: URL_, checks: [{ name: "gateway", ok: false, detail: "down" }] }) };
  const failed = await cli(["gateway", "doctor", "--json"], doctor);
  expect(failed.exitCode).toBe(1);
  expect(JSON.parse(failed.out).ok).toBe(false);
  expect(failed.invocations[0]).toMatchObject({ action: "gateway", status: "error", argsSummary: "farcast gateway doctor" });

  const images = { prepareImages: async () => ({ ready: false, providers: {
    daytona: { a: { id: null, status: "failed" as const, message: "no such image" } }, modal: { a: { id: "im-1", status: "ready" as const } },
  } }) };
  const prepared = await cli(["gateway", "image", "prepare"], images);
  expect(prepared.exitCode).toBe(1);
  expect(prepared.out).toMatch(/a +daytona +failed +no such image\s+a +modal +ready +im-1/);

  const result = (dryRun: boolean, deleted: boolean) => ({ dryRun, worker: { name: "w", deleted: !dryRun }, bucket: { name: "b", deleted }, remaining: deleted ? null : "next step" });
  const preview = await cli(["gateway", "destroy"], { destroy: async ({ yes }) => result(!yes, false) });
  expect(preview.exitCode).toBe(0);
  expect(preview.out).toContain("will be deleted");
  expect((await cli(["gateway", "destroy", "--yes"], { destroy: async () => result(false, false) })).exitCode).toBe(1);
  expect((await cli(["gateway", "destroy", "--yes"], { destroy: async () => result(false, true) })).exitCode).toBe(0);
  const foreign = await cli(["gateway", "destroy", "--yes"], { destroy: async () => ({ ...result(false, true), worker: { name: "w", deleted: false, foreign: true } }) });
  expect(foreign.exitCode).toBe(0);
  expect(foreign.out).toContain("Worker w: not created by Farcast, so it stays");

  for (const [code, exit] of [["NOT_FOUND", 3], ["UNAVAILABLE", 4], ["AUTH_ERROR", 4], ["ADAPTER_ERROR", 1]] as const) {
    const error = await cli(["gateway", "jobs", "--json"], { jobs: async () => { throw new FarcastError(code, "x"); } });
    expect(error.exitCode).toBe(exit);
    expect(JSON.parse(error.err).error).toMatchObject({ code, exitCode: exit });
  }
});

test("deploy passes the Worker source and the CLI version", async () => {
  let options: unknown;
  const deploy = async (value: { worker: string; version: string }) => {
    options = value;
    return { name: "g", url: URL_, bucket: "b", accountId: "a", version: value.version, redeployed: false };
  };
  const result = await cli(["gateway", "deploy"], { deploy });
  expect(options).toEqual({ worker: "worker source", version: expect.stringMatching(/^\d+\.\d+\.\d+/) });
  expect(result.out).toContain("farcast gateway provider add daytona   (or: provider add modal, provider add sail)");
  expect((await cli(["gateway", "--help"])).out).toContain("provider add daytona|modal|sail");
});

test("the client is embedded and a missing Worker build is explained", async () => {
  expect(await embeddedAssets.client()).toBe(fs.readFileSync(clientFile, "utf8"));
  const built = path.resolve(import.meta.dir, "../../gateway/dist/worker.js");
  if (fs.existsSync(built)) expect(await embeddedAssets.worker()).toBe(fs.readFileSync(built, "utf8"));
  else await expect(embeddedAssets.worker()).rejects.toThrow("bun run build:gateway");
});
