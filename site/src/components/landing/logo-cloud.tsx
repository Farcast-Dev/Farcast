import type { LandingContent } from "./types";

type Logo = LandingContent["logos"]["items"][number];

const ICON = "pointer-events-none size-6 shrink-0 select-none md:size-7";

// One tool: its icon (both theme files are rendered, CSS shows the right one) and its name.
function LogoMark({ logo }: { logo: Logo }) {
  return (
    <span className="flex shrink-0 items-center gap-2.5">
      <img alt="" src={logo.icon} className={logo.darkIcon ? `${ICON} dark:hidden` : ICON} />
      {logo.darkIcon && <img alt="" src={logo.darkIcon} className={`${ICON} hidden dark:block`} />}
      <span className="text-[15px] font-medium tracking-tight whitespace-nowrap text-foreground md:text-lg">
        {logo.name}
      </span>
    </span>
  );
}

export function LogoCloud({ logos }: { logos: LandingContent["logos"] }) {
  return (
    <section aria-label={logos.title} className="mx-auto grid max-w-landing grid-cols-2 gap-y-6 px-5 py-10 font-sans sm:grid-cols-3 sm:px-8 lg:flex lg:justify-between lg:py-14">
      {logos.items.map((logo) => <LogoMark key={logo.name} logo={logo} />)}
    </section>
  );
}
