import { BunCommandRunner, type CommandRunner } from "./exec.ts";
import { redactSecrets } from "./redact.ts";
import { FarcastError } from "./types.ts";

export const SECRET_KEYS = {
  CLOUDFLARE_API_TOKEN: "cloudflare_api_token",
  CLOUDFLARE_ACCOUNT_ID: "cloudflare_account_id",
  GITHUB_TOKEN: "github_token",
  /** Fire token of one Claude Code scheduled task's API trigger; it can only start that task. */
  CLAUDE_ROUTINE_TOKEN: "claude_routine_token",
  /** Admin token of the deployed Farcast Gateway. The gateway stores only its hash. */
  GATEWAY_ADMIN_TOKEN: "gateway_admin_token",
} as const;

export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  backendName(): string;
}

const KEY_TO_ENV_VARS: Record<string, readonly string[]> = {
  [SECRET_KEYS.CLOUDFLARE_API_TOKEN]: ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN"],
  [SECRET_KEYS.CLOUDFLARE_ACCOUNT_ID]: ["CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID"],
  [SECRET_KEYS.GITHUB_TOKEN]: ["GITHUB_TOKEN", "GH_TOKEN"],
  [SECRET_KEYS.CLAUDE_ROUTINE_TOKEN]: ["FARCAST_CLAUDE_ROUTINE_TOKEN"],
  [SECRET_KEYS.GATEWAY_ADMIN_TOKEN]: ["FARCAST_GATEWAY_ADMIN_TOKEN"],
};

