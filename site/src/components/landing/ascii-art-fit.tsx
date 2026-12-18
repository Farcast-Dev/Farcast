import { play, type Piece } from "ascii-magic-art/runtime/player.js";
import { useEffect, useRef } from "react";

// Monospace glyphs are about 0.602 of the font size wide, so a piece `cols` wide at font size `px` is
// cols × px × 0.602 wide. The font size follows the container's width (container query units), up to `maxSize`;
// the player reads it from CSS as it draws, so the art resizes without restarting.
const GLYPH_WIDTH = 0.602;

// An image laid over the art, placed by character cell so it scales with it.
export interface ArtOverlay {
  src: string;
  col: number;
  row: number;
  cells: number;
}

interface AsciiArtFitProps {
  piece: Piece;
  overlays?: ArtOverlay[];
  maxSize?: number;
  startAt: number;
  paused: boolean;
  zoomed: boolean;
}

export function AsciiArtFit({ piece, overlays = [], maxSize = 16, startAt, paused, zoomed }: AsciiArtFitProps) {
  const pre = useRef<HTMLPreElement>(null);
  const { cols, rows, name } = piece.meta;

  const time = useRef(startAt);
  useEffect(() => {
    const node = pre.current;
    if (!node) return;
    const draw = () => play(node, piece, {
      still: paused,
      t0: time.current,
      onFrame: (_, seconds) => { time.current = seconds; },
    });
    if (!paused) return draw();

    // The player stops measuring its canvas when paused.
    const observer = new ResizeObserver(() => draw());
    observer.observe(node.parentElement!);
    return () => observer.disconnect();
  }, [piece, paused, zoomed]);

  return (
    <div
      role="img"
      aria-label={`${name}, ASCII illustration`}
      className="relative mx-auto flex w-full items-center justify-center [container-type:inline-size]"
      // Holds the art's space before it draws, so the page does not shift.
      style={{ minWidth: zoomed ? cols * maxSize * GLYPH_WIDTH : undefined, maxWidth: cols * maxSize * GLYPH_WIDTH, aspectRatio: `${cols * GLYPH_WIDTH} / ${rows}` }}
    >
      <pre
        ref={pre}
        aria-hidden
        className="m-0 leading-none whitespace-pre"
        style={{
          fontFamily: 'Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace',
          fontSize: `min(${maxSize}px, calc(100cqw / ${cols * GLYPH_WIDTH}))`,
          // The panel behind it is dark in both themes.
          color: "var(--terminal-foreground)",
        }}
      />
      {overlays.map((logo) => (
        <img
          key={logo.src}
          src={logo.src}
          alt=""
          className="pointer-events-none absolute object-contain"
          style={{
            left: `${(logo.col / cols) * 100}%`,
            top: `${(logo.row / rows) * 100}%`,
            width: `${(logo.cells / cols) * 100}%`,
            height: `${(1 / rows) * 100}%`,
          }}
        />
      ))}
    </div>
  );
}
