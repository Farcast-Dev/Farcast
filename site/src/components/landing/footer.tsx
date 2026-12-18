import Link from "next/link";
import { GiantWordmark } from "@/components/giant-wordmark";
import { BranchButton } from "./branch-button";
import { FarcastMark } from "./farcast-mark";
import type { LandingContent } from "./types";

const FOOTER_LINK =
  "rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

interface LandingFooterProps {
  name: string;
  closing: LandingContent["closing"];
  footer: LandingContent["footer"];
}

// The close and the footer on one dark ground (the dark theme's card, in both themes): the last call to connect a repo, then the brand with a contact
// address, link columns, the legal line, and the name set huge, cut by the bottom edge.
export function LandingFooter({ name, closing, footer }: LandingFooterProps) {
  return (
    <footer className="dark group/footer mt-24 overflow-hidden bg-card font-sans text-card-foreground sm:mt-32">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <div className="grid gap-6 border-b border-input py-16 sm:py-20 lg:grid-cols-12 lg:items-end">
          <h2 className="text-4xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl lg:col-span-7">
            {closing.title}
          </h2>
          <div className="lg:col-span-5">
            <p className="max-w-md text-base text-muted-foreground">{closing.body}</p>
            <div className="mt-6 flex flex-wrap items-center gap-4">
              <BranchButton href={closing.primary.href} label={closing.primary.label} />
              <Link
                href={closing.secondary.href}
                className="rounded-sm text-sm text-foreground underline decoration-foreground/30 underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                {closing.secondary.label}
              </Link>
            </div>
          </div>
        </div>
        <div className="grid gap-10 pt-12 lg:grid-cols-12">
          <div className="flex flex-col items-start gap-3 lg:col-span-5">
            <p className="flex items-center gap-2 text-base font-semibold">
              <FarcastMark className="rounded-[0.375rem] ring-1 ring-input" />
              {name}
            </p>
            <p className="max-w-xs text-sm text-muted-foreground">{footer.tagline}</p>
            <Link href={footer.contact.href} className={FOOTER_LINK}>
              {footer.contact.label}
            </Link>
          </div>
          <nav aria-label="Footer" className="grid grid-cols-2 gap-8 sm:grid-cols-4 lg:col-span-7">
            {footer.columns.map((column) => (
              <div key={column.title}>
                <p className="text-sm font-medium">{column.title}</p>
                <ul className="mt-3 flex flex-col gap-2">
                  {column.links.map((link) => (
                    <li key={link.label}>
                      <Link href={link.href} className={FOOTER_LINK}>
                        {link.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
          <div className="flex flex-wrap gap-x-6 gap-y-2 border-t border-input pt-6 text-xs text-muted-foreground lg:col-span-12">
            <p>{footer.legal}</p>
            {footer.legalLinks.map((link) => (
              <Link
                key={link.label}
                href={link.href}
                className="rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                {link.label}
              </Link>
            ))}
          </div>
        </div>
      </div>
      <GiantWordmark
        name={name}
        shadeClassName="from-foreground/15 to-card"
        hoverShadeClassName="from-primary/60 to-card"
        className="mt-10"
      />
    </footer>
  );
}

