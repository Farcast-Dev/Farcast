import Link from "next/link";
import { Button } from "@/components/ui/button";
import { BranchButton } from "./branch-button";
import { FarcastMark } from "./farcast-mark";
import { MobileMenu } from "./mobile-menu";
import { ProductMenu } from "./product-menu";
import { ThemeToggle } from "./theme-toggle";
import type { LandingContent } from "./types";

const NAV_LINK = "text-neutral-600 hover:text-neutral-950";

// A header that stays at the top with a hairline under it, in the page's container: the brand, a Product menu
// and the other links, Log in as a text link and the one main button. Phones get a menu button.
export function LandingNav({ content, homeHref = "#top" }: { content: LandingContent; homeHref?: string }) {
  return (
    <header className="sticky top-0 z-30 border-b border-neutral-200 bg-white">
      <div className="relative mx-auto flex h-16 max-w-landing items-center justify-between gap-6 px-5 sm:px-8">
        <Link
          href={homeHref}
          className="flex items-center gap-2 rounded-md font-inter text-xl font-semibold tracking-tight text-neutral-950 outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          <FarcastMark className="size-8" />
          {content.name}
        </Link>
        <nav aria-label="Main" className="hidden items-center gap-1 md:flex">
          <ProductMenu menu={content.productMenu} />
          {content.nav.map((link) => (
            <Button key={link.label} variant="ghost" className={NAV_LINK} render={<Link href={link.href} />}>
              {link.label}
            </Button>
          ))}
        </nav>
        <div className="flex items-center gap-1">
          <ThemeToggle />
          <Button variant="ghost" className={`${NAV_LINK} hidden md:inline-flex`} render={<Link href={content.login.href} />}>
            {content.login.label}
          </Button>
          <BranchButton href={content.action.href} label={content.action.label} className="hidden sm:inline-flex" />
          <MobileMenu content={content} />
        </div>
      </div>
    </header>
  );
}
