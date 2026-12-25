import type { FetchLike } from "./artifacts.ts";
import type {
  GatewayConfig,
  GatewayErrorCode,
  GatewayImageStates,
  GatewayJob,
  GatewayPrepareRequest,
  GatewayProviderCheck,
  GatewayProviderName,
  GatewayStatus,
  GatewayTokenInfo,
} from "./gateway-protocol.ts";
import { redactSecrets } from "./redact.ts";
import { FarcastError, type ErrorCode } from "./types.ts";

/** Gateways deployed before there was a second provider do not name one in their answers. */
const FIRST_PROVIDER = "daytona" satisfies GatewayProviderName;

const ERROR_CODES: Record<GatewayErrorCode, ErrorCode> = {
  unauthorized: "AUTH_ERROR",
  not_found: "NOT_FOUND",
  invalid: "USAGE_ERROR",
  conflict: "USAGE_ERROR",
  too_large: "USAGE_ERROR",
  limit: "UNAVAILABLE",
  unavailable: "UNAVAILABLE",
};

/** Returns the origin, or throws. The admin token is only ever sent to this origin over HTTPS. */
export function gatewayOrigin(value: string): string {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new FarcastError("USAGE_ERROR", "Invalid gateway URL in config.json: expected https://<host>");
  return url.origin;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class GatewayAdminClient {
  readonly origin: string;

  constructor(
    url: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {
    this.origin = gatewayOrigin(url);
  }

  private async request(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<unknown> {
    let status: number;
    let text: string;
    try {
      const response = await this.fetchImpl(this.origin + path, {
        method,
        // A redirect could carry the admin token to another host.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new FarcastError("UNAVAILABLE", redactSecrets(`Cannot reach the gateway at ${this.origin}: ${detail}`, [this.token]));
    }
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (status >= 200 && status < 300) return data;
    const error = isObject(data) && isObject(data.error) ? data.error : undefined;
    const known = typeof error?.code === "string" && Object.hasOwn(ERROR_CODES, error.code)
      ? ERROR_CODES[error.code as GatewayErrorCode]
      : undefined;
    // Cloudflare answers for a missing or broken Worker with its own page, which is not "not found".
    const code = known ?? (status === 401 ? "AUTH_ERROR" : "UNAVAILABLE");
    const message = known && typeof error?.message === "string" ? error.message.slice(0, 1000) : `HTTP ${status}`;
    throw new FarcastError(code, redactSecrets(
      `Gateway: ${message}${code === "AUTH_ERROR" ? " Run farcast gateway deploy to set the admin token again." : ""}`,
      [this.token],
    ), { details: { status } });
  }

  private malformed(what: string): never {
    throw new FarcastError("UNAVAILABLE", `The gateway returned an unexpected ${what} response. Run farcast gateway deploy to update it.`);
  }

  private async list(path: string, key: string): Promise<unknown[]> {
    const data = await this.request("GET", path);
    return isObject(data) && Array.isArray(data[key]) ? data[key] : this.malformed(key);
  }

  async status(): Promise<GatewayStatus> {
    const data = await this.request("GET", "/admin/status");
    // destroy relies on these two fields, so a partial answer must not read as "nothing is running".
    if (!isObject(data) || typeof data.version !== "string" || !Number.isSafeInteger(data.activeJobs) ||
      !Array.isArray(data.unconfirmedCleanups) || !isObject(data.providers) || !isObject(data.images))
      return this.malformed("status");
    return {
      ...data,
      preparedImages: isObject(data.preparedImages) ? data.preparedImages : { [FIRST_PROVIDER]: data.images },
      activeJobsByProvider: isObject(data.activeJobsByProvider) ? data.activeJobsByProvider : { [FIRST_PROVIDER]: data.activeJobs },
      unconfirmedCleanups: data.unconfirmedCleanups.map((cleanup: object) => ({ provider: FIRST_PROVIDER, ...cleanup })),
    } as unknown as GatewayStatus;
  }

  async checkProviders(): Promise<Partial<Record<GatewayProviderName, GatewayProviderCheck>>> {
    const data = await this.request("POST", "/admin/providers/check", undefined, 90_000);
    return isObject(data) && isObject(data.providers) && Object.values(data.providers).every(isObject)
      ? data.providers as Partial<Record<GatewayProviderName, GatewayProviderCheck>>
      : this.malformed("provider");
  }

  async config(): Promise<GatewayConfig | null> {
    try {
      const data = await this.request("GET", "/admin/config");
      return isObject(data) && isObject(data.images) && isObject(data.jobs) && isObject(data.tokens)
        ? data as unknown as GatewayConfig
        : this.malformed("config");
    } catch (error) {
      if (error instanceof FarcastError && error.code === "NOT_FOUND") return null;
      throw error;
    }
  }

  async putConfig(config: GatewayConfig): Promise<void> {
    await this.request("PUT", "/admin/config", config);
  }

  async prepareImages(built?: GatewayPrepareRequest["built"]): Promise<GatewayImageStates> {
    const data = await this.request("POST", "/admin/images/prepare", built && { built } satisfies GatewayPrepareRequest, 120_000);
    if (!isObject(data) || !isObject(data.images)) return this.malformed("image");
    return (isObject(data.providers) ? data.providers : { [FIRST_PROVIDER]: data.images }) as GatewayImageStates;
  }

  async tokens(): Promise<GatewayTokenInfo[]> {
    return await this.list("/admin/tokens", "tokens") as GatewayTokenInfo[];
  }

  async createToken(label: string): Promise<{ token: string; info: GatewayTokenInfo }> {
    const data = await this.request("POST", "/admin/tokens", { label });
    if (!isObject(data) || typeof data.token !== "string" || !/^[\x21-\x7e]{16,512}$/.test(data.token) || !isObject(data.info))
      return this.malformed("token");
    return data as unknown as { token: string; info: GatewayTokenInfo };
  }

  async revokeToken(label: string): Promise<void> {
    await this.request("DELETE", `/admin/tokens/${encodeURIComponent(label)}`);
  }

  async jobs(): Promise<GatewayJob[]> {
    return await this.list("/admin/jobs", "jobs") as GatewayJob[];
  }

  async updateJob(id: string, action: "cancel" | "resolve"): Promise<GatewayJob> {
    const data = await this.request("POST", `/admin/jobs/${encodeURIComponent(id)}/${action}`);
    return isObject(data) && typeof data.id === "string" ? data as unknown as GatewayJob : this.malformed("job");
  }
}
