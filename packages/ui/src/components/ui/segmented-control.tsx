export type SegmentedControlSize = "sm" | "default" | "lg";

export const segmentedControlIndicatorSurfaceClassName =
  "rounded-md bg-background shadow-sm/5 dark:bg-input";

export const segmentedControlItemLayoutClassName =
  "gap-1.5 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0";

export const segmentedControlItemSizeClassNames: Record<
  SegmentedControlSize,
  string
> = {
  sm: "h-7 px-2 text-xs sm:h-6",
  default: "h-8 px-2.5 sm:h-7",
  lg: "h-9 px-3 sm:h-8",
};
