import { redactSecrets } from "./redact.ts";

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
  /** Once accumulated stdout matches, send SIGTERM and return what the process prints before it exits. */
  stopOnStdout?: RegExp;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when `stopOnStdout` matched and the process was sent SIGTERM. */
  stoppedEarly?: boolean;
}

export interface CommandRunner {
  run(cmd: string[], options?: CommandOptions): Promise<CommandResult>;
  which(binary: string): string | null;
}

export class BunCommandRunner implements CommandRunner {
  which(binary: string): string | null {
    return Bun.which(binary);
  }

  async run(cmd: string[], options: CommandOptions = {}): Promise<CommandResult> {
    const mergedEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) mergedEnv[key] = value;
    }
    if (options.env) {
      for (const [key, value] of Object.entries(options.env)) {
        if (value === undefined) {
          delete mergedEnv[key];
        } else {
          mergedEnv[key] = value;
        }
      }
    }

    const proc = Bun.spawn(cmd, {
      cwd: options.cwd,
      env: mergedEnv,
      stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    let stoppedEarly = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!stoppedEarly) timedOut = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, options.timeoutMs);
    }

    const stopPattern = options.stopOnStdout;
    const readStdout = async (): Promise<string> => {
      if (!stopPattern) return new Response(proc.stdout).text();
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let out = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out += decoder.decode(value, { stream: true });
        if (!stoppedEarly && out.search(stopPattern) !== -1) {
          stoppedEarly = true;
          try {
            proc.kill("SIGTERM");
          } catch {
            // Process already exited.
          }
        }
      }
      return out + decoder.decode();
    };

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        readStdout(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return {
        exitCode: timedOut ? 124 : exitCode,
        stdout,
        stderr,
        timedOut,
        ...(stoppedEarly ? { stoppedEarly } : {}),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function formatSafeCommand(
  cmd: string[],
  extraSecrets: readonly (string | null | undefined)[] = []
): string {
  return redactSecrets(
    cmd
      .map((arg) => (/[\s"'$`\\]/.test(arg) ? JSON.stringify(arg) : arg))
      .join(" "),
    extraSecrets
  );
}
