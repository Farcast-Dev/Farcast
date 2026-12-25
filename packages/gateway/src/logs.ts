import type { LogPage } from "./provider.ts";

const MAX_HELD_LINE = 64 * 1024;
const PIECE = 64 * 1024;

export const GAP_MARKER = "[farcast: some output is missing here]\n";
const LONG_LINE_MARKER = "[farcast: a line longer than 64 KB was left out]\n";

export interface LineBuffer {
  /** Unredacted partial last line. It is never served. */
  hold: string;
  /** Drop everything up to the next line break. */
  skip: boolean;
}

/**
 * Releases only whole lines, so a secret split across pages is always redacted in one piece.
 * After a gap the first partial line is dropped, because it can be the unrecognisable end of a secret.
 */
export function takeLines(buffer: LineBuffer, page: Pick<LogPage, "text" | "gap">): LineBuffer & { text: string } {
  let { hold, skip } = buffer;
  let text = "";
  if (page.gap) {
    hold = "";
    skip = true;
    text = GAP_MARKER;
  }
  let pending = hold + page.text;
  if (skip) {
    const end = pending.search(/[\r\n]/);
    if (end === -1) return { hold: "", skip: true, text };
    pending = pending.slice(end + 1);
  }
  const cut = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r")) + 1;
  text += pending.slice(0, cut);
  hold = pending.slice(cut);
  if (hold.length <= MAX_HELD_LINE) return { hold, skip: false, text };
  return { hold: "", skip: true, text: text + LONG_LINE_MARKER };
}

export function flushLine(buffer: LineBuffer): string {
  return buffer.hold ? `${buffer.hold}\n` : "";
}

/** Splits text into database rows without cutting a surrogate pair. */
export function pieces(text: string): string[] {
  const result: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + PIECE, text.length);
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1] ?? "")) end--;
    result.push(text.slice(start, end));
    start = end;
  }
  return result;
}

export function lastLines(text: string, count: number): string {
  const lines = text.split("\n");
  const trailing = lines.at(-1) === "" ? 1 : 0;
  return lines.slice(-(count + trailing)).join("\n");
}
