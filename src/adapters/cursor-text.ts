/**
 * User-turn text of Cursor's agent (CLI transcripts and store messages).
 * Cursor wraps what the person typed in `<user_query>` and opens the turn
 * with a `<timestamp>` tag holding the local send minute and, usually, its
 * UTC offset: `<timestamp>Thursday, Sep 3, 2026, 6:52 AM (UTC-7)</timestamp>`
 * (codeburn cursor-agent.ts L53-60, L241-260; cursor.ts L553-585). Text it
 * injects on its own (`<user_info>`, summaries) carries no `<user_query>`.
 */
import type { SessionEvent } from '../schema.js';
import { defined } from '../util.js';
import { INJECTED_TAGS, SUMMARY_PREFIX } from './cursor-catalog.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TIMESTAMP = /<timestamp>\s*[A-Za-z]+, ([A-Za-z]{3}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) (AM|PM)(?: \(UTC(?:([+-]\d{1,2})(?::(\d{2}))?)?\))?\s*<\/timestamp>/;
const QUERY = /<user_query>([\s\S]*?)(?:<\/user_query>|$)/g;

/**
 * A `<timestamp>` tag as ISO 8601. With no offset in the tag, the minute is
 * read in this machine's zone (as codeburn does, cursor.ts L579-580;
 * Inference: the reader runs where Cursor wrote it). Impossible dates are
 * refused.
 */
export function promptTime(text: string): string | undefined {
  const m = TIMESTAMP.exec(text);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]!);
  const [day, year, h12, minute] = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  const offH = m[7] !== undefined ? Number(m[7]) : 0;
  const offM = m[8] !== undefined ? Number(m[8]) : 0;
  if (month < 0 || h12 < 1 || h12 > 12 || minute > 59 || Math.abs(offH) > 14 || offM > 59) return undefined;
  const cal = new Date(Date.UTC(year, month, day));
  if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month || cal.getUTCDate() !== day) return undefined;
  const hour = (h12 % 12) + (m[6] === 'PM' ? 12 : 0);
  const zoned = /\(UTC/.test(m[0]);
  if (!zoned) return new Date(year, month, day, hour, minute).toISOString();
  const offset = offH * 60 + (m[7]?.startsWith('-') ? -offM : offM);
  return new Date(Date.UTC(year, month, day, hour, minute) - offset * 60_000).toISOString();
}

/**
 * Events for one user turn's text: the typed prompt (inside `<user_query>`)
 * as a user message carrying the turn's time, and anything else in the turn
 * (attached context) as an injected user message, so nothing is dropped.
 * A turn with no `<user_query>` is typed text unless it opens with one of
 * Cursor's own wrapper tags or is a conversation summary (then injected,
 * plus a compaction event; Inference from codeburn's fixture text).
 */
export function promptEvents(text: string, base: { line: number; recordId?: string }): SessionEvent[] {
  const timestamp = promptTime(text);
  const withoutTime = text.replace(TIMESTAMP, '');
  const queries: string[] = [];
  const rest = withoutTime.replace(QUERY, (_all, q: string) => {
    queries.push(q.trim());
    return '';
  }).trim();
  const at = defined({ ...base, timestamp });
  const out: SessionEvent[] = [];
  if (queries.length) {
    out.push({ kind: 'message', ...at, role: 'user', text: queries.join('\n\n') });
    if (rest) out.push({ kind: 'message', ...base, role: 'user', text: rest, injected: true });
    return out;
  }
  const body = withoutTime.trim();
  const summary = body.startsWith(SUMMARY_PREFIX);
  const injected = summary || INJECTED_TAGS.some((t) => body.startsWith(`<${t}>`));
  if (summary) out.push({ kind: 'compaction', ...at, summary: body });
  out.push(defined({ kind: 'message' as const, ...at, role: 'user' as const, text: body, injected: injected || undefined, compactSummary: summary || undefined }));
  return out;
}
