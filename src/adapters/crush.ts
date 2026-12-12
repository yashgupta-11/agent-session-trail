/**
 * Crush (charmbracelet/crush, read at 53032942c48d498a3cfd108183b2b47ed3d20092).
 *
 * Storage: one SQLite database `crush.db` in each project's data folder (see
 * crush-find.ts). A ref from discovery is one session (`file` = the database,
 * `id` = the session id); a bare database path (`id` = "*") reads every
 * session in it, each opening with its own `session_info`. `line`: the 1-based
 * ordinal of the source row in read order, the sessions row then its messages
 * rows ordered by created_at and id. Crush keeps no agent version; the largest
 * applied migration id in `goose_db_version` is reported as `schema-<n>`, and
 * an unknown table or column of a table this adapter reads is drift on the
 * session record.
 *
 * Records: a `sessions` row gives `session_info` and a `meta` record. Each
 * `messages` row gives one `message` plus events from its `parts` JSON
 * (`[{type, data}]`, written by marshalParts in internal/message/message.go):
 * text, image_url and binary become message text and attachments, reasoning
 * becomes `reasoning`, tool_call and tool_result become tool events joined by
 * call id (tool results are their own rows with role "tool"), finish becomes
 * a `turn` end (plus `agent_error` for an error or content_filter reason),
 * shell_command and sub_agent_report become injected user text, and an unknown
 * part type becomes an `unknown` event. `is_summary_message = 1`, or an id
 * equal to the session's `summary_message_id`, is the summary Crush leaves
 * after compacting: a `compaction` event plus the message marked
 * `compactSummary`.
 *
 * Usage, one event per session from the session's own counters, the only
 * token counts Crush persists:
 *   - `input = prompt_tokens`, `output = completion_tokens`,
 *     `cacheRead = cacheWrite = 0`, `cost` = the dollar cost Crush recorded.
 *     This is the one part of the shared rule Crush makes impossible:
 *     `prompt_tokens` is `contextTokens(usage)` (contextTokens and
 *     updateSessionTokenCounters in internal/agent/agent.go), which ADDS cache
 *     reads and cache writes to the uncached input. The split is never stored
 *     (no cache columns on `sessions`, no usage in message parts), so cache
 *     reads and writes cannot be excluded from `input`. `completion_tokens`
 *     includes reasoning with no separate count.
 *   - `model` and `provider` are inferred from the last assistant message,
 *     since the session row names neither (model prefers `model`, the provider
 *     model id, over the gateway's `prism_model_id` and the display
 *     `model_name`). Absent when a session has no assistant message.
 *   - `dedupeKey = crush:<sessionId>`, so a database copied into another data
 *     folder still counts each session's call once.
 *
 * Other inferences: `parent_session_id` marks a subagent session; `project`
 * comes from the registry's project `path` (the sessions table has no cwd);
 * a binary part is a file attachment named by its `Path` with `MIMEType` (its
 * `Data` is base64 and is not decoded); `TextContent.context`, which Crush
 * keeps only to replay the exact prompt, is not user text and is not emitted;
 * `TextContent.hidden`, shell commands and subagent reports are agent-written
 * and marked `injected`; a finish `time` minus the message's `created_at` is
 * the turn duration. Nothing is dropped: invalid JSON, unexpected shapes and
 * unknown roles become `unknown` events with the raw row.
 */
import { pathsFingerprint } from '../fsutil.js';
import type { Attachment, Role, SessionEvent, SessionRef, TokenUsage } from '../schema.js';
import { openDb, type Db, type Row } from '../sqlite.js';
import { arr, checkTypes, defined, isObj, num, obj, str, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  FINISH_REASONS,
  KNOWN_TABLES,
  MESSAGE_COLUMNS,
  MESSAGE_COUNT_COLUMNS,
  PART_FIELDS,
  PART_WRAPPER_FIELDS,
  ROLES,
  SESSION_COLUMNS,
  SESSION_COUNT_COLUMNS,
} from './crush-catalog.js';
import { intOf, isCount, stamp, textOf } from './crush-util.js';
import { ALL_SESSIONS, findCrush, crushClaims, crushRefFor } from './crush-find.js';
import type { Adapter, ReadContext } from './types.js';

export const crush: Adapter = {
  agent: 'crush',
  find: findCrush,
  refFor: crushRefFor,
  read,
  fingerprint: (ref) => pathsFingerprint([ref.file, ref.file + '-wal']),
  claims: crushClaims,
};

type Base = { line: number; timestamp?: string; recordId?: string };
type Report = (type: string, status: 'mapped' | 'passthrough' | 'unknown' | 'invalid', unknownFields: string[]) => void;

function modelOf(row: Row): string | undefined {
  return str(row.model) ?? str(row.prism_model_id) ?? str(row.model_name) ?? str(row.prism_model_name) ?? undefined;
}

