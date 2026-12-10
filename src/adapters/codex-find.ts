import { basename, join } from 'node:path';
import { homeOf, list, makeRef, refAt, visitOnce } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';

/** The Codex home directory that would be searched. */
export function codexHome(options: Pick<FindOptions, 'codexHome' | 'env' | 'home'> = {}): string {
  if (options.codexHome) return options.codexHome;
  const env = options.env ?? process.env;
  return env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : join(homeOf(options), '.codex');
}

/**
 * The session (thread) id in a rollout file name. Codex writes
 * `rollout-<YYYY-MM-DDThh-mm-ss>-<thread id>.jsonl`, and for a reverted
 * thread `rollout-<time>-<thread id>_<rollout id>.jsonl`, where the thread id
 * stays the session's and the rollout id names the new file; a rollout older
 * than seven days may be compressed to `.jsonl.zst` (codex-rs/rollout/src/
 * rollout_file_name.rs and compression.rs at rust-v0.174.0). The first id
 * after the time is the session.
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROLLOUT_NAME = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_${UUID})?\\.jsonl(?:\\.zst)?$`, 'i');
const ROLLOUT_ID = new RegExp(`(${UUID})\\.jsonl(?:\\.zst)?$`, 'i');
export const rolloutId = (name: string): string =>
  ROLLOUT_NAME.exec(name)?.[1] ?? ROLLOUT_ID.exec(name)?.[1] ?? name.replace(/^rollout-/, '').replace(/\.jsonl(\.zst)?$/, '');

/** A rollout Codex compressed with zstd; read through Node's zstd decoder where it has one (see codex.ts). */
export const isCompressedRollout = (path: string): boolean => path.toLowerCase().endsWith('.jsonl.zst');

/** Start of the detail of the one event a compressed rollout yields on a Node without zstd; `doctor` counts these as not read. */
export const COMPRESSED_NOT_READ = 'compressed rollout not read';

/**
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` and `archived_sessions/`,
 * as one list in file-name order.
 *
 * The order matters to usage. A fork's file holds copies of its parent's
 * model calls, and totals count each call the first time it is seen
 * (codex.ts, "Dedupe"); the parent's own lines carry the true time of each
 * call and a copy only an approximation, so the parent must be folded first.
 * A rollout's name starts with its creation time and a fork is always
 * created after its parent, so name order puts the parent first wherever
 * either file lies. Walking `sessions` and then `archived_sessions` did not:
 * an archived parent came after its live fork. The time in the name is local
 * time; the order can only go wrong for a fork made within the hour a clock
 * change repeats.
 *
 * A compressed rollout (`.jsonl.zst`) is left out when a plain file of the
 * same name (without `.zst`) is listed anywhere in the same home, whether
 * or not `modifiedSince` keeps the plain one. Both exist for a moment while
 * Codex compresses a rollout or turns one back into plain text to append to
 * it, and Codex itself prefers the plain file (`existing_rollout_path` in
 * codex-rs/rollout/src/compression.rs at rust-v0.174.0): the plain file is
 * the one that can still be newer.
 */
export async function* findCodex(options: FindOptions): AsyncGenerator<SessionRef> {
  const home = codexHome(options);
  const seen = new Set<string>();
  const plain = new Set<string>();
  const found: SessionRef[] = [];
  for await (const r of walk(join(home, 'sessions'), options.modifiedSince, 0, seen, plain)) found.push(r);
  if (options.includeArchived !== false) for await (const r of walk(join(home, 'archived_sessions'), options.modifiedSince, 0, seen, plain)) found.push(r);
  const refs = found.filter((r) => !isCompressedRollout(r.file) || !plain.has(basename(r.file).slice(0, -'.zst'.length)));
  // By name, then by path so that two files of one name (a copy left in both
  // folders) keep a fixed order. Compared as plain strings, like `list`.
  const key = (r: SessionRef): string => basename(r.file);
  refs.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  yield* refs;
}

async function* walk(dir: string, since: Date | undefined, depth: number, seen: Set<string>, plain: Set<string>): AsyncGenerator<SessionRef> {
  if (depth > 4 || !(await visitOnce(dir, seen))) return;
  for (const e of await list(dir)) {
    const path = join(dir, e.name);
    if (e.dir) yield* walk(path, since, depth + 1, seen, plain);
    else if (e.file && e.name.startsWith('rollout-') && (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.zst'))) {
      if (e.name.endsWith('.jsonl')) plain.add(e.name);
      const ref = await makeRef('codex', path, rolloutId(e.name), {}, since);
      if (ref) yield ref;
    }
  }
}

export const codexRefFor = (file: string): Promise<SessionRef> => refAt('codex', file, rolloutId(basename(file)), {});

/** Only Codex writes `.jsonl.zst` among the supported agents, and a compressed file cannot be sniffed by its text. */
export const codexClaims = (path: string): boolean => basename(path).startsWith('rollout-') || /[\\/]\.codex[\\/]/.test(path) || isCompressedRollout(path);

/** Codex rollouts open with session metadata (wrapped since mid-2025, bare before). */
const CODEX_START = /^\s*\{.*"type"\s*:\s*"(session_meta|response_item|event_msg|turn_context|compacted)"|^\s*\{"(id|record_type)"\s*:/;
export const codexSniff = (head: string): boolean => CODEX_START.test(head.split('\n').find((l) => l.trim()) ?? '');
