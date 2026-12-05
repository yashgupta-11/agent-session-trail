import type { Fingerprint } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { AgentId, RecordReport, SessionEvent, SessionRef } from '../schema.js';
import type { Obj } from '../util.js';

/** Passed to an adapter's `read`. */
export interface ReadContext {
  /** Byte cap for one line or one record; larger ones become `line_too_long` unknown events. */
  maxLineBytes?: number;
  /** Read buffer size for streamed files. */
  highWaterMark?: number;
  /**
   * Call once per source record (a JSONL line, a database row, an element of
   * a JSON array) with what the adapter made of it. `doctor` builds its drift
   * report from these.
   */
  report(r: Omit<RecordReport, 'agent'>): void;
}

/**
 * One agent's support. Storage differs per agent (JSONL files, one JSON file
 * per session, a folder of message files, SQLite), so an adapter owns all
 * three steps: finding sessions, building a ref for a path the user names,
 * and streaming events. JSONL agents build `read` from `readJsonl` and a
 * per-file `RecordParser`; others implement `read` directly.
 *
 * Contract for `read`: never throw on content, keep anything not understood
 * as an `unknown` event with its raw data, report every source record, and
 * keep memory bounded for large histories (stream rows or lines).
 */
export interface Adapter {
  agent: AgentId;
  /** Find this agent's sessions. Cheap: listings and stats, not transcript contents. Missing folders yield nothing. */
  find(options: FindOptions): AsyncIterable<SessionRef>;
  /** Build a ref for a path given directly (a file, folder or database, per agent). */
  refFor(path: string): Promise<SessionRef>;
  /** Stream normalised events of one session. */
  read(ref: SessionRef, ctx: ReadContext): AsyncIterable<SessionEvent>;
  /**
   * Whether a path belongs to this agent, from the path and the first bytes
   * of the file (`head`, up to 4 KiB, empty for folders). Used to pick an
   * adapter for a bare path. `claims` wins over `sniff`.
   */
  claims?(path: string): boolean;
  sniff?(head: string, path: string): boolean;
  /**
   * A key that changes whenever this session's content may have changed, so
   * results computed from it (the usage cache) can be reused, together with
   * the newest modification time behind it (a result is stored only once
   * that time has settled: `MTIME_SETTLE_MS` in fsutil.ts says why).
   * Single-file agents use `fileFingerprint`; a database adds its `-wal` file
   * (`pathsFingerprint`). Omit it, or return undefined, and the session is
   * read every time. Must be cheap: stats only, never content.
   */
  fingerprint?(ref: SessionRef): Promise<Fingerprint | undefined>;
}

/** What a JSONL record parser makes of one record. */
export interface RecordResult {
  events: SessionEvent[];
  /** The record's type in the agent's terms, for drift reports. */
  type: string;
  status: RecordReport['status'];
  unknownFields?: string[];
}

/**
 * A per-file, stateful parser for JSONL agents. `record` is called once per
 * parsed JSON object in file order; `end` once at the end of the file.
 * Parsers may throw on input they did not expect: `readJsonl` catches it and
 * keeps the record as an unknown event, so a parser bug can never lose data
 * or stop a stream.
 */
export interface RecordParser {
  record(rec: Obj, line: number): RecordResult;
  end(): SessionEvent[];
  /** Agent version in force for the record just parsed, when known. */
  readonly agentVersion: string | undefined;
}
