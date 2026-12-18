import type { ArtifactRefs } from "@cloudflare/artifacts";
import { ChevronsUpDown, GitBranch } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

export interface RefOption {
  value: string;
  label: string;
  group: "Attempt" | "Branches" | "Tags";
}

export function refLabel(value: string): string {
  if (/^[0-9a-f]{40}$/i.test(value)) return value.slice(0, 7);
  return value.replace(/^refs\/(heads|tags)\//, "");
}

/** Branches (as `refs/heads/…`, so a same-named tag cannot shadow them) and tags, plus the recorded result commit. */
export function refOptions(refs: ArtifactRefs | undefined, resultSha: string | null): RefOption[] {
  const options: RefOption[] = [];
  if (resultSha) options.push({ value: resultSha, label: `Result commit ${resultSha.slice(0, 7)}`, group: "Attempt" });
  for (const branch of refs?.branches ?? []) {
    const label = branch.name === refs?.defaultBranch ? `${branch.name} (base)` : branch.name;
    options.push({ value: `refs/heads/${branch.name}`, label, group: "Branches" });
  }
  for (const tag of refs?.tags ?? []) {
    options.push({ value: `refs/tags/${tag.name}`, label: tag.name, group: "Tags" });
  }
  return options;
}

// A native select: Base UI's Select brings floating-ui, about 76 KB, into the single-file monitor.
export function RefSelect({
  value,
  options,
  onChange,
  ariaLabel,
  className,
}: {
  value: string;
  options: RefOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  className?: string;
}): React.ReactElement {
  const items = options.some((option) => option.value === value)
    ? options
    : [{ value, label: refLabel(value), group: "Attempt" as const }, ...options];
  const groups = (["Attempt", "Branches", "Tags"] as const)
    .map((group) => ({ group, entries: items.filter((item) => item.group === group) }))
    .filter((entry) => entry.entries.length > 0);
  return (
    <label className={cn("relative inline-flex min-w-40 max-w-64 items-center", className)}>
      <GitBranch className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={ariaLabel}
        className="h-8 w-full min-w-0 cursor-pointer appearance-none truncate rounded-lg border border-input bg-background py-0 pr-8 pl-8 font-mono text-xs text-foreground shadow-xs/5 outline-none transition-shadow focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 sm:h-7 dark:bg-input/32"
      >
        {groups.map(({ group, entries }) => (
          <optgroup key={group} label={group}>
            {entries.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <ChevronsUpDown className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
    </label>
  );
}
