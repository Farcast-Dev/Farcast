import type { GatewayJobDefinition } from "../../core/src/gateway-protocol.ts";

/**
 * Every method must be safe to repeat with the same arguments, because a response can be lost
 * after the provider acted on the request. Implementations use only `fetch`, honour `signal`, and
 * never put the API key or a sandbox access token in an error message.
 */
export interface SandboxProvider {
  /** One cheap authenticated read. Throws `ProviderError("auth")` when the key does not work. */
  verify(signal: AbortSignal): Promise<void>;

  /**
   * Pull or build an image. Repeating it for the same alias and reference must not start a second one.
   * `built` is only for providers with `localImages`: the ID that the CLI handed over for this reference, now or
   * earlier. It is untrusted input. Without it such a provider must not answer `ready`.
   */
  prepareImage(alias: string, reference: string, signal: AbortSignal, built?: string): Promise<ImageStatus>;

  /**
   * Request a sandbox without waiting for it to boot. `jobId` identifies the sandbox, so a job never gets two.
   * Must throw `ProviderError("rejected")` before any request when the network policy or maximum
   * lifetime is missing.
   */
  create(spec: SandboxSpec, signal: AbortSignal): Promise<{ sandboxId: string }>;

  /**
   * `ready` only when the sandbox runs with the exact policy. A provider that cannot report the policy must
   * prove that the sandbox came from a create request that contained it.
   */
  status(sandboxId: string, spec: SandboxSpec, signal: AbortSignal): Promise<SandboxStatus>;

  /** Sandboxes labelled with this job, for recovery when the create result is unclear. */
  findByJob(jobId: string, signal: AbortSignal): Promise<string[]>;

  /** Replace the whole file at an absolute path. */
  upload(
    sandboxId: string,
    path: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    signal: AbortSignal,
  ): Promise<void>;

  /** Start a detached process. A process that already has this name counts as success. */
  start(sandboxId: string, process: ProcessSpec, signal: AbortSignal): Promise<void>;

  /** Null when the process does not exist. */
  inspect(sandboxId: string, name: string, signal: AbortSignal): Promise<ProcessStatus | null>;

  /** Output after `cursor`, oldest first. Pass null for the start. */
  logs(sandboxId: string, name: string, cursor: string | null, signal: AbortSignal): Promise<LogPage>;

  /** Request deletion. Succeeds when the sandbox is already gone. */
  destroy(sandboxId: string, signal: AbortSignal): Promise<void>;

  /** True only when the provider confirms that the sandbox no longer exists. */
  isGone(sandboxId: string, signal: AbortSignal): Promise<boolean>;
}

export interface SandboxSpec {
  jobId: string;
  imageId: string;
  cpu: GatewayJobDefinition["cpu"];
  memoryGiB: number;
  network: string[];
  env: Record<string, string>;
  /** Provider-enforced. The sandbox must end by itself after this, whatever happens to the gateway. */
  maxLifetimeSeconds: number;
}

export interface ProcessSpec {
  name: string;
  command: string;
  cwd: string;
  timeoutSeconds: number;
}

export type ImageStatus =
  | { status: "ready"; id: string }
  | { status: "pending"; id: string | null }
  | { status: "failed"; id: string | null; message: string };

export type SandboxStatus =
  | { status: "pending" }
  | { status: "ready" }
  | { status: "policy_mismatch"; message: string }
  | { status: "gone"; message: string };

export type ProcessStatus =
  | { state: "running" }
  | { state: "exited"; exitCode: number }
  | { state: "timed_out" }
  /** The provider lost track of it. Never treat this as a pass or restart it. */
  | { state: "lost"; message: string };

export interface LogPage {
  text: string;
  cursor: string | null;
  /** More output is available now. */
  more: boolean;
  /** The provider dropped output before this page. */
  gap: boolean;
}

export class ProviderError extends Error {
  constructor(
    /** `retryable`: outcome unknown or temporary. `rejected`: the provider refused, so nothing exists. */
    readonly kind: "retryable" | "rejected" | "auth",
    message: string,
  ) {
    super(message);
  }
}

const MAX_NETWORK_ENTRIES = 128;

/** The allowed hosts, normalized and sorted. Throws when the policy is missing or is more than exact hostnames. */
export function networkHosts(spec: SandboxSpec): string[] {
  const hosts: unknown = spec.network;
  if (!Array.isArray(hosts)) throw new ProviderError("rejected", "A sandbox needs a network policy.");
  const found = new Set<string>();
  for (const entry of hosts as unknown[]) {
    const host = typeof entry === "string" ? entry.trim().toLowerCase().replace(/\.$/, "") : "";
    const labels = host.split(".");
    if (
      labels.length < 2 ||
      !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /^\d+$/.test(labels.at(-1) ?? "")
    ) {
      throw new ProviderError("rejected", "The network policy accepts only exact hostnames.");
    }
    found.add(host);
  }
  if (found.size > MAX_NETWORK_ENTRIES) {
    throw new ProviderError("rejected", `The network policy accepts at most ${MAX_NETWORK_ENTRIES} hosts.`);
  }
  return [...found].sort();
}
