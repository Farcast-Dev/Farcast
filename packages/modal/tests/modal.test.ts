import { describe, expect, test } from "bun:test";
import type { ModalClient } from "modal";
import type { ComputePlan } from "../../core/src/compute.ts";
import { redactSecrets } from "../../core/src/redact.ts";
import { FarcastError } from "../../core/src/types.ts";
import { nodeHeapLimitMiB } from "../../core/src/compute-policy.ts";
import { createModalProvider, streamLines } from "../src/index.ts";

function streamOf(chunks: string[]): ReadableStream<string> {
  return new ReadableStream<string>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("nodeHeapLimitMiB", () => {
  test("computes 75% of memory clamped between 256 and 8192 MiB", () => {
    expect(nodeHeapLimitMiB(1)).toBe(768);
    expect(nodeHeapLimitMiB(4)).toBe(3072);
    expect(nodeHeapLimitMiB(8)).toBe(6144);
    expect(nodeHeapLimitMiB(16)).toBe(8192);
    expect(nodeHeapLimitMiB(32)).toBe(8192);
    expect(nodeHeapLimitMiB(0.1)).toBe(256);
  });
});

describe("streamLines", () => {
  test("streams normal multi-chunk lines including final partial line", async () => {
    const lines: string[] = [];
    await streamLines(streamOf(["hel", "lo\nwor", "ld\nlast"]), (line) => lines.push(line));
    expect(lines).toEqual(["hello", "world", "last"]);
  });

  test("splits on CRLF (including across chunk boundaries) and CR progress updates", async () => {
    const lines: string[] = [];
    await streamLines(
      streamOf(["first\r\nsecond\r", "\n10%\r50%\r100%\r\n"]),
      (line) => lines.push(line),
    );
    expect(lines).toEqual(["first", "second", "10%", "50%", "100%"]);
  });

  test("truncates an oversized >1 MiB line across chunks and continues streaming", async () => {
    const lines: string[] = [];
    const prefix = "a".repeat(64 * 1024);
    const body1 = prefix + "b".repeat(600_000);
    const body2 = "c".repeat(600_000);
    const tail = "d".repeat(100_000) + "\nafter oversized\nfinal";

    await streamLines(streamOf([body1, body2, tail]), (line) => lines.push(line));

    expect(lines).toEqual([
      prefix + "... [truncated oversized line]",
      "after oversized",
      "final",
    ]);
  });

  test("truncates an oversized >1 MiB line contained in a single chunk", async () => {
    const lines: string[] = [];
    const prefix = "x".repeat(64 * 1024);
    const oversized = prefix + "y".repeat(1024 * 1024) + "\nnext line\n";

    await streamLines(streamOf([oversized]), (line) => lines.push(line));

    expect(lines).toEqual([
      prefix + "... [truncated oversized line]",
      "next line",
    ]);
  });

  test("redacts secrets before truncating an oversized >1 MiB line", async () => {
    const lines: string[] = [];
    const token = "ghp_1234567890abcdefghij1234567890";
    // Place token straddling the 64 KiB truncation boundary
    const oversized = "a".repeat(64 * 1024 - 11) + " " + token + " " + "b".repeat(1024 * 1024) + "\ndone\n";

    await streamLines(
      streamOf([oversized]),
      (line) => lines.push(line),
      (text) => redactSecrets(text),
    );

    expect(lines[0]).not.toContain("ghp_123456");
    expect(lines[0]).toContain("[REDACTED_");
    expect(lines[1]).toBe("done");
  });
});

describe("createModalProvider", () => {
  const samplePlan: ComputePlan = {
    provider: "modal",
    files: ["package.json"],
    excluded: [],
    domains: ["registry.npmjs.org"],
    envKeys: ["APP_URL"],
    workdir: ".",
    timeoutSeconds: 300,
    image: "node:22-slim",
    setup: "",
    cpu: { min: 4, max: 8 },
    memoryGiB: { min: 4, max: 8 },
    keepGoing: false,
  };

  test("passes env + dynamic heap + corepack flag and redacts env values from logs", async () => {
    let createdEnv: Record<string, string> | undefined;
    let closed = false;
    let terminated = false;
    const fakeClient = {
      profile: { tokenId: "ak-12345678901234567890", tokenSecret: "as-12345678901234567890", imageBuilderVersion: "" },
      apps: { fromName: async () => ({}) },
      images: { fromRegistry: () => ({ dockerfileCommands: () => ({}) }) },
      sandboxes: {
        create: async (_app: unknown, _img: unknown, opts: { env: Record<string, string> }) => {
          createdEnv = opts.env;
          return {
            filesystem: { copyFromLocal: async () => {} },
            exec: async (cmd: string[], options?: { mode?: string }) => {
              if (cmd[2]?.includes("realpath")) {
                expect(cmd[4]).toBe("/work/app/dist/output");
                return { wait: async () => 0 };
              }
              if (cmd[0] === "cat") {
                expect(options?.mode).toBe("binary");
                expect(cmd[2]).toBe("/work/app/dist/output");
                return { wait: async () => 0, stdout: [Uint8Array.of(255)] };
              }
              if (cmd[2]?.includes("tar xzf")) {
                return { wait: async () => 0, stdout: streamOf([]), stderr: streamOf([]) };
              }
              return {
                wait: async () => 0,
                stdout: streamOf(["url=https://secret.example.test\n"]),
                stderr: streamOf([]),
              };
            },
            terminate: async () => {
              terminated = true;
            },
          };
        },
      },
      close: () => {
        closed = true;
      },
    } as unknown as ModalClient;

    const provider = createModalProvider(() => fakeClient);
    const logs: string[] = [];
    const steps = await provider.run(
      { ...samplePlan, workdir: "app", fetch: ["dist/output"] },
      "/tmp/src.tar.gz",
      ["echo test"],
      (line) => logs.push(line),
      { APP_URL: "https://secret.example.test" },
      async (file, bytes) => {
        expect(terminated).toBe(false);
        expect(file).toBe("dist/output");
        expect(await Array.fromAsync(bytes!)).toEqual([Uint8Array.of(255)]);
        return true;
      },
    );

    expect(steps).toHaveLength(1);
    expect(steps[0]?.exitCode).toBe(0);
    expect(createdEnv?.APP_URL).toBe("https://secret.example.test");
    expect(createdEnv?.COREPACK_ENABLE_DOWNLOAD_PROMPT).toBe("0");
    expect(createdEnv?.NODE_OPTIONS).toBe("--max-old-space-size=6144");
    expect(logs).toEqual(["url=[REDACTED]"]);
    expect(terminated).toBe(true);
    expect(closed).toBe(true);
  });

  test("an interrupt during the last command throws instead of returning a failed step", async () => {
    let terminated = false;
    const fakeClient = {
      profile: { tokenId: "ak-12345678901234567890", tokenSecret: "as-12345678901234567890", imageBuilderVersion: "" },
      apps: { fromName: async () => ({}) },
      images: { fromRegistry: () => ({ dockerfileCommands: () => ({}) }) },
      sandboxes: {
        create: async () => ({
          filesystem: { copyFromLocal: async () => {} },
          exec: async (cmd: string[]) => ({
            wait: async () => {
              if (cmd[2]?.includes("tar xzf")) return 0;
              process.emit("SIGINT");
              return 130;
            },
            stdout: streamOf([]),
            stderr: streamOf([]),
          }),
          terminate: async () => {
            terminated = true;
          },
        }),
      },
      close: () => {},
    } as unknown as ModalClient;

    const provider = createModalProvider(() => fakeClient);
    const error = await provider.run(samplePlan, "/tmp/src.tar.gz", ["echo test"], () => {}).catch((e) => e);
    expect(error).toBeInstanceOf(FarcastError);
    expect((error as FarcastError).code).toBe("UNAVAILABLE");
    expect((error as FarcastError).message).toBe("Modal execution interrupted");
    expect(terminated).toBe(true);
  });

  test("preserves original execution error when sandbox termination also fails", async () => {
    const fakeClient = {
      profile: { tokenId: "ak-12345678901234567890", tokenSecret: "as-12345678901234567890", imageBuilderVersion: "" },
      apps: { fromName: async () => ({}) },
      images: { fromRegistry: () => ({ dockerfileCommands: () => ({}) }) },
      sandboxes: {
        create: async () => ({
          filesystem: {
            copyFromLocal: async () => {
              throw new Error("upload failed for https://secret.example.test");
            },
          },
          terminate: async () => {
            throw new Error("terminate timeout");
          },
        }),
      },
      close: () => {},
    } as unknown as ModalClient;

    const provider = createModalProvider(() => fakeClient);
    await expect(
      provider.run(samplePlan, "/tmp/src.tar.gz", ["echo test"], () => {}, {
        APP_URL: "https://secret.example.test",
      }),
    ).rejects.toThrow(
      "Modal execution failed: upload failed for [REDACTED] (Also could not confirm sandbox termination. Check your Modal dashboard.)",
    );
  });
});
