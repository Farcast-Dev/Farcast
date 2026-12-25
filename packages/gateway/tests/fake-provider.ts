import {
  type ImageStatus,
  type LogPage,
  type ProcessSpec,
  type ProcessStatus,
  ProviderError,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxStatus,
} from "../src/provider.ts";

export type Method = keyof SandboxProvider;

interface Fault {
  /** `before` loses the request, `after` loses the response. */
  when: "before" | "after";
  run: () => unknown;
  skip: number;
  times: number;
}

export interface Script {
  exitCode?: number;
  /** Milliseconds until the process ends. */
  duration?: number;
  pages?: { text: string; gap?: boolean }[];
  lost?: boolean;
}

interface FakeProcess {
  spec: ProcessSpec;
  script: Script;
  startedAt: number;
}

interface FakeSandbox {
  id: string;
  spec: SandboxSpec;
  files: Map<string, Uint8Array>;
  processes: Map<string, FakeProcess>;
  gone: boolean;
}

export class FakeProvider implements SandboxProvider {
  readonly sandboxes: FakeSandbox[] = [];
  /** Commands that really ran, without the setup process. */
  readonly ran: string[] = [];
  readonly calls: Method[] = [];
  readonly images: Record<string, ImageStatus> = {};
  readonly scripts: Record<string, Script> = {};
  sandboxStatus: SandboxStatus = { status: "ready" };
  corruptUploads = false;
  private readonly faults = new Map<Method, Fault[]>();

  constructor(private readonly now: () => number) {}

  inject(method: Method, when: Fault["when"], run: () => unknown, { skip = 0, times = 1 } = {}): void {
    this.faults.set(method, [...(this.faults.get(method) ?? []), { when, run, skip, times }]);
  }

  fail(method: Method, options: { when?: Fault["when"]; kind?: ProviderError["kind"]; times?: number; message?: string; skip?: number } = {}): void {
    const { when = "before", kind = "retryable", message = `${method} failed` } = options;
    this.inject(method, when, () => { throw new ProviderError(kind, message); }, options);
  }

  heal(): void {
    this.faults.clear();
  }

  live(): FakeSandbox[] {
    return this.sandboxes.filter((sandbox) => !sandbox.gone);
  }

  private async act<T>(method: Method, run: () => T | Promise<T>): Promise<T> {
    this.calls.push(method);
    const matching = (this.faults.get(method) ?? []).find((fault) => fault.times > 0 && fault.skip-- <= 0);
    if (matching) matching.times--;
    if (matching?.when === "before") await matching.run();
    const result = await run();
    if (matching?.when === "after") await matching.run();
    return result;
  }

  private sandbox(id: string): FakeSandbox {
    const sandbox = this.sandboxes.find((entry) => entry.id === id && !entry.gone);
    if (!sandbox) throw new ProviderError("rejected", "The sandbox does not exist.");
    return sandbox;
  }

  verify(): Promise<void> {
    return this.act("verify", () => {});
  }

  /** The images that the CLI handed over, for each call. */
  readonly built: (string | undefined)[] = [];

  prepareImage(alias: string, reference: string, _signal?: AbortSignal, built?: string): Promise<ImageStatus> {
    this.built.push(built);
    return this.act("prepareImage", () => this.images[alias] ?? { status: "ready", id: `img-${reference}` });
  }

  create(spec: SandboxSpec): Promise<{ sandboxId: string }> {
    return this.act("create", () => {
      const existing = this.sandboxes.find((sandbox) => sandbox.spec.jobId === spec.jobId);
      if (existing) return { sandboxId: existing.id };
      const id = `sbx-${this.sandboxes.length + 1}`;
      this.sandboxes.push({ id, spec, files: new Map(), processes: new Map(), gone: false });
      return { sandboxId: id };
    });
  }

  status(sandboxId: string): Promise<SandboxStatus> {
    return this.act("status", () =>
      this.sandboxes.some((sandbox) => sandbox.id === sandboxId && !sandbox.gone)
        ? this.sandboxStatus
        : { status: "gone" as const, message: "The sandbox no longer exists." });
  }

  findByJob(jobId: string): Promise<string[]> {
    return this.act("findByJob", () => this.live().filter((sandbox) => sandbox.spec.jobId === jobId).map(({ id }) => id));
  }

  upload(sandboxId: string, path: string, body: ReadableStream<Uint8Array>): Promise<void> {
    return this.act("upload", async () => {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      this.sandbox(sandboxId).files.set(path, this.corruptUploads ? bytes.slice(1) : bytes);
    });
  }

  start(sandboxId: string, spec: ProcessSpec): Promise<void> {
    return this.act("start", () => {
      const sandbox = this.sandbox(sandboxId);
      if (sandbox.processes.has(spec.name)) return;
      let script = this.scripts[spec.command] ?? {};
      if (spec.name.endsWith("-setup")) {
        const [, sha, path] = /([0-9a-f]{64}) {2}(\S+?)'/.exec(spec.command) ?? [];
        const file = sandbox.files.get(path ?? "");
        const actual = file && new Bun.CryptoHasher("sha256").update(file).digest("hex");
        script = this.scripts.setup ?? { exitCode: actual === sha ? 0 : 1 };
      } else this.ran.push(spec.command);
      sandbox.processes.set(spec.name, { spec, script, startedAt: this.now() });
    });
  }

  inspect(sandboxId: string, name: string): Promise<ProcessStatus | null> {
    return this.act("inspect", (): ProcessStatus | null => {
      const process = this.sandbox(sandboxId).processes.get(name);
      if (!process) return null;
      const { script, spec, startedAt } = process;
      if (script.lost) return { state: "lost", message: "The provider lost the process." };
      const elapsed = this.now() - startedAt;
      const duration = script.duration ?? 0;
      if (duration > spec.timeoutSeconds * 1000 && elapsed >= spec.timeoutSeconds * 1000) return { state: "timed_out" };
      return elapsed >= duration ? { state: "exited", exitCode: script.exitCode ?? 0 } : { state: "running" };
    });
  }

  logs(sandboxId: string, name: string, cursor: string | null): Promise<LogPage> {
    return this.act("logs", () => {
      const process = this.sandbox(sandboxId).processes.get(name);
      if (!process) throw new ProviderError("rejected", "The process does not exist.");
      const pages = process.script.pages ?? [];
      const index = Number(cursor ?? 0);
      const page = pages[index];
      return {
        text: page?.text ?? "",
        gap: page?.gap ?? false,
        cursor: String(Math.min(index + 1, pages.length)),
        more: index + 1 < pages.length,
      };
    });
  }

  destroy(sandboxId: string): Promise<void> {
    return this.act("destroy", () => {
      const sandbox = this.sandboxes.find((entry) => entry.id === sandboxId);
      if (sandbox) sandbox.gone = true;
    });
  }

  isGone(sandboxId: string): Promise<boolean> {
    return this.act("isGone", () => !this.live().some((sandbox) => sandbox.id === sandboxId));
  }
}
