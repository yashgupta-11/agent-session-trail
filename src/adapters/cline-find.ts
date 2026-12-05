/**
 * Where Cline keeps history, and discovery of its sessions.
 *
 * Two formats live side by side (Cline 4.x ships a "legacy" and an "SDK"
 * bundle):
 *
 * - Legacy task folders `tasks/<taskId>/` (api_conversation_history.json,
 *   ui_messages.json, task_metadata.json, context_history.json) with the task
 *   index `state/taskHistory.json`. The classic VS Code extension keeps them in
 *   its `globalStorage/<extension id>` folder of every VS Code-family editor;
 *   JetBrains and standalone hosts keep the same tree in the Cline data folder
 *   (apps/vscode/src/standalone/vscode-context.ts; the SDK bundle reads both,
 *   apps/vscode/src/sdk/sdk-task-history.ts `getLegacyDataDirs`).
 * - SDK sessions (the CLI and the SDK bundle): `<sessions>/<sessionId>/` with
 *   `<id>.json` (manifest), `<id>.messages.json`, `<id>.compaction.json`, and
 *   subagent or team-task transcripts `<agentId>.messages.json` /
 *   `<agentId>__<teamTaskId>.messages.json` in the root session's folder. The
 *   index is the `sessions` table of `<db>/sessions.db`, or
 *   `<sessions>/sessions.index.json` when the SDK fell back to its file
 *   backend (no SQLite).
 *
 * Settled from the source (formats.md left it as an Inference): the session
 * folders do NOT hang off the database folder. `SqliteSessionStore` puts
 * `sessions.db` in `resolveDbDataDir()` ($CLINE_DB_DATA_DIR, else
 * `<data>/db`), while the manifest store writes session folders through
 * `LocalSessionPersistenceAdapter`, whose folder is `resolveSessionDataDir()`
 * ($CLINE_SESSION_DATA_DIR, else `<data>/sessions`)
 * (sdk/packages/core/src/session/services/session-service.ts,
 * sdk/packages/core/src/services/storage/sqlite-session-store.ts).
 *
 * The legacy half is parameterised by agent and extension id so Roo Code
 * (`rooveterinaryinc.roo-cline`) and legacy Kilo Code (`kilocode.kilo-code`)
 * can reuse it.
 */
import { existsSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, homeOf, list } from '../fsutil.js';
import { readJsonDoc } from '../jsondoc.js';
import type { FindOptions } from '../options.js';
import type { AgentId, SessionRef, SubagentInfo } from '../schema.js';
import { openDb } from '../sqlite.js';
import { arr, defined, obj, str } from '../util.js';

// ---------------------------------------------------------------- legacy task folders

/** The files of one legacy task folder, in the order they are read. */
export const LEGACY_TASK_FILES = ['task_metadata.json', 'api_conversation_history.json', 'ui_messages.json', 'context_history.json'] as const;

/** One agent's legacy task-folder layout. */
export interface TaskTreeConfig {
  agent: AgentId;
  /** The extension's folder under `User/globalStorage` (its VS Code extension id). */
  extensionId: string;
  /** Storage roots outside VS Code that hold the same tree (Cline: its data folder). */
  extraRoots(options: FindOptions): string[];
  /** Task index, relative to a storage root. */
  historyFile: string;
}

/**
 * VS Code-family editors whose user folders may hold the extension's
 * globalStorage. Folder names as each editor creates them under the OS
 * application-data folder (same list as codeburn's editor-data-dir.ts plus
 * the forks named in formats.md).
 */
const EDITOR_FOLDERS = [
  'Code', 'Code - Insiders', 'Code - OSS', 'VSCodium', 'VSCodium - Insiders', 'Cursor', 'Windsurf', 'Windsurf - Next',
  'Kiro', 'Trae', 'Trae CN', 'Positron', 'Void',
];
/** VS Code remote servers (SSH, containers, WSL) keep a user folder under `<home>/<name>/data`. */
const REMOTE_SERVER_FOLDERS = ['.vscode-server', '.vscode-server-insiders', '.cursor-server', '.windsurf-server'];

