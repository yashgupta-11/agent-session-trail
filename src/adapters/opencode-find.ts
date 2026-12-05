import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { envValue, homeOf, list, pathsFingerprint, refAt, type Fingerprint } from '../fsutil.js';
import { readJsonDoc } from '../jsondoc.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';
import { openDb, type Db } from '../sqlite.js';
import { defined, num, obj, str, toIso } from '../util.js';
import type { Catalog } from './opencode-catalog.js';

/**
 * What separates OpenCode from Kilo on disk. Kilo is a fork of OpenCode that
 * kept the v1 SQLite schema, so one reader serves both; only the folder, the
 * database names, the environment variables and a few catalogue fields differ.
 */
export interface Flavor {
  agent: 'opencode' | 'kilo';
  /** Folder name under the XDG data home. */
  app: string;
  dataDir(options: FindOptions): string | undefined;
  /** Variable that overrides the database path (absolute or relative to the data folder). */
  dbEnv: string;
  /** Database file name of the stable channel. */
  mainDb: string;
  /** Other database files in the data folder that hold this agent's history (release channels). */
  channelDb: RegExp;
  catalog: Catalog;
  /** When this agent's stored v1 token counts changed meaning (see the token rule in opencode-read.ts). */
  tokenRule: V1TokenRule;
}

/**
 * One release at which a v1 message's stored `tokens` changed meaning: when
 * it was published (ms since the epoch) and its version number.
 */
export interface Cut {
  at: number;
  /** `major.minor.patch` of the first release that has the change. */
  version: string;
}

/**
 * The releases at which a v1 message's stored `tokens` changed meaning.
 * Messages carry no version, so a message is first judged by its own
 * creation time against the release's publish time, the way the Roo reader
 * judges a row (`RooFlavor.grossFrom`). That is right for a build that
 * updates at release and wrong for one that does not, and the session row
 * can show the second case: `version` is the build that created the session
 * (`Installation.VERSION` in `Session.createNext`, written once; later
 * updates write the same value back, packages/opencode/src/session/index.ts
 * at v1.3.15). See `beforeCut` in opencode-read.ts for how the two combine.
 */
export interface V1TokenRule {
  /** From here `output` excludes reasoning; before, it was the AI SDK's `outputTokens`, which included it. */
  outputNet: Cut;
  /**
   * From here the agent ran AI SDK v6, whose `outputTokens` includes
   * reasoning for every provider. Before (AI SDK v5), Google's did not
   * (`candidatesTokenCount`, thoughts reported apart), so Google messages
   * written before this already store output without reasoning.
   */
  aiSdk6: Cut;
  /**
   * The releases from `from` up to, not including, `until` stored `input`
   * with cache reads and writes still in it, for messages from these
   * provider ids.
   */
  grossInput?: { from: Cut; until: Cut; providers: ReadonlySet<string> };
  /**
   * Before this release `input` was the AI SDK's `inputTokens` as reported:
   * cache reads (and any writes) included for every provider except these,
   * whose SDKs reported input without cache.
   */
  netInput?: { from: Cut; exceptProviders: ReadonlySet<string> };
}

/**
 * The agent's data folder: the option, else `$XDG_DATA_HOME/<app>`, else
 * `<home>/.local/share/<app>` (OpenCode and Kilo use this on every OS,
 * Windows and macOS included: upstream `global-roots.ts`, Kilo `global.ts`).
 */
export function dataDirOf(flavor: Flavor, options: FindOptions): string {
  const own = flavor.dataDir(options);
  if (own) return own;
  const xdg = envValue(options, 'XDG_DATA_HOME');
  return join(xdg ?? join(homeOf(options), '.local', 'share'), flavor.app);
}

/**
 * Database files to read, main one first: `$OPENCODE_DB` (or `$KILO_DB`) when
 * set (`:memory:` keeps nothing on disk), then the stable channel's database,
 * then channel databases (`opencode-<channel>.db`, Kilo `kilo-<channel>.db` and
 * the `opencode-<channel>.db` it falls back to), sorted by name. Every one that
 * exists is read: a user who switched channels has history in several.
 */
export async function databases(flavor: Flavor, options: FindOptions): Promise<string[]> {
  const dir = dataDirOf(flavor, options);
  const out: string[] = [];
  const env = envValue(options, flavor.dbEnv);
  if (env && env !== ':memory:') out.push(isAbsolute(env) ? env : join(dir, env));
  out.push(join(dir, flavor.mainDb));
  for (const e of await list(dir)) if (e.file && flavor.channelDb.test(e.name)) out.push(join(dir, e.name));
  const seen = new Set<string>();
  const existing: string[] = [];
  for (const p of out) {
    if (seen.has(p)) continue;
    seen.add(p);
    try {
      if ((await stat(p)).isFile()) existing.push(p);
    } catch {
      // missing
    }
  }
  return existing;
}

