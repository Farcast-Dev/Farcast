import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildNpmPackages, TARGETS } from "./build.ts";

let root: string;
let binDir: string;
let outDir: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "farcast-npm-"));
  binDir = path.join(root, "bin");
  outDir = path.join(root, "out");
  for (const target of TARGETS) {
    mkdirSync(path.join(binDir, target), { recursive: true });
    for (const binary of ["farcast", "farcast-mcp"]) {
      writeFileSync(
        path.join(binDir, target, binary),
        `#!/bin/sh\necho "${binary} $*"\n[ "$1" = wait ] && { trap 'exit 7' TERM; while :; do sleep 0.05; done; }\n[ "$1" = die ] && kill -KILL $$\nexit 3\n`
      );
    }
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function install(withBinaries = true): string {
  buildNpmPackages({ binDir, outDir, version: "1.2.3" });
  const modules = path.join(root, "node_modules");
  cpSync(path.join(outDir, "farcast"), path.join(modules, "farcast"), { recursive: true });
  if (withBinaries) {
    for (const target of TARGETS) {
      cpSync(path.join(outDir, target), path.join(modules, "@farcast", target), { recursive: true });
    }
  }
  return path.join(modules, "farcast/bin");
}

test("pins every platform package to the release version", async () => {
  const dirs = buildNpmPackages({ binDir, outDir, version: "1.2.3" });
  const manifests = await Promise.all(dirs.map((dir) => Bun.file(path.join(dir, "package.json")).json()));
  expect(manifests.map((m) => m.name)).toEqual([...TARGETS.map((t) => `@farcast/${t}`), "farcast"]);
  expect(manifests.every((m) => m.version === "1.2.3" && m.scripts === undefined)).toBe(true);
  expect(manifests.at(-1).optionalDependencies).toEqual(
    Object.fromEntries(TARGETS.map((t) => [`@farcast/${t}`, "1.2.3"]))
  );
  expect(manifests[0]).toMatchObject({ os: ["linux"], cpu: ["x64"], libc: ["glibc"] });
  expect(manifests[3]).toMatchObject({ os: ["darwin"], cpu: ["arm64"] });
});

test("refuses to build when a binary is missing", () => {
  rmSync(path.join(binDir, "darwin-arm64/farcast-mcp"));
  expect(() => buildNpmPackages({ binDir, outDir, version: "1.2.3" })).toThrow("darwin-arm64/farcast-mcp");
});

test("each launcher runs its own binary and keeps arguments and exit code", () => {
  const bin = install();
  for (const name of ["farcast", "farcast-mcp"]) {
    const result = Bun.spawnSync(["node", path.join(bin, `${name}.cjs`), "a b", "--json"]);
    expect(result.stdout.toString()).toBe(`${name} a b --json\n`);
    expect(result.exitCode).toBe(3);
  }
});

test("forwards SIGTERM and waits for the binary to finish", async () => {
  const child = Bun.spawn(["node", path.join(install(), "farcast.cjs"), "wait"], { stdout: "pipe" });
  await child.stdout.getReader().read();
  await Bun.sleep(100);
  child.kill("SIGTERM");
  expect(await child.exited).toBe(7);
});

test("reports a binary killed by a signal as that signal", () => {
  const result = Bun.spawnSync(["node", path.join(install(), "farcast.cjs"), "die"]);
  expect(result.signalCode).toBe("SIGKILL");
});

test("explains a missing platform package on stderr only", () => {
  const result = Bun.spawnSync(["node", path.join(install(false), "farcast-mcp.cjs")]);
  expect(result.exitCode).toBe(4);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toContain("no prebuilt binary found");
});