/** VS Code-family user folders (each holding `User/globalStorage`) for this OS. */
export function vscodeUserDirs(options: FindOptions = {}): string[] {
  if (options.vscodeUserDirs) return [...options.vscodeUserDirs];
  const home = homeOf(options);
  let base: string;
  if (process.platform === 'darwin') base = join(home, 'Library', 'Application Support');
  else if (process.platform === 'win32') base = envValue(options, 'APPDATA') ?? join(home, 'AppData', 'Roaming');
  else base = envValue(options, 'XDG_CONFIG_HOME') ?? join(home, '.config');
  return [...EDITOR_FOLDERS.map((n) => join(base, n)), ...REMOTE_SERVER_FOLDERS.map((n) => join(home, n, 'data'))];
}

/** Storage roots that may hold `tasks/` for an agent: every editor's globalStorage folder, then the extra roots. */
export function taskRoots(config: TaskTreeConfig, options: FindOptions): string[] {
  return [...vscodeUserDirs(options).map((d) => join(d, 'User', 'globalStorage', config.extensionId)), ...config.extraRoots(options)];
}

/** Latest mtime and total size of the task files that exist; undefined when the folder holds no transcript. */
async function taskStats(dir: string): Promise<{ mtime: Date } | undefined> {
  let mtime: Date | undefined;
  let transcript = false;
  for (const f of LEGACY_TASK_FILES) {
    try {
      const s = await stat(join(dir, f));
      if (f === 'api_conversation_history.json' || f === 'ui_messages.json') transcript = true;
      if (!mtime || s.mtime > mtime) mtime = s.mtime;
    } catch {
      // missing file
    }
  }
  return transcript && mtime ? { mtime } : undefined;
}

/** Task id to working folder, from the task index (a small JSON array). */
async function readTaskIndex(file: string): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  const doc = await readJsonDoc(file);
  if (!('value' in doc)) return out;
  for (const item of arr(doc.value) ?? []) {
    const o = obj(item);
    const id = str(o?.id);
    if (o && id) out.set(id, str(o.cwdOnTaskInitialization) ?? str(o.workspace));
  }
  return out;
}

/** Legacy task folders of one agent. A folder without a transcript file is skipped. */
export async function* findTaskFolders(config: TaskTreeConfig, options: FindOptions): AsyncGenerator<SessionRef> {
  for (const root of taskRoots(config, options)) {
    const entries = await list(join(root, 'tasks'));
    if (!entries.length) continue;
    const index = await readTaskIndex(join(root, config.historyFile));
    for (const e of entries) {
      if (!e.dir) continue;
      const dir = join(root, 'tasks', e.name);
      const st = await taskStats(dir);
      if (!st || (options.modifiedSince && st.mtime < options.modifiedSince)) continue;
      yield defined({
        agent: config.agent,
        id: e.name,
        file: dir,
        size: 0,
        modifiedAt: st.mtime.toISOString(),
        project: index.get(e.name),
      });
    }
  }
}

/** A ref for a task folder named directly (stats only). */
export async function taskFolderRef(agent: AgentId, dir: string): Promise<SessionRef> {
  const st = await taskStats(dir);
  return { agent, id: basename(dir), file: dir, size: 0, modifiedAt: (st?.mtime ?? new Date(0)).toISOString() };
}

// ---------------------------------------------------------------- SDK sessions

export interface ClinePaths {
  root: string;
  data: string;
  /** Folder holding `sessions.db`. */
  db: string;
  /** Folder holding one folder per root session. */
  sessions: string;
}

/**
 * The SDK's folders, as sdk/packages/shared/src/storage/paths.ts resolves
 * them: root $CLINE_DIR else `~/.cline`; data $CLINE_DATA_DIR else
 * `<root>/data`; db $CLINE_DB_DATA_DIR else `<data>/db`; sessions
 * $CLINE_SESSION_DATA_DIR else `<data>/sessions`. An explicit
 * `options.clineDir` stands for the whole tree and ignores those variables,
 * so a caller naming a folder reads exactly that folder.
 */
