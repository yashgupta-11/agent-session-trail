/**
 * Where Goose keeps sessions, and cheap discovery.
 *
 * Data folder (crates/goose/src/config/paths.rs): `$GOOSE_PATH_ROOT/data`
 * when that variable is an absolute path, else etcetera's
 * `choose_app_strategy` with author "Block" and app "goose". etcetera 0.11
 * uses its Xdg strategy on Linux and macOS (`$XDG_DATA_HOME/goose` when
 * XDG_DATA_HOME is absolute, else `~/.local/share/goose`) and its Windows
 * strategy on Windows (`%APPDATA%\Block\goose\data`, `APPDATA` defaulting to
 * `~\AppData\Roaming`). Older releases and other parsers also found
 * `~/Library/Application Support/goose`, `~/Library/Application
 * Support/Block/goose` and `~/.local/share/Block/goose`; every candidate
 * is probed on every OS, since a missing folder costs one failed stat.
 *
 * Inside it: `sessions/sessions.db` (SQLite, all sessions) and, from
 * releases before the database, one `sessions/<id>.jsonl` per session.
 * Goose imports those files into a new database once and leaves them in
 * place, so a JSONL file whose id is already in the database is a copy and
 * is skipped.
 */
import { basename, dirname, isAbsolute, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { envValue, homeOf, list, makeRef, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';
import { openDb } from '../sqlite.js';
import { num, str } from '../util.js';
import { sqlTime } from './goose-util.js';

export const DB_NAME = 'sessions.db';
/** A ref with this id stands for every session in the database (a bare database path, as `doctor --file` passes). */
export const ALL_SESSIONS = '*';

/** Goose data folders to probe, most specific first, without duplicates. */
export function gooseDataDirs(options: Pick<FindOptions, 'gooseDataDirs' | 'env' | 'home'> = {}): string[] {
  if (options.gooseDataDirs) return [...options.gooseDataDirs];
  const root = envValue(options, 'GOOSE_PATH_ROOT');
  if (root && isAbsolute(root)) return [join(root, 'data')];
  const home = homeOf(options);
  const out: string[] = [];
  const xdg = envValue(options, 'XDG_DATA_HOME');
  if (xdg && isAbsolute(xdg)) out.push(join(xdg, 'goose'));
  out.push(
    join(home, '.local', 'share', 'goose'),
    join(home, 'Library', 'Application Support', 'goose'),
    join(home, 'Library', 'Application Support', 'Block', 'goose'),
    join(home, '.local', 'share', 'Block', 'goose'),
    join(envValue(options, 'APPDATA') ?? join(home, 'AppData', 'Roaming'), 'Block', 'goose', 'data'),
  );
  return [...new Set(out)];
}

/** One ref per session in each database (file = the database), then legacy JSONL sessions the database lacks. */
export async function* findGoose(options: FindOptions): AsyncGenerator<SessionRef> {
  for (const dataDir of gooseDataDirs(options)) {
    const dir = join(dataDir, 'sessions');
    const entries = await list(dir);
    if (!entries.length) continue;
    const inDb = new Set<string>();
    if (entries.some((e) => e.file && e.name === DB_NAME)) {
      for (const ref of await dbRefs(join(dir, DB_NAME), options)) {
        inDb.add(ref.id);
        if (ref.ok) yield ref.ref;
      }
    }
    for (const e of entries) {
      if (!e.file || !e.name.endsWith('.jsonl')) continue;
      const id = e.name.slice(0, -'.jsonl'.length);
      if (inDb.has(id)) continue;
      const ref = await makeRef('goose', join(dir, e.name), id, {}, options.modifiedSince);
      if (ref) yield ref;
    }
  }
}

type DbRef = { id: string; ok: true; ref: SessionRef } | { id: string; ok: false };

/**
 * Sessions of one database from a small query on the `sessions` table (no
 * messages). The database's own mtime can lag behind recent writes, which
 * live in the `-wal` file, so a session's `updated_at` decides
 * `modifiedSince` and `modifiedAt`.
 */
async function dbRefs(file: string, options: FindOptions): Promise<DbRef[]> {
  let size = 0;
  let mtime: Date;
  try {
    const s = await stat(file);
    size = s.size;
    mtime = s.mtime;
  } catch {
    return [];
  }
  const db = await openDb(file);
  if (typeof db === 'string') {
    // Unreadable here (old Node, locked, corrupt): still list the database once, so `read` reports why.
    return [{ id: ALL_SESSIONS, ok: true, ref: { agent: 'goose', id: ALL_SESSIONS, file, size, modifiedAt: mtime.toISOString() } }];
  }
  try {
    const cols = db.columns('sessions');
    if (!cols.has('id')) return [];
    const pick = (c: string): string => (cols.has(c) ? c : `NULL AS ${c}`);
    const rows = db.all(`SELECT id, ${pick('parent_session_id')}, ${pick('session_type')}, ${pick('updated_at')}, ${pick('project_id')} FROM sessions ORDER BY id`);
    const out: DbRef[] = [];
    for (const r of rows) {
      const id = str(r.id) ?? (num(r.id) !== undefined ? String(r.id) : undefined);
      if (!id) continue;
      const parent = str(r.parent_session_id) || undefined;
      const sub = parent !== undefined || str(r.session_type) === 'sub_agent';
      const updated = sqlTime(r.updated_at);
      const modifiedAt = updated ?? mtime.toISOString();
      const skip = (sub && options.includeSubagents === false) || (options.modifiedSince && new Date(modifiedAt) < options.modifiedSince);
      if (skip) {
        out.push({ id, ok: false });
        continue;
      }
      const ref: SessionRef = { agent: 'goose', id, file, size, modifiedAt };
      if (str(r.project_id)) ref.project = str(r.project_id)!;
      if (parent) ref.parentSessionId = parent;
      if (sub) ref.subagent = {};
      out.push({ id, ok: true, ref });
    }
    return out;
  } catch {
    return [{ id: ALL_SESSIONS, ok: true, ref: { agent: 'goose', id: ALL_SESSIONS, file, size, modifiedAt: mtime.toISOString() } }];
  } finally {
    db.close();
  }
}

/** A bare database path reads every session in it; a JSONL path is one legacy session. */
export const gooseRefFor = (path: string): Promise<SessionRef> =>
  basename(path) === DB_NAME || path.endsWith('.db') ? refAt('goose', path, ALL_SESSIONS, {}) : refAt('goose', path, basename(path).replace(/\.jsonl$/, ''), {});

/**
 * `.../goose/sessions/sessions.db` (or `.jsonl`) under any of the default
 * data folders, and `<root>/data/sessions/...` under GOOSE_PATH_ROOT only when
 * the path names goose. A database elsewhere cannot be recognised from its
 * first bytes (every SQLite file starts the same), so pass `agent: 'goose'`.
 */
export const gooseClaims = (path: string): boolean => {
  if (!/[\\/]sessions[\\/](sessions\.db|[^\\/]+\.jsonl)$/.test(path)) return false;
  const data = dirname(dirname(path));
  return /[\\/]goose([\\/]data)?$/i.test(data);
};

/**
 * A legacy Goose JSONL file opens with the session metadata line: a bare
 * object with `working_dir` and Goose's own bookkeeping keys, and no `type`
 * (Claude Code, Codex and Qwen Code lines all carry `type`).
 */
export const gooseSniff = (head: string): boolean => {
  const first = head.split('\n').find((l) => l.trim()) ?? '';
  return (
    /^\s*\{/.test(first) &&
    /"working_dir"\s*:/.test(first) &&
    /"(extension_data|message_count|accumulated_total_tokens|description)"\s*:/.test(first) &&
    !/^\s*\{\s*"type"\s*:/.test(first)
  );
};
