import Link from "next/link";
import { GiantWordmark } from "@/components/giant-wordmark";
import { BranchButton } from "./branch-button";
import { FarcastMark } from "./farcast-mark";
import type { LandingContent } from "./types";

const FOOTER_LINK =
  "rounded-sm text-sm text-white/60 outline-none hover:text-white focus-visible:ring-2 focus-visible:ring-brand";

interface LandingFooterProps {
  name: string;
  closing: LandingContent["closing"];
  footer: LandingContent["footer"];
}

// The close and the footer on one near-black ground: the last call to connect a repo, then the brand with a contact
// address, link columns, the legal line, and the name set huge, cut by the bottom edge.
export function LandingFooter({ name, closing, footer }: LandingFooterProps) {
  return (
    <footer className="group/footer mt-24 overflow-hidden bg-neutral-950 font-inter text-white sm:mt-32">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <div className="grid gap-6 border-b border-white/10 py-16 sm:py-20 lg:grid-cols-12 lg:items-end">
          <h2 className="text-4xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl lg:col-span-7">
            {closing.title}
          </h2>
          <div className="lg:col-span-5">
            <p className="max-w-md text-base text-white/70">{closing.body}</p>
            <div className="mt-6 flex flex-wrap items-center gap-4">
              <BranchButton href={closing.primary.href} label={closing.primary.label} />
              <Link
                href={closing.secondary.href}
                className="rounded-sm text-sm text-white underline decoration-white/30 underline-offset-4 outline-none hover:decoration-white focus-visible:ring-2 focus-visible:ring-brand"
              >
                {closing.secondary.label}
              </Link>
            </div>
          </div>
        </div>
        <div className="grid gap-10 pt-12 lg:grid-cols-12">
          <div className="flex flex-col items-start gap-3 lg:col-span-5">
            <p className="flex items-center gap-2 text-base font-semibold">
              <FarcastMark className="rounded-md ring-1 ring-white/20" />
              {name}
            </p>
            <p className="max-w-xs text-sm text-white/60">{footer.tagline}</p>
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
          <div className="flex flex-wrap gap-x-6 gap-y-2 border-t border-white/10 pt-6 text-xs text-white/40 lg:col-span-12">
            <p>{footer.legal}</p>
            {footer.legalLinks.map((link) => (
              <Link
                key={link.label}
                href={link.href}
                className="rounded-sm outline-none hover:text-white focus-visible:ring-2 focus-visible:ring-brand"
              >
                {link.label}
              </Link>
            ))}
          </div>
        </div>
      </div>
      <GiantWordmark
        name={name}
        shadeClassName="from-white/15 to-neutral-950"
        hoverShadeClassName="from-brand/60 to-neutral-950"
        className="mt-10"
      />
    </footer>
  );
}