export function clinePaths(options: FindOptions = {}): ClinePaths {
  if (options.clineDir) {
    const data = join(options.clineDir, 'data');
    return { root: options.clineDir, data, db: join(data, 'db'), sessions: join(data, 'sessions') };
  }
  const root = envValue(options, 'CLINE_DIR') ?? join(homeOf(options), '.cline');
  const data = envValue(options, 'CLINE_DATA_DIR') ?? join(root, 'data');
  return {
    root,
    data,
    db: envValue(options, 'CLINE_DB_DATA_DIR') ?? join(data, 'db'),
    sessions: envValue(options, 'CLINE_SESSION_DATA_DIR') ?? join(data, 'sessions'),
  };
}

/** What the index knows about one session. */
interface IndexRow {
  sessionId: string;
  cwd?: string;
  parentSessionId?: string;
  agentId?: string;
  isSubagent?: boolean;
  messagesPath?: string;
}

const nonEmpty = (v: unknown): string | undefined => {
  const s = str(v)?.trim();
  return s ? s : undefined;
};

/** Rows of the `sessions` table, reading only the columns that exist. Empty when the database or node:sqlite is missing. */
async function dbRows(dbFile: string): Promise<IndexRow[]> {
  if (!existsSync(dbFile)) return [];
  const db = await openDb(dbFile);
  if (typeof db === 'string') return [];
  try {
    const cols = db.columns('sessions');
    if (!cols.has('session_id')) return [];
    const want = ['session_id', 'cwd', 'workspace_root', 'parent_session_id', 'agent_id', 'is_subagent', 'messages_path'].filter((c) => cols.has(c));
    const rows: IndexRow[] = [];
    for (const r of db.iterate(`SELECT ${want.map((c) => `"${c}"`).join(', ')} FROM sessions ORDER BY session_id`)) {
      const sessionId = nonEmpty(r.session_id);
      if (!sessionId) continue;
      const sub = r.is_subagent;
      rows.push(defined({
        sessionId,
        cwd: nonEmpty(r.cwd) ?? nonEmpty(r.workspace_root),
        parentSessionId: nonEmpty(r.parent_session_id),
        agentId: nonEmpty(r.agent_id),
        isSubagent: sub === undefined || sub === null ? undefined : Number(sub) === 1,
        messagesPath: nonEmpty(r.messages_path),
      }));
    }
    return rows;
  } catch {
    // A locked or damaged index must not stop discovery: the folder scan below still finds the sessions.
    return [];
  } finally {
    db.close();
  }
}

/** Rows of the file backend's index (`sessions.index.json`, camelCase `SessionRow`s). */
async function fileIndexRows(file: string): Promise<IndexRow[]> {
  const doc = await readJsonDoc(file);
  if (!('value' in doc)) return [];
  const sessions = obj(obj(doc.value)?.sessions);
  if (!sessions) return [];
  const rows: IndexRow[] = [];
  for (const [key, v] of Object.entries(sessions)) {
    const r = obj(v);
    if (!r) continue;
    rows.push(defined({
      sessionId: nonEmpty(r.sessionId) ?? key,
      cwd: nonEmpty(r.cwd) ?? nonEmpty(r.workspaceRoot),
      parentSessionId: nonEmpty(r.parentSessionId),
      agentId: nonEmpty(r.agentId),
      isSubagent: typeof r.isSubagent === 'boolean' ? r.isSubagent : undefined,
      messagesPath: nonEmpty(r.messagesPath),
    }));
  }
  return rows;
}

/**
 * Session id and links for a transcript file in a session folder, from the
 * layout alone: `<root>/<root>.messages.json` is the root session;
 * `<root>/<agent>.messages.json` is the subagent `<root>__<agent>`;
 * `<root>/<agent>__<task>.messages.json` is the team task
 * `<root>__teamtask__<agent>__<task>` (session-artifacts.ts
 * `childArtifactFileStem`, session-graph.ts). Inference: an agent id that
 * itself contains "__" reads as a team task here; the index, when present,
 * overrides this.
 */
