import Link from "next/link";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface BranchButtonProps {
  href: string;
  label: string;
  tone?: "accent" | "text";
  className?: string;
}

// The page's link button, a coss/ui Button rendered as a link. The brand blue is kept for the page's one main action.
export function BranchButton({ href, label, tone = "accent", className }: BranchButtonProps) {
  return (
    <Button
      size="lg"
      variant={tone === "accent" ? "default" : "link"}
      className={cn(tone === "text" && "px-1 underline decoration-neutral-300 hover:decoration-neutral-950", className)}
      render={<Link href={href} />}
    >
      {label}
    </Button>
  );
}
