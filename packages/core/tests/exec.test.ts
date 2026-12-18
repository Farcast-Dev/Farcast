import { describe, expect, it } from "bun:test";
import { BunCommandRunner } from "../src/exec.ts";

describe("BunCommandRunner", () => {
  const runner = new BunCommandRunner();

  it("runs to completion without stopOnStdout", async () => {
    const res = await runner.run(["sh", "-c", "echo hello; echo oops >&2; exit 3"]);
    expect(res).toEqual({ exitCode: 3, stdout: "hello\n", stderr: "oops\n", timedOut: false });
  });

  it("sends SIGTERM once stdout matches stopOnStdout and keeps what the process prints afterwards", async () => {
    const started = Date.now();
    const res = await runner.run(
      [
        "sh",
        "-c",
        `trap 'echo interrupted; kill $! 2>/dev/null; exit 0' TERM; echo start; echo '{"sessionId":"abc-123"}'; sleep 30 & wait`,
      ],
      { stopOnStdout: /"sessionId"\s*:\s*"[^"]+"/, timeoutMs: 20_000 }
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.stoppedEarly).toBe(true);
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('start\n{"sessionId":"abc-123"}\ninterrupted\n');
  });

  it("kills with SIGKILL at timeoutMs when the pattern never matches", async () => {
    const res = await runner.run(["sh", "-c", "echo waiting; exec sleep 30"], {
      stopOnStdout: /never-printed/,
      timeoutMs: 200,
    });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(res.stoppedEarly).toBeUndefined();
    expect(res.stdout).toBe("waiting\n");
  });
});
