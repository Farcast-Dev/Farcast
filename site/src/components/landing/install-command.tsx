import type { CSSProperties } from "react";
import { CopyButton } from "@/components/arc/copy-button/copy-button";

const copyButtonTokens = {
  "--control-height-sm": "44px",
  "--radius-control": "6px",
  "--space-2": "6px",
  "--space-3": "8px",
  "--text-sm": "12px",
  "--border": "transparent",
  "--surface": "#1f5ae0",
  "--surface-muted": "#1749ba",
  "--foreground": "#fff",
  "--success": "#fff",
  "--danger": "#fff",
  "--duration-fast": "150ms",
  "--ease-standard": "cubic-bezier(0.22, 1, 0.36, 1)",
} as CSSProperties;

export function InstallCommand({ command }: { command: string }) {
  return (
    <div
      style={copyButtonTokens}
      className="mt-8 flex max-w-[30rem] items-center gap-2 rounded-lg bg-neutral-50 py-1.5 pr-1.5 pl-3 font-code text-xs text-neutral-950 ring-1 ring-neutral-200"
    >
      <span aria-hidden className="text-brand-deep select-none">$</span>
      <code className="min-w-0 flex-1 break-all leading-5">{command}</code>
      <CopyButton value={command} label="Copy" />
    </div>
  );
}
