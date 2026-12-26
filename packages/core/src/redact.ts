const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /fc_ui_[A-Za-z0-9_-]{32}/g, replacement: "[REDACTED_DASHBOARD_TICKET]" },
  // Cloudflare Artifacts repo tokens (art_v1_... / art_v2_... with optional ?expires=...)
  {
    pattern: /\bart_v\d+_[A-Za-z0-9_-]+(?:\?expires=\d+)?/g,
    replacement: "[REDACTED_ARTIFACTS_TOKEN]",
  },
  // Credentials inside URLs of any scheme (https://user:secret@host/..., ssh://git:secret@host/...);
  // the password runs to the last `@` before the host so `p@ss` is masked whole. Double quotes, angle
  // brackets, backticks, `/` and whitespace end the userinfo, so the scan from each `scheme://` stops
  // before the next one: linear on huge log lines without capping the password length.
  {
    pattern: /([a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@"<>`]*:)([^/\s"<>`]+)(@)/gi,
    replacement: "$1[REDACTED]$3",
  },
  // Authorization: Bearer <token>
  {
    pattern: /(Authorization:\s*Bearer\s+)([^\s"'`]+)/gi,
    replacement: "$1[REDACTED_TOKEN]",
  },
  // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_)
  {
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_GH_TOKEN]",
  },
  // Anthropic API keys and Claude OAuth access/refresh tokens (sk-ant-api03-..., sk-ant-oat01-..., sk-ant-ort01-...)
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
    replacement: "[REDACTED_ANTHROPIC_TOKEN]",
  },
  { pattern: /\b(?:ak|as)-[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED_MODAL_TOKEN]" },
  // Farcast Gateway admin and agent tokens, and Daytona and Sail API keys
  { pattern: /\bfgw_[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED_GATEWAY_TOKEN]" },
  { pattern: /\bdtn_[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED_DAYTONA_KEY]" },
  { pattern: /\bsk_[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED_SAIL_KEY]" },
  // Common env assignments containing tokens or API keys
  {
    pattern:
      /\b((?:SAIL_API_KEY|MODAL_TOKEN|MODAL_TOKEN_ID|MODAL_TOKEN_SECRET|DAYTONA_API_KEY|CLOUDFLARE_API_TOKEN|ARTIFACTS_TOKEN|CF_API_TOKEN|GITHUB_TOKEN|GH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|GEMINI_API_KEY)\s*=\s*)(["']?)([^\s"'`]+)\2/g,
    replacement: "$1$2[REDACTED]$2",
  },
];

/**
 * Masks tokens and credentials from logs, SQLite events, tmux captures,
 * agy log copies, and error messages. Never throws.
 */
export function redactSecrets(input: string, extraSecrets: readonly (string | null | undefined)[] = []): string {
  if (!input) return input;
  let output = input;

  const candidates = new Set<string>();
  for (const secret of extraSecrets) {
    if (!secret || secret.length < 6) continue;
    candidates.add(secret);
    // Strip ?expires=... variant as well so raw password half is also masked
    const baseSecret = secret.split("?expires=")[0] ?? secret;
    if (baseSecret && baseSecret !== secret && baseSecret.length >= 6) {
      candidates.add(baseSecret);
    }
    // Also mask individual lines of multi-line secrets since logs are emitted line-by-line
    if (/[\r\n]/.test(secret)) {
      for (const line of secret.split(/\r\n|\n|\r/)) {
        if (line.length >= 6) candidates.add(line);
      }
    }
  }

  // Replace longest secrets first so a shorter prefix cannot prevent redacting a longer secret
  for (const secret of [...candidates].sort((a, b) => b.length - a.length)) {
    output = output.split(secret).join("[REDACTED]");
  }

  for (const { pattern, replacement } of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }

  return output;
}

/**
 * Builds an authenticated HTTPS remote URL for Cloudflare Artifacts Basic auth
 * using the secret portion before `?expires=`, without logging or persisting it.
 */
export function buildArtifactsBasicAuthUrl(remoteUrl: string, token: string): string {
  const secret = stripTokenExpiry(token);
  const parsed = new URL(remoteUrl);
  parsed.username = "x";
  parsed.password = secret;
  return parsed.toString();
}

export function stripTokenExpiry(token: string): string {
  const idx = token.indexOf("?expires=");
  return idx === -1 ? token : token.slice(0, idx);
}

export function parseTokenExpiry(token: string): string | null {
  const match = token.match(/\?expires=(\d+)/);
  if (!match?.[1]) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}
