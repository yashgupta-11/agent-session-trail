/**
 * Read-only access to every SQLite store the adapters read (OpenCode, Kilo,
 * Goose, the Cline SDK index, Cursor's `state.vscdb` and `store.db`, and the
 * VS Code `state.vscdb` task lists of Roo Code and the legacy Kilo Code
 * extension) through Node's built-in `node:sqlite`, so the library keeps zero
 * runtime dependencies. `node:sqlite` exists without a flag from Node 22.13
 * and 23.4; on older Node, `openDb` returns an error string and adapters turn
 * it into an `unknown` event instead of failing.
 *
 * Databases are opened read-only and never written. Side files:
 * - A database in WAL mode (OpenCode, Kilo, Goose) whose `-wal` and `-shm`
 *   files both exist, which is how a running agent leaves it, is opened
 *   read-only through them, so its most recent writes (still in the `-wal`)
 *   are read. SQLite reads and updates the shared-memory index in `-shm` as
 *   any reader of that database does.
 * - A database in WAL mode with neither file (the agent is not running and
 *   SQLite removed both when it closed) is opened with the `immutable=1` URI
 *   parameter. A plain read-only connection would create an empty `-wal`
 *   and a 32 KiB `-shm` next to the database and cannot remove them when it
 *   closes, so reading would leave files in the agent's folder and change
 *   the database's fingerprint (`-wal` is part of it) between two runs. It
 *   is safe because with no `-wal` every committed write is in the main
 *   file. It also opens a database in a folder this process cannot write
 *   (a backup volume, a read-only mount), where a plain read-only
 *   connection fails with "attempt to write a readonly database" because it
 *   cannot create `-shm`. The cost: an immutable connection takes no locks,
 *   so if the agent starts during the read and checkpoints its WAL into the
 *   main file while the read is still going, the read can see a page from
 *   before and one from after. A checkpoint needs about 1,000 pages of new
 *   writes or the agent closing again, so in a read that takes a moment
 *   this is unlikely; what follows is a `read_error` event or rows from
 *   either side of the checkpoint, never a write.
 * - When only one of the two side files exists, or the database is not in
 *   WAL mode (a rollback journal never leaves side files after a read), the
 *   plain read-only open is used.
 * - Side files are never deleted, even ones this library caused: an agent
 *   may have opened the database in the meantime and be using them.
 * If the `immutable` open fails, the plain read-only open is tried instead.
 * That is always the case on Node 22.13 and 22.14 (and 23.4 to 23.9), whose
 * node:sqlite opens without `SQLITE_OPEN_URI` (src/node_sqlite.cc gains it
 * in 22.15.0 and 23.10.0): there a closed WAL store still gets its side
 * files, and one in a read-only folder still cannot be opened.
 */
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Obj } from './util.js';

/** One row: column name to value (string, number, bigint, Uint8Array or null). */
export type Row = Obj;

/** A bound parameter value. */
export type Param = string | number | null | Uint8Array;

export interface Db {
  /** All rows of a query. Use for small result sets. */
  all(sql: string, ...params: Param[]): Row[];
  /** Rows one at a time, so memory stays bounded for large tables. */
  iterate(sql: string, ...params: Param[]): Iterable<Row>;
  /** Names of the tables in the database. */
  tables(): Set<string>;
  /** Column names of a table (empty when the table is missing). */
  columns(table: string): Set<string>;
  close(): void;
}

interface StatementSync {
  all(...params: unknown[]): unknown[];
  iterate?(...params: unknown[]): IterableIterator<unknown>;
}
interface DatabaseSync {
  prepare(sql: string): StatementSync;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean; timeout?: number }) => DatabaseSync;
}

let modulePromise: Promise<SqliteModule | string> | undefined;

/** Start of the error `openDb` returns when this Node has no node:sqlite; `doctor` tells it apart from drift. */
export const SQLITE_MISSING = 'node:sqlite is not available';

function loadSqlite(): Promise<SqliteModule | string> {
  modulePromise ??= import('node:sqlite' as string).then(
    (m) => m as SqliteModule,
    () => `${SQLITE_MISSING} in Node ${process.versions.node}; reading SQLite session stores needs Node 22.13 or later`,
  );
  return modulePromise;
}

/** Whether this Node can read SQLite stores. */
export async function sqliteAvailable(): Promise<boolean> {
  return typeof (await loadSqlite()) !== 'string';
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * Whether a database file is in WAL mode: bytes 18 and 19 of the header
 * (file format write and read versions) are 2 for WAL and 1 for a rollback
 * journal (sqlite.org/fileformat2.html, "The Database Header").
 */
function inWalMode(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(20);
    return readSync(fd, head, 0, 20, 0) === 20 && head.toString('latin1', 0, 16) === 'SQLite format 3\0' && head[18] === 2 && head[19] === 2;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A WAL-mode database with no `-wal` and no `-shm` beside it: safe to open immutable (see the header). */
export function opensImmutable(path: string): boolean {
  return inWalMode(path) && !existsSync(path + '-wal') && !existsSync(path + '-shm');
}

/** Open a database read-only. Returns an error message instead of throwing. */
export async function openDb(path: string): Promise<Db | string> {
  const mod = await loadSqlite();
  if (typeof mod === 'string') return mod;
  let db: DatabaseSync | undefined;
  if (opensImmutable(path)) {
    const url = pathToFileURL(path);
    url.searchParams.set('immutable', '1');
    try {
      db = new mod.DatabaseSync(url.href, { readOnly: true, timeout: 2000 });
      // Proves the URI named this database (a Node without URI support would fail to open a file called "file:...").
      db.prepare('SELECT count(*) FROM sqlite_master').all();
    } catch {
      try {
        db?.close();
      } catch {
        // not open
      }
      db = undefined;
    }
  }
  try {
    db ??= new mod.DatabaseSync(path, { readOnly: true, timeout: 2000 });
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const conn = db;
  const all = (sql: string, ...params: Param[]): Row[] => conn.prepare(sql).all(...params) as Row[];
  return {
    all,
    *iterate(sql, ...params) {
      const st = conn.prepare(sql);
      if (st.iterate) yield* st.iterate(...params) as IterableIterator<Row>;
      else yield* st.all(...params) as Row[];
    },
    tables: () => new Set(all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => String(r.name))),
    columns: (table) => new Set(all(`PRAGMA table_info(${quoteIdent(table)})`).map((r) => String(r.name))),
    close: () => {
      try {
        conn.close();
      } catch {
        // already closed
      }
    },
  };
}
