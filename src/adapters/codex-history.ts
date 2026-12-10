/**
 * Codex rollouts that hold their history by reference (`history_base`).
 *
 * What Codex writes (openai/codex at rust-v0.174.0: protocol/src/protocol.rs
 * HistoryPosition and SessionMeta; rollout/src/ordinal.rs;
 * thread-store/src/local/rollout_lineage.rs and rollout_lineage/walk.rs;
 * thread-store/src/local/model_context.rs; core/src/session/mod.rs
 * ForkPersistence::Referenced). A thread whose history mode is "paginated"
 * numbers every rollout line (`ordinal` on the line, the session_meta first).
 * A fork of such a thread, and a thread rewound with `thread/revert`, can be
 * written as a new rollout whose session_meta carries
 * `history_base: { thread_id, end_ordinal_exclusive, end_byte_offset }`
 * instead of copies of the earlier records. `thread_id` names a rollout, not
 * necessarily a thread: the uuid at the end of a rollout file name (a
 * reverted thread's later rollout is `rollout-<time>-<thread>_<rollout>.jsonl`).
 * The new rollout's own lines are numbered on from `end_ordinal_exclusive`,
 * its session_meta taking that number. The history the session continues is
 * the referenced rollout's lines from just after its session_meta up to, not
 * including, `end_ordinal_exclusive`, then the new rollout's own lines. A
 * referenced rollout can itself hold a `history_base`; the chain is followed
 * to a rollout that holds none. Codex refuses a chain with a cycle, a
 * referenced rollout it cannot find, a cut at ordinal 0, and a cut past the
 * end of the referenced file. The file is written first, so a fork made
 * within the same second as its parent sorts after it (file names start
 * with the creation time) and a revert after the original.
 *
 * How the cut is found. Lines that carry ordinals are cut by ordinal: a
 * rewrite of a rollout (Codex's own migration, a canonicalizer) keeps the
 * ordinals but can change byte lengths, so the recorded byte offset can go
 * stale (siteboon/claudecodeui PR 1810 found the same). Lines without
 * ordinals are cut at `end_byte_offset`, which must fall at the end of a
 * line. Every link of the chain is checked before any of it is used: the
 * file is found, starts with session metadata, and reaches the cut with no
 * missing ordinal. A link that fails leaves the session with its own lines
 * only and one problem to report (`HISTORY_NOT_READ`), never a partial
 * history.
 *
 * Not followed: `attached_thread` forks, whose inherited part Codex leaves
 * out of its history pages, are read with that part all the same (it is
 * marked, so a reader can leave it out), and Codex's state database, which
 * it asks first for where a rollout lives; this reader searches the rollout
 * folders by file name.
 */
import { stat, open } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { list, visitOnce } from '../fsutil.js';
import { fileChunks, isZstdFile, readLines, zstdAvailable, type LineOptions } from '../lines.js';
import { isObj, num, obj, str, type Obj } from '../util.js';

/** Start of the detail of the event a rollout yields when its referenced history could not be read; `doctor` counts these. */
export const HISTORY_NOT_READ = 'referenced history not read';

/** A chain deeper than this is treated as broken; Codex itself has no limit, but each link is a fork or a revert. */
const MAX_DEPTH = 256;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A `history_base` value, checked. */
export interface HistoryPosition {
  /** The referenced rollout's id (`thread_id` in the record). */
  rolloutId: string;
  endOrdinal?: number;
  endByte?: number;
}

/** One referenced rollout and the part of it the session inherits. */
export interface HistorySegment {
  file: string;
  /** The session id in the rollout's own session_meta. */
  sessionId: string;
  /** Inherit lines with an ordinal below this one (rollouts whose lines carry ordinals). */
  endOrdinal?: number;
  /** Inherit the first this many bytes (rollouts without ordinals). */
  endByte?: number;
}

