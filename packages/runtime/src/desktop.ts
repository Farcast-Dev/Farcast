import {
  BunCommandRunner,
  FarcastError,
  type CommandRunner,
  type EventRecord,
  type FarcastServiceApi,
} from "@farcast/core";

const summary = {
  ready: "Result ready to pull",
  failed: "Remote task failed",
  stopped: "Attempt stopped",
  stale: "No recent progress",
  needs_input: "Input needed",
  sync_error: "Unable to check remote progress",
};

function desktopMessage(event: EventRecord): string | null {
  const agent = /-(claude|codex|agy|kiro)$/.exec(event.attemptId)?.[1];
  if (!agent) return null;
  if (event.kind === "stopped") return `${agent} · Monitoring stopped`;
  if (event.kind === "error") return `${agent} · Error recorded`;
  if (event.kind !== "sync") return null;
  // Emit only fixed labels. Event details can contain untrusted provider output.
  const phase = event.message.split(" — ", 1)[0];
  for (const [key, label] of Object.entries(summary)) {
    if (phase === `${agent}: ${key}`) return `${agent} · ${label}`;
  }
  return null;
}

interface DesktopOptions {
  platform?: NodeJS.Platform;
  runner?: Pick<CommandRunner, "run">;
}

type NotificationService = Pick<FarcastServiceApi, "notifications">;

async function drain(
  service: NotificationService,
  runId: string,
  { platform = process.platform, runner = new BunCommandRunner() }: DesktopOptions,
): Promise<void> {
  if (!service.notifications) throw new FarcastError("UNAVAILABLE", "Notifications unavailable");
  const subscription = { runId, subscriber: "desktop" };
  let events = await service.notifications(subscription);
  while (events[0]) {
    const event = events[0];
    const message = desktopMessage(event);
    if (message) {
      const title = /^[a-f0-9]{1,32}$/i.test(runId) ? `Farcast · ${runId}` : "Farcast";
      let command: string[];
      if (platform === "linux") {
        command = ["notify-send", "--app-name=Farcast", "--", title, message];
      } else if (platform === "darwin") {
        command = ["osascript", "-e", "on run argv\n display notification (item 2 of argv) with title (item 1 of argv)\nend run", title, message];
      } else {
        throw new FarcastError("UNAVAILABLE", "Desktop notifications require Linux or macOS");
      }
      const result = await runner.run(command, { timeoutMs: 5000 }).catch(() => null);
      if (!result || result.exitCode !== 0 || result.timedOut) {
        throw new FarcastError("UNAVAILABLE", `Desktop notification failed. Check ${command[0]} and desktop permissions.`);
      }
    }
    events = await service.notifications({ ...subscription, ack: event.id });
  }
}

const deliveries = new Map<string, Promise<void>>();

export async function deliverDesktop(
  service: NotificationService,
  runId: string,
  options: DesktopOptions = {},
): Promise<void> {
  const previous = deliveries.get(runId) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => drain(service, runId, options));
  deliveries.set(runId, current);
  try {
    await current;
  } finally {
    if (deliveries.get(runId) === current) deliveries.delete(runId);
  }
}
