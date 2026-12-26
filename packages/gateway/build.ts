import path from "node:path";

// `farcast gateway deploy` uploads this file unchanged, so everything except the runtime's own modules is bundled.
const outfile = path.join(import.meta.dir, "dist/worker.js");
const result = await Bun.build({
  entrypoints: [path.join(import.meta.dir, "src/index.ts")],
  target: "browser",
  format: "esm",
  external: ["cloudflare:*"],
  sourcemap: "none",
});
const output = result.outputs[0];
if (!result.success || !output || result.outputs.length !== 1) throw new AggregateError(result.logs, "Gateway build failed");
const code = await output.text();
const imports = new Bun.Transpiler({ loader: "js" }).scanImports(code).filter((item) => !item.path.startsWith("cloudflare:"));
if (imports.length) throw new Error(`The Worker imports modules it cannot load: ${imports.map((item) => item.path).join(", ")}`);
const { exports } = new Bun.Transpiler({ loader: "js" }).scan(code);
for (const name of ["default", "Gateway"])
  if (!exports.includes(name)) throw new Error(`The Worker must export ${name}`);
await Bun.write(outfile, code);
console.log(`${path.relative(process.cwd(), outfile)}  ${(code.length / 1024).toFixed(1)} KiB`);
