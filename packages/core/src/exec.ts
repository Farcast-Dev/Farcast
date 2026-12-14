import { redactSecrets } from "./redact.ts";

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, options.timeoutMs);
    }

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return {
        exitCode: timedOut ? 124 : exitCode,
        stdout,
        stderr,
        timedOut,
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
