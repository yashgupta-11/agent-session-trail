/**
 * Where Cursor keeps history, and cheap discovery. Sources: codeburn
 * src/providers/cursor.ts, cursor-agent.ts and src/editor-data-dir.ts at
 * 60f2bee6; jazzyalex/agent-sessions CursorChatMetaReader.swift,
 * CursorSessionDiscovery.swift and CursorSessionParser.swift at 387c34ad.
 *
 * IDE chats (Composer): one global SQLite database per user folder,
 * `<user dir>/User/globalStorage/state.vscdb`. The user folder is
 * `~/Library/Application Support/Cursor` on macOS, `$XDG_CONFIG_HOME/Cursor`
 * (default `~/.config/Cursor`) on Linux and `%APPDATA%\Cursor` (default
 * `~\AppData\Roaming\Cursor`) on Windows (codeburn editor-data-dir.ts,
 * docs/providers/cursor.md). Every candidate is probed on every OS: a missing
 * folder costs one failed stat. One ref per conversation: `file` is the
 * database, `id` the composer id.
 *
 * Agent CLI and Agents Window: `~/.cursor` (codeburn cursor-agent.ts
 * L87-91; no variable moves it that either parser knows of; Windows path
 * unverified there too). Transcripts under
 * `projects/<slug>/agent-transcripts/`: `<id>/<id>.jsonl` (current),
 * `<id>/subagents/<sub>.jsonl`, and flat `<id>.jsonl` or legacy `<id>.txt`;
 * `projects/agent-transcripts/` directly for sessions with no folder open
 * (codeburn cursor-agent.ts L177-239, L901-918, its `workspace-less`
 * fixture). Per-session metadata in `chats/<hash>/<id>/store.db`, where the
 * hash is the MD5 of the workspace path (jazzyalex/agent-sessions
 * CursorChatMetaReader.swift L71-80). A store whose session has a
 * transcript is that transcript's metadata, not a second session (codeburn
 * cursor-agent.ts L716-734).
 *
 * IDE agent chats also write CLI-style transcripts and stores under the same
 * id as their composer (codeburn cursor-agent.ts L736-756 and
 * docs/providers/cursor-agent.md). The IDE record is richer (model, per
 * message times, token fields), so a transcript or store whose id is a
 * composer in a discovered IDE database is skipped: each chat is listed once.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envValue, homeOf, list, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';
import { openDb, type Db } from '../sqlite.js';
import { arr, defined, isObj, num, obj, str, toIso, tryJson } from '../util.js';
import { WORKSPACE_COMPOSER_KEYS } from './cursor-catalog.js';

export const IDE_DB = 'state.vscdb';
export const STORE_DB = 'store.db';
/** A ref with this id stands for every conversation in the database (a bare database path, as `doctor --file` passes). */
export const ALL_SESSIONS = '*';
const COMPOSER_PREFIX = 'composerData:';
const BUBBLE_PREFIX = 'bubbleId:';

/** Cursor user folders to probe (each holding `User/globalStorage/state.vscdb`), without duplicates. */
export function cursorUserDirs(options: Pick<FindOptions, 'cursorUserDirs' | 'env' | 'home'> = {}): string[] {
  if (options.cursorUserDirs) return [...options.cursorUserDirs];
  const home = homeOf(options);
  return [
    ...new Set([
      join(home, 'Library', 'Application Support', 'Cursor'),
      join(envValue(options, 'XDG_CONFIG_HOME') ?? join(home, '.config'), 'Cursor'),
      join(envValue(options, 'APPDATA') ?? join(home, 'AppData', 'Roaming'), 'Cursor'),
    ]),
  ];
}

/** The Agent CLI and Agents Window folder (holding `projects/` and `chats/`). */
export function cursorHome(options: Pick<FindOptions, 'cursorHome' | 'home'> = {}): string {
  return options.cursorHome ?? join(homeOf(options), '.cursor');
}

export const ideDbOf = (userDir: string): string => join(userDir, 'User', 'globalStorage', IDE_DB);
/** The user folder of a global database path (`<user dir>/User/globalStorage/state.vscdb`). */
export const userDirOf = (db: string): string => dirname(dirname(dirname(db)));

