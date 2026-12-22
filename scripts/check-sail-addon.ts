// Bun can compile successfully even if the SDK's optional native require is unresolved.
const [target, cli] = Bun.argv.slice(2);
if (!target || !cli) throw new Error("Usage: check-sail-addon.ts <target> <binary>");
const platform = target.startsWith("linux-") ? `${target}-gnu` : target;
const sdk = Bun.resolveSync("@sailresearch/sdk", `${import.meta.dir}/../packages/sail`);
const addon = Bun.resolveSync(`@sailresearch/sdk-${platform}`, sdk);
const binary = Buffer.from(await Bun.file(cli).arrayBuffer());
if (!binary.includes(await Bun.file(addon).bytes())) {
  throw new Error(`${cli} is missing the Sail addon for ${platform}`);
}
