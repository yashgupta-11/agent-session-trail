/**
 * Where Roo Code and the legacy Kilo Code extension keep their task folders,
 * the task list that describes them, and discovery.
 *
 * Both are Cline forks with Cline's task-folder layout:
 * `<storage>/tasks/<taskId>/` holding `api_conversation_history.json`,
 * `ui_messages.json` and `task_metadata.json`. The storage folder is the
 * extension's VS Code `globalStorage/<extension id>` in every VS Code-family
 * editor (the editor list is Cline's, `vscodeUserDirs`), or the folder named
 * by the extension's `customStoragePath` setting (src/utils/storage.ts
 * `getStorageBasePath` in both repos).
 *
 * The custom storage setting is found offline from where VS Code keeps user
 * settings: `<user dir>/User/settings.json` and each profile's
 * `<user dir>/User/profiles/<id>/settings.json` (JSON with comments). The
 * setting can also be set per workspace (`.vscode/settings.json`), which
 * cannot be found without guessing workspace folders, so a workspace-only
 * value is not read; `FindOptions.rooStorageDirs` and
 * `kiloCodeStorageDirs` name such folders explicitly.
 *
 * The task list (`HistoryItem`: working folder, title, subtask links) lives
 * in one of three places, newest first:
 * - `tasks/<taskId>/history_item.json`, one per task (Roo 3.49.0 on,
 *   2026-02-19: TaskHistoryStore.ts);
 * - `tasks/_index.json`, `{version, updatedAt, entries}`, a cache of those
 *   files that Roo rewrites at most every two seconds;
 * - VS Code's globalState, the `taskHistory` array of the extension's row in
 *   the `ItemTable` of `<user dir>/User/globalStorage/state.vscdb` (every
 *   Kilo Code release, and Roo before 3.49.0; Roo migrates it into the
 *   per-task files on start and keeps writing it for a while). The row's key
 *   is the extension id as VS Code spells it (`RooVeterinaryInc.roo-cline`),
 *   so it is matched without case: VS Code keys each extension's globalState
 *   row by the publisher-cased extension id. A Roo or Kilo row has not been
 *   seen in a real database.
 * Tasks under a custom storage folder use the state database of the editor
 * whose settings named the folder.
 */
import { existsSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { list, mtimeSettled, pathsFingerprint, type Fingerprint } from '../fsutil.js';
import { readJsonDoc } from '../jsondoc.js';
import type { FindOptions } from '../options.js';
import type { AgentId, SessionRef, SubagentInfo } from '../schema.js';
import { openDb } from '../sqlite.js';
import { arr, defined, obj, str, type Obj } from '../util.js';
import { vscodeUserDirs } from './cline-find.js';
import type { RooCatalog } from './roo-catalog.js';

/** One fork's layout and rules. */
export interface RooFlavor {
  agent: AgentId;
  /** Folder names under `User/globalStorage` (lower-case extension ids). */
  extensionIds: readonly string[];
  /** Settings that move the storage folder (`<section>.customStoragePath`). */
  settingKeys: readonly string[];
  /** Storage folders named by the caller; when set they replace the ones read from settings. */
  storageDirs(options: FindOptions): readonly string[] | undefined;
  catalog: RooCatalog;
  /**
   * First millisecond from which `tokensIn` is read as including cache
   * reads and writes for every protocol (see roo-read.ts).
   */
  grossFrom: number;
  /** First millisecond from which the OpenAI provider reported the full prompt (see roo-read.ts). */
  openAiNativeFixedFrom: number;
}

/** The files of one task folder, in the order they are read. `claude_messages.json` is the API history's oldest name. */
export const ROO_TASK_FILES = [
  'history_item.json', 'task_metadata.json', 'api_conversation_history.json', 'claude_messages.json', 'ui_messages.json',
] as const;
const TRANSCRIPTS = new Set(['api_conversation_history.json', 'claude_messages.json', 'ui_messages.json']);

interface Root {
  dir: string;
  /** VS Code state database holding the extension's globalState, when known. */
  stateDb?: string;
}

// ---------------------------------------------------------------- settings

/**
 * Parse VS Code's JSON with comments: line and block comments and trailing
 * commas are removed outside strings, then the text is parsed as JSON.
 * Undefined when it still is not JSON.
 */
export function parseJsonc(text: string): unknown {
  const s = text.replace(/^\uFEFF/, '');
  let noComments = '';
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (c === '"') {
      const end = stringEnd(s, i);
      noComments += s.slice(i, end);
      i = end;
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end < 0 ? s.length : end + 2;
    } else {
      noComments += c;
      i++;
    }
  }
  let out = '';
  for (let i = 0; i < noComments.length; ) {
    const c = noComments[i]!;
    if (c === '"') {
      const end = stringEnd(noComments, i);
      out += noComments.slice(i, end);
      i = end;
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j]!)) j++;
      if (noComments[j] === '}' || noComments[j] === ']') {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  try {
    return JSON.parse(out) as unknown;
  } catch {
    return undefined;
  }
}