// ---------------------------------------------------------------------------
// Database values

/**
 * A `cursorDiskKV` or `ItemTable` value as JSON. Values are JSON text,
 * sometimes stored with BLOB affinity; codeburn also accepts SQLite JSONB
 * (cursor-real-tokens.test.ts "reads a bubble stored as JSONB"), which
 * SQLite itself converts back to text. Undefined when it is none of these.
 */
export function jsonValue(db: Db, v: unknown): unknown {
  if (typeof v === 'string') return tryJson(v);
  if (!(v instanceof Uint8Array)) return undefined;
  let i = 0;
  while (i < v.length && (v[i] === 0x20 || v[i] === 0x09 || v[i] === 0x0a || v[i] === 0x0d)) i++;
  if (v[i] === 0x7b || v[i] === 0x5b) return tryJson(new TextDecoder().decode(v));
  try {
    const j = db.all('SELECT CASE WHEN json_valid(?, 8) THEN json(?) END AS j', v, v)[0]?.j;
    return typeof j === 'string' ? tryJson(j) : undefined;
  } catch {
    return undefined;
  }
}

/** A value as text for keeping it raw when it is not JSON. */
export function rawText(v: unknown): unknown {
  return v instanceof Uint8Array ? new TextDecoder().decode(v) : v;
}

/**
 * Whether `cursorDiskKV` has an index led by `key`. Every seek below relies
 * on it; without one each would scan the whole table, so they are skipped.
 * VS Code declares its tables `key TEXT UNIQUE ON CONFLICT REPLACE`, which
 * creates one (Inference: Cursor's `cursorDiskKV` is declared the same way;
 * codeburn's tests declare it either that way or as PRIMARY KEY).
 */
export function hasKeyIndex(db: Db): boolean {
  try {
    for (const ix of db.all("PRAGMA index_list('cursorDiskKV')")) {
      const first = db.all(`PRAGMA index_info('${String(ix.name).replace(/'/g, "''")}')`)[0];
      if (first && first.name === 'key') return true;
    }
  } catch {
    // treat as no index
  }
  return false;
}

/** The next key at or after `from` (or strictly after, with `strict`) below `below`, by index seek. */
function nextKey(db: Db, from: string, below: string | null, strict = false): string | undefined {
  const op = strict ? '>' : '>=';
  const sql = below === null
    ? `SELECT key FROM cursorDiskKV WHERE key ${op} ? ORDER BY key LIMIT 1`
    : `SELECT key FROM cursorDiskKV WHERE key ${op} ? AND key < ? ORDER BY key LIMIT 1`;
  const row = below === null ? db.all(sql, from)[0] : db.all(sql, from, below)[0];
  return typeof row?.key === 'string' ? row.key : undefined;
}

const MAX_PREFIXES = 200;

/**
 * Distinct key prefixes (up to and including the first colon; a key with no
 * colon is its own prefix), found by seeking past each one, so the cost is
 * one index seek per prefix, not a scan. Capped; `truncated` says so.
 */
export function keyPrefixes(db: Db): { prefixes: string[]; truncated: boolean } {
  const prefixes: string[] = [];
  let k = nextKey(db, '', null);
  while (k !== undefined) {
    if (prefixes.length >= MAX_PREFIXES) return { prefixes, truncated: true };
    const colon = k.indexOf(':');
    if (colon >= 0) {
      prefixes.push(k.slice(0, colon + 1));
      k = nextKey(db, k.slice(0, colon) + ';', null);
    } else {
      prefixes.push(k);
      k = nextKey(db, k, null, true);
    }
  }
  return { prefixes, truncated: false };
}

const MAX_GROUPS = 1_000_000;

/**
 * Every conversation in the database: composers with a `composerData` row,
 * and groups of `bubbleId:<id>:` rows whose id has none. Bubble groups are
 * found by seeking past each id, one index seek per conversation. codeburn
 * shows keys whose id holds a newline (`bubbleId:task-call_x\nfc_y:<uuid>`,
 * cursor.ts L270-289) and calls them tool-call sub-composer rows; they are
 * kept as conversations of their own rather than dropped.
 */
