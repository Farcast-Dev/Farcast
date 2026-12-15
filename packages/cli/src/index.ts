#!/usr/bin/env bun
import { modalProvider } from "@farcast/modal";
import { createFarcastService } from "@farcast/core";
import type { ExitCode } from "../../core/src/types.ts";
import { runCli } from "./commands.ts";

export async function main(argv: string[] = process.argv.slice(2)): Promise<ExitCode> {
  const service = createFarcastService({ compute: modalProvider });
  try {
    return await runCli(argv, {
      service,
      stdout: (s) => process.stdout.write(s),
      stderr: (s) => process.stderr.write(s),
    });
  } finally {
    service.close();
  }
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
