import { num, toIso } from '../util.js';

/**
 * A Goose time value as ISO 8601. SQLite's CURRENT_TIMESTAMP and
 * `datetime('now')` write `YYYY-MM-DD HH:MM:SS` in UTC without a zone; sqlx
 * writes chrono times as RFC 3339; message and ledger times are epoch
 * seconds (Goose also accepts milliseconds above 10^10, see
 * `normalized_message_timestamp_sql`), sometimes as numeric text because
 * `strftime('%s','now')` returns text.
 */
export function sqlTime(v: unknown): string | undefined {
  if (typeof v === 'bigint') return toIso(Number(v));
  if (num(v) !== undefined) return toIso(v);
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const s = v.trim();
  if (/^\d+$/.test(s)) return toIso(Number(s));
  const bare = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)$/.exec(s);
  const d = new Date(bare ? `${bare[1]}T${bare[2]}Z` : s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** An integer column value (number or bigint) as a number. */
export function intOf(v: unknown): number | undefined {
  if (typeof v === 'bigint') return Number(v);
  return num(v);
}

/** A number, bigint or null: the types an INTEGER or REAL column may hold. Anything else is drift. */
export const isCount = (v: unknown): boolean => v === null || v === undefined || typeof v === 'bigint' || num(v) !== undefined;

/** A TEXT column read as a string; node:sqlite returns BLOB-typed values as bytes. */
export function textOf(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  return undefined;
}