export function sdkLayout(messagesFile: string): { id: string; rootId: string; subagent?: SubagentInfo } {
  const rootId = basename(dirname(messagesFile));
  const stem = basename(messagesFile).replace(/\.messages\.json$/, '');
  if (stem === rootId) return { id: rootId, rootId };
  const cut = stem.lastIndexOf('__');
  if (cut > 0) {
    const agentId = stem.slice(0, cut);
    return { id: `${rootId}__teamtask__${stem}`, rootId, subagent: { agentId, type: 'teammate' } };
  }
  return { id: `${rootId}__${stem}`, rootId, subagent: { agentId: stem, type: 'subagent' } };
}

/** SDK sessions: the index (database or file backend) joined with a scan of the session folders. */
export async function* findSdkSessions(options: FindOptions): AsyncGenerator<SessionRef> {
  const paths = clinePaths(options);
  const rows = [...(await dbRows(join(paths.db, 'sessions.db'))), ...(await fileIndexRows(join(paths.sessions, 'sessions.index.json')))];
  // The index stores each transcript's path as the writer spelled it, and
  // the folder scan builds paths with this platform's separators. The same
  // file can be spelled two ways (forward slashes on Windows, a `./` or
  // `..` segment, a drive letter in another case), and comparing the raw
  // strings would list that one transcript as two sessions. So both sides
  // are compared by a normalised key: resolved, and without case on Windows,
  // whose file names are case-insensitive.
  const pathKey = (p: string): string => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const byPath = new Map<string, IndexRow>();
  const byId = new Map<string, IndexRow>();
  for (const r of rows) {
    if (!byId.has(r.sessionId)) byId.set(r.sessionId, r);
    if (r.messagesPath && !byPath.has(pathKey(r.messagesPath))) byPath.set(pathKey(r.messagesPath), r);
  }

  // Every transcript on disk, by path key. The index may also point at files
  // outside the default folders (messages_path is stored absolute).
  const files = new Map<string, string>();
  for (const e of await list(paths.sessions)) {
    if (!e.dir) continue;
    for (const f of await list(join(paths.sessions, e.name))) {
      if (f.file && f.name.endsWith('.messages.json')) {
        const p = join(paths.sessions, e.name, f.name);
        files.set(pathKey(p), p);
      }
    }
  }
  for (const [k, r] of byPath) if (!files.has(k) && existsSync(r.messagesPath!)) files.set(k, resolve(r.messagesPath!));

  const refs: SessionRef[] = [];
  for (const [k, file] of files) {
    const layout = sdkLayout(file);
    const row = byPath.get(k) ?? byId.get(layout.id);
    const id = row?.sessionId ?? layout.id;
    const isSub = row?.isSubagent ?? layout.subagent !== undefined;
    if (isSub && options.includeSubagents === false) continue;
    let s;
    try {
      s = await stat(file);
    } catch {
      continue;
    }
    if (options.modifiedSince && s.mtime < options.modifiedSince) continue;
    const rootRow = byId.get(layout.rootId);
    const subagent: SubagentInfo | undefined = isSub
      ? defined({ ...layout.subagent, agentId: row?.agentId ?? layout.subagent?.agentId })
      : undefined;
    refs.push(defined({
      agent: 'cline' as const,
      id,
      file,
      size: s.size,
      modifiedAt: s.mtime.toISOString(),
      project: row?.cwd ?? rootRow?.cwd,
      parentSessionId: isSub ? (row?.parentSessionId ?? layout.rootId) : undefined,
      subagent,
    }));
  }
  refs.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  yield* refs;
}

/** Files of an SDK session that feed its events, for the fingerprint and the reader. */
export function sdkSessionFiles(messagesFile: string): { manifest: string; compaction?: string } {
  const layout = sdkLayout(messagesFile);
  const dir = dirname(messagesFile);
  // A subagent has no manifest of its own: the root's manifest gives its working folder.
  const manifest = join(dir, `${layout.rootId}.json`);
  return layout.subagent ? { manifest } : { manifest, compaction: join(dir, `${layout.rootId}.compaction.json`) };
}

