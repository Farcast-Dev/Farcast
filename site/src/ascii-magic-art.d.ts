// Types for the parts of ascii-magic-art (MIT, plain JavaScript) the hero uses.
declare module "ascii-magic-art/lib/kit.js" {
  export type Frame = { text: string; color: string };
  export class Grid {
    constructor(cols: number, rows: number);
    clear(ch?: string, co?: string): this;
    set(x: number, y: number, ch: string, co?: string): void;
    text(x: number, y: number, s: string, co?: string): void;
    hline(x0: number, x1: number, y: number, ch?: string, co?: string): void;
    vline(x: number, y0: number, y1: number, ch?: string, co?: string): void;
    box(x: number, y: number, w: number, h: number, style?: "light" | "heavy" | "double" | "round", co?: string): void;
    frame(): Frame;
  }
  export function palette(hexes: string[]): Record<string, string>;
  export const clamp: (v: number, a?: number, b?: number) => number;
}

declare module "ascii-magic-art/runtime/player.js" {
  export interface Piece {
    meta: { name: string; cols: number; rows: number; fps: number; palette: Record<string, string> };
    default: () => (t: number) => unknown;
  }
  // Draws the piece on a canvas after `pre`, at the pre's CSS font size; returns stop().
  export function play(pre: HTMLElement, piece: Piece, opts?: { still?: boolean; speed?: number; t0?: number; onFrame?: (frame: unknown, time: number) => void }): () => void;
}
