import { cn } from "@/lib/utils";

const WORDMARK_TYPE =
  "px-4 text-5xl leading-none font-black tracking-tighter whitespace-nowrap uppercase sm:text-8xl md:text-9xl lg:text-display";

// The name with no tight spacing after its last letter, which would pull the word off centre.
function CenteredName({ name }: { name: string }) {
  return (
    <>
      {name.slice(0, -1)}
      <span className="tracking-normal">{name.slice(-1)}</span>
    </>
  );
}

interface GiantWordmarkProps {
  name: string;
  // The gradient the letters are shaded with, as from-/via-/to- classes.
  shadeClassName: string;
  // The gradient they warm to while the footer (a `group/footer`) is pointed at.
  hoverShadeClassName: string;
  // A seam cut through the letters, in the background's colour, like the split in a flap tile.
  seamClassName?: string;
  className?: string;
}

// A brand's name set huge across the foot of a page, shaded into the background and cut by the bottom edge.
// Flex centring keeps a word wider than the page centred, so the narrowing keeps every letter inside.
export function GiantWordmark({
  name,
  shadeClassName,
  hoverShadeClassName,
  seamClassName,
  className,
}: GiantWordmarkProps) {
  return (
    <div aria-hidden className={cn("flex justify-center overflow-hidden select-none", className)}>
      <div className="relative translate-y-1/4 lg:scale-x-90">
        <p className={cn(WORDMARK_TYPE, "bg-linear-to-b bg-clip-text text-transparent", shadeClassName)}>
          <CenteredName name={name} />
        </p>
        <p
          className={cn(
            WORDMARK_TYPE,
            "absolute inset-0 bg-linear-to-b bg-clip-text text-transparent opacity-0 transition-opacity duration-700 group-hover/footer:opacity-100",
            hoverShadeClassName,
          )}
        >
          <CenteredName name={name} />
        </p>
        {seamClassName && <span className={cn("absolute inset-x-0 top-2/5 h-1", seamClassName)} />}
      </div>
    </div>
  );
}

