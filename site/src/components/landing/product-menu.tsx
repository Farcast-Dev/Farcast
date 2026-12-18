import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Menu, MenuLinkItem, MenuPopup, MenuTrigger } from "@/components/ui/menu";
import type { LandingContent } from "./types";

// The Product menu, a coss/ui Menu: opens on hover, click or keyboard, a panel of links each with one line on what is
// there. Escape closes it and returns focus to its button.
export function ProductMenu({ menu }: { menu: LandingContent["productMenu"] }) {
  return (
    <Menu modal={false}>
      <MenuTrigger
        openOnHover
        render={<Button variant="ghost" className="group text-muted-foreground data-popup-open:bg-accent data-popup-open:text-foreground hover:text-foreground" />}
      >
        {menu.label}
        <ChevronDown aria-hidden className="size-3.5 transition-transform duration-200 group-data-popup-open:rotate-180" />
      </MenuTrigger>
      <MenuPopup align="start" sideOffset={8} className="w-80 border-input font-sans">
        {menu.items.map((item) => (
          <MenuLinkItem
            key={item.label}
            render={<Link href={item.href} />}
            className="flex-col items-start gap-0 px-3 py-2.5"
          >
            <span className="text-sm font-medium text-foreground">{item.label}</span>
            <span className="text-xs text-muted-foreground">{item.note}</span>
          </MenuLinkItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
