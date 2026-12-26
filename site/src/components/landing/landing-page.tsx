import { CloudStats } from "./cloud-stats";
import { cn } from "@/lib/utils";
import { LandingFaq } from "./faq";
import { LandingFooter } from "./footer";
import { LandingHero } from "./hero";
import { LaunchVideo } from "./launch-video";
import { LandingNav } from "./nav";
import { FeatureBento } from "./feature-bento";
import { LogoCloud } from "./logo-cloud";
import type { LandingContent } from "./types";

export interface LandingPageProps {
  content: LandingContent;
  className?: string;
}

// The hero and install command, the tools it works with, what happens between start and ship as animated terminals,
// questions, and a closing call on the footer's dark ground.
export function LandingPage({ content, className }: LandingPageProps) {
  return (
    <div
      className={cn(
        "min-h-screen bg-background text-foreground selection:bg-primary/20 selection:text-foreground",
        className,
      )}
    >
      <LandingNav content={content} />
      <main>
        <LandingHero content={content} />
        <LogoCloud logos={content.logos} />
        <LaunchVideo />
        <CloudStats />
        <FeatureBento bento={content.bento} />
        <LandingFaq faq={content.faq} />
      </main>
      <LandingFooter name={content.name} closing={content.closing} footer={content.footer} />
    </div>
  );
}

