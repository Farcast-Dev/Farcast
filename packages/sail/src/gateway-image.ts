import { redactSecrets } from "../../core/src/redact.ts";
import { FarcastError } from "../../core/src/types.ts";

const BUILD_SECONDS = 30 * 60;

export interface SailSdk {
  resolveConfig(): { apiKey?: string; sailboxApiUrl: string };
  Image: { fromRegistry(reference: string): { build(options: { timeoutSeconds: number }): Promise<object> } };
}

/**
 * Builds an image for the build gateway with the local Sail login, because Sail has no HTTPS call for it.
 * Returns `<organization>:<reference with a digest>`, which packages/gateway/src/sail.ts reads. The
 * organization lets the gateway notice that its own key belongs to another one. The key stays here.
 */
export async function buildGatewayImage(
  reference: string,
  load: () => SailSdk = () => require("@sailresearch/sdk"),
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
  let sdk: SailSdk;
  let config: ReturnType<SailSdk["resolveConfig"]>;
  try {
    // Loads the native binding, so only for a gateway with Sail jobs.
    sdk = load();
    config = sdk.resolveConfig();
  } catch {
    throw new FarcastError("UNAVAILABLE", "The Sail SDK does not load on this machine, and Sail builds images only through it. Run this on Linux (glibc) or macOS.");
  }
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new FarcastError("AUTH_ERROR", "Sail is not signed in on this machine. Run sail auth login or set SAIL_API_KEY, then try again.");
  try {
    const organization = await organizationOf(config.sailboxApiUrl, apiKey, fetchImpl);
    const spec = await sdk.Image.fromRegistry(reference).build({ timeoutSeconds: BUILD_SECONDS });
    const { ociRef } = spec as { ociRef?: unknown };
    if (typeof ociRef !== "string" || !/@sha256:[0-9a-f]{64}$/.test(ociRef)) throw new Error("the SDK returned no pinned image");
    return `${organization}:${ociRef}`;
  } catch (error) {
    if (error instanceof FarcastError) throw error;
    const detail = redactSecrets(error instanceof Error ? error.message : "unknown error", [apiKey]).slice(-1000);
    throw new FarcastError("UNAVAILABLE", `Sail could not build ${reference}: ${detail}`);
  }
}

async function organizationOf(url: string, apiKey: string, fetchImpl: (url: string, init: RequestInit) => Promise<Response>): Promise<string> {
  const response = await fetchImpl(`${url.replace(/\/+$/, "")}/v1/whoami`, {
    headers: { Authorization: `Bearer ${apiKey}` }, redirect: "manual", signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401) throw new FarcastError("AUTH_ERROR", "Sail refused the local login. Run sail auth login, then try again.");
  const body: unknown = await response.json().catch(() => null);
  const organization = typeof body === "object" && body !== null && "org_id" in body ? body.org_id : null;
  if (!response.ok || typeof organization !== "string" || !organization) throw new Error(`Sail did not name the organization (HTTP ${response.status})`);
  return organization;
}