export function getEnvVarNamesForKey(key: string): string[] {
  const mapped = KEY_TO_ENV_VARS[key];
  if (mapped) return [...mapped];
  const normalized = key.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
  return [normalized];
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface SystemKeyringOptions {
  platform?: NodeJS.Platform;
  serviceName?: string;
  env?: Record<string, string | undefined>;
}

export class SystemKeyringStore implements SecretStore {
  private readonly runner: CommandRunner;
  private readonly platform: NodeJS.Platform;
  private readonly serviceName: string;
  private readonly env: Record<string, string | undefined>;

  constructor(runner: CommandRunner = new BunCommandRunner(), options: SystemKeyringOptions = {}) {
    this.runner = runner;
    this.platform = options.platform ?? process.platform;
    this.serviceName = options.serviceName ?? "farcast";
    this.env = options.env ?? process.env;
  }

  backendName(): string {
    if (this.platform === "darwin" && this.runner.which("security")) {
      return "macos-keychain";
    }
    if (this.platform === "linux" && this.runner.which("secret-tool")) {
      return "linux-secret-service";
    }
    if (
      this.platform === "win32" &&
      (this.runner.which("powershell") || this.runner.which("pwsh"))
    ) {
      return "windows-credential-manager";
    }
    return "env-fallback";
  }

  private lookupEnv(key: string): string | null {
    for (const envName of getEnvVarNamesForKey(key)) {
      const value = this.env[envName];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
    return null;
  }

  async get(key: string): Promise<string | null> {
    const envValue = this.lookupEnv(key);
    if (envValue !== null) {
      return envValue;
    }

    const keyringValue = await this.getFromKeyring(key);
    if (keyringValue !== null && keyringValue.length > 0) {
      return keyringValue;
    }

    return null;
  }

  async set(key: string, value: string): Promise<void> {
    if (!key.trim()) {
      throw new FarcastError("USAGE_ERROR", "Secret key must be non-empty");
    }
    if (!value) {
      throw new FarcastError("USAGE_ERROR", `Secret value for "${key}" must be non-empty`);
    }

    if (this.platform === "darwin") {
      if (!this.runner.which("security")) {
        throw new FarcastError(
          "UNAVAILABLE",
          "macOS Keychain CLI (`security`) is not available; set environment variables instead."
        );
      }
      const res = await this.runner.run([
        "security",
        "add-generic-password",
        "-U",
        "-s",
        this.serviceName,
        "-a",
        key,
        "-w",
        value,
      ]);
      if (res.exitCode !== 0) {
        throw new FarcastError(
          "AUTH_ERROR",
          redactSecrets(
            `Failed to store secret "${key}" in macOS Keychain: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
            [value]
          )
        );
      }
      return;
    }

    if (this.platform === "linux") {
      if (!this.runner.which("secret-tool")) {
        throw new FarcastError(
          "UNAVAILABLE",
          "Linux keyring CLI (`secret-tool`) is not available; install libsecret-tools or set environment variables."
        );
      }
      const res = await this.runner.run(
        [
          "secret-tool",
          "store",
          `--label=${this.serviceName}:${key}`,
          "service",
          this.serviceName,
          "account",
          key,
        ],
        { stdin: value }
      );
      if (res.exitCode !== 0) {
        throw new FarcastError(
          "AUTH_ERROR",
          redactSecrets(
            `Failed to store secret "${key}" in Linux secret service: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
            [value]
          )
        );
      }
      return;
    }

    if (this.platform === "win32") {
      const ps = this.runner.which("pwsh") ?? this.runner.which("powershell");
      if (!ps) {
        throw new FarcastError(
          "UNAVAILABLE",
          "PowerShell is not available for Windows Credential Manager; set environment variables instead."
        );
      }
      const target = `${this.serviceName}:${key}`;
      const psTarget = psSingleQuote(target);
      const psKey = psSingleQuote(key);
      const script = [
        "$secret = [Console]::In.ReadToEnd()",
        "$null = [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]",
        "$vault = New-Object Windows.Security.Credentials.PasswordVault",
        `try { $existing = $vault.Retrieve(${psTarget}, ${psKey}); $vault.Remove($existing) } catch {}`,
        `$cred = New-Object Windows.Security.Credentials.PasswordCredential(${psTarget}, ${psKey}, $secret)`,
        "$vault.Add($cred)",
      ].join("; ");
      const res = await this.runner.run(
        [ps, "-NoProfile", "-NonInteractive", "-Command", script],
        { stdin: value }
      );
      if (res.exitCode !== 0) {
        throw new FarcastError(
          "AUTH_ERROR",
          redactSecrets(
            `Failed to store secret "${key}" in Windows Credential Manager: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
            [value]
          )
        );
      }
      return;
    }

    throw new FarcastError(
      "UNAVAILABLE",
      `Unsupported platform "${this.platform}" for system keyring; use environment variables instead.`
    );
  }

  async delete(key: string): Promise<void> {
    if (this.platform === "darwin") {
      if (!this.runner.which("security")) return;
      const res = await this.runner.run([
        "security",
        "delete-generic-password",
        "-s",
        this.serviceName,
        "-a",
        key,
      ]);
      // Exit code 44 is errSecItemNotFound on macOS Keychain.
      if (res.exitCode !== 0 && res.exitCode !== 44 && !/could not be found/i.test(res.stderr)) {
        throw new FarcastError(
          "AUTH_ERROR",
          redactSecrets(
            `Failed to delete secret "${key}" from macOS Keychain: ${res.stderr.trim() || `exit ${res.exitCode}`}`
          )
        );
      }
      return;
    }

    if (this.platform === "linux") {
      if (!this.runner.which("secret-tool")) return;
      const res = await this.runner.run([
        "secret-tool",
        "clear",
        "service",
        this.serviceName,
        "account",
        key,
      ]);
      if (res.exitCode !== 0) {
        throw new FarcastError(
          "AUTH_ERROR",
          redactSecrets(
            `Failed to delete secret "${key}" from Linux secret service: ${res.stderr.trim() || `exit ${res.exitCode}`}`
          )
        );
      }
      return;
    }

    if (this.platform === "win32") {
      const ps = this.runner.which("pwsh") ?? this.runner.which("powershell");
      if (!ps) return;
      const target = `${this.serviceName}:${key}`;
      const script = [
        "$null = [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]",
        "$vault = New-Object Windows.Security.Credentials.PasswordVault",
        `try { $existing = $vault.Retrieve(${psSingleQuote(target)}, ${psSingleQuote(key)}); $vault.Remove($existing) } catch {}`,
      ].join("; ");
      await this.runner.run([ps, "-NoProfile", "-NonInteractive", "-Command", script]);
    }
  }

  private async getFromKeyring(key: string): Promise<string | null> {
    if (this.platform === "darwin") {
      if (!this.runner.which("security")) return null;
      const res = await this.runner.run([
        "security",
        "find-generic-password",
        "-s",
        this.serviceName,
        "-a",
        key,
        "-w",
      ]);
      if (res.exitCode !== 0) return null;
      const trimmed = res.stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    }

    if (this.platform === "linux") {
      if (!this.runner.which("secret-tool")) return null;
      const res = await this.runner.run([
        "secret-tool",
        "lookup",
        "service",
        this.serviceName,
        "account",
        key,
      ]);
      if (res.exitCode !== 0) return null;
      const trimmed = res.stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    }

    if (this.platform === "win32") {
      const ps = this.runner.which("pwsh") ?? this.runner.which("powershell");
      if (!ps) return null;
      const target = `${this.serviceName}:${key}`;
      const script = [
        "$null = [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]",
        "$vault = New-Object Windows.Security.Credentials.PasswordVault",
        `try { $cred = $vault.Retrieve(${psSingleQuote(target)}, ${psSingleQuote(key)}); $cred.RetrievePassword(); [Console]::Out.Write($cred.Password) } catch { exit 1 }`,
      ].join("; ");
      const res = await this.runner.run([ps, "-NoProfile", "-NonInteractive", "-Command", script]);
      if (res.exitCode !== 0) return null;
      const trimmed = res.stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    }

    return null;
  }
}

export class MemorySecretStore implements SecretStore {
  private readonly secrets = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(initial)) {
      this.secrets.set(key, value);
    }
  }

  backendName(): string {
    return "memory";
  }

  async get(key: string): Promise<string | null> {
    return this.secrets.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.secrets.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.secrets.delete(key);
  }
}