// ---------------------------------------------------------------- bare paths

const LEGACY_FILE_NAMES = new Set<string>(LEGACY_TASK_FILES);

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** True for a legacy task folder: it holds one of the transcript files. */
function isTaskFolder(dir: string): boolean {
  return existsSync(join(dir, 'ui_messages.json')) || existsSync(join(dir, 'api_conversation_history.json'));
}

/** True for an SDK session folder: it holds `<name>.messages.json` or `<name>.json`. */
function isSessionFolder(dir: string): boolean {
  const id = basename(dir);
  return existsSync(join(dir, `${id}.messages.json`));
}

/**
 * Whether a path is Cline's. The legacy file names are shared with the Roo
 * Code and Kilo Code forks: when those adapters land they must claim by their
 * extension id in the path before this one runs.
 */
export function clineClaims(path: string): boolean {
  const name = basename(path);
  if (LEGACY_FILE_NAMES.has(name)) return true;
  if (/\.(messages|compaction)\.json$/.test(name) && /[\\/]sessions[\\/][^\\/]+[\\/][^\\/]+$/.test(path)) return true;
  // The manifest `<sessions>/<id>/<id>.json`.
  if (/[\\/]sessions[\\/]([^\\/]+)[\\/]\1\.json$/.test(path)) return true;
  if (isDir(path)) return isTaskFolder(path) || isSessionFolder(path);
  return false;
}

/** The object form of an SDK messages file opens with its version, time and agent kind. */
const SDK_MESSAGES_HEAD = /^\s*\{\s*"version"\s*:\s*1\s*,\s*"updated_at"\s*:\s*"[^"]*"\s*,\s*"agent"\s*:\s*"(lead|subagent|teammate)"/;
/** A legacy ui_messages.json opens with a row's `ts` and `type`. */
const UI_MESSAGES_HEAD = /^\s*\[\s*\{\s*"ts"\s*:\s*\d+\s*,\s*"type"\s*:\s*"(say|ask)"/;
export const clineSniff = (head: string): boolean => SDK_MESSAGES_HEAD.test(head) || UI_MESSAGES_HEAD.test(head);

/** A ref for a path named directly: a task folder or one of its files, or an SDK session folder or one of its files. */
export async function clineRefFor(path: string): Promise<SessionRef> {
  const name = basename(path);
  if (isDir(path)) {
    if (isTaskFolder(path)) return taskFolderRef('cline', path);
    if (isSessionFolder(path)) return sdkRef(join(path, `${name}.messages.json`));
    return taskFolderRef('cline', path);
  }
  if (LEGACY_FILE_NAMES.has(name)) return taskFolderRef('cline', dirname(path));
  if (name.endsWith('.messages.json')) return sdkRef(path);
  const dir = dirname(path);
  if (name === `${basename(dir)}.json` || name === `${basename(dir)}.compaction.json`) return sdkRef(join(dir, `${basename(dir)}.messages.json`));
  // A JSON file sniffed as Cline's: decide by its shape.
  return name.endsWith('.json') && !isTaskFolder(dir) ? sdkRef(path) : taskFolderRef('cline', dir);
}

async function sdkRef(file: string): Promise<SessionRef> {
  const layout = sdkLayout(file);
  let size = 0;
  let mtime = new Date(0);
  try {
    const s = await stat(file);
    size = s.size;
    mtime = s.mtime;
  } catch {
    // missing: the reader reports it
  }
  return defined({
    agent: 'cline' as const,
    id: layout.id,
    file,
    size,
    modifiedAt: mtime.toISOString(),
    parentSessionId: layout.subagent ? layout.rootId : undefined,
    subagent: layout.subagent,
  });
}

/** True when the ref is an SDK session (its file is a messages JSON), false for a legacy task folder. */
export const isSdkRef = (ref: SessionRef): boolean => ref.file.endsWith('.json');

