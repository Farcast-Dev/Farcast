import { useState } from "react";
import { Pause, Play, ZoomIn, ZoomOut } from "lucide-react";
import type { Piece } from "ascii-magic-art/runtime/player.js";
import { Button } from "@/components/ui/button";
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion";
import { cn } from "@/lib/utils";
import { AsciiArtFit } from "./ascii-art-fit";
import * as compare from "./farcast-compare";
import * as followup from "./farcast-followup";
import * as logins from "./farcast-logins";
import * as tests from "./farcast-tests";
import { SectionHead } from "./section-head";
import type { BentoCard, LandingContent } from "./types";

interface CellProps {
  card: BentoCard;
  piece: Piece;
  startAt: number;
  wide?: boolean;
}

function Cell({ card, piece, startAt, wide }: CellProps) {
  const reduced = usePrefersReducedMotion();
  const [manualPause, setManualPause] = useState<boolean>();
  const [zoomed, setZoomed] = useState(false);
  const paused = manualPause ?? reduced;
  const playback = paused ? "Play" : "Pause";
  const zoom = zoomed ? "Fit to width" : "Zoom in";

  return (
    <article className={cn(
      "flex min-w-0 flex-col gap-5 rounded-2xl border border-neutral-200 bg-neutral-50 p-3 sm:gap-6 sm:p-5",
      wide && "lg:col-span-2",
    )}>
      <div className="px-1 pt-1 sm:px-2 sm:pt-2">
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-xl leading-tight font-semibold tracking-tight text-balance sm:text-2xl">{card.title}</h3>
          <div className="-mt-1 flex shrink-0 gap-1">
            <Button size="icon-lg" variant="ghost" aria-label={playback + " " + piece.meta.name} title={playback}
              onClick={() => setManualPause(!paused)}>
              {paused ? <Play /> : <Pause />}
            </Button>
            <Button size="icon-lg" variant="ghost" aria-label={zoom + " " + piece.meta.name} title={zoom}
              onClick={() => setZoomed(!zoomed)}>
              {zoomed ? <ZoomOut /> : <ZoomIn />}
            </Button>
          </div>
        </div>
        <p className="mt-2 max-w-[68ch] text-[0.9375rem] leading-relaxed text-pretty text-neutral-600 sm:text-base">{card.body}</p>
      </div>
      <div className="mt-auto overflow-x-auto rounded-xl bg-[#0b1120] p-2 ring-1 ring-neutral-950/10 sm:p-5">
        <AsciiArtFit piece={piece} startAt={startAt} paused={paused} zoomed={zoomed} maxSize={zoomed ? 20 : 16} />
      </div>
    </article>
  );
}

// What happens between start and ship, each step as an animated terminal: where your logins stay, a follow-up
// round trip, the same flaky test on main and on the picked attempt, and comparing the attempts before shipping one.
export function FeatureBento({ bento }: { bento: LandingContent["bento"] }) {
  const { guardrails, review, flaky, repo } = bento;
  return (
    <section
      id="features"
      aria-labelledby="features-title"
      className="mx-auto max-w-7xl scroll-mt-16 px-5 pt-14 font-inter sm:px-8 sm:pt-20"
    >
      <SectionHead id="features-title" title={bento.title} description={bento.description} />
      <div className="mt-8 grid grid-cols-1 gap-5 sm:mt-12 lg:grid-cols-2">
        <Cell card={guardrails} piece={logins} startAt={8} wide />
        <Cell card={review} piece={followup} startAt={12.5} />
        <Cell card={flaky} piece={tests} startAt={13} />
        <Cell card={repo} piece={compare} startAt={10.5} wide />
      </div>
    </section>
  );
}
