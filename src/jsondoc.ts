import { readFile, stat } from 'node:fs/promises';
import { mtimeSettled } from './fsutil.js';
import { DEFAULT_MAX_LINE_BYTES } from './lines.js';

/**
 * Read one whole JSON document (agents that rewrite a JSON file per session
 * or per message). Never throws: a missing or unreadable file, a file over
 * the size cap and invalid JSON come back as a reason the adapter turns into
 * an `unknown` event.
 */
export async function readJsonDoc(file: string, maxBytes: number = DEFAULT_MAX_LINE_BYTES): Promise<JsonDoc> {
  const text = await readText(file, maxBytes);
  return typeof text === 'string' ? parseText(text) : text;
}

export type JsonDoc = { value: unknown } | JsonDocError;
type JsonDocError = { reason: 'read_error' | 'line_too_long' | 'invalid_json'; detail: string; raw?: string };

async function readText(file: string, maxBytes: number): Promise<string | JsonDocError> {
  try {
    const s = await stat(file);
    if (s.size > maxBytes) return { reason: 'line_too_long', detail: `${s.size} bytes` };
    return await readFile(file, 'utf8');
  } catch (err) {
    return { reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  }
}

function parseText(text: string): JsonDoc {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch (err) {
    return { reason: 'invalid_json', detail: err instanceof Error ? err.message : String(err), raw: text };
  }
}

/**
 * A reader for a small shared JSON file (an index that many sessions look
 * into) that keeps what `build` made of it in memory, so that reading many
 * sessions parses the file once. The returned function gives undefined when
 * the file cannot be stat'ed.
 *
 * Two ways a kept copy is reused, and why there are two:
 * - The file has settled (`mtimeSettled` in fsutil.ts held when it was read)
 *   and its size and mtime are still the same: reused without touching the
 *   file. Only then do size and mtime stand for the content.
 * - The file was written a moment ago (or is dated in the future, as on a
 *   share whose clock runs ahead). It can then be written again with the
 *   same size inside the same clock tick (an agent saving a session twice in
 *   a row does exactly that), so size and mtime prove nothing, and the copy
 *   is reused only when the file's text, read again, is the same text. A
 *   read and a string comparison cost a small fraction of a parse, which
 *   matters: a scan asks for the index once per session, and parsing a one
 *   megabyte index a thousand times took seconds where this takes a
 *   fraction of one.
 */
export function memoJsonDoc<T>(build: (doc: JsonDoc) => T, maxBytes: number = DEFAULT_MAX_LINE_BYTES): (file: string) => Promise<T | undefined> {
  const memo = new Map<string, { key: string; value: T; text?: string }>();
  return async (file) => {
    let key: string;
    let mtimeMs: number;
    try {
      const s = await stat(file);
      key = `${s.size}:${s.mtimeMs}`;
      mtimeMs = s.mtimeMs;
    } catch {
      return undefined;
    }
    const hit = memo.get(file);
    // `text` is kept only for a copy made while the file was unsettled.
    if (hit && hit.key === key && hit.text === undefined) return hit.value;
    // Taken before the read: a write that lands during or after it is later
    // than this moment, so it gets a newer mtime than a settled one.
    const startedAt = Date.now();
    const text = await readText(file, maxBytes);
    if (typeof text !== 'string') {
      // Not readable now: answer from the error, keep nothing, so the next call tries again.
      memo.delete(file);
      return build(text);
    }
    const settled = mtimeSettled(mtimeMs, startedAt);
    if (hit && hit.text === text) {
      if (settled) memo.set(file, { key, value: hit.value });
      return hit.value;
    }
    const value = build(parseText(text));
    memo.set(file, settled ? { key, value } : { key, value, text });
    return value;
  };
}
