import { useEffect, useState } from "react";
import { BounceSidebar } from "@/components/ui/bounce-sidebar";
import { LandingFooter } from "@/components/landing/footer";
import { LandingNav } from "@/components/landing/nav";
import type { LandingContent } from "@/components/landing/types";
import type { TermsSection } from "@/content/terms";

interface TermsPageProps {
  content: LandingContent;
  title: string;
  html: string;
  sections: TermsSection[];
}

// Below the sticky header: a section counts as current once its heading passes this line.
const SPY_OFFSET = 120;

export function TermsPage({ content, title, html, sections }: TermsPageProps) {
  const [active, setActive] = useState(0);

  useEffect(() => {
    const headings = sections.map((s) => document.getElementById(s.id));
    const update = () => {
      let current = 0;
      headings.forEach((el, i) => {
        if (el && el.getBoundingClientRect().top <= SPY_OFFSET) current = i;
      });
      setActive(current);
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, [sections]);

  return (
    <div className="min-h-screen bg-background text-foreground selection:bg-primary/20 selection:text-foreground">
      <LandingNav content={content} homeHref="/" />
      <div className="mx-auto flex max-w-7xl gap-12 px-5 py-12 font-sans sm:px-8 sm:py-16">
        <aside className="hidden w-56 shrink-0 lg:block">
          <nav aria-label="Contents" className="sticky top-28">
            <p className="mb-3 pl-6 text-xs font-medium tracking-[0.14em] text-muted-foreground uppercase">Contents</p>
            <BounceSidebar
              value={active}
              onChange={setActive}
              items={sections.map((s) => ({ label: s.label, href: `#${s.id}` }))}
            />
          </nav>
        </aside>
        <main className="min-w-0 max-w-3xl flex-1">
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">{title}</h1>
          <p className="mt-3 text-base text-muted-foreground">What leaves your machine, who can access it and when charges may apply.</p>
          {/* html is docs/terms-of-service.md from this repo, rendered by marked at build time; no user input reaches it. */}
          {/* react-doctor-disable-next-line react-doctor/dangerous-html-sink */}
          <article className="terms-prose mt-10" dangerouslySetInnerHTML={{ __html: html }} />
        </main>
      </div>
      <LandingFooter name={content.name} closing={content.closing} footer={content.footer} />
    </div>
  );
}
