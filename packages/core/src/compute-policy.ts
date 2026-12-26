import { redactSecrets } from "./redact.ts";
import { FarcastError } from "./types.ts";

/** Path components that never leave the operator's or an agent's machine. */
export const SENSITIVE_NAME =
  /^(?:\.env.*|.*\.env|\.dev\.vars.*|.*\.(?:pem|key|p12|pfx|jks|keystore|crt|secret|secrets|tfvars|tfstate.*|sqlite3?|db)|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.yarnrc.*|\.pypirc|\.netrc|\.pgpass|\.?credentials.*|.*service[-_]?account.*\.json|\.?secrets?\..*|auth\.json|\.git-credentials|settings\.local\.json|oauth.*\.json|tokens?\.json|hosts\.yml|\.modal\.toml|\.sail|\.git|\.ssh|\.aws|\.gnupg|\.config|\.kube|\.docker|\.claude|\.codex|\.farcast|\.gcloud|\.azure)$/i;

export function nodeHeapLimitMiB(memoryGiB: number): number {
  return Math.max(256, Math.min(8192, Math.floor(memoryGiB * 1024 * 0.75)));
}

/** Set for every remote build. Without `CI`, some test runners write a missing snapshot and pass. */
export function buildEnv(memoryGiB: number) {
  return {
    CI: "true",
    HUSKY: "0",
    DO_NOT_TRACK: "1",
    TURBO_TELEMETRY_DISABLED: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    NODE_OPTIONS: `--max-old-space-size=${nodeHeapLimitMiB(memoryGiB)}`,
  };
}

const RESERVED_ENV_KEYS = new Set([
  ...Object.keys(buildEnv(1)),
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "__PROTO__",
  "CONSTRUCTOR",
  "PROTOTYPE",
]);

const SENSITIVE_ENV_PREFIXES = [
  "SAIL_",
  "MODAL_",
  "CLOUDFLARE_",
  "FARCAST_",
  "GITHUB_",
  "GH_",
  "CLAUDE_",
  "ANTHROPIC_",
  "OPENAI_",
  "AWS_",
  "GOOGLE_",
];

function invalid(message: string): never {
  throw new FarcastError("USAGE_ERROR", message);
}

export function parseEnv(raw: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  if (!raw) return env;
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      invalid("Invalid environment variable name");
    }
    const upper = key.toUpperCase();
    if (RESERVED_ENV_KEYS.has(upper) || SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      invalid(`Reserved or sensitive environment variable is not allowed: ${key}`);
    }
    if (value.includes("\0")) {
      invalid(`Environment variable value contains NUL byte: ${key}`);
    }
    if (redactSecrets(value) !== value || redactSecrets(`${key}=${value}`) !== `${key}=${value}`) {
      invalid(`Suspected credential in environment variable: ${key}`);
    }
    env[key] = value;
  }
  return env;
}