export function conversationIds(db: Db): { composers: string[]; orphans: string[] } {
  const composers = db
    .all('SELECT key FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key', COMPOSER_PREFIX, 'composerData;')
    .map((r) => (typeof r.key === 'string' ? r.key.slice(COMPOSER_PREFIX.length) : ''))
    .filter((id) => id);
  const orphans: string[] = [];
  if (!hasKeyIndex(db)) return { composers, orphans };
  const known = new Set(composers);
  let k = nextKey(db, BUBBLE_PREFIX, 'bubbleId;');
  for (let n = 0; k !== undefined && n < MAX_GROUPS; n++) {
    const end = k.indexOf(':', BUBBLE_PREFIX.length);
    const id = end < 0 ? k.slice(BUBBLE_PREFIX.length) : k.slice(BUBBLE_PREFIX.length, end);
    if (end >= 0 && id && !known.has(id)) orphans.push(id);
    k = end < 0 ? nextKey(db, k, 'bubbleId;', true) : nextKey(db, BUBBLE_PREFIX + id + ';', 'bubbleId;');
  }
  return { composers, orphans };
}

// ---------------------------------------------------------------------------
// Workspace folders (cwd of IDE chats)

/** A folder URI from `workspace.json` as a local path when it is a `file:` URI; other URIs (remote) are kept as written. */
export function uriLocation(uri: string): string {
  if (!uri.startsWith('file:')) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    try {
      return decodeURIComponent(new URL(uri).pathname);
    } catch {
      return uri;
    }
  }
}

/**
 * The working folder a project location stands for: a local absolute path,
 * but not a multi-root `.code-workspace` file and not a remote URI.
 */
export function cwdOf(project: string | undefined): string | undefined {
  if (!project || project.endsWith('.code-workspace')) return undefined;
  return isAbsolute(project) || /^[A-Za-z]:[\\/]/.test(project) ? project : undefined;
}

/**
 * Composer id to workspace location, from every
 * `<user dir>/User/workspaceStorage/<hash>/`: `workspace.json` names the
 * folder (`folder`, or `workspace` for a multi-root workspace file: VS Code's
 * own format) and that folder's `state.vscdb` `ItemTable` lists its
 * composers under `composer.composerData` or, in newer builds,
 * `composer.composerHeaders`, both `{allComposers: [{composerId}]}` (codeburn
 * cursor.ts L104-120, L199-263). Chats in no workspace (about a third in
 * codeburn's experience, L1229-1234) have no entry.
 */
