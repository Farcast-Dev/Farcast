import Link from "next/link";
import { Menu } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetClose, SheetPopup, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import type { LandingContent } from "./types";

// The phone menu, a coss/ui Sheet dropping from the top with every link, tall enough to tap, and the main action at
// the bottom. A link, the close button or Escape closes it.
export function MobileMenu({ content }: { content: LandingContent }) {
  const links = [...content.productMenu.items, ...content.nav, content.login];
  return (
    <Sheet>
      <SheetTrigger render={<Button variant="ghost" size="icon-xl" aria-label="Open menu" className="md:hidden" />}>
        <Menu aria-hidden />
      </SheetTrigger>
      <SheetPopup side="top" className="px-5 pt-4 pb-6 font-inter">
        <SheetTitle className="text-base font-semibold">{content.name}</SheetTitle>
        <nav aria-label="Menu" className="mt-2">
          <ul className="divide-y divide-neutral-100">
            {links.map((link) => (
              <li key={link.label}>
                <SheetClose
                  nativeButton={false}
                  render={<Link href={link.href} />}
                  className="block py-3.5 text-base text-neutral-950 outline-none focus-visible:underline"
                >
                  {link.label}
                </SheetClose>
              </li>
            ))}
          </ul>
        </nav>
        <SheetClose
          nativeButton={false}
          render={<Button size="xl" className="mt-4 w-full" render={<Link href={content.action.href} />} />}
        >
          {content.action.label}
        </SheetClose>
      </SheetPopup>
    </Sheet>
  );
}
