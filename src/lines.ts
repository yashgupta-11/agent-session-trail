import { createReadStream } from 'node:fs';
import { defined } from './util.js';

/** One line of a JSONL file, or a note that it could not be read in full. */
export type LineItem =
  | { line: number; text: string }
  | { line: number; tooLong: number }
  | { line: number; readError: string };

export interface LineOptions {
  /**
   * Lines longer than this many bytes are skipped (reported, not buffered).
   * Claude Code inlines images and PDFs as base64, so single lines of tens of
   * megabytes are normal. Default 256 MiB.
   */
  maxLineBytes?: number;
  /** Read buffer size. Default 1 MiB. */
  highWaterMark?: number;
}

export const DEFAULT_MAX_LINE_BYTES = 256 * 1024 * 1024;

/**
 * Stream the lines of a file without loading it whole. Splits on "\n" only
 * (JSON text never contains a raw newline, and readline's extra split on a
 * lone "\r" or U+2028 would corrupt records). A trailing "\r" is removed.
 * Never throws: an I/O error ends the stream with a `readError` item.
 * `byteLimit` reads only the first that many bytes of the file (a Codex
 * fork's reference into its parent's rollout, adapters/codex-history.ts).
 */
export async function* readLines(file: string, options: LineOptions = {}, byteLimit?: number): AsyncGenerator<LineItem> {
  const max = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = 0; // bytes of the current over-long line, 0 when not skipping
  let line = 0;
  const finish = (): LineItem | undefined => {
    line++;
    if (skipping) {
      const n = skipping;
      skipping = 0;
      return { line, tooLong: n };
    }
    let buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, size);
    parts = [];
    size = 0;
    if (buf.length && buf[buf.length - 1] === 0x0d) buf = buf.subarray(0, buf.length - 1);
    return { line, text: buf.toString('utf8') };
  };
  try {
    if (byteLimit !== undefined && byteLimit <= 0) return;
    // `end` is inclusive.
    const stream = createReadStream(file, defined({ highWaterMark: options.highWaterMark ?? 1024 * 1024, end: byteLimit === undefined ? undefined : byteLimit - 1 }));
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl === -1 ? chunk.length : nl;
        const piece = chunk.subarray(start, end);
        if (skipping) skipping += piece.length;
        else if (size + piece.length > max) {
          skipping = size + piece.length;
          parts = [];
          size = 0;
        } else if (piece.length) {
          // Copy: the stream may reuse its buffer.
          parts.push(Buffer.from(piece));
          size += piece.length;
        }
        if (nl === -1) break;
        const item = finish();
        if (item) yield item;
        start = nl + 1;
      }
    }
    if (size || skipping) {
      const item = finish();
      if (item) yield item;
    }
  } catch (err) {
    yield { line: line + 1, readError: err instanceof Error ? err.message : String(err) };
  }
}