export async function workspaceMap(userDir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const root = join(userDir, 'User', 'workspaceStorage');
  for (const e of await list(root)) {
    if (!e.dir) continue;
    let ws: Record<string, unknown> | undefined;
    try {
      ws = obj(tryJson(await readFile(join(root, e.name, 'workspace.json'), 'utf8')));
    } catch {
      continue;
    }
    const uri = str(ws?.folder) ?? str(ws?.workspace);
    if (!uri) continue;
    const location = uriLocation(uri);
    const dbPath = join(root, e.name, IDE_DB);
    try {
      await stat(dbPath);
    } catch {
      continue;
    }
    const db = await openDb(dbPath);
    if (typeof db === 'string') continue;
    try {
      const marks = WORKSPACE_COMPOSER_KEYS.map(() => '?').join(', ');
      for (const row of db.all(`SELECT value FROM ItemTable WHERE key IN (${marks})`, ...WORKSPACE_COMPOSER_KEYS)) {
        for (const c of arr(obj(jsonValue(db, row.value))?.allComposers) ?? []) {
          const id = str(obj(c)?.composerId);
          if (id) out.set(id, location);
        }
      }
    } catch {
      // not a workspace database this adapter understands
    } finally {
      db.close();
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Agent CLI: project slugs and store hashes

/**
 * The project folder a transcript slug names, when one of `hashes` (MD5 of a
 * workspace path, as `chats/<hash>/` folders are named) confirms it. The slug
 * is the path with separators turned into `-` (jazzyalex/agent-sessions
 * CursorSessionParser.swift L425-430: `/work/demo-app` becomes
 * `work-demo-app`), which cannot be undone
 * when a folder name holds a `-`. jazzyalex/agent-sessions settles that by probing the
 * file system; this tries each `-` as `/` or `-` and keeps the path whose MD5
 * is a known hash, so nothing on disk is read and a wrong guess is never
 * returned. Inference: the hash is taken over exactly that path. Slugs with
 * more than 16 dashes, and paths with other characters folded into `-`
 * (codeburn cursor-agent.ts L672-675 folds every non-alphanumeric run), are
 * not resolved.
 */
export function cwdFromSlug(slug: string, hashes: ReadonlySet<string>): string | undefined {
  if (!hashes.size) return undefined;
  const parts = slug.replace(/^-+/, '').split('-');
  const joints = parts.length - 1;
  if (joints > 16 || !parts[0]) return undefined;
  for (let mask = 0; mask < 2 ** joints; mask++) {
    let p = '/' + parts[0];
    for (let i = 1; i < parts.length; i++) p += ((mask >> (i - 1)) & 1 ? '-' : '/') + parts[i];
    if (hashes.has(createHash('md5').update(p).digest('hex'))) return p;
  }
  return undefined;
}

/** Names of the `chats/<hash>/` folders: MD5s of workspace paths. */
export async function storeHashes(home: string): Promise<Set<string>> {
  return new Set((await list(join(home, 'chats'))).filter((e) => e.dir).map((e) => e.name));
}

/** The `chats/<hash>/<id>/store.db` of a session, when there is one. */
export async function findStore(home: string, id: string): Promise<{ path: string; hash: string } | undefined> {
  for (const e of await list(join(home, 'chats'))) {
    if (!e.dir) continue;
    const path = join(home, 'chats', e.name, id, STORE_DB);
    try {
      if ((await stat(path)).isFile()) return { path, hash: e.name };
    } catch {
      // not this one
    }
  }
  return undefined;
}

/**
 * The `.cursor` folder and project slug of a transcript path
 * (`<home>/projects/<slug>/agent-transcripts/...`, or
 * `<home>/projects/agent-transcripts/...` with no slug).
 */
export function transcriptPlace(file: string): { home?: string; slug?: string } {
  const parts = file.split(/[\\/]/);
  const at = parts.lastIndexOf('agent-transcripts');
  if (at < 1) return {};
  if (parts[at - 1] === 'projects') return { home: parts.slice(0, at - 1).join(sep) || sep };
  if (at >= 2 && parts[at - 2] === 'projects') return { home: parts.slice(0, at - 2).join(sep) || sep, slug: parts[at - 1]! };
  return { slug: parts[at - 1]! };
}

/** The `.cursor` folder of a store path (`<home>/chats/<hash>/<id>/store.db`). */
export const storeHome = (file: string): string => dirname(dirname(dirname(dirname(file))));

// ---------------------------------------------------------------------------
// Discovery

/** Size and the later mtime of a database and its `-wal` (recent writes of a running app live in the WAL). */
async function dbStat(file: string): Promise<{ size: number; mtime: Date } | undefined> {
  let s;
  try {
    s = await stat(file);
  } catch {
    return undefined;
  }
  let mtime = s.mtime;
  try {
    const w = await stat(file + '-wal');
    if (w.mtime > mtime) mtime = w.mtime;
  } catch {
    // no WAL
  }
  return { size: s.size, mtime };
}

export async function* findCursor(options: FindOptions): AsyncGenerator<SessionRef> {
  const ideIds = new Set<string>();
  for (const dir of cursorUserDirs(options)) {
    for (const r of await ideRefs(ideDbOf(dir), dir, options)) {
      ideIds.add(r.id);
      if (r.ref) yield r.ref;
    }
  }
  yield* cliRefs(cursorHome(options), ideIds, options);
}

/**
 * One ref per conversation of one global database. `modifiedAt` is the
 * composer's `lastUpdatedAt` (Inference: a field codeburn does not read)
 * when it is a time, else the database's own latest write, so
 * `modifiedSince` never drops a chat that changed. Reading each
 * `composerData` value costs one JSON parse per conversation (codeburn's
 * COMPOSER_META_QUERY does the same, cursor.ts L497-507); bubbles are never
 * read here.
 */
async function ideRefs(file: string, userDir: string, options: FindOptions): Promise<{ id: string; ref?: SessionRef }[]> {
  const st = await dbStat(file);
  if (!st) return [];
  const whole = (): { id: string; ref: SessionRef }[] => [
    { id: ALL_SESSIONS, ref: { agent: 'cursor', id: ALL_SESSIONS, file, size: st.size, modifiedAt: st.mtime.toISOString() } },
  ];
  const db = await openDb(file);
  // Unreadable here (old Node, locked, corrupt): list the database once, so `read` reports why.
  if (typeof db === 'string') return whole();
  let found: { id: string; ref?: SessionRef }[] = [];
  try {
    if (!db.tables().has('cursorDiskKV')) return [];
    const { composers, orphans } = conversationIds(db);
    const projects = await workspaceMap(userDir);
    const pick = (id: string, modifiedAt: string, sub: boolean): { id: string; ref?: SessionRef } => {
      const skip = (sub && options.includeSubagents === false) || (options.modifiedSince && new Date(modifiedAt) < options.modifiedSince);
      if (skip) return { id };
      const ref: SessionRef = { agent: 'cursor', id, file, size: st.size, modifiedAt, ...defined({ project: projects.get(id) }) };
      if (sub) ref.subagent = {};
      return { id, ref };
    };
    const listed = new Set(composers);
    for (const row of db.iterate('SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key', COMPOSER_PREFIX, 'composerData;')) {
      const id = typeof row.key === 'string' ? row.key.slice(COMPOSER_PREFIX.length) : '';
      if (!listed.has(id)) continue;
      const c = obj(jsonValue(db, row.value));
      const updated = num(c?.lastUpdatedAt) !== undefined ? toIso(c!.lastUpdatedAt) : undefined;
      found.push(pick(id, updated ?? st.mtime.toISOString(), isObj(c?.subagentInfo)));
    }
    for (const id of orphans) found.push(pick(id, st.mtime.toISOString(), id.startsWith('task-')));
    found = found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return found;
  } catch {
    return whole();
  } finally {
    db.close();
  }
}

const TRANSCRIPT_EXT = /\.(jsonl|txt)$/;

/** Transcripts, then store-only sessions, skipping ids the IDE database already lists. */
async function* cliRefs(home: string, ideIds: ReadonlySet<string>, options: FindOptions): AsyncGenerator<SessionRef> {
  const projectsDir = join(home, 'projects');
  const seen = new Set<string>();
  const refs: SessionRef[] = [];
  const add = async (file: string, id: string, extra: Partial<SessionRef>): Promise<void> => {
    seen.add(id);
    if (ideIds.has(id)) return;
    if (extra.parentSessionId && options.includeSubagents === false) return;
    try {
      const s = await stat(file);
      if (options.modifiedSince && s.mtime < options.modifiedSince) return;
      refs.push({ agent: 'cursor', id, file, size: s.size, modifiedAt: s.mtime.toISOString(), ...extra });
    } catch {
      // vanished
    }
  };
  /** Files of one folder by stem, JSONL preferred over the legacy text of the same session. */
  const byStem = (entries: { name: string; file: boolean }[]): Map<string, string> => {
    const m = new Map<string, string>();
    for (const e of entries) {
      if (!e.file || !TRANSCRIPT_EXT.test(e.name)) continue;
      const stem = e.name.replace(TRANSCRIPT_EXT, '');
      if (!m.has(stem) || e.name.endsWith('.jsonl')) m.set(stem, e.name);
    }
    return m;
  };
  const scan = async (dir: string, slug: string | undefined): Promise<void> => {
    const entries = await list(dir);
    const project = slug !== undefined ? { project: slug } : {};
    for (const [stem, name] of byStem(entries)) await add(join(dir, name), stem, project);
    for (const e of entries) {
      if (!e.dir) continue;
      const sub = join(dir, e.name);
      const inner = await list(sub);
      for (const [stem, name] of byStem(inner)) await add(join(sub, name), stem, project);
      if (inner.some((x) => x.dir && x.name === 'subagents')) {
        for (const [stem, name] of byStem(await list(join(sub, 'subagents')))) {
          await add(join(sub, 'subagents', name), stem, { ...project, parentSessionId: e.name, subagent: { agentId: stem } });
        }
      }
    }
  };
  for (const p of await list(projectsDir)) {
    if (!p.dir) continue;
    if (p.name === 'agent-transcripts') await scan(join(projectsDir, p.name), undefined);
    else await scan(join(projectsDir, p.name, 'agent-transcripts'), p.name);
  }
  yield* refs.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const h of await list(join(home, 'chats'))) {
    if (!h.dir) continue;
    for (const s of await list(join(home, 'chats', h.name))) {
      if (!s.dir || seen.has(s.name) || ideIds.has(s.name)) continue;
      const file = join(home, 'chats', h.name, s.name, STORE_DB);
      const st = await dbStat(file);
      if (!st) continue;
      if (options.modifiedSince && st.mtime < options.modifiedSince) continue;
      yield { agent: 'cursor', id: s.name, file, size: st.size, modifiedAt: st.mtime.toISOString(), project: h.name };
    }
  }
}

// ---------------------------------------------------------------------------
// Bare paths

/** The ref of a transcript path from its place in the folder layout. */
export async function transcriptRef(given: string): Promise<SessionRef> {
  const path = resolve(given);
  const id = basename(path).replace(TRANSCRIPT_EXT, '');
  const parent = basename(dirname(path)) === 'subagents' ? basename(dirname(dirname(path))) : undefined;
  const { slug } = transcriptPlace(path);
  return refAt('cursor', path, id, defined({
    project: slug,
    parentSessionId: parent,
    subagent: parent ? { agentId: id } : undefined,
  }));
}

/**
 * A ref for a path given directly: `<state.vscdb>#<composerId>` for one IDE
 * conversation (its workspace looked up as discovery does), a bare
 * `state.vscdb` for all of them (id `*`), a `store.db`, or a transcript.
 */
export async function cursorRefFor(given: string): Promise<SessionRef> {
  // Absolute, so a transcript named relative to a folder inside ~/.cursor still finds its .cursor folder.
  const path = resolve(given);
  const hash = path.lastIndexOf('#');
  if (hash > 0 && path.slice(0, hash).endsWith('.vscdb')) {
    const db = path.slice(0, hash);
    const id = path.slice(hash + 1);
    const project = (await workspaceMap(userDirOf(db))).get(id);
    return refAt('cursor', db, id, defined({ project }));
  }
  if (path.endsWith('.vscdb')) return refAt('cursor', path, ALL_SESSIONS, {});
  if (basename(path) === STORE_DB || path.endsWith('.db')) {
    return refAt('cursor', path, basename(dirname(path)), { project: basename(dirname(dirname(path))) });
  }
  return transcriptRef(path);
}

/**
 * Cursor's own file names and layout: a global `state.vscdb` (no other
 * agent here reads one), `chats/<hash>/<id>/store.db`, and `.jsonl` or `.txt`
 * under `agent-transcripts/`.
 */
export const cursorClaims = (path: string): boolean =>
  /(^|[\\/])state\.vscdb(#.*)?$/.test(path) ||
  /[\\/]chats[\\/][^\\/]+[\\/][^\\/]+[\\/]store\.db$/.test(path) ||
  /[\\/]agent-transcripts[\\/](.+[\\/])?[^\\/]+\.(jsonl|txt)$/.test(path);

/**
 * A transcript moved out of its folder: a JSONL file whose first line is
 * `{"role": ..., "message": {...` (the line shape of every codeburn and
 * jazzyalex/agent-sessions fixture; Claude Code, Codex, Qwen Code and Copilot lines
 * all carry `type` first or a session key), or a legacy text transcript
 * opening with a `user:` line (codeburn cursor-agent.ts L48, L406-414).
 */
export const cursorSniff = (head: string, path: string): boolean => {
  const first = head.split('\n').find((l) => l.trim()) ?? '';
  if (path.endsWith('.txt')) return /^\s*user:/i.test(first);
  return /^\s*\{\s*"role"\s*:\s*"[a-z]+"\s*,\s*"message"\s*:\s*\{/.test(first);
};
