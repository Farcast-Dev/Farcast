import { expect, mock, test } from "bun:test";
import { FarcastError } from "../../core/src/types.ts";
import { type SailSdk, buildGatewayImage } from "../src/gateway-image.ts";

const KEY = "sk_" + "Ab3x".repeat(5);
const PINNED = `docker.io/library/node@sha256:${"ab".repeat(32)}`;

function sdk({ apiKey = KEY as string | undefined, build = async (): Promise<object> => ({ ociRef: PINNED }) } = {}) {
  const fromRegistry = mock((_reference: string) => ({ build }));
  return { fromRegistry, load: (): SailSdk => ({ resolveConfig: () => ({ apiKey, sailboxApiUrl: "https://sail.test" }), Image: { fromRegistry } }) };
}
const whoami = (body: unknown = { org_id: "org_1", user_id: "user_1" }, status = 200) =>
  mock(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
async function failure(work: Promise<unknown>): Promise<FarcastError> {
  const error: unknown = await work.then(() => null, (reason: unknown) => reason);
  if (!(error instanceof FarcastError)) throw new Error(`expected a FarcastError, got ${String(error)}`);
  return error;
}

test("returns the pinned image with the organization of the local login, and never the key", async () => {
  const { load, fromRegistry } = sdk();
  const ask = whoami();
  expect(await buildGatewayImage("node:22", load, ask)).toBe(`org_1:${PINNED}`);
  expect(fromRegistry.mock.calls).toEqual([["node:22"]]);
  expect(ask.mock.calls[0]?.[0]).toBe("https://sail.test/v1/whoami");
  expect(ask.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
});

test("a missing SDK and a missing or refused login are explained before any build", async () => {
  const none = await failure(buildGatewayImage("node:22", () => { throw new Error("Cannot find native binding"); }, whoami()));
  expect([none.code, none.message.includes("SDK does not load")]).toEqual(["UNAVAILABLE", true]);
  const { load, fromRegistry } = sdk({ apiKey: "" });
  for (const attempt of [buildGatewayImage("node:22", load, whoami()), buildGatewayImage("node:22", () => ({ ...sdk().load(), Image: { fromRegistry } }), whoami({}, 401))]) {
    const error = await failure(attempt);
    expect([error.code, error.message.includes("sail auth login")]).toEqual(["AUTH_ERROR", true]);
  }
  expect(fromRegistry).not.toHaveBeenCalled();
});

test("a failed build and an unpinned or unknown answer are errors without the key", async () => {
  const cases: [ReturnType<typeof sdk>, ReturnType<typeof whoami>, string][] = [
    [sdk({ build: async () => { throw new Error(`no such tag ${KEY}`); } }), whoami(), "no such tag"],
    [sdk({ build: async () => ({ ociRef: "docker.io/library/node:22" }) }), whoami(), "no pinned image"],
    [sdk({ build: async () => ({ imageId: "x" }) }), whoami(), "no pinned image"],
    [sdk(), whoami({}), "organization"],
    [sdk(), whoami({}, 500), "HTTP 500"],
  ];
  for (const [{ load }, ask, message] of cases) {
    const error = await failure(buildGatewayImage("node:22", load, ask));
    expect([error.code, error.message.includes(message), error.message.includes(KEY)]).toEqual(["UNAVAILABLE", true, false]);
  }
});