async function* read(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const db = await openDb(ref.file);
  if (typeof db === 'string') {
    ctx.report({ type: '<open-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: db };
    return;
  }
  const counter = { n: 0 };
  try {
    yield* readDb(db, ref, ctx, counter);
  } catch (err) {
    ctx.report({ type: '<read-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: counter.n + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    db.close();
  }
}

function* readDb(db: Db, ref: SessionRef, ctx: ReadContext, counter: { n: number }): Generator<SessionEvent> {
  const tables = db.tables();
  const drift: string[] = [];
  for (const t of tables) if (!KNOWN_TABLES.has(t) && !t.startsWith('sqlite_')) drift.push('table:' + t);
  for (const [t, known] of [['sessions', SESSION_COLUMNS], ['messages', MESSAGE_COLUMNS]] as const) {
    if (tables.has(t)) for (const c of db.columns(t)) if (!known.has(c)) drift.push(`column:${t}.${c}`);
  }
  const version = tables.has('goose_db_version') ? intOf(db.all('SELECT MAX(version_id) AS v FROM goose_db_version')[0]?.v) : undefined;
  const agentVersion = version !== undefined ? `schema-${version}` : undefined;
  const report: Report = (type, status, unknownFields) => ctx.report(defined({ type, status, unknownFields, agentVersion }));

  if (!tables.has('sessions')) {
    report('<no-sessions-table>', 'unknown', drift);
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: 'no sessions table: not a Crush session database' };
    return;
  }
  const ids = ref.id === ALL_SESSIONS ? db.all('SELECT id FROM sessions ORDER BY id').map((r) => String(r.id)) : [ref.id];
  for (const id of ids) yield* readOne(db, id, tables, drift, report, counter);
}

function* readOne(db: Db, id: string, tables: ReadonlySet<string>, drift: readonly string[], report: Report, counter: { n: number }): Generator<SessionEvent> {
  const row = db.all('SELECT * FROM sessions WHERE id = ?', id)[0];
  const sessionLine = ++counter.n;
  if (!row) {
    report('session', 'unknown', []);
    yield { kind: 'unknown', line: sessionLine, reason: 'read_error', detail: `session ${id} not found` };
    return;
  }
  const fields = [...drift];
  checkTypes(row, SESSION_COUNT_COLUMNS, isCount, '', fields);
  const parent = str(row.parent_session_id) || undefined;
  const summaryId = str(row.summary_message_id) || undefined;
  report('session', 'mapped', fields);
  const head: Base = defined({ line: sessionLine, timestamp: stamp(row.created_at) });
  yield defined({
    kind: 'session_info' as const,
    ...head,
    sessionId: id,
    title: str(row.title) || undefined,
    parentSessionId: parent,
    subagent: parent ? {} : undefined,
  });
  yield { kind: 'meta', ...head, type: 'session', raw: row };

  const mapper = new MessageMapper();
  if (tables.has('messages')) {
    for (const m of db.iterate('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at, id', id)) {
      yield* messageRow(m, mapper, summaryId, ++counter.n, report);
    }
  }

  // The only token counts Crush stores: inclusive prompt tokens and output.
  const usage: TokenUsage = {
    input: intOf(row.prompt_tokens) ?? 0,
    output: intOf(row.completion_tokens) ?? 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  yield defined({
    kind: 'usage' as const,
    line: sessionLine,
    timestamp: stamp(row.updated_at) ?? head.timestamp,
    model: mapper.lastModel,
    provider: mapper.lastProvider,
    usage,
    cost: num(row.cost),
    dedupeKey: `crush:${id}`,
  });
}

function messageRow(row: Row, mapper: MessageMapper, summaryId: string | undefined, line: number, report: Report): SessionEvent[] {
  const role = str(row.role) ?? '<missing>';
  const type = 'message:' + role;
  const base: Base = defined({ line, timestamp: stamp(row.created_at), recordId: str(row.id) });
  const text = textOf(row.parts);
  const content = text === undefined ? undefined : tryJson(text);
  if (text !== undefined && content === undefined) {
    report('<invalid-json>', 'invalid', []);
    return [ { kind: 'unknown', ...base, reason: 'invalid_json', raw: text } ];
  }
  if (!ROLES.has(role)) {
    report(type, 'unknown', []);
    return [ { kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: row } ];
  }
  if (!Array.isArray(content)) {
    report(type, 'unknown', ['parts:type']);
    return [ { kind: 'unknown', ...base, reason: 'malformed_record', type, raw: row } ];
  }
  const fields: string[] = [];
  checkTypes(row, MESSAGE_COUNT_COLUMNS, isCount, '', fields);
  const events = mapper.map(role, content, row, base, summaryId, fields);
  report(type, 'mapped', fields);
  return events;
}

class MessageMapper {
  private toolNames = new Map<string, string>();
  lastModel: string | undefined;
  lastProvider: string | undefined;

  map(role: string, parts: unknown[], row: Row, base: Base, summaryId: string | undefined, fields: string[]): SessionEvent[] {
    const texts: string[] = [];
    const attachments: Attachment[] = [];
    const before: SessionEvent[] = [];
    const after: SessionEvent[] = [];
    let injected = false;

    for (const part of parts) {
      if (!isObj(part)) {
        fields.push('part:<not-an-object>');
        after.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', raw: part });
        continue;
      }
      const type = str(part.type) ?? '<untyped>';
      const known = PART_FIELDS[type];
      if (!known) {
        fields.push('part:' + type);
        after.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type, raw: part });
        continue;
      }
      fields.push(...unknownKeys(part, PART_WRAPPER_FIELDS, 'part.'));
      const d: Obj = obj(part.data) ?? {};
      fields.push(...unknownKeys(d, known, `part:${type}.`));
      switch (type) {
        case 'text': {
          const t = str(d.text) ?? '';
          if (t) texts.push(t);
          if (d.hidden === true) injected = true;
          break;
        }
        case 'image_url':
          attachments.push(defined({ type: 'image' as const, source: str(d.url) }));
          break;
        case 'binary':
          attachments.push(defined({ type: 'file' as const, mediaType: str(d.MIMEType), source: str(d.Path) }));
          break;
        case 'reasoning': {
          const thinking = str(d.thinking) ?? '';
          const signed = str(d.signature) || str(d.thought_signature);
          before.push(defined({
            kind: 'reasoning' as const, ...base, text: thinking,
            encrypted: !thinking && signed ? true : undefined, messageId: str(row.id),
          }));
          break;
        }
        case 'tool_call': {
          const callId = str(d.id) ?? '';
          const name = str(d.name) ?? '';
          this.toolNames.set(callId, name);
          const inputText = str(d.input);
          after.push(defined({
            kind: 'tool_call' as const, ...base, callId, name,
            input: inputText === undefined ? d.input : (tryJson(inputText) ?? inputText), messageId: str(row.id),
          }));
          break;
        }
        case 'tool_result': {
          const callId = str(d.tool_call_id) ?? '';
          const name = str(d.name) || this.toolNames.get(callId);
          const metadataText = str(d.metadata);
          const details = defined({
            name: str(d.name),
            data: str(d.data),
            mimeType: str(d.mime_type),
            metadata: metadataText === undefined ? undefined : (tryJson(metadataText) ?? metadataText),
          });
          after.push(defined({
            kind: 'tool_result' as const, ...base, callId, name,
            output: str(d.content) ?? '',
            isError: d.is_error === true || undefined,
            orphan: name === undefined || undefined,
            details: Object.keys(details).length ? details : undefined,
          }));
          break;
        }
        case 'finish': {
          const reason = str(d.reason) ?? '';
          if (reason && !FINISH_REASONS.has(reason)) fields.push(`part:finish.reason:${reason}`);
          const created = intOf(row.created_at) ?? 0;
          const at = intOf(d.time) ?? created;
          after.push(defined({
            kind: 'turn' as const, ...base,
            phase: reason === 'canceled' ? ('aborted' as const) : ('end' as const),
            durationMs: at >= created ? (at - created) * 1000 : undefined,
            reason: reason && reason !== 'end_turn' && reason !== 'tool_use' ? reason : undefined,
          }));
          if (reason === 'error' || reason === 'content_filter') {
            after.push(defined({ kind: 'agent_error' as const, ...base, message: str(d.message) || reason, code: reason }));
          }
          break;
        }
        case 'shell_command': {
          injected = true;
          texts.push(`$ ${str(d.command) ?? ''}\n${str(d.output) ?? ''}\n(exit code ${intOf(d.exit_code) ?? 0})`);
          break;
        }
        case 'sub_agent_report': {
          injected = true;
          const label = str(d.label) ?? '';
          const job = str(d.job);
          texts.push(`${label}${job ? ` (job ${job})` : ''}: ${str(d.output) ?? ''}`);
          break;
        }
      }
    }

    if (role === 'assistant') {
      const model = modelOf(row);
      if (model) this.lastModel = model;
      this.lastProvider = str(row.provider) || undefined;
    }
    const summary = intOf(row.is_summary_message) === 1 || (summaryId !== undefined && summaryId === str(row.id));
    const text = texts.join('\n');
    const events: SessionEvent[] = [...before];
    if (role !== 'tool' || text || attachments.length) {
      events.push(defined({
        kind: 'message' as const, ...base, role: role as Role, text,
        model: role === 'assistant' ? modelOf(row) : undefined,
        injected: injected || summary || undefined,
        attachments: attachments.length ? attachments : undefined,
        messageId: str(row.id),
        compactSummary: summary || undefined,
      }));
    }
    if (summary) events.push(defined({ kind: 'compaction' as const, ...base, summary: text || undefined }));
    events.push(...after);
    return events;
  }
}
