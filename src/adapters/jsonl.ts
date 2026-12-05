import { readLines } from '../lines.js';
import type { RecordReport, SessionEvent, SessionRef } from '../schema.js';
import { isObj } from '../util.js';
import type { ReadContext, RecordParser, RecordResult } from './types.js';

/**
 * Shared reader for agents that write one JSON record per line. Handles the
 * line splitting, JSON errors, non-object lines, size limits and parser
 * exceptions, so a JSONL adapter only maps records.
 */
export async function* readJsonl(ref: SessionRef, ctx: ReadContext, parser: RecordParser): AsyncGenerator<SessionEvent> {
  const report = (type: string, status: RecordReport['status'], unknownFields: string[] = []): void => {
    const r: Omit<RecordReport, 'agent'> = { type, status, unknownFields };
    if (parser.agentVersion !== undefined) r.agentVersion = parser.agentVersion;
    ctx.report(r);
  };
  const lineOpts: { maxLineBytes?: number; highWaterMark?: number } = {};
  if (ctx.maxLineBytes !== undefined) lineOpts.maxLineBytes = ctx.maxLineBytes;
  if (ctx.highWaterMark !== undefined) lineOpts.highWaterMark = ctx.highWaterMark;
  let last = 0;
  for await (const item of readLines(ref.file, lineOpts)) {
    last = item.line;
    if ('readError' in item) {
      report('<read-error>', 'invalid');
      yield { kind: 'unknown', line: item.line, reason: 'read_error', detail: item.readError };
      // Stop reading, but still let the parser finish: Claude Code holds a
      // message's usage until the next message, and the Gemini replay emits
      // everything at the end, so returning here would drop events from lines
      // that were read in full before the error. Nothing read is dropped.
      break;
    }
    if ('tooLong' in item) {
      report('<line-too-long>', 'invalid');
      yield { kind: 'unknown', line: item.line, reason: 'line_too_long', detail: `${item.tooLong} bytes` };
      continue;
    }
    if (!item.text.trim()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(item.text);
    } catch (err) {
      report('<invalid-json>', 'invalid');
      yield { kind: 'unknown', line: item.line, reason: 'invalid_json', raw: item.text, detail: err instanceof Error ? err.message : String(err) };
      continue;
    }
    if (!isObj(rec)) {
      report('<not-an-object>', 'invalid');
      yield { kind: 'unknown', line: item.line, reason: 'not_an_object', raw: rec };
      continue;
    }
    let result: RecordResult;
    try {
      result = parser.record(rec, item.line);
    } catch (err) {
      const type = typeof rec.type === 'string' ? rec.type : '<untyped>';
      report(type, 'unknown');
      yield { kind: 'unknown', line: item.line, reason: 'malformed_record', type, raw: rec, detail: err instanceof Error ? err.message : String(err) };
      continue;
    }
    report(result.type, result.status, result.unknownFields);
    yield* result.events;
  }
  try {
    yield* parser.end();
  } catch (err) {
    // A parser that fails at end of file may hold pending events (Claude Code
    // emits the last message's usage there): say so rather than lose them quietly.
    report('<end-error>', 'invalid');
    yield { kind: 'unknown', line: last + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  }
}
