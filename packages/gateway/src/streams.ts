/** Workers send Content-Length for a stream only when it comes from their FixedLengthStream. */
export function withKnownLength(stream: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const { FixedLengthStream } = globalThis as {
    FixedLengthStream?: new (length: number) => {
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
    };
  };
  if (!FixedLengthStream) return stream;
  const fixed = new FixedLengthStream(length);
  // A failure also breaks the readable side, so the request itself reports it.
  stream.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}
