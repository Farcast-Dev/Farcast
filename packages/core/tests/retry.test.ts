import { describe, expect, test } from "bun:test";
import { exponentialBackoff, poll } from "../src/retry.ts";

function recordingSleep() {
  const delays: number[] = [];
  return { delays, sleep: async (ms: number) => void delays.push(ms) };
}

describe("poll", () => {
  test("returns the first defined result and sleeps between attempts", async () => {
    const { delays, sleep } = recordingSleep();
    const calls: number[] = [];
    const result = await poll(
      (attempt) => {
        calls.push(attempt);
        return attempt === 2 ? "done" : undefined;
      },
      { attempts: 5, delayMs: 10, sleep }
    );
    expect(result).toBe("done");
    expect(calls).toEqual([0, 1, 2]);
    expect(delays).toEqual([10, 10]);
  });

  test("returns undefined after exhausting attempts without a trailing sleep", async () => {
    const { delays, sleep } = recordingSleep();
    const result = await poll(() => undefined, { attempts: 3, delayMs: 5, sleep });
    expect(result).toBeUndefined();
    expect(delays).toEqual([5, 5]);
  });

  test("treats falsy non-undefined values as results", async () => {
    expect(await poll(() => 0, { attempts: 3, delayMs: 0 })).toBe(0);
    expect(await poll(() => null, { attempts: 3, delayMs: 0 })).toBeNull();
  });

  test("stops on a thrown error", async () => {
    const { delays, sleep } = recordingSleep();
    let calls = 0;
    await expect(
      poll(
        () => {
          calls++;
          if (calls === 2) throw new Error("boom");
          return undefined;
        },
        { attempts: 5, delayMs: 1, sleep }
      )
    ).rejects.toThrow("boom");
    expect(calls).toBe(2);
    expect(delays).toEqual([1]);
  });

  test("supports per-attempt delays and at least one attempt", async () => {
    const { delays, sleep } = recordingSleep();
    await poll(() => undefined, { attempts: 4, delayMs: exponentialBackoff(100), sleep });
    expect(delays).toEqual([100, 200, 400]);

    let calls = 0;
    await poll(() => void calls++, { attempts: 0, delayMs: 0 });
    expect(calls).toBe(1);
  });
});