const count = (v: unknown): number | undefined => {
  const n = num(v);
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

/** Read a `history_base` value; a string says what is wrong with it. */
export function historyPosition(v: unknown): HistoryPosition | string {
  const o = obj(v);
  const id = str(o?.thread_id);
  if (!o || id === undefined || !UUID.test(id)) return 'history_base does not name a rollout';
  const endOrdinal = count(o.end_ordinal_exclusive);
  const endByte = count(o.end_byte_offset);
  if (!endOrdinal && !endByte) return `history_base into ${id} has no usable end`;
  const out: HistoryPosition = { rolloutId: id.toLowerCase() };
  if (endOrdinal) out.endOrdinal = endOrdinal;
  if (endByte) out.endByte = endByte;
  return out;
}

/**
 * The rollout id of a rollout file: the uuid that ends its name (for a
 * reverted thread's later rollout, the second of its two uuids).
 */
export function rolloutFileId(file: string): string | undefined {
  return /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i.exec(basename(file))?.[1]?.toLowerCase();
}

/** The Codex home a rollout lies in: the folder holding its `sessions` or `archived_sessions` folder, when the path shows one. */
function homeOf(file: string): string | undefined {
  const parts = dirname(file).split(/[\\/]/);
  for (let i = parts.length - 1; i > 0; i--) {
    if (parts[i] === 'sessions' || parts[i] === 'archived_sessions') return parts.slice(0, i).join(sep) || sep;
  }
  return undefined;
}

/**
 * Where the rollout with this id lies: first the folder of the file that
 * references it (a fork made the same day), then every rollout folder of
 * the same Codex home. A plain file anywhere wins over a compressed one, as
 * in Codex (`existing_rollout_path`, codex-rs/rollout/src/compression.rs);
 * a compressed one is returned as `file` only when this Node can
 * decompress it, else as `compressed`.
 */
async function findRollout(from: string, id: string): Promise<{ file?: string; compressed?: string }> {
  const matches = (name: string): boolean => {
    const lower = name.toLowerCase();
    return lower.startsWith('rollout-') && (lower.endsWith(`-${id}.jsonl`) || lower.endsWith(`_${id}.jsonl`) || lower.endsWith(`-${id}.jsonl.zst`) || lower.endsWith(`_${id}.jsonl.zst`));
  };
  let compressed: string | undefined;
  const pick = (dir: string, names: string[]): string | undefined => {
    for (const name of names) {
      if (!matches(name)) continue;
      if (name.endsWith('.zst')) compressed ??= join(dir, name);
      else return join(dir, name);
    }
    return undefined;
  };
  const near = pick(dirname(from), (await list(dirname(from))).filter((e) => e.file).map((e) => e.name));
  if (near) return { file: near };
  const home = homeOf(from);
  if (home !== undefined) {
    const seen = new Set<string>();
    const walk = async (dir: string, depth: number): Promise<string | undefined> => {
      if (depth > 4 || !(await visitOnce(dir, seen))) return undefined;
      const entries = await list(dir);
      const here = pick(dir, entries.filter((e) => e.file).map((e) => e.name));
      if (here) return here;
      for (const e of entries) {
        if (!e.dir) continue;
        const found = await walk(join(dir, e.name), depth + 1);
        if (found) return found;
      }
      return undefined;
    };
    for (const sub of ['sessions', 'archived_sessions']) {
      const found = await walk(join(home, sub), 0);
      if (found) return { file: found };
    }
  }
  if (compressed === undefined) return {};
  return zstdAvailable() ? { file: compressed } : { compressed };
}

/** The first record of a file, parsed, or a reason it cannot be read. */
async function firstRecord(file: string, options: LineOptions): Promise<Obj | string> {
  for await (const item of readLines(file, options)) {
    if ('readError' in item) return `cannot be read (${item.readError})`;
    if ('tooLong' in item) return 'starts with a line over the size limit';
    if (!item.text.trim()) continue;
    try {
      const rec: unknown = JSON.parse(item.text);
      return isObj(rec) ? rec : 'does not start with a JSON object';
    } catch {
      return 'does not start with valid JSON';
    }
  }
  return 'is empty';
}

/**
 * Check that the lines numbered `from` up to `endOrdinal` are all in the
 * file, in order. Repeated or lower numbers are skipped, as Codex skips them;
 * a number missing before the end is a gap, and a file that stops early is
 * too short.
 */
async function checkOrdinals(file: string, from: number, endOrdinal: number, options: LineOptions): Promise<string | undefined> {
  let next = from;
  if (next >= endOrdinal) return undefined;
  for await (const item of readLines(file, options)) {
    if ('readError' in item) return `cannot be read (${item.readError})`;
    if (!('text' in item) || !item.text.trim()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(item.text);
    } catch {
      continue;
    }
    const ordinal = isObj(rec) ? count(rec.ordinal) : undefined;
    if (ordinal === undefined || ordinal < next) continue;
    if (ordinal > next) return `is missing record ${next}, before the reference point ${endOrdinal}`;
    if (++next >= endOrdinal) return undefined;
  }
  return `ends at record ${next - 1}, before the reference point ${endOrdinal}`;
}

/** True when the byte just before `offset` ends a line. */
async function endsLineAt(file: string, offset: number): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(1);
    const { bytesRead } = await handle.read(buf, 0, 1, offset - 1);
    return bytesRead === 1 && buf[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

/**
 * The file's size, and whether the byte just before `offset` ends a line.
 * The offset counts bytes of the plain text, so for a compressed rollout
 * both come from decompressing it up to the offset (the size is then at
 * most `offset`, which is all the caller compares); for a plain file from
 * `stat` and one read.
 */
async function sizeAndEnd(file: string, offset: number, options: LineOptions): Promise<{ size: number; endsLine: boolean }> {
  if (!isZstdFile(file)) {
    const size = (await stat(file)).size;
    return { size, endsLine: size >= offset && (await endsLineAt(file, offset)) };
  }
  let size = 0;
  let last = -1;
  for await (const chunk of fileChunks(file, options.highWaterMark ?? 1024 * 1024, offset)) {
    if (!chunk.length) continue;
    size += chunk.length;
    last = chunk[chunk.length - 1]!;
  }
  return { size, endsLine: size >= offset && last === 0x0a };
}

/**
 * Follow a rollout's `history_base` to every rollout it inherits from and
 * check each part. Returns the parts oldest first, or what went wrong.
 * Never throws.
 */
export async function resolveHistory(file: string, base: unknown, options: LineOptions = {}): Promise<{ segments: HistorySegment[] } | { problem: string }> {
  try {
    return await resolve(file, base, options);
  } catch (err) {
    return { problem: err instanceof Error ? err.message : String(err) };
  }
}

async function resolve(file: string, base: unknown, options: LineOptions): Promise<{ segments: HistorySegment[] } | { problem: string }> {
  const segments: HistorySegment[] = [];
  const own = rolloutFileId(file);
  const seen = new Set<string>(own === undefined ? [] : [own]);
  let from = file;
  let raw = base;
  for (let depth = 0; ; depth++) {
    const pos = historyPosition(raw);
    if (typeof pos === 'string') return { problem: pos };
    if (depth >= MAX_DEPTH) return { problem: `more than ${MAX_DEPTH} rollouts reference each other` };
    if (seen.has(pos.rolloutId)) return { problem: `rollout ${pos.rolloutId} is referenced twice in one chain (a cycle)` };
    seen.add(pos.rolloutId);
    const found = await findRollout(from, pos.rolloutId);
    if (found.file === undefined) {
      return { problem: found.compressed !== undefined ? `rollout ${pos.rolloutId} is compressed (.jsonl.zst) and Node ${process.versions.node} has no zstd decoder (Node 22.15 or later (23.8 or later on Node 23) has one)` : `rollout ${pos.rolloutId} was not found` };
    }
    const header = await firstRecord(found.file, options);
    if (typeof header === 'string') return { problem: `rollout ${pos.rolloutId} ${header}` };
    const meta = str(header.type) === 'session_meta' ? obj(header.payload) : undefined;
    const sessionId = str(meta?.id);
    if (!meta || sessionId === undefined) return { problem: `rollout ${pos.rolloutId} does not start with session metadata` };
    const headerOrdinal = count(header.ordinal);
    const segment: HistorySegment = { file: found.file, sessionId };
    if (headerOrdinal !== undefined) {
      if (pos.endOrdinal === undefined) return { problem: `the reference into rollout ${pos.rolloutId} gives no record number` };
      if (pos.endOrdinal < headerOrdinal) return { problem: `the reference point ${pos.endOrdinal} lies before rollout ${pos.rolloutId} begins (record ${headerOrdinal})` };
      const gap = await checkOrdinals(found.file, headerOrdinal + 1, pos.endOrdinal, options);
      if (gap !== undefined) return { problem: `rollout ${pos.rolloutId} ${gap}` };
      segment.endOrdinal = pos.endOrdinal;
    } else {
      if (pos.endByte === undefined) return { problem: `the reference into rollout ${pos.rolloutId} gives no byte offset, and its lines carry no record numbers` };
      const { size, endsLine } = await sizeAndEnd(found.file, pos.endByte, options);
      if (size < pos.endByte) return { problem: `rollout ${pos.rolloutId} is ${size} bytes, shorter than the reference point ${pos.endByte}` };
      if (!endsLine) return { problem: `the reference point ${pos.endByte} is not the end of a line in rollout ${pos.rolloutId}` };
      segment.endByte = pos.endByte;
    }
    segments.unshift(segment);
    if (meta.history_base === undefined || meta.history_base === null) return { segments };
    from = found.file;
    raw = meta.history_base;
  }
}
