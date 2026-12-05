/**
 * Cursor Agent CLI and Agents Window history (see cursor.ts for the rules
 * and cursor-find.ts for the layout): JSONL transcripts, legacy text
 * transcripts and `store.db` session stores. None of them records token
 * counts (codeburn docs/providers/cursor-agent.md: "transcripts and
 * `store.db` record no token counts"), so these readers emit no usage
 * events and mark every session `usageRecorded: false`.
 */
import { join } from 'node:path';
import { list } from '../fsutil.js';
import type { SessionEvent, SessionInfoEvent, SessionRef } from '../schema.js';
import { readLines } from '../lines.js';
import { openDb, type Db } from '../sqlite.js';
import { arr, checkTypes, defined, isObj, isStr, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  STORE_BLOB_COLUMNS,
  STORE_BLOCK_FIELDS,
  STORE_MESSAGE_FIELDS,
  STORE_META_COLUMNS,
  STORE_META_FIELDS,
  STORE_ROLES,
  STORE_SECRET_FIELDS,
  STORE_TABLES,
  TRANSCRIPT_BLOCK_FIELDS,
  TRANSCRIPT_LINE_FIELDS,
  TRANSCRIPT_MESSAGE_FIELDS,
  TURN_STATUSES,
} from './cursor-catalog.js';
import { cwdFromSlug, findStore, storeHashes, storeHome, transcriptPlace } from './cursor-find.js';
import { promptEvents } from './cursor-text.js';
import { readJsonl } from './jsonl.js';
import type { ReadContext, RecordParser, RecordResult } from './types.js';

type Base = { line: number; timestamp?: string; recordId?: string };
type Status = 'mapped' | 'passthrough' | 'unknown' | 'invalid';

/** Tool names of calls seen so far, and calls with no result yet per name (for results that carry no call id). */
class ToolLedger {
  private names = new Map<string, string>();
  private open = new Map<string, string[]>();

  call(id: string, name: string): void {
    this.names.set(id, name);
    const q = this.open.get(name) ?? [];
    q.push(id);
    this.open.set(name, q);
  }

  /**
   * The call a result answers: its own id when it has one, else the oldest
   * open call of the same name (Inference: Cursor's transcript blocks show
   * no call id in either parser).
   */
  result(id: string | undefined, name: string | undefined): { callId: string; name?: string; orphan: boolean } {
    if (id !== undefined) {
      const known = this.names.get(id);
      this.close(id, known);
      return defined({ callId: id, name: known ?? name, orphan: known === undefined });
    }
    const q = name !== undefined ? this.open.get(name) : undefined;
    const callId = q?.shift();
    if (callId !== undefined) return { callId, name: name!, orphan: false };
    return defined({ callId: '', name, orphan: true });
  }

  private close(id: string, name: string | undefined): void {
    if (name === undefined) return;
    const q = this.open.get(name);
    const i = q?.indexOf(id) ?? -1;
    if (i >= 0) q!.splice(i, 1);
  }
}

/** Text of a tool result's content: a string, or text parts joined. */
function resultText(v: unknown): string {
  if (typeof v === 'string') return v;
  const parts = arr(v);
  if (parts) return parts.map((p) => (typeof p === 'string' ? p : str(obj(p)?.text) ?? '')).filter((t) => t).join('\n');
  return v === undefined || v === null ? '' : JSON.stringify(v);
}

// ---------------------------------------------------------------------------
// Session facts shared by transcripts

/**
 * The first event of a transcript: id, parent, cwd from the project slug
 * (confirmed against the `chats/<hash>` folder names, see cwdFromSlug), and
 * title, model and start time from the session's `store.db` meta when one
 * exists.
 */
