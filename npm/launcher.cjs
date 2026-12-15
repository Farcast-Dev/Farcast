#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");

const name = path.basename(__filename, ".cjs");
const target = `${process.platform}-${process.arch}`;

let binary;
try {
  binary = path.join(path.dirname(require.resolve(`@farcast/${target}/package.json`)), "bin", name);
} catch {
  process.stderr.write(
    `${name}: no prebuilt binary found for ${target}.\n` +
      "Farcast supports Linux (glibc) and macOS on x64 and arm64.\n" +
      "On a supported platform, reinstall without --omit=optional or --no-optional.\n"
  );
  process.exit(4);
}

const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });

// A terminal already sends Ctrl-C to the whole process group. Forwarding it too would
// deliver a second SIGINT and cut off the binary's own cleanup.
const inTerminal = process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY;
process.on("SIGINT", () => {
  if (!inTerminal) child.kill("SIGINT");
});
for (const signal of ["SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("error", (error) => {
  process.stderr.write(`${name}: could not start ${binary}: ${error.message}\n`);
  process.exit(4);
});
child.on("exit", (code, signal) => {
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
