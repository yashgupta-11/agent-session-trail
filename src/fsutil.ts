import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FindOptions } from './options.js';
import type { AgentId, SessionRef } from './schema.js';

/** The home folder default locations hang off: `options.home`, else the user's home. */
export function homeOf(options: Pick<FindOptions, 'home'>): string {
  return options.home ?? homedir();
}

/** The environment to read agent variables from. */
export function envOf(options: Pick<FindOptions, 'env'>): Record<string, string | undefined> {
  return options.env ?? process.env;
}

/** A trimmed, non-empty environment value, or undefined. */
export function envValue(options: Pick<FindOptions, 'env'>, name: string): string | undefined {
  const v = envOf(options)[name]?.trim();
  return v ? v : undefined;
}

/**
 * What a session's content is recognised by without reading it: see
 * Adapter.fingerprint.
 */
export interface Fingerprint {
  /** Sizes and modification times of the files behind the session, plus any index value that feeds it. Equal keys mean "not changed". */
  key: string;
  /**
   * The newest modification time among those files, in milliseconds since
   * the epoch. Whoever stores a result under `key` must first check it with
   * `mtimeSettled`; NaN (a time that could not be read) never passes.
   */
  newestMs: number;
}

/**
 * How long a file must have been left alone before its size and
 * modification time are trusted to identify its content.
 *
 * Size and mtime cannot tell two contents apart when a file is rewritten
 * with the same number of bytes inside one tick of the file system's clock:
 * the second write gets the same mtime as the first. Ticks are coarse on
 * real disks (2 s on FAT, 1 s on HFS+ and many network shares, 10 ms on
 * exFAT; Linux stamps with a cached kernel clock that moves every few
 * milliseconds even on ext4; and `SessionRef.modifiedAt` keeps milliseconds
 * only). Agents do rewrite files in place with the same size: a status
 * word swapped for another of equal length, a 13-digit timestamp replaced by
 * another.
 *
 * The rule (the one git uses for its index, "racy git"): a result read at
 * time T is remembered under (size, mtime) only when the mtime is older than
 * T by more than the coarsest tick. Any write after T then gets a later
 * mtime than the remembered one and is seen. A file modified more recently
 * than that is simply read again next time, until it has been quiet for the
 * window. Three seconds covers FAT's two.
 *
 * Not covered, because no check on size and mtime can cover it: a tool that
 * sets an old mtime back on purpose after changing the content (a restore
 * that keeps timestamps), and a network share whose clock is behind this
 * machine's by more than the window. A file dated in the future never
 * passes, so it is read every time, which is slow and correct.
 */
export const MTIME_SETTLE_MS = 3000;

/** Whether a file last modified at `mtimeMs` had been quiet for long enough at `now` for its size and mtime to stand for its content. */
export function mtimeSettled(mtimeMs: number, now: number = Date.now()): boolean {
  return mtimeMs < now - MTIME_SETTLE_MS;
}

/**
 * Fingerprint for a session stored in one file that only changes when the
 * file does: size and mtime as discovery saw them. Used to reuse cached
 * results; see Adapter.fingerprint.
 */
export async function fileFingerprint(ref: SessionRef): Promise<Fingerprint | undefined> {
  return ref.size > 0 ? { key: `${ref.size}:${ref.modifiedAt}`, newestMs: Date.parse(ref.modifiedAt) } : undefined;
}

/**
 * Fingerprint over several paths (a database and its `-wal`, a session
 * folder's files): size and mtime of each, "-" for a missing one. Undefined
 * when none exists.
 */
export async function pathsFingerprint(paths: readonly string[]): Promise<Fingerprint | undefined> {
  const parts: string[] = [];
  let newestMs = -Infinity;
  for (const p of paths) {
    try {
      const s = await stat(p);
      parts.push(`${s.size}:${s.mtimeMs}`);
      // Math.max would turn one unreadable time (NaN) into the answer, which
      // is what is wanted: such a fingerprint must never be trusted.
      newestMs = Math.max(newestMs, s.mtimeMs);
    } catch {
      parts.push('-');
    }
  }
  return newestMs === -Infinity ? undefined : { key: parts.join('|'), newestMs };
}

export interface DirEntry {
  name: string;
  /** A folder, or a symbolic link to one. */
  dir: boolean;
  /** A file, or a symbolic link to one. */
  file: boolean;
}

/** Directory entries sorted by name; [] when the folder is missing or unreadable. */
export async function list(dir: string): Promise<DirEntry[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const out: DirEntry[] = [];
    for (const e of entries) {
      if (e.isSymbolicLink()) {
        // People link project folders and session files into an agent's
        // folder (a projects folder on another disk, a shared history), and
        // `show <path>` reads through a link, so discovery follows links to
        // whatever they point at. A broken link, or one whose target cannot
        // be read, is skipped. Recursive walkers guard against link loops
        // with `visitOnce`.
        const s = await stat(join(dir, e.name)).catch(() => undefined);
        if (s) out.push({ name: e.name, dir: s.isDirectory(), file: s.isFile() });
      } else out.push({ name: e.name, dir: e.isDirectory(), file: e.isFile() });
    }
    // Sorted, so results (and first-seen de-duplication in stats) do not depend on the file system's order.
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

/**
 * True the first time a folder (by its real path) is seen in `seen`. A
 * recursive walk calls it before descending, so a link that points back at
 * an ancestor, or two links to one folder, cannot make it list the same
 * sessions again or recurse without end. A folder whose real path cannot be
 * read is not descended into.
 */
export async function visitOnce(dir: string, seen: Set<string>): Promise<boolean> {
  const real = await realpath(dir).catch(() => undefined);
  if (real === undefined || seen.has(real)) return false;
  seen.add(real);
  return true;
}

/** A SessionRef with size and mtime from the file system; undefined when missing or older than `since`. */
export async function makeRef(agent: AgentId, file: string, id: string, extra: Partial<SessionRef>, since?: Date): Promise<SessionRef | undefined> {
  try {
    const s = await stat(file);
    if (since && s.mtime < since) return undefined;
    return { agent, id, file, size: s.size, modifiedAt: s.mtime.toISOString(), ...extra };
  } catch {
    return undefined;
  }
}

/** Like makeRef, but always returns a ref (size 0, epoch mtime when the path cannot be read). */
export async function refAt(agent: AgentId, file: string, id: string, extra: Partial<SessionRef>): Promise<SessionRef> {
  return (await makeRef(agent, file, id, extra)) ?? { agent, id, file, size: 0, modifiedAt: new Date(0).toISOString(), ...extra };
}
