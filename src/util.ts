/** Small, total helpers for reading untrusted JSON. None of them throw. */

export type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
export function obj(v: unknown): Obj | undefined {
  return isObj(v) ? v : undefined;
}
export function arr(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}
export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
/** A finite number, or undefined. */
export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
export function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

/** Copy only the defined values, so optional properties stay absent (exactOptionalPropertyTypes). */
export function defined<T extends Obj>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}

/** Keys of `o` not in `known`, prefixed with `prefix`. */
export function unknownKeys(o: Obj, known: ReadonlySet<string>, prefix = ''): string[] {
  const out: string[] = [];
  for (const k of Object.keys(o)) if (!known.has(k)) out.push(prefix + k);
  return out;
}

/** Parse JSON without throwing; returns `undefined` on failure. */
export function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Seconds or milliseconds since epoch, or an ISO string, to ISO 8601. */
export function toIso(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  const n = num(v);
  if (n === undefined) return undefined;
  const ms = n < 1e12 ? n * 1000 : n;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Record `<prefix><key>:type` in `out` for each key that is present in `o`
 * but fails `check`. A catalogued field whose value changed type is drift,
 * just like a new field: without this it would be read as missing or zero.
 */
export function checkTypes(o: Obj, keys: readonly string[], check: (v: unknown) => boolean, prefix: string, out: string[]): void {
  for (const k of keys) if (k in o && !check(o[k])) out.push(`${prefix}${k}:type`);
}
export const isNum = (v: unknown): boolean => num(v) !== undefined;
export const isStr = (v: unknown): boolean => typeof v === 'string';

/** A count with its noun, singular for 1 ("1 session", "2 sessions"), digits grouped in en-US style. */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? singular : pluralForm}`;
}
