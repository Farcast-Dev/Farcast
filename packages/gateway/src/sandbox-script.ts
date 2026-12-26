import { ProviderError, type LogPage } from "./provider.ts";

/**
 * Shell scripts for a provider that cannot keep a command's output and result itself. They need only what
 * dash and BusyBox have. Each process has a directory that holds both, and the directory also makes a late
 * duplicate start a no-op.
 *
 * Arguments of RUN: directory, limit in seconds, working directory, command.
 * The pipe is there because a command that opens /dev/stdout again would truncate a plain file. The command
 * runs in the foreground, because a shell makes background jobs ignore SIGINT, and in its own session, so
 * that its `kill 0` does not reach this script. Without `setsid` in the image, only the second protection is
 * missing. Its input is empty.
 */
export const RUN = `d=$1
mkdir -p "\${d%/*}" && mkdir "$d" && mkfifo "$d/pipe" || exit 125
cat <"$d/pipe" >"$d/log" &
reader=$!
( sleep "$2" && : >"$d/timeout" && p=$(cat "$d/pid") && { kill -9 "-$p" || kill -9 "$p"; } ) &
timer=$!
session=setsid
command -v setsid >/dev/null || session=
$session /bin/sh -c 'echo $$ >"$1/pid"; cd "$2" && exec /bin/sh -c "$3"' sh "$d" "$3" "$4" </dev/null >"$d/pipe" 2>&1
code=$?
kill "$timer"
trap : USR1
( sleep 2; kill -USR1 $$ ) &
grace=$!
wait "$reader"
kill "$grace"
[ -e "$d/timeout" ] && code=timeout
echo "$code" >"$d/result"`;

export const READ_RESULT = `if [ -s "$1/result" ]; then cat "$1/result"; elif [ -d "$1" ]; then echo none; else echo absent; fi`;
/** Arguments: directory, first byte counted from 1, page size. Prints the log's size, then the page. */
export const READ_LOG = `f=$1/log
[ -f "$f" ] || { echo absent; exit; }
wc -c <"$f"
tail -c "+$2" "$f" | head -c "$3"`;
export const LOG_PAGE_BYTES = 1024 * 1024;

export function processDirectory(name: string): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(name)) throw new ProviderError("rejected", "The process name is not valid.");
  // Not in /tmp, which builds sometimes empty.
  return `/var/lib/farcast/${name}`;
}

/** The byte offset in a cursor. A cursor never points into a character, so any instance can continue from it. */
export function logOffset(cursor: string | null): number {
  if (cursor === null) return 0;
  if (!/^\d{1,15}$/.test(cursor)) throw new ProviderError("rejected", "The log position is not valid.");
  return Number(cursor);
}

/** Reads the answer of READ_LOG. Null when the page is incomplete. */
export function logPage(head: string, rest: Uint8Array, offset: number): LogPage | null {
  const size = /^\d+$/.test(head) ? Number(head) : -1;
  if (size < 0 || rest.byteLength < Math.min(LOG_PAGE_BYTES, size - offset)) return null;
  const whole = rest.subarray(0, completeUtf8(rest));
  const next = offset + whole.byteLength;
  return {
    text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(whole),
    cursor: String(next),
    more: whole.byteLength > 0 && next < size,
    gap: false,
  };
}

/** How many bytes remain when a character that is cut off at the end is left for the next page. */
function completeUtf8(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.byteLength); back += 1) {
    const byte = bytes[bytes.byteLength - back] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? bytes.byteLength - back : bytes.byteLength;
  }
  return bytes.byteLength;
}
