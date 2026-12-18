import { ChevronRight, List, Network } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";

export interface Crumb {
  label: string;
  mono?: boolean;
  onSelect?: () => void;
}

interface MonitorHeaderProps {
  crumbs: Crumb[];
  /** Shown only where the agent stage is on screen. */
  compact: boolean | null;
  onToggleCompact: () => void;
}

function Breadcrumbs({ crumbs }: { crumbs: Crumb[] }): React.ReactElement {
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {crumbs.map((crumb, idx) => {
          const last = idx === crumbs.length - 1;
          const text = <span className={crumb.mono ? "font-mono text-[13px]" : undefined}>{crumb.label}</span>;
          return (
            <li
              key={`${idx}-${crumb.label}`}
              className={last ? "flex min-w-0 items-center" : "flex shrink-0 items-center gap-1.5 max-sm:hidden"}
            >
              {last ? (
                <span aria-current="page" className="truncate font-medium text-foreground">
                  {text}
                </span>
              ) : crumb.onSelect ? (
                <button
                  type="button"
                  onClick={crumb.onSelect}
                  className="rounded-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {text}
                </button>
              ) : (
                <span className="text-muted-foreground">{text}</span>
              )}
              {!last && <ChevronRight className="size-3.5 text-muted-foreground/70" aria-hidden="true" />}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

// The slim bar above the content: sidebar toggle, breadcrumb, and the stage layout switch.
export function MonitorHeader({ crumbs, compact, onToggleCompact }: MonitorHeaderProps): React.ReactElement {
  return (
    <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 bg-background/90 px-3 backdrop-blur-md sm:px-4">
      <SidebarTrigger aria-label="Toggle sidebar" title="Toggle sidebar (Ctrl+B)" />
      <Separator orientation="vertical" className="mr-1 h-4 bg-input" />
      <Breadcrumbs crumbs={crumbs} />
      {compact !== null && (
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto text-muted-foreground hover:text-foreground"
          onClick={onToggleCompact}
          aria-pressed={compact}
          title={compact ? "Show the network view" : "Show a compact list"}
        >
          {compact ? <Network /> : <List />}
          <span className="max-sm:sr-only">{compact ? "Network" : "Compact"}</span>
        </Button>
      )}
    </header>
  );
}
