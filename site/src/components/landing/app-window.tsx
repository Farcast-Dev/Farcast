import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface AppWindowProps {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}

// A window of the product: a hairline title bar with what it is on the left and its state on the right.
export function AppWindow({ title, aside, children, className }: AppWindowProps) {
  return (
    <div className={cn("overflow-hidden rounded-lg bg-card font-sans", className)}>
      <div className="flex items-center gap-3 border-b border-input px-4 py-2.5 text-sm">
        <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
        {aside && <span className="ml-auto shrink-0 text-xs text-muted-foreground">{aside}</span>}
      </div>
      {children}
    </div>
  );
}

