import { cn } from "@/lib/utils";

interface SectionHeadProps {
  id: string;
  title: string;
  description: string;
  className?: string;
}

// A section's opening: the title left, one plain paragraph right.
export function SectionHead({ id, title, description, className }: SectionHeadProps) {
  return (
    <div className={cn("grid gap-4 font-sans lg:grid-cols-12", className)}>
      <h2
        id={id}
        className="text-4xl leading-tight font-semibold tracking-tight text-balance text-foreground sm:text-5xl lg:col-span-7"
      >
        {title}
      </h2>
      <p className="max-w-md self-end text-base text-pretty text-muted-foreground sm:text-lg lg:col-span-5">{description}</p>
    </div>
  );
}

