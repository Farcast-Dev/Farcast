import { describe, expect, test } from "bun:test";
import { gatewayImageUses, validateGatewayConfig } from "../src/gateway-config.ts";
import { FarcastError } from "../src/types.ts";

const job = {
  provider: "daytona", image: "node22", cpu: 4, memoryGiB: 8, timeoutMinutes: 20,
  network: ["registry.npmjs.org"], env: { NODE_ENV: "test" }, commands: ["pnpm test"],
};
const base = {
  images: { node22: "node:22-bookworm" },
  jobs: { test: job, adhoc: { ...job, env: undefined, commands: "any" } },
  tokens: { claude: { jobs: ["test"], maxConcurrent: 2, minutesPerDay: 120, uploadMBPerDay: 2000 } },
};
const withJob = (patch: object) => ({ ...base, jobs: { test: { ...job, ...patch } } });
const withToken = (patch: object) => ({ ...base, tokens: { claude: { ...base.tokens.claude, ...patch } } });

function reject(input: unknown): string {
  try {
    validateGatewayConfig(input);
  } catch (error) {
    expect(error).toBeInstanceOf(FarcastError);
    expect((error as FarcastError).code).toBe("USAGE_ERROR");
    return (error as Error).message;
  }
  throw new Error("Expected the config to be rejected");
}

test("accepts a valid config and normalizes hosts", () => {
  const config = validateGatewayConfig({ ...base, jobs: { test: { ...job, network: ["Registry.NPMJS.org", "registry.npmjs.org"] } } });
  expect(config.jobs.test).toEqual({ ...job, provider: "daytona", network: ["registry.npmjs.org"] });
  expect(validateGatewayConfig(base).jobs.adhoc?.commands).toBe("any");
  expect(validateGatewayConfig(JSON.parse(JSON.stringify(validateGatewayConfig(base))))).toEqual(validateGatewayConfig(base));
});

test("one config can mix providers and share an image between them", () => {
  const config = validateGatewayConfig({
    ...base, images: { ...base.images, unused: "node:20" },
    jobs: { ...base.jobs, modal: { ...job, provider: "modal" } },
  });
  expect(config.jobs.modal?.provider).toBe("modal");
  expect(gatewayImageUses(config)).toEqual([{ provider: "daytona", alias: "node22" }, { provider: "modal", alias: "node22" }]);
});

describe("names the path of each problem", () => {
  test.each([
    [null, "root"],
    [{ ...base, extra: 1 }, 'unknown key "extra"'],
    [{ images: {}, jobs: {} }, 'missing "tokens"'],
    [{ ...base, images: { "../x": "node:22" } }, "images: entry 1"],
    [JSON.parse('{"images":{"__proto__":"node:22"},"jobs":{},"tokens":{}}'), "images: entry 1"],
    [{ ...base, images: { constructor: "node:22" } }, "images: entry 1"],
    [{ ...base, images: { node22: "user:pass@registry.example.com/x" } }, "images.node22"],
    [withJob({ secrets: {} }), "jobs.test"],
    [withJob({ provider: "e2b" }), 'jobs.test.provider: expected one of "daytona", "modal", "sail"'],
    [withJob({ provider: "sail", memoryGiB: 1 }), "jobs.test.memoryGiB: Sail needs at least 2"],
    [withJob({ provider: "sail", env: { SAILBOX_ID: "x" } }), "jobs.test.env"],
    [withJob({ provider: "sail", env: { TEXT: "a\nb" } }), "jobs.test.env: entry 1: Sail accepts"],
    [withJob({ provider: "sail", env: { TEXT: "a b ".repeat(1025) } }), "jobs.test.env: entry 1: Sail accepts"],
    [withJob({ provider: "sail", env: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`V${i}`, "x"])) }), "Sail accepts at most 100"],
    [withJob({ env: { SAIL_API_KEY: "x" } }), "jobs.test.env"],
    [withJob({ provider: "toString" }), "jobs.test.provider"],
    [withJob({ image: "missing" }), "jobs.test.image"],
    [withJob({ image: "toString" }), "jobs.test.image"],
    [withJob({ cpu: 0 }), "jobs.test.cpu"],
    [withJob({ cpu: 65 }), "jobs.test.cpu"],
    [withJob({ cpu: 1.5 }), "jobs.test.cpu"],
    [withJob({ cpu: "4" }), "jobs.test.cpu"],
    [withJob({ memoryGiB: 129 }), "jobs.test.memoryGiB"],
    [withJob({ timeoutMinutes: 61 }), "jobs.test.timeoutMinutes"],
    [withJob({ network: ["*.npmjs.org"] }), "jobs.test.network[0]"],
    [withJob({ network: ["a.com", "https://b.com"] }), "jobs.test.network[1]"],
    [withJob({ network: ["10.0.0.1"] }), "jobs.test.network[0]"],
    [withJob({ network: ["a.com:443"] }), "jobs.test.network[0]"],
    [withJob({ network: ["a-.com"] }), "jobs.test.network[0]"],
    [withJob({ network: "any" }), "jobs.test.network"],
    [withJob({ env: { PATH: "/x" } }), "jobs.test.env"],
    [withJob({ env: { DAYTONA_API_KEY: "x" } }), "jobs.test.env"],
    [withJob({ env: { MODAL_TOKEN: "x" } }), "jobs.test.env"],
    [withJob({ provider: "modal", env: { modal_anything: "x" } }), "jobs.test.env"],
    [withJob({ env: { A: 1 } }), "jobs.test.env"],
    [withJob({ commands: [] }), "jobs.test.commands"],
    [withJob({ commands: ["ok", "  "] }), "jobs.test.commands[1]"],
    [withJob({ commands: "all" }), "jobs.test.commands"],
    [withToken({ jobs: ["nope"] }), "tokens.claude.jobs[0]"],
    [withToken({ jobs: [] }), "tokens.claude.jobs"],
    [withToken({ maxConcurrent: 0 }), "tokens.claude.maxConcurrent"],
    [withToken({ minutesPerDay: -1 }), "tokens.claude.minutesPerDay"],
    [withToken({ minutesPerDay: 5 }), "tokens.claude.minutesPerDay"],
    [withToken({ uploadMBPerDay: Infinity }), "tokens.claude.uploadMBPerDay"],
  ])("%#", (input, message) => {
    expect(reject(input)).toContain(message);
  });
});

test("rejects credentials everywhere without repeating them", () => {
  // Built at run time so that secret scanners do not flag this file.
  const secrets = [
    "ghp_" + "a1B2".repeat(9), "dtn_" + "0f".repeat(20), "sk-" + "ant-" + "x9".repeat(15),
    "sk_" + "live_" + "Ab3".repeat(8), "AKIA" + "ABCDEFGH12345678", "npm_" + "z8".repeat(18),
    "fgw_" + "k7".repeat(16), "ak-" + "m3".repeat(12), "as-" + "n4".repeat(12),
  ];
  for (const secret of secrets) {
    for (const input of [
      { ...base, [secret]: 1 },
      { ...base, images: { [secret]: "node:22" } },
      { ...base, images: { node22: secret } },
      withJob({ image: secret }),
      withJob({ [secret]: 1 }),
      withJob({ provider: secret }),
      withJob({ network: [secret] }),
      withJob({ env: { VALUE: secret } }),
      withJob({ env: { [secret]: "x" } }),
      withJob({ commands: [`curl -H 'X-Key: ${secret}' https://example.com`] }),
      withToken({ jobs: [secret] }),
    ]) expect(reject(input)).not.toContain(secret);
  }
});