async function transcriptInfo(ref: SessionRef): Promise<SessionInfoEvent> {
  const { home, slug } = transcriptPlace(ref.file);
  const store = home ? await findStore(home, ref.id) : undefined;
  const meta = store ? await storeMeta(store.path) : undefined;
  const hashes = store ? new Set([store.hash]) : home ? await storeHashes(home) : new Set<string>();
  const model = str(meta?.lastUsedModel);
  return defined({
    kind: 'session_info' as const,
    line: 1,
    timestamp: toIso(meta?.createdAt),
    sessionId: ref.id,
    cwd: slug ? cwdFromSlug(slug, hashes) : undefined,
    title: str(meta?.name) || undefined,
    model: model && model !== 'default' ? model : undefined,
    parentSessionId: ref.parentSessionId,
    subagent: ref.subagent,
    usageRecorded: false,
  });
}

/** `meta['0']` of a store: hex-encoded JSON (codeburn cursor-agent.ts L574-576; jazzyalex/agent-sessions CursorChatMetaReader.swift L110-140). */
function decodeMeta(v: unknown): Obj | undefined {
  const s = typeof v === 'string' ? v : v instanceof Uint8Array ? new TextDecoder().decode(v) : undefined;
  if (!s || !/^(?:[0-9a-f]{2})+$/i.test(s)) return undefined;
  return obj(tryJson(Buffer.from(s, 'hex').toString('utf8')));
}

