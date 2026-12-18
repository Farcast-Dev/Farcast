import { cn } from "@/lib/utils";

// The Farcast mark: a chevron and three bars, from assets/logo.svg, drawn in the theme's colors.
export function FarcastMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" aria-hidden className={cn("size-6 shrink-0", className)}>
      <path d="M 6 12 H 15.5 L 29.5 32 L 15.5 52 H 6 L 20 32 Z" fill="var(--muted-foreground)" />
      <path d="M 23 12 H 58 L 52.4 20 H 28.6 Z" fill="var(--primary)" />
      <path d="M 34.2 28 H 54.6 L 49 36 H 34.2 L 37 32 Z" fill="var(--primary)" />
      <path d="M 28.6 44 H 49.6 L 44 52 H 23 Z" fill="var(--primary)" />
    </svg>
  );
}
