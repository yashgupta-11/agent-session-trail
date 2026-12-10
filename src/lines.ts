import { createReadStream } from 'node:fs';
import { pipeline, Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import { defined } from './util.js';

/**
 * Node's zstd decoder, where this Node has one. `zlib.createZstdDecompress`
 * arrived in Node 23.8.0 and 22.15.0 (marked experimental in the docs of
 * those lines, but it prints no ExperimentalWarning: checked on 22.15.0,
 * 22.23, 23.8.0, 24.23 and 26.14, so warnings.ts has nothing to hide for
 * it). Earlier lines, down to the 22.13 floor, have none; read through the
 * namespace so that a missing export is `undefined`, not a load error.
 */
const createZstdDecompress: typeof zlib.createZstdDecompress | undefined = (zlib as Partial<typeof zlib>).createZstdDecompress;

/** Whether this Node can decompress zstd (`.zst`) files: Node 22.15 or later on the 22 line, 23.8 or later. */
export const zstdAvailable = (): boolean => typeof createZstdDecompress === 'function';

/** Start of the read error `readLines` gives for a `.zst` file on a Node without a zstd decoder. */
export const ZSTD_MISSING = 'zstd is not available';

/** True for a file `readLines` decompresses: its name ends in `.zst`. */
export const isZstdFile = (file: string): boolean => file.toLowerCase().endsWith('.zst');

/**
 * The bytes of a file, decompressed when its name ends in `.zst`, cut after
 * `byteLimit` bytes (counted after decompression) when one is given. The
 * stream is destroyed when the caller stops early. Throws on I/O and
 * decompression errors, and on a `.zst` file when this Node has no decoder.
 */
export async function* fileChunks(file: string, highWaterMark: number, byteLimit?: number): AsyncGenerator<Buffer> {
  if (byteLimit !== undefined && byteLimit <= 0) return;
  if (!isZstdFile(file)) {
    // `end` is inclusive.
    yield* createReadStream(file, defined({ highWaterMark, end: byteLimit === undefined ? undefined : byteLimit - 1 })) as AsyncIterable<Buffer>;
    return;
  }
  if (!createZstdDecompress) throw new Error(`${ZSTD_MISSING} in Node ${process.versions.node}; reading .zst files needs Node 22.15 or later (23.8 or later on Node 23)`);
  // Only the bytes of the first frame reach the decoder, and the frame's
  // own structure is checked as it passes (ZstdFrame): Node 22 and 23 end a
  // cut or damaged frame quietly with whatever they decoded, often nothing,
  // and decode only the first of several frames, where Node 24 and later
  // fail on the first and decode them all. Checking here gives one result
  // on every Node: the first frame's text, then an error if the frame is
  // incomplete or anything follows it.
  const frame = new ZstdFrame();
  async function* framed(): AsyncGenerator<Buffer> {
    for await (const chunk of createReadStream(file, { highWaterMark }) as AsyncIterable<Buffer>) {
      const n = frame.take(chunk);
      if (n) yield chunk.subarray(0, n);
      if (frame.problem) return;
      if (n < chunk.length) {
        frame.problem = 'holds data after its zstd frame (only one frame is read)';
        return;
      }
    }
    frame.end();
  }
  // pipeline destroys both streams when either fails or the reader stops,
  // and passes a read error of the file on to the decoder's iterator.
  const out = pipeline(Readable.from(framed(), { objectMode: false }), createZstdDecompress({ chunkSize: Math.max(64, highWaterMark) }), () => {});
  let left = byteLimit ?? Infinity;
  try {
    for await (const chunk of out as AsyncIterable<Buffer>) {
      if (chunk.length >= left) {
        yield chunk.subarray(0, left);
        return;
      }
      left -= chunk.length;
      yield chunk;
    }
  } catch (err) {
    // The decoder's own error for a cut frame ("unexpected end of file") says less than the check.
    if (frame.problem) throw new Error(`zstd file ${frame.problem}`);
    throw err;
  }
  if (frame.problem) throw new Error(`zstd file ${frame.problem}`);
}

/**
 * Walks the structure of one zstd frame (RFC 8878, section 3.1.1) without
 * decoding it: magic number, frame header, then blocks, each a 3-byte
 * header (last-block flag, type, size) and its content, then the optional
 * 4-byte checksum. It only tells where the frame ends and whether it is
 * whole; the decoder checks the content. A Codex rollout is one frame from
 * zstd's stream encoder; a skippable frame, or any second frame, is
 * reported as a problem.
 */
class ZstdFrame {
  problem: string | undefined;
  private done = false;
  private stage: 'start' | 'header' | 'block' | 'body' | 'checksum' = 'start';
  /** Bytes still wanted for the header being collected. */
  private need = 5;
  private head: number[] = [];
  /** Bytes of block content or checksum still to pass. */
  private skip = 0;
  private last = false;
  private checksum = false;
  private seen = 0;

  /** How many bytes at the start of `chunk` belong to the frame; sets `problem` on a malformed frame. */
  take(chunk: Buffer): number {
    let i = 0;
    while (i < chunk.length && !this.done && this.problem === undefined) {
      if (this.stage === 'body' || this.stage === 'checksum') {
        const n = Math.min(this.skip, chunk.length - i);
        i += n;
        this.skip -= n;
        if (this.skip === 0) this.afterBody();
        continue;
      }
      this.head.push(chunk[i++]!);
      if (this.head.length === this.need) this.onHeader();
    }
    this.seen += i;
    return i;
  }

  /** The input ended. */
  end(): void {
    if (!this.done && this.problem === undefined) this.problem = this.seen ? `is cut short (${this.seen} bytes, inside its zstd frame)` : 'is empty';
  }

  private onHeader(): void {
    const h = this.head;
    this.head = [];
    if (this.stage === 'start') {
      if (h[0] !== 0x28 || h[1] !== 0xb5 || h[2] !== 0x2f || h[3] !== 0xfd) {
        this.problem = 'does not start with a zstd frame';
        return;
      }
      const fhd = h[4]!;
      if (fhd & 0x08) {
        this.problem = 'has a zstd frame header with its reserved bit set';
        return;
      }
      const single = (fhd & 0x20) !== 0;
      const fcs = [single ? 1 : 0, 2, 4, 8][fhd >> 6]!;
      const dict = [0, 1, 2, 4][fhd & 0x03]!;
      this.checksum = (fhd & 0x04) !== 0;
      const rest = (single ? 0 : 1) + dict + fcs;
      this.stage = rest ? 'header' : 'block';
      this.need = rest || 3;
    } else if (this.stage === 'header') {
      this.stage = 'block';
      this.need = 3;
    } else {
      const v = h[0]! | (h[1]! << 8) | (h[2]! << 16);
      this.last = (v & 1) === 1;
      const type = (v >> 1) & 3;
      if (type === 3) {
        this.problem = 'has a zstd block of the reserved type';
        return;
      }
      // An RLE block's content is one byte repeated `size` times.
      this.skip = type === 1 ? 1 : v >>> 3;
      this.stage = 'body';
      if (this.skip === 0) this.afterBody();
    }
  }

  private afterBody(): void {
    if (this.stage === 'checksum' || (this.last && !this.checksum)) {
      this.done = true;
    } else if (this.last) {
      this.stage = 'checksum';
      this.skip = 4;
    } else {
      this.stage = 'block';
      this.need = 3;
    }
  }
}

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
 * A file whose name ends in `.zst` is decompressed as it streams (Codex
 * rollouts, `.jsonl.zst`), and `byteLimit` then counts decompressed bytes;
 * on a Node without zstd (before 22.15) such a file gives one `readError`
 * starting with `ZSTD_MISSING`.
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
    for await (const chunk of fileChunks(file, options.highWaterMark ?? 1024 * 1024, byteLimit)) {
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
