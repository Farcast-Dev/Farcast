import { cn } from "@/lib/utils";

export function AsciiBackground({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "hero-dish pointer-events-none absolute inset-0 bg-current mask-[url('/dish-900.webp')] md:mask-[url('/dish.webp')] mask-luminance mask-contain mask-bottom mask-no-repeat",
        className,
      )}
    />
  );
}