/** Index just past the string literal that opens at `start`. */
function stringEnd(s: string, start: number): number {
  let i = start + 1;
  while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
  return Math.min(i + 1, s.length);
}

/** Absolute storage folders the user settings of one editor name for these keys (default profile, then every profile). */
async function customStorageDirs(userDir: string, keys: readonly string[]): Promise<string[]> {
  const files = [join(userDir, 'User', 'settings.json')];
  for (const p of await list(join(userDir, 'User', 'profiles'))) if (p.dir) files.push(join(userDir, 'User', 'profiles', p.name, 'settings.json'));
  const out: string[] = [];
  for (const f of files) {
    let text: string;
    try {
      text = await readFile(f, 'utf8');
    } catch {
      continue;
    }
    const settings = obj(parseJsonc(text));
    for (const k of keys) {
      const v = str(settings?.[k])?.trim();
      if (v && isAbsolute(v) && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

/** Every storage folder that may hold `tasks/` for this fork: each editor's globalStorage folders, then custom ones. */
export async function rooRoots(flavor: RooFlavor, options: FindOptions): Promise<Root[]> {
  const out: Root[] = [];
  const seen = new Set<string>();
  const add = (dir: string, stateDb?: string) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    out.push(defined({ dir, stateDb }));
  };
  const users = vscodeUserDirs(options);
  const stateDb = (u: string) => join(u, 'User', 'globalStorage', 'state.vscdb');
  for (const u of users) for (const id of flavor.extensionIds) add(join(u, 'User', 'globalStorage', id), stateDb(u));
  const explicit = flavor.storageDirs(options);
  if (explicit) for (const d of explicit) add(d);
  else {
    for (const u of users) {
      for (const d of await customStorageDirs(u, flavor.settingKeys)) {
        add(d, stateDb(u));
        if (!customRootDbs.has(d)) customRootDbs.set(d, stateDb(u));
      }
    }
  }
  return out;
}

/**
 * State databases of custom storage folders, as discovery found them in an
 * editor's settings. A read of a task under such a folder needs the same
 * database for its task list, and `read` gets no FindOptions, so discovery
 * leaves the pairing here (this thread only; usage, which worker threads
 * read, never depends on the task list).
 */
const customRootDbs = new Map<string, string>();

// ---------------------------------------------------------------- task list

/**
 * A file's identity for the parse caches: size and mtime, plus its `-wal`
 * for a database, and whether a copy parsed now may be kept under it. It may
 * not while the newest of those mtimes is still within the settle window
 * (`MTIME_SETTLE_MS` in fsutil.ts): the extension saves its task list on
 * every message, and two saves of equal size inside one tick of the file
 * system's clock would leave a kept copy answering with the older list.
 */
async function statKey(file: string, wal = false): Promise<{ key: string; keep: boolean } | undefined> {
  try {
    const s = await stat(file);
    let key = `${s.size}:${s.mtimeMs}`;
    let newest = s.mtimeMs;
    if (wal) {
      try {
        const w = await stat(file + '-wal');
        key += `:${w.size}:${w.mtimeMs}`;
        newest = Math.max(newest, w.mtimeMs);
      } catch {
        // no -wal
      }
    }
    // Asked here, before the caller reads the file: a write that lands
    // during or after that read is later than this moment.
    return { key, keep: mtimeSettled(newest) };
  } catch {
    return undefined;
  }
}

/** Items by task id from an array of HistoryItems. */
function byId(items: unknown[] | undefined): Map<string, Obj> {
  const out = new Map<string, Obj>();
  for (const v of items ?? []) {
    const o = obj(v);
    const id = str(o?.id);
    if (o && id) out.set(id, o);
  }
  return out;
}

export interface IndexFile {
  items: Map<string, Obj>;
  /** The top-level object, for drift checks of the index itself. */
  top?: Obj;
}
const indexCache = new Map<string, { key: string; value: IndexFile }>();

/** `tasks/_index.json`, parsed once per size and mtime. */
export async function readIndexFile(file: string): Promise<IndexFile> {
  const id = await statKey(file);
  if (id === undefined) return { items: new Map() };
  const hit = indexCache.get(file);
  if (hit && hit.key === id.key) return hit.value;
  const doc = await readJsonDoc(file);
  const top = 'value' in doc ? obj(doc.value) : undefined;
  const value: IndexFile = defined({ items: byId(arr(top?.entries)), top });
  if (id.keep) indexCache.set(file, { key: id.key, value });
  else indexCache.delete(file);
  return value;
}

const stateCache = new Map<string, { key: string; value: Map<string, Obj> }>();

/**
 * The extension's `taskHistory` from VS Code's state database, parsed once
 * per size and mtime of the database and its `-wal`. Empty when the
 * database, the row or node:sqlite is missing, or anything fails: the task
 * folders are still found without it.
 */
export async function readGlobalStateItems(dbFile: string, extensionIds: readonly string[]): Promise<Map<string, Obj>> {
  if (!existsSync(dbFile)) return new Map();
  const id = await statKey(dbFile, true);
  if (id === undefined) return new Map();
  const cacheKey = `${dbFile}\0${extensionIds.join(',')}`;
  const hit = stateCache.get(cacheKey);
  if (hit && hit.key === id.key) return hit.value;
  const value = new Map<string, Obj>();
  const db = await openDb(dbFile);
  if (typeof db !== 'string') {
    try {
      if (db.tables().has('ItemTable')) {
        const ids = extensionIds.map((i) => i.toLowerCase());
        const rows = db.all(`SELECT key, value FROM ItemTable WHERE lower(key) IN (${ids.map(() => '?').join(', ')}) ORDER BY key`, ...ids);
        for (const r of rows) {
          const raw = r.value;
          const text = typeof raw === 'string' ? raw : raw instanceof Uint8Array ? Buffer.from(raw).toString('utf8') : undefined;
          if (text === undefined) continue;
          let state: Obj | undefined;
          try {
            state = obj(JSON.parse(text));
          } catch {
            continue;
          }
          for (const [id, item] of byId(arr(state?.taskHistory))) if (!value.has(id)) value.set(id, item);
        }
      }
    } catch {
      // A locked or damaged database must not stop discovery.
    } finally {
      db.close();
    }
  }
  if (id.keep) stateCache.set(cacheKey, { key: id.key, value });
  else stateCache.delete(cacheKey);
  return value;
}

/** The state database that holds globalState for a storage folder inside an editor's globalStorage. */
export function stateDbFor(root: string, flavor: RooFlavor): string | undefined {
  const parent = dirname(root);
  if (basename(parent).toLowerCase() !== 'globalstorage') return undefined;
  if (!flavor.extensionIds.includes(basename(root).toLowerCase())) return undefined;
  return join(parent, 'state.vscdb');
}

/** Task list items of one storage folder: globalState, overridden by `_index.json`. */
async function rootItems(flavor: RooFlavor, root: Root): Promise<Map<string, Obj>> {
  const out = root.stateDb ? new Map(await readGlobalStateItems(root.stateDb, flavor.extensionIds)) : new Map<string, Obj>();
  for (const [id, item] of (await readIndexFile(join(root.dir, 'tasks', '_index.json'))).items) out.set(id, item);
  return out;
}

export type ItemSource = 'history_item' | 'index' | 'global_state';
export interface TaskItem {
  item?: Obj;
  source?: ItemSource;
  /** `history_item.json` exists but could not be read or parsed. */
  bad?: { reason: 'read_error' | 'line_too_long' | 'invalid_json'; detail: string; raw?: string };
  /** Top level of `_index.json` when the item came from it. */
  indexTop?: Obj;
}

/**
 * The HistoryItem of one task folder, newest source first:
 * `history_item.json`, then `_index.json`, then globalState.
 */
export async function taskItem(flavor: RooFlavor, taskDir: string, maxBytes?: number): Promise<TaskItem> {
  const id = basename(taskDir);
  const doc = await readJsonDoc(join(taskDir, 'history_item.json'), maxBytes);
  let bad: TaskItem['bad'];
  if ('value' in doc) {
    const item = obj(doc.value);
    if (item) return { item, source: 'history_item' };
  } else if (!(doc.reason === 'read_error' && /ENOENT/.test(doc.detail))) bad = doc;
  const root = dirname(dirname(taskDir));
  const index = await readIndexFile(join(root, 'tasks', '_index.json'));
  const fromIndex = index.items.get(id);
  if (fromIndex) return defined({ item: fromIndex, source: 'index' as const, bad, indexTop: index.top });
  const db = stateDbFor(root, flavor) ?? customRootDbs.get(root);
  const fromState = db ? (await readGlobalStateItems(db, flavor.extensionIds)).get(id) : undefined;
  if (fromState) return defined({ item: fromState, source: 'global_state' as const, bad });
  return defined({ bad });
}

// ---------------------------------------------------------------- discovery

/** Latest mtime of the task files that exist; undefined when the folder holds no transcript. */
async function taskStats(dir: string): Promise<{ mtime: Date; historyFile: boolean } | undefined> {
  let mtime: Date | undefined;
  let transcript = false;
  let historyFile = false;
  for (const f of ROO_TASK_FILES) {
    try {
      const s = await stat(join(dir, f));
      if (TRANSCRIPTS.has(f)) transcript = true;
      if (f === 'history_item.json') historyFile = true;
      if (!mtime || s.mtime > mtime) mtime = s.mtime;
    } catch {
      // missing file
    }
  }
  return transcript && mtime ? { mtime, historyFile } : undefined;
}

/** Nesting depth of a subtask: hops up `parentTaskId` to a task without a parent (cycles stop it). */
function depthOf(id: string, items: Map<string, Obj>): number {
  let depth = 0;
  const seen = new Set<string>([id]);
  for (let cur = str(items.get(id)?.parentTaskId); cur && !seen.has(cur) && depth < 100; cur = str(items.get(cur)?.parentTaskId)) {
    seen.add(cur);
    depth++;
  }
  return depth;
}

/** Ref fields a HistoryItem gives: working folder, parent task and subtask details. */
function linkFields(id: string, item: Obj | undefined, items: Map<string, Obj>): Pick<SessionRef, 'project' | 'parentSessionId' | 'subagent'> {
  const parent = str(item?.parentTaskId) || undefined;
  const subagent: SubagentInfo | undefined = parent ? defined({ type: str(item?.mode) || undefined, depth: depthOf(id, items) }) : undefined;
  return defined({ project: str(item?.workspace) || undefined, parentSessionId: parent, subagent });
}

/** Task folders of one fork, storage folder by storage folder, sorted by task id within each. */
export async function* findRooTasks(flavor: RooFlavor, options: FindOptions): AsyncGenerator<SessionRef> {
  for (const root of await rooRoots(flavor, options)) {
    const entries = (await list(join(root.dir, 'tasks'))).filter((e) => e.dir);
    if (!entries.length) continue;
    const items = await rootItems(flavor, root);
    const found: { id: string; dir: string; mtime: Date }[] = [];
    for (const e of entries) {
      const dir = join(root.dir, 'tasks', e.name);
      const st = await taskStats(dir);
      if (!st) continue;
      if (st.historyFile) {
        // The per-task file is the newest copy of the item; the index lags it by up to two seconds.
        const doc = await readJsonDoc(join(dir, 'history_item.json'));
        const item = 'value' in doc ? obj(doc.value) : undefined;
        if (item) items.set(e.name, item);
      }
      found.push({ id: e.name, dir, mtime: st.mtime });
    }
    for (const t of found) {
      const item = items.get(t.id);
      if (options.includeSubagents === false && str(item?.parentTaskId)) continue;
      if (options.modifiedSince && t.mtime < options.modifiedSince) continue;
      yield { agent: flavor.agent, id: t.id, file: t.dir, size: 0, modifiedAt: t.mtime.toISOString(), ...linkFields(t.id, item, items) };
    }
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const FILE_NAMES = new Set<string>(ROO_TASK_FILES);

/** The task folder a bare path names: the folder itself or the folder of one of its files. */
export const taskDirOf = (path: string): string => (isDir(path) ? path : dirname(path));

/** A ref for a task folder or one of its files named directly. */
export async function rooRefFor(flavor: RooFlavor, path: string): Promise<SessionRef> {
  const dir = taskDirOf(path);
  const st = await taskStats(dir);
  const { item } = await taskItem(flavor, dir);
  const id = basename(dir);
  return { agent: flavor.agent, id, file: dir, size: 0, modifiedAt: (st?.mtime ?? new Date(0)).toISOString(), ...linkFields(id, item, new Map(item ? [[id, item]] : [])) };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a bare path is this fork's task folder or task file. Task folders
 * of Cline, Roo Code and Kilo Code share file names, so the path decides:
 * anything under `globalStorage/<extension id>/`. Outside an editor's
 * storage, a folder holding `history_item.json` is Roo's (only Roo writes
 * that file); any other task folder stays Cline's, because nothing in older
 * Roo or Kilo files names the writer. Callers who know better pass the
 * agent to `refForFile`.
 */
export function rooClaims(flavor: RooFlavor, path: string): boolean {
  const re = new RegExp(`[\\\\/]globalstorage[\\\\/](${flavor.extensionIds.map(escapeRe).join('|')})([\\\\/]|$)`);
  if (re.test(path.toLowerCase())) return true;
  if (flavor.agent !== 'roo-code') return false;
  const dirPath = isDir(path);
  if (!dirPath && !FILE_NAMES.has(basename(path))) return false;
  return existsSync(join(dirPath ? path : dirname(path), 'history_item.json'));
}

/** True when a ref of the Kilo adapter is a legacy task folder: OpenCode-format sessions are always a database or a JSON file. */
export const isTaskFolderRef = (ref: SessionRef): boolean => isDir(ref.file);

/** True for a task folder holding a transcript, or one of a task folder's own files: what the Roo reader can read. */
export function isTaskPath(path: string): boolean {
  if (isDir(path)) return [...TRANSCRIPTS].some((f) => existsSync(join(path, f)));
  return FILE_NAMES.has(basename(path));
}

/**
 * Cache fingerprint: size and mtime of every file of the task folder. No
 * value of the shared task list feeds usage (the model comes from the API
 * history, the token rule from each usage row and its time), so neither
 * `_index.json` nor the state database joins it.
 */
export function rooFingerprint(ref: SessionRef): Promise<Fingerprint | undefined> {
  return pathsFingerprint(ROO_TASK_FILES.map((n) => join(ref.file, n)));
}
