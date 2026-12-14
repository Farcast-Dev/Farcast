import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// tailwind-merge only knows Tailwind's own shadow sizes; these are ours (globals.css, depth.css), so
// "shadow-2xl shadow-float" keeps just the later one instead of both.
const twMerge = extendTailwindMerge({
  extend: { theme: { shadow: ["glass", "float", "brand", "brand-pressed", "line", "line-pressed", "arrow"] } },
});

// Merge Tailwind classes; later classes win over earlier ones.
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
