import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import rootPackage from "../package.json";

export const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as const;
const BINARIES = ["farcast", "farcast-mcp"] as const;
const ROOT = path.resolve(import.meta.dir, "..");

const SHARED = {
  license: "Apache-2.0",
  homepage: "https://github.com/Farcast-Dev/Farcast#readme",
  // npm provenance rejects a publish whose repository does not match the workflow's.
  repository: { type: "git", url: "git+https://github.com/Farcast-Dev/Farcast.git" },
  publishConfig: { access: "public", registry: "https://registry.npmjs.org/" },
};

/** Returns package directories in publish order: platform packages first, `farcast` last. */
export function buildNpmPackages(options: { binDir: string; outDir: string; version: string }): string[] {
  const { binDir, outDir, version } = options;
  for (const target of TARGETS) {
    for (const binary of BINARIES) {
      const file = path.join(binDir, target, binary);
      if (!existsSync(file)) throw new Error(`Missing release binary: ${file}`);
    }
  }

  const write = (dir: string, manifest: object): void => {
    writeFileSync(path.join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    copyFileSync(path.join(ROOT, "LICENSE"), path.join(dir, "LICENSE"));
  };

  const dirs = TARGETS.map((target) => {
    const dir = path.join(outDir, target);
    const [os, cpu] = target.split("-");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(path.join(dir, "bin"), { recursive: true });
    for (const binary of BINARIES) {
      const file = path.join(dir, "bin", binary);
      copyFileSync(path.join(binDir, target, binary), file);
      chmodSync(file, 0o755);
    }
    writeFileSync(
      path.join(dir, "README.md"),
      `# @farcast/${target}\n\nThe ${target} binaries for [farcast](https://www.npmjs.com/package/farcast). Install \`farcast\` instead of this package.\n`
    );
    write(dir, {
      name: `@farcast/${target}`,
      version,
      description: `Farcast binaries for ${target}`,
      ...SHARED,
      os: [os],
      cpu: [cpu],
      ...(os === "linux" ? { libc: ["glibc"] } : {}),
      files: ["bin"],
      preferUnplugged: true,
    });
    return dir;
  });

  const main = path.join(outDir, "farcast");
  rmSync(main, { recursive: true, force: true });
  mkdirSync(path.join(main, "bin"), { recursive: true });
  for (const binary of BINARIES) {
    const file = path.join(main, "bin", `${binary}.cjs`);
    copyFileSync(path.join(ROOT, "npm/launcher.cjs"), file);
    chmodSync(file, 0o755);
  }
  copyFileSync(path.join(ROOT, "npm/README.md"), path.join(main, "README.md"));
  write(main, {
    name: "farcast",
    version,
    description: "Run coding agents in parallel and check their work before you ship",
    keywords: ["ai", "agents", "claude-code", "codex", "cli", "mcp"],
    ...SHARED,
    bin: Object.fromEntries(BINARIES.map((binary) => [binary, `bin/${binary}.cjs`])),
    files: ["bin"],
    engines: { node: ">=18" },
    optionalDependencies: Object.fromEntries(TARGETS.map((target) => [`@farcast/${target}`, version])),
  });
  return [...dirs, main];
}

if (import.meta.main) {
  const [binDir, outDir] = process.argv.slice(2);
  if (!binDir || !outDir) {
    process.stderr.write("Usage: bun npm/build.ts <binaries-dir> <out-dir>\n");
    process.exit(2);
  }
  for (const dir of buildNpmPackages({ binDir, outDir, version: rootPackage.version })) {
    const packed = Bun.spawnSync(["npm", "pack", path.resolve(dir), "--pack-destination", path.resolve(outDir)], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (packed.exitCode !== 0) process.exit(1);
  }
}
