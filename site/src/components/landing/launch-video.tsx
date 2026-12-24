"use client";

import { Play, X } from "lucide-react";
import {
  MediaControlBar, MediaController, MediaFullscreenButton, MediaMuteButton,
  MediaPlayButton, MediaTimeDisplay, MediaTimeRange,
} from "media-chrome/react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { useRef, useState } from "react";

export function LaunchVideo() {
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const [open, setOpen] = useState(false);
  const reduced = useReducedMotion();

  function close() {
    player.current?.pause();
    setOpen(false);
  }

  return (
    <section aria-label="Farcast launch video" className="mx-auto max-w-landing px-5 pb-10 sm:px-8 sm:pb-14">
      <button
        type="button"
        aria-label="Play Farcast launch video"
        aria-describedby="launch-warning"
        aria-haspopup="dialog"
        className="group relative isolate flex w-full cursor-pointer flex-col items-center overflow-hidden rounded-2xl bg-[#061633] text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary sm:items-start sm:text-left"
        onClick={() => {
          dialog.current?.showModal();
          setOpen(true);
        }}
      >
        <img
          alt=""
          width={1600}
          height={900}
          className="absolute inset-x-0 top-0 -z-20 w-full object-cover motion-safe:transition-transform motion-safe:duration-700 motion-safe:group-hover:scale-105 sm:left-auto sm:h-full sm:w-[74%]"
          src="/farcast-launch.webp"
        />
        <span className="absolute inset-x-0 top-0 -z-10 aspect-video bg-linear-to-t from-[#061633] to-transparent to-45% sm:inset-0 sm:aspect-auto sm:bg-linear-to-r sm:from-30% sm:to-60%" />
        <span className="mt-[49%] flex flex-col items-center px-4 pb-8 sm:my-auto sm:items-start sm:px-[6%] sm:py-[5%]">
          <span className="text-[clamp(2rem,4vw,3.75rem)] leading-[1.04] font-semibold tracking-[-0.045em]">
            Farcast in <br className="hidden sm:block" />7 seconds.
          </span>
          <span className="mt-6 inline-flex h-12 items-center gap-2.5 rounded-full bg-white px-5 text-sm font-semibold text-[#061633] transition-colors group-hover:bg-blue-50">
            <Play aria-hidden className="size-4 fill-current" /> Watch launch video
          </span>
          <span id="launch-warning" className="mt-3 text-xs text-blue-100">Contains rapid flashes</span>
        </span>
      </button>
      <dialog
        ref={dialog}
        aria-label="Farcast launch video"
        className="fixed inset-0 m-auto h-dvh max-h-none w-full max-w-none bg-transparent backdrop:bg-transparent open:grid open:place-items-center"
        onCancel={(event) => { event.preventDefault(); close(); }}
      >
        <AnimatePresence onExitComplete={() => dialog.current?.close()}>
          {open && (
            <m.div
              className="absolute inset-0 grid place-items-center bg-background/90 backdrop-blur-lg"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              transition={{ duration: reduced ? 0 : 0.2 }}
              onClick={(event) => { if (event.target === event.currentTarget) close(); }}
            >
              <m.div
                className="relative aspect-video w-[min(94vw,160dvh,80rem)] overflow-hidden rounded-xl bg-black"
                initial={reduced ? false : { clipPath: "inset(40% 40% 40% 40%)" }}
                animate={{ clipPath: "inset(0% 0% 0% 0%)" }}
                exit={{ clipPath: "inset(40% 40% 40% 40%)" }}
                transition={{ duration: reduced ? 0 : 0.2, ease: "easeOut" }}
              >
                <MediaController style={{ width: "100%", height: "100%" }}>
                  <video ref={player} slot="media" aria-label="Farcast launch video" className="size-full" src="/farcast-launch.mp4" autoPlay playsInline />
                  <MediaControlBar className="flex w-full items-center bg-black/65 px-2 [--media-control-background:transparent]">
                    <MediaPlayButton className="size-11 shrink-0" />
                    <MediaTimeDisplay showDuration className="hidden sm:block" />
                    <MediaTimeRange className="min-w-0 flex-1 [--media-range-track-height:2px]" />
                    <MediaMuteButton className="size-11 shrink-0" />
                    <MediaFullscreenButton className="size-11 shrink-0" />
                  </MediaControlBar>
                </MediaController>
                <button type="button" aria-label="Close video" onClick={close} className="absolute top-2 right-2 grid size-11 cursor-pointer place-items-center rounded-full bg-black/60 text-white hover:bg-black/80">
                  <X aria-hidden size={20} />
                </button>
              </m.div>
            </m.div>
          )}
        </AnimatePresence>
      </dialog>
    </section>
  );
}