async function storeMeta(path: string): Promise<Obj | undefined> {
  const db = await openDb(path);
  if (typeof db === 'string') return undefined;
  try {
    return decodeMeta(db.all("SELECT value FROM meta WHERE key = '0'")[0]?.value);
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/** A copy without fields that must never leave the file (the store's blob encryption key). */
function redacted(o: Obj): Obj {
  const out: Obj = { ...o };
  for (const k of STORE_SECRET_FIELDS) if (k in out) out[k] = '<redacted>';
  return out;
}

// ---------------------------------------------------------------------------
// JSONL transcripts

/**
 * One transcript line: `{role, message: {content: [...]}}` or
 * `{type: "turn_ended", status, error}` (codeburn cursor-agent.ts L262-337;
 * jazzyalex/agent-sessions CursorSessionParser.swift L192-360). Lines carry no time,
 * id or model; the time comes from a prompt's `<timestamp>` tag. Tool calls
 * carry no id, so each gets `<line>:<block index>`.
 */
class TranscriptParser implements RecordParser {
  readonly agentVersion = undefined;
  private tools = new ToolLedger();

  record(rec: Obj, line: number): RecordResult {
    const fields = unknownKeys(rec, TRANSCRIPT_LINE_FIELDS);
    if (rec.role === undefined && rec.type === 'turn_ended') {
      const status = str(rec.status);
      if (status !== undefined && !TURN_STATUSES.has(status)) fields.push('status:' + status);
      checkTypes(rec, ['status', 'error'], isStr, '', fields);
      const events: SessionEvent[] = [];
      if (str(rec.error)) events.push({ kind: 'agent_error', line, message: str(rec.error)! });
      events.push(defined({ kind: 'turn' as const, line, phase: status === 'error' ? ('aborted' as const) : ('end' as const), reason: status }));
      return { events, type: 'turn_ended', status: 'mapped', unknownFields: fields };
    }
    const role = str(rec.role);
    if (role !== 'user' && role !== 'assistant' && role !== 'system') {
      const type = role !== undefined ? 'message:' + role : str(rec.type) ?? '<untyped>';
      return { events: [{ kind: 'unknown', line, reason: 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
    }
    const type = 'message:' + role;
    const msg = obj(rec.message);
    if (msg) fields.push(...unknownKeys(msg, TRANSCRIPT_MESSAGE_FIELDS, 'message.'));
    const content = typeof msg?.content === 'string' ? [{ type: 'text', text: msg.content }] : arr(msg?.content);
    if (!content) return { events: [{ kind: 'unknown', line, reason: 'malformed_record', type, raw: rec }], type, status: 'unknown', unknownFields: fields };
    return { events: this.blocks(role, content, line, fields), type, status: 'mapped', unknownFields: fields };
  }

  private blocks(role: 'user' | 'assistant' | 'system', content: unknown[], line: number, fields: string[]): SessionEvent[] {
    const out: SessionEvent[] = [];
    const texts: string[] = [];
    const flush = (): void => {
      if (!texts.length) return;
      const text = texts.join('\n');
      texts.length = 0;
      if (role === 'user') out.push(...promptEvents(text, { line }));
      else out.push({ kind: 'message', line, role, text });
    };
    content.forEach((b, i) => {
      if (!isObj(b)) {
        fields.push('content:<not-an-object>');
        out.push({ kind: 'unknown', line, reason: 'unknown_content_type', raw: b });
        return;
      }
      const t = str(b.type) ?? '<untyped>';
      const known = TRANSCRIPT_BLOCK_FIELDS[t];
      if (!known) {
        fields.push('content:' + t);
        out.push({ kind: 'unknown', line, reason: 'unknown_content_type', type: t, raw: b });
        return;
      }
      fields.push(...unknownKeys(b, known, `content:${t}.`));
      switch (t) {
        case 'text':
          texts.push(str(b.text) ?? '');
          break;
        case 'thinking':
          flush();
          out.push({ kind: 'reasoning', line, text: str(b.thinking) ?? '' });
          break;
        case 'tool_use':
        case 'tool_call':
        case 'tool-call': {
          flush();
          const callId = str(b.id) ?? `${line}:${i}`;
          const name = str(b.name) ?? '';
          this.tools.call(callId, name);
          out.push({ kind: 'tool_call', line, callId, name, input: b.input ?? {} });
          break;
        }
        default: {
          // tool_result, tool-result
          flush();
          const r = this.tools.result(str(b.tool_use_id), str(b.name));
          out.push(defined({
            kind: 'tool_result' as const,
            line,
            callId: r.callId,
            name: r.name,
            output: resultText(b.content ?? b.output),
            isError: b.is_error === true || undefined,
            orphan: r.orphan || undefined,
          }));
        }
      }
    });
    flush();
    return out;
  }

  end(): SessionEvent[] {
    return [];
  }
}

export async function* readTranscript(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  yield await transcriptInfo(ref);
  yield* readJsonl(ref, ctx, new TranscriptParser());
}

// ---------------------------------------------------------------------------
// Legacy text transcripts

const USER = /^\s*user:\s?/i;
const ASSISTANT = /^\s*A:\s?/;
const THINKING = /^\s*\[Thinking\]\s?/;
const TOOL_CALL = /^\s*\[Tool call\]\s*(.*?)\s*$/i;
const TOOL_RESULT = /^\s*\[Tool result\]\s?/i;

/**
 * The older `.txt` transcripts: a `user:` line opens a user turn and an `A:`
 * line an assistant turn; inside an assistant turn, `[Thinking]`,
 * `[Tool call] <name>` and `[Tool result]` lines open reasoning, a tool call
 * and its result (codeburn cursor-agent.ts L48-52, L339-439, which reads
 * them with these markers). Inference: the lines after a marker, up to the
 * next marker, belong to it (a tool call's lines are kept as its input
 * text). Each turn is one record, numbered by its first line.
 */
export async function* readLegacyText(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  yield await transcriptInfo(ref);
  const tools = new ToolLedger();
  type Seg = { kind: 'text' | 'thinking' | 'call' | 'result'; line: number; head: string; lines: string[] };
  let turn: { role: 'user' | 'assistant' | 'preamble'; line: number; segs: Seg[] } | undefined;

  const flush = function* (): Generator<SessionEvent> {
    if (!turn) return;
    const t = turn;
    turn = undefined;
    if (t.role === 'preamble') {
      const text = t.segs.flatMap((s) => s.lines).join('\n');
      if (!text.trim()) return;
      ctx.report({ type: 'text:preamble', status: 'unknown', unknownFields: [] });
      yield { kind: 'unknown', line: t.line, reason: 'unknown_record_type', type: 'text:preamble', raw: text };
      return;
    }
    ctx.report({ type: 'text:' + t.role, status: 'mapped', unknownFields: [] });
    if (t.role === 'user') {
      yield* promptEvents(t.segs.flatMap((s) => s.lines).join('\n').trim(), { line: t.line });
      return;
    }
    for (const s of t.segs) {
      const body = s.lines.join('\n').trim();
      if (s.kind === 'text') {
        if (body) yield { kind: 'message', line: s.line, role: 'assistant', text: body };
      } else if (s.kind === 'thinking') {
        yield { kind: 'reasoning', line: s.line, text: body };
      } else if (s.kind === 'call') {
        const callId = String(s.line);
        tools.call(callId, s.head);
        yield { kind: 'tool_call', line: s.line, callId, name: s.head, input: body ? { text: body } : {} };
      } else {
        const r = tools.result(undefined, s.head);
        yield defined({ kind: 'tool_result' as const, line: s.line, callId: r.callId, name: r.name, output: body, orphan: r.orphan || undefined });
      }
    }
  };

  const lineOpts: { maxLineBytes?: number; highWaterMark?: number } = {};
  if (ctx.maxLineBytes !== undefined) lineOpts.maxLineBytes = ctx.maxLineBytes;
  if (ctx.highWaterMark !== undefined) lineOpts.highWaterMark = ctx.highWaterMark;
  let lastCall: string | undefined;
  for await (const item of readLines(ref.file, lineOpts)) {
    if ('readError' in item) {
      yield* flush();
      ctx.report({ type: '<read-error>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: item.line, reason: 'read_error', detail: item.readError };
      return;
    }
    if ('tooLong' in item) {
      ctx.report({ type: '<line-too-long>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: item.line, reason: 'line_too_long', detail: `${item.tooLong} bytes` };
      continue;
    }
    const text = item.text;
    const seg = (kind: Seg['kind'], head: string, first: string): void => {
      turn!.segs.push({ kind, line: item.line, head, lines: first ? [first] : [] });
    };
    if (USER.test(text) || ASSISTANT.test(text)) {
      yield* flush();
      const user = USER.test(text);
      turn = { role: user ? 'user' : 'assistant', line: item.line, segs: [] };
      seg('text', '', text.replace(user ? USER : ASSISTANT, ''));
      continue;
    }
    if (!turn) turn = { role: 'preamble', line: item.line, segs: [{ kind: 'text', line: item.line, head: '', lines: [] }] };
    if (turn.role === 'assistant') {
      const call = TOOL_CALL.exec(text);
      if (THINKING.test(text)) {
        seg('thinking', '', text.replace(THINKING, ''));
        continue;
      }
      if (call) {
        lastCall = call[1] ?? '';
        seg('call', lastCall, '');
        continue;
      }
      if (TOOL_RESULT.test(text)) {
        // A result answers the call before it; the ledger pairs them in order.
        seg('result', lastCall ?? '', text.replace(TOOL_RESULT, ''));
        continue;
      }
    }
    turn.segs.at(-1)!.lines.push(text);
  }
  yield* flush();
}

// ---------------------------------------------------------------------------
// store.db

/**
 * A session store: `meta` (key `0` holds hex-encoded JSON: id, name,
 * created time, last model, and a blob encryption key that is redacted) and
 * content-addressed `blobs` (codeburn cursor-agent.ts L498-652 and its test
 * `writeStoreDb`). Blobs that are JSON objects with a `role` are messages,
 * mapped like transcript turns: `system`, `user` (prompt text as above),
 * `assistant` (`text`, `reasoning`, `tool-call` blocks) and `tool`
 * (`tool-result` blocks). The other blobs are protobuf: the conversation
 * roots that list message ids in order (field 1), the workspace URI (field
 * 9) and a time (field 26). This adapter does not decode protobuf, so
 * those are kept as `meta` events with their id and size only, and messages
 * come in the order the store wrote them (blob rowid). Two consequences
 * (Inference): a message whose JSON is identical to an earlier one is
 * stored once and appears once, and the order of messages Cursor rewrote
 * after summarising is the write order, not the conversation order.
 */
export async function* readStore(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const db = await openDb(ref.file);
  if (typeof db === 'string') {
    ctx.report({ type: '<open-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: db };
    return;
  }
  const counter = { n: 0 };
  try {
    yield* readStoreDb(db, ref, ctx, counter);
  } catch (err) {
    ctx.report({ type: '<read-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: counter.n + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    db.close();
  }
}

async function* readStoreDb(db: Db, ref: SessionRef, ctx: ReadContext, counter: { n: number }): AsyncGenerator<SessionEvent> {
  const report = (type: string, status: Status, unknownFields: string[] = []): void => ctx.report({ type, status, unknownFields });
  const tables = db.tables();
  const drift: string[] = [];
  for (const t of tables) if (!STORE_TABLES.has(t) && !t.startsWith('sqlite_')) drift.push('table:' + t);
  for (const [t, known] of [['meta', STORE_META_COLUMNS], ['blobs', STORE_BLOB_COLUMNS]] as const) {
    if (tables.has(t)) for (const c of db.columns(t)) if (!known.has(c)) drift.push(`column:${t}.${c}`);
  }
  if (!tables.has('meta') || !tables.has('blobs')) {
    report('<no-store-tables>', 'unknown', drift);
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: 'no meta and blobs tables: not a Cursor agent store' };
    return;
  }

  // cwd: the store's folder is named by the MD5 of its workspace path; a project slug under projects/ that hashes to it names the folder.
  const home = storeHome(ref.file);
  const hash = ref.project;
  let cwd: string | undefined;
  if (hash) {
    for (const p of await list(join(home, 'projects'))) {
      if (p.dir && p.name !== 'agent-transcripts') cwd ??= cwdFromSlug(p.name, new Set([hash]));
    }
  }

  // No statement stays open across a yield. This generator pauses at every event for as long as its consumer
  // takes, and an open statement keeps a read transaction: on a rollback-journal database that is a shared lock,
  // and the Cursor CLI's next write fails with "database is locked" until the reader moves on. The journal mode
  // of a real store.db is not known (codeburn's test store, the only one available, uses the default rollback
  // journal), so the reader does not rely on WAL: the meta table (a few rows) is read whole, and blobs one row
  // at a time by rowid, each with its own short statement. Memory stays bounded by one blob.
  let infoDone = false;
  for (const row of db.all('SELECT key, value FROM meta ORDER BY key')) {
    const line = ++counter.n;
    const key = String(row.key);
    if (key !== '0') {
      report('meta:' + key, 'passthrough');
      yield { kind: 'meta', line, type: 'meta:' + key, raw: { key, value: row.value } };
      continue;
    }
    const meta = decodeMeta(row.value);
    if (!meta) {
      report('meta:0', 'invalid', drift);
      yield { kind: 'unknown', line, reason: 'invalid_json', type: 'meta:0', detail: 'meta value is not hex-encoded JSON' };
      continue;
    }
    const fields = [...drift, ...unknownKeys(meta, STORE_META_FIELDS)];
    checkTypes(meta, ['agentId', 'name', 'lastUsedModel'], isStr, '', fields);
    report('meta:0', 'mapped', fields);
    const model = str(meta.lastUsedModel);
    yield defined({
      kind: 'session_info' as const,
      line,
      timestamp: toIso(meta.createdAt),
      sessionId: str(meta.agentId) ?? ref.id,
      cwd,
      title: str(meta.name) || undefined,
      model: model && model !== 'default' ? model : undefined,
      usageRecorded: false,
    });
    yield { kind: 'meta', line, type: 'meta:0', raw: redacted(meta) };
    infoDone = true;
  }
  if (!infoDone) {
    // No readable meta['0']: the session is named by its folder, and table drift still reaches doctor.
    if (drift.length) report('<store-tables>', 'passthrough', drift);
    yield defined({ kind: 'session_info' as const, line: 1, sessionId: ref.id, cwd, usageRecorded: false });
  }

  const tools = new ToolLedger();
  const rowids = db.all('SELECT rowid AS r FROM blobs ORDER BY rowid').map((x) => x.r as number | bigint);
  for (const rowid of rowids) {
    const row = db.all('SELECT id, data FROM blobs WHERE rowid = ?', typeof rowid === 'bigint' ? Number(rowid) : rowid)[0];
    // A row removed since the rowids were listed: skipped, as a later read would not see it either.
    if (!row) continue;
    const line = ++counter.n;
    const id = String(row.id);
    const data = row.data;
    const text = typeof data === 'string' ? data : data instanceof Uint8Array ? new TextDecoder().decode(data) : undefined;
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data instanceof Uint8Array ? data.length : 0;
    const json = text !== undefined && /^\s*\{/.test(text) ? tryJson(text) : undefined;
    if (!isObj(json)) {
      // Protobuf conversation roots and other non-JSON blobs: kept by id and size, not decoded.
      report('blob:binary', 'passthrough');
      yield { kind: 'meta', line, recordId: id, type: 'blob:binary', raw: { id, bytes: size } };
      continue;
    }
    const role = str(json.role);
    if (role === undefined || !STORE_ROLES.has(role)) {
      const type = role === undefined ? 'blob:json' : 'blob:message:' + role;
      report(type, 'unknown');
      yield { kind: 'unknown', line, recordId: id, reason: 'unknown_record_type', type, raw: json };
      continue;
    }
    const fields = unknownKeys(json, STORE_MESSAGE_FIELDS);
    const events = storeMessage(json, role, { line, recordId: id }, fields, tools);
    report('blob:message:' + role, 'mapped', fields);
    yield* events;
  }
}

/** Model named in AI SDK-style provider options (`providerOptions.cursor.modelName`, codeburn cursor.ts L373 and its store fixture). */
const modelOf = (o: Obj): string | undefined => str(obj(obj(o.providerOptions)?.cursor)?.modelName) || undefined;

function storeMessage(m: Obj, role: string, base: Base, fields: string[], tools: ToolLedger): SessionEvent[] {
  const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : arr(m.content);
  if (!content) {
    fields.push('content:type');
    return [{ kind: 'unknown', ...base, reason: 'malformed_record', type: 'blob:message:' + role, raw: m }];
  }
  const out: SessionEvent[] = [];
  const texts: string[] = [];
  let model = modelOf(m);
  for (const b of content) {
    if (!isObj(b)) {
      fields.push('content:<not-an-object>');
      out.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', raw: b });
      continue;
    }
    const t = str(b.type) ?? '<untyped>';
    const known = STORE_BLOCK_FIELDS[t];
    if (!known) {
      fields.push('content:' + t);
      out.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type: t, raw: b });
      continue;
    }
    fields.push(...unknownKeys(b, known, `content:${t}.`));
    model ??= modelOf(b);
    switch (t) {
      case 'text':
        texts.push(str(b.text) ?? '');
        break;
      case 'reasoning': {
        const text = str(b.text) ?? '';
        out.push(defined({ kind: 'reasoning' as const, ...base, text, encrypted: !text && !!str(b.signature) ? true : undefined }));
        break;
      }
      case 'tool-call': {
        const callId = str(b.toolCallId) ?? `${base.line}:${out.length}`;
        const name = str(b.toolName) ?? '';
        tools.call(callId, name);
        out.push({ kind: 'tool_call', ...base, callId, name, input: b.args ?? {} });
        break;
      }
      default: {
        const r = tools.result(str(b.toolCallId), str(b.toolName));
        const result = b.result;
        out.push(defined({
          kind: 'tool_result' as const,
          ...base,
          callId: r.callId,
          name: r.name,
          output: resultText(result),
          isError: b.isError === true || undefined,
          orphan: r.orphan || undefined,
          details: typeof result === 'string' || result === undefined ? undefined : result,
        }));
      }
    }
  }
  const text = texts.join('\n');
  if (role === 'user') return [...(texts.length ? promptEvents(text, base) : []), ...out];
  if (!texts.length) return out;
  // Text in a tool message is a result with no call block to join it to.
  if (role === 'tool') return [...out, { kind: 'tool_result', ...base, callId: '', output: text, orphan: true }];
  const msg = defined({ kind: 'message' as const, ...base, role: role === 'system' ? ('system' as const) : ('assistant' as const), text, model: role === 'assistant' ? model : undefined });
  // Reasoning first, then the reply text, then tool calls: the order a model writes them.
  const reasoning = out.filter((e) => e.kind === 'reasoning');
  return [...reasoning, msg, ...out.filter((e) => e.kind !== 'reasoning')];
}
