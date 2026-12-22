// The endpoint must be a disposable, isolated host with a forced verification command.
import { createHash } from "node:crypto";
const request = await Bun.stdin.json();
const host = process.argv[2];
if (request.action !== "verify" || !host || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host)) process.exit(1);
const archive = await Bun.file(request.archive).bytes();
if (createHash("sha256").update(archive).digest("hex") !== request.archiveDigest) process.exit(1);
const started = performance.now();
const proc = Bun.spawn([
  "/usr/bin/ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
  "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", host, "farcast-native-check",
], { stdin: archive, stdout: "pipe", stderr: "ignore" });
const [code, report] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
if (code) process.exit(1);
const { platform, archiveDigest, exitCode } = JSON.parse(report);
process.stdout.write(JSON.stringify({
  platform, archiveDigest, exitCode, headSha: request.headSha,
  durationMs: Math.round(performance.now() - started),
}));