/** Session tables in read order: the frozen v1 table first, then v2. Older v2 builds (opencode-next.db) named theirs `session`. */
export function sessionTables(tables: Set<string>): string[] {
  const out: string[] = [];
  if (tables.has('session')) out.push('session');
  if (tables.has('session_v2')) out.push('session_v2');
  return out;
}

interface Listed {
  id: string;
  project?: string;
  parent?: string;
  agent?: string;
  updated?: number;
}

/** One row per session id across the session tables of one database; the later `time_updated` wins. */
export function listSessions(db: Db): Listed[] {
  const byId = new Map<string, Listed>();
  for (const table of sessionTables(db.tables())) {
    const cols = db.columns(table);
    const want = ['id', 'project_id', 'parent_id', 'agent', 'time_updated'].filter((c) => cols.has(c));
    if (!want.includes('id')) continue;
    for (const r of db.iterate(`SELECT ${want.map((c) => `"${c}"`).join(', ')} FROM "${table}" ORDER BY id`)) {
      const id = str(r.id);
      if (!id) continue;
      const updated = typeof r.time_updated === 'bigint' ? Number(r.time_updated) : num(r.time_updated);
      const prev = byId.get(id);
      const next: Listed = defined({
        id,
        project: str(r.project_id) ?? prev?.project,
        parent: str(r.parent_id) ?? prev?.parent,
        agent: str(r.agent) ?? prev?.agent,
        updated: Math.max(updated ?? 0, prev?.updated ?? 0) || undefined,
      });
      byId.set(id, next);
    }
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Sessions of every database, then legacy JSON sessions (OpenCode before 1.2)
 * that no database holds: the 1.2 upgrade copied the JSON files into SQLite
 * with the same ids and left the files behind, so a session is listed once.
 * One SessionRef per session: `file` is the database (or the legacy session
 * file), `id` the session id. Cheap: one small query per database, one small
 * JSON file per legacy session.
 */
export async function* findOpenCode(flavor: Flavor, options: FindOptions): AsyncGenerator<SessionRef> {
  const since = options.modifiedSince?.getTime();
  const seen = new Set<string>();
  for (const file of await databases(flavor, options)) {
    const db = await openDb(file);
    let rows: Listed[] | undefined;
    let size = 0;
    let mtime = new Date(0).toISOString();
    if (typeof db !== 'string') {
      try {
        rows = listSessions(db);
        const s = await stat(file);
        size = s.size;
        mtime = s.mtime.toISOString();
      } catch {
        rows = undefined;
      } finally {
        db.close();
      }
    }
    if (!rows) {
      // A database that cannot be opened or listed (corrupt, locked, or Node without node:sqlite) must not vanish:
      // a whole-database ref makes read() report the error, so list, stats and doctor show it.
      yield await refAt(flavor.agent, file, WHOLE_DB, {});
      continue;
    }
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      if (r.parent && options.includeSubagents === false) continue;
      if (since !== undefined && (r.updated ?? 0) < since) continue;
      yield sessionRef(flavor, file, size, toIso(r.updated) ?? mtime, r);
    }
  }
  yield* findLegacy(flavor, options, seen);
}

function sessionRef(flavor: Flavor, file: string, size: number, modifiedAt: string, r: Listed): SessionRef {
  return {
    agent: flavor.agent,
    id: r.id,
    file,
    size,
    modifiedAt,
    ...defined({
      project: r.project,
      parentSessionId: r.parent,
      subagent: r.parent ? defined({ type: r.agent }) : undefined,
    }),
  };
}

/** Legacy `storage/session/<projectID>/<sessionID>.json` files (layout of OpenCode 1.1, `Storage.write(["session", projectID, id])`). */
async function* findLegacy(flavor: Flavor, options: FindOptions, seen: Set<string>): AsyncGenerator<SessionRef> {
  const root = join(dataDirOf(flavor, options), 'storage', 'session');
  const since = options.modifiedSince?.getTime();
  for (const p of await list(root)) {
    if (!p.dir) continue;
    for (const f of await list(join(root, p.name))) {
      if (!f.file || !f.name.endsWith('.json')) continue;
      const file = join(root, p.name, f.name);
      const doc = await readJsonDoc(file);
      const info = 'value' in doc ? obj(doc.value) : undefined;
      const id = str(info?.id) ?? f.name.slice(0, -5);
      if (seen.has(id)) continue;
      seen.add(id);
      const parent = str(info?.parentID);
      if (parent && options.includeSubagents === false) continue;
      const updated = num(obj(info?.time)?.updated);
      let s;
      try {
        s = await stat(file);
      } catch {
        continue;
      }
      if (since !== undefined && (updated ?? s.mtimeMs) < since) continue;
      yield sessionRef(flavor, file, s.size, toIso(updated) ?? s.mtime.toISOString(), defined({ id, project: str(info?.projectID) ?? p.name, parent }));
    }
  }
}

/** Marker id for a ref that names a whole database rather than one session in it. */
export const WHOLE_DB = '*';

/**
 * A ref for a path given directly: `<db>#<sessionId>` for one session of a
 * database; a bare database (one session: that session; several: all of
 * them, id `*`); or a legacy session JSON file.
 */
export async function openCodeRefFor(flavor: Flavor, path: string): Promise<SessionRef> {
  const hash = path.lastIndexOf('#');
  if (hash > 0 && /\.db$/.test(path.slice(0, hash))) {
    return refAt(flavor.agent, path.slice(0, hash), path.slice(hash + 1), {});
  }
  if (path.endsWith('.json')) {
    const doc = await readJsonDoc(path);
    const info = 'value' in doc ? obj(doc.value) : undefined;
    const parent = str(info?.parentID);
    return refAt(flavor.agent, path, str(info?.id) ?? basename(path, '.json'), defined({
      project: str(info?.projectID) ?? basename(dirname(path)),
      parentSessionId: parent,
    }));
  }
  const db = await openDb(path);
  if (typeof db !== 'string') {
    try {
      const rows = listSessions(db);
      if (rows.length === 1) {
        const r = rows[0]!;
        const ref = await refAt(flavor.agent, path, r.id, {});
        return sessionRef(flavor, path, ref.size, toIso(r.updated) ?? ref.modifiedAt, r);
      }
    } catch {
      // not an OpenCode database: read() reports it
    } finally {
      db.close();
    }
  }
  return refAt(flavor.agent, path, WHOLE_DB, {});
}


const LEGACY_SESSION = /[\\/]storage[\\/]session[\\/][^\\/]+[\\/][^\\/]+\.json$/;

/**
 * Bare paths: a database named like this agent's (`opencode*.db`, `kilo*.db`,
 * optionally with `#<sessionId>`), or a legacy session file under
 * `storage/session/`. Kilo keeps an `opencode-<channel>.db` fallback in its
 * own folder, so a database inside a `kilo` folder belongs to Kilo.
 */
export function openCodeClaims(flavor: Flavor, path: string): boolean {
  const file = path.replace(/#[^\\/]*$/, '');
  const name = basename(file);
  // The data folder itself must be named `kilo`: a database's own folder, or the folder above `storage/` for a
  // legacy file. Any `kilo` segment higher up (a user named kilo, a checkout under ~/src/kilo) says nothing.
  const dataFolder = LEGACY_SESSION.test(file) ? dirname(dirname(dirname(dirname(file)))) : dirname(file);
  const kiloFolder = basename(dataFolder) === 'kilo';
  if (flavor.agent === 'kilo') {
    if (/^kilo(-[A-Za-z0-9._-]+)?\.db$/.test(name)) return true;
    return kiloFolder && (/^opencode-[A-Za-z0-9._-]+\.db$/.test(name) || LEGACY_SESSION.test(file));
  }
  if (kiloFolder) return false;
  return /^opencode(-[A-Za-z0-9._-]+)?\.db$/.test(name) || (LEGACY_SESSION.test(file) && /ses_/.test(name));
}

/** A legacy session file opens with its id (`ses_...`) and carries `projectID` and `version`. */
export function openCodeSniff(head: string): boolean {
  return /^\s*\{/.test(head) && /"id"\s*:\s*"ses_/.test(head) && /"projectID"\s*:/.test(head) && /"version"\s*:/.test(head);
}

/**
 * Cache fingerprint. A database: size and mtime of the file and its `-wal`
 * (every session in it is re-read when any changes: cheap and safe). A legacy
 * session: its own file, plus every message and part file that feeds it.
 */
export async function openCodeFingerprint(ref: SessionRef): Promise<Fingerprint | undefined> {
  if (!ref.file.endsWith('.json')) return pathsFingerprint([ref.file, ref.file + '-wal']);
  const storage = dirname(dirname(dirname(ref.file)));
  const paths = [ref.file];
  const msgDir = join(storage, 'message', ref.id);
  for (const m of await list(msgDir)) {
    if (!m.file || !m.name.endsWith('.json')) continue;
    paths.push(join(msgDir, m.name));
    const partDir = join(storage, 'part', m.name.slice(0, -5));
    for (const p of await list(partDir)) if (p.file && p.name.endsWith('.json')) paths.push(join(partDir, p.name));
  }
  return pathsFingerprint(paths);
}
