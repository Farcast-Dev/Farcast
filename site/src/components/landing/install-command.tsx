import { Fragment, type CSSProperties } from "react";
import { CopyButton } from "@/components/arc/copy-button/copy-button";

const copyButtonTokens = {
  "--control-height-sm": "34px",
  "--radius-control": "0.625rem",
  "--space-2": "6px",
  "--space-3": "12px",
  "--text-sm": "13px",
  "--border": "transparent",
  "--surface": "var(--primary)",
  "--surface-muted": "color-mix(in oklab, var(--primary) 88%, var(--foreground))",
  "--foreground": "var(--primary-foreground)",
  "--success": "var(--primary-foreground)",
  "--danger": "var(--primary-foreground)",
  "--duration-fast": "150ms",
  "--ease-standard": "cubic-bezier(0.22, 1, 0.36, 1)",
} as CSSProperties;

export function InstallCommand({ command }: { command: string }) {
  return (
    <div className="mt-8 max-w-lg rounded-[1.125rem] bg-card p-1.5 text-card-foreground">
      <div className="flex items-center justify-between gap-2 pb-1.5 pl-3">
        <span className="text-sm font-semibold tracking-tight">Install Farcast</span>
        <div style={copyButtonTokens}>
          <CopyButton value={command} className="pointer-coarse:min-h-11! focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" />
        </div>
      </div>
      <div className="flex items-start gap-2 rounded-[0.625rem] bg-background px-3 py-2 font-mono text-xs leading-5 text-foreground inset-ring inset-ring-input dark:bg-muted sm:px-4 sm:py-2.5 sm:text-[13px] sm:leading-5">
        <span aria-hidden className="font-semibold text-primary select-none dark:text-blue-300">$</span>
        <code className="min-w-0 select-all text-balance [overflow-wrap:anywhere]">
          {command.split(/(?<![:/])(?=\/)/).map((part, index) => (
            <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>
          ))}
        </code>
      </div>
    </div>
  );
}
