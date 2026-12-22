#!/usr/bin/env bun
import { isWorker, workerMain, startCampaignBackground, startBackground } from "@farcast/runtime";
import { createFarcastService } from "@farcast/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createFarcastMcpServer } from "./server.ts";

export async function runStdioServer(): Promise<void> {
  const service = createFarcastService();
  const server = createFarcastMcpServer(service, { startBackground, startCampaignBackground });
  const transport = new StdioServerTransport();

  let closed = false;
  const cleanup = async (exitCode?: number): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      await server.close();
    } catch {
      // Ignore transport close errors during shutdown.
    }
    try {
      service.close();
    } catch {
      // Ignore service cleanup errors during shutdown.
    }
    if (typeof exitCode === "number") {
      process.exit(exitCode);
    }
  };

  process.once("SIGINT", () => {
    void cleanup(0);
  });
  process.once("SIGTERM", () => {
    void cleanup(0);
  });
  process.stdin.once("close", () => {
    void cleanup();
  });
  process.stdin.once("end", () => {
    void cleanup();
  });

  await server.connect(transport);

  server.server.onclose = () => {
    void cleanup();
  };
}

if (import.meta.main && isWorker()) {
  process.exit(await workerMain().catch(() => 1));
} else if (import.meta.main) {
  runStdioServer().catch((error: unknown) => {
    const message =
      error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`farcast-mcp fatal error: ${message}\n`);
    process.exit(1);
  });
}
