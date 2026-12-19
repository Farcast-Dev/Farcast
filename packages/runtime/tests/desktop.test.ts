import { expect, test } from "bun:test";
import type { CommandRunner, EventRecord, FarcastServiceApi } from "@farcast/core";
import { deliverDesktop } from "../src/desktop.ts";

const runId = "deca1234";
const ok = { exitCode: 0, timedOut: false, stdout: "", stderr: "" };

function fixture() {
  const pending: EventRecord[] = [];
  const calls: string[][] = [];
  const add = (kind: EventRecord["kind"], message: string) => pending.push({
    id: pending.length + 1, kind, message, time: "", attemptId: runId + "-kiro",
  });
  const notifications: NonNullable<FarcastServiceApi["notifications"]> = async opts => {
    expect(opts.runId).toBe(runId);
    expect(opts.subscriber).toBe("desktop");
    if (opts.ack !== undefined) expect(pending.shift()?.id).toBe(opts.ack);
    return pending.slice(0, 100);
  };
  const run: CommandRunner["run"] = async (cmd, options) => {
    expect(options?.timeoutMs).toBe(5000);
    calls.push(cmd);
    return ok;
  };
  return { add, pending, calls, service: { notifications }, runner: { run } };
}

test("desktop drains pages once across overlapping deliveries and never emits raw event text", async () => {
  const { add, pending, calls, service, runner } = fixture();
  for (let i = 0; i < 101; i++) add("launched", "sensitive launch");
  add("sync", "kiro: running");
  add("sync", "kiro: awaiting_handoff");
  add("sync", "kiro: needs_input");
  add("sync", "kiro: ready — private commit");
  add("pulled", "private path");
  await Promise.all([1, 2].map(() => deliverDesktop(service, runId, { platform: "linux", runner })));
  expect(pending).toEqual([]);
  expect(calls).toEqual(["Input needed", "Result ready to pull"].map(label =>
    ["notify-send", "--app-name=Farcast", "--", "Farcast · deca1234", `kiro · ${label}`]
  ));
});

test("failed deliveries remain pending and errors never include provider or command output", async () => {
  const { add, service, calls, pending, runner } = fixture();
  add("sync", "kiro: sync_error — sensitive text");
  for (const run of [
    async () => ({ ...ok, exitCode: 1, stderr: "sensitive" }),
    async () => ({ ...ok, timedOut: true }),
    async () => { throw new Error("sensitive"); },
  ]) {
    await expect(deliverDesktop(service, runId, { platform: "linux", runner: { run } }))
      .rejects.toThrow(/^Desktop notification failed\. Check notify-send and desktop permissions\.$/);
    expect(pending).toHaveLength(1);
  }
  await deliverDesktop(service, runId, { platform: "darwin", runner });
  expect(calls[0]?.[0]).toBe("osascript");
  expect(calls[0]?.at(-1)).toBe("kiro · Unable to check remote progress");
  expect(JSON.stringify(calls)).not.toContain("sensitive");
  expect(pending).toHaveLength(0);
});
