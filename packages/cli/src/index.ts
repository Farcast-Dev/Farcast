#!/usr/bin/env bun
import { modalProvider } from "@farcast/modal";
import { SailComputeProvider, buildGatewayImage } from "@farcast/sail";
import { isWorker, workerMain } from "@farcast/runtime";
import { createFarcastService } from "@farcast/core";
import type { ExitCode } from "../../core/src/types.ts";
import { runCli } from "./commands.ts";

export async function main(argv: string[] = process.argv.slice(2)): Promise<ExitCode> {
  let service: ReturnType<typeof createFarcastService> | undefined;
  try {
    return await runCli(argv, {
      get service() {
        return service ??= createFarcastService({
          computeProviders: { modal: modalProvider, sail: new SailComputeProvider() },
          gatewayImageBuilders: { sail: buildGatewayImage },
        });
      },
      stdout: (s) => process.stdout.write(s),
      stderr: (s) => process.stderr.write(s),
    });
  } finally {
    service?.close();
  }
}

if (import.meta.main && isWorker()) {
  process.exit(await workerMain({ compute: modalProvider }).catch(() => 1));
} else if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
