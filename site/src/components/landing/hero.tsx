import FoldText from "@/components/FoldText";
import { ArrowDown } from "lucide-react";
import { AsciiBackground } from "./ascii-background";
import { InstallCommand } from "./install-command";
import type { LandingContent } from "./types";

export function LandingHero({ content }: { content: LandingContent }) {
  const { hero } = content;
  return (
    <section id="top" aria-labelledby="landing-hero-title" className="relative isolate scroll-mt-16 overflow-hidden border-b border-neutral-200 font-inter">
      <div className="mx-auto max-w-landing px-5 pt-14 sm:px-8 lg:flex lg:min-h-[clamp(610px,74svh,800px)] lg:items-center lg:py-16">
        <div className="hero-copy max-w-xl lg:w-[48%]">
          <h1 id="landing-hero-title" className="text-[clamp(2.2rem,11vw,4.5rem)] leading-[1.01] font-semibold tracking-[-0.065em] lg:text-[clamp(3.5rem,5.6vw,4.75rem)]">
            <FoldText text={`${hero.title}\n${hero.subtitle}.`} duration={0.55} stagger={0.024} />
          </h1>
          <p className="mt-6 max-w-[29rem] text-base leading-relaxed text-pretty text-neutral-600 sm:text-lg">
            {hero.description}
          </p>
          <InstallCommand command={hero.install} />
          <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-1">
            <a className="group inline-flex min-h-11 items-center gap-2 text-sm font-medium hover:text-brand-deep" href={hero.secondary.href}>
              {hero.secondary.label}
              <ArrowDown aria-hidden size={16} className="motion-safe:transition-transform motion-safe:group-hover:translate-y-0.5" />
            </a>
            <p className="text-xs text-neutral-600">{hero.note}</p>
          </div>
        </div>
      </div>
      <div className="relative -z-10 mt-6 aspect-3/2 text-brand-deep sm:ml-auto sm:w-4/5 lg:absolute lg:right-0 lg:bottom-0 lg:mt-0 lg:w-[56%] lg:max-w-[920px] lg:mask-l-from-80% lg:mask-l-to-100%">
        <AsciiBackground />
      </div>
    </section>
  );
}
