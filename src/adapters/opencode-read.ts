/**
 * Reader shared by OpenCode and Kilo. One SessionRef is one session; events
 * come from up to three storage eras, read in this order:
 *
 * 1. Legacy JSON files (OpenCode before 1.2): `storage/session/<project>/<id>.json`,
 *    `storage/message/<sessionID>/<messageID>.json`, `storage/part/<messageID>/<partID>.json`.
 *    A ref whose file is a `.json` reads only these.
 * 2. v1 SQLite (OpenCode 1.2 to 1.x, Kilo today): `session`, `message`, `part`,
 *    each message and part a JSON `data` column in the shape the JSON files had.
 * 3. v2 SQLite (OpenCode 2.x): `session_v2`, `session_message` (one row per
 *    message, typed by its `type` column), `session_part` (assistant content
 *    split into rows). Older v2 builds, and Kilo, keep `session_message` next
 *    to a `session` table.
 *
 * The migration trap: OpenCode's v2 upgrade copies each v1 session into the
 * v2 tables but leaves the v1 tables in place, frozen with full history. The
 * copy is lossy (it drops compaction summary messages, which carry tokens and
 * cost, task-tool turns and rows it cannot decode, and can stop partway), and
 * migrated rows keep their v1 message ids. So v1 rows are read first and are
 * the record of truth; a v2 row whose id was already read from v1 is a copy and
 * becomes a `meta` event (kept, not counted). The migration also writes new
 * `synthetic` and `system` rows whose ids it derives from a v1 id (the first
 * 16 characters plus a hash, `syntheticID` in `v1-migration.bun.ts`); those are
 * copies of v1 text too and are kept as meta. Anything written after the
 * upgrade has a fresh id and is read normally.
 *
 * Inference (not verifiable without a real database): Kilo and pre-2.0
 * OpenCode builds also project some turns into `session_message`. Their v1
 * processor publishes no v2 step events (only errors go through the bridge),
 * so those rows are read as separate turns, de-duplicated by id like above.
 *
 * Usage. One usage event per assistant message (and per v2 compaction row,
 * which records its own model call), from the message-level `tokens` and
 * `cost`. `step-finish` parts repeat the same numbers per step and are kept as
 * meta, never counted: the v1 processor sets `message.tokens = usage.tokens`
 * and `message.cost += usage.cost` on each finished step, and since OpenCode
 * runs one model step per assistant message (the AI SDK default stops after
 * one step; a new message is created for each loop turn) the message equals
 * its one step. If a build ever puts several steps in one message, the message
 * keeps the last step's tokens and the summed cost.
 *
 * Token rule today (upstream `getUsage` and v2 `SessionUsage.tokens`): `input`
 * is net of cache reads and cache writes, `output` excludes reasoning,
 * `reasoning` is separate and billed at the output rate. The schema wants
 * output to include reasoning, so output = output + reasoning. v2 rows were
 * only ever written this way.
 *
 * v1 and legacy messages were not always. Each is read by the rule in force
 * at its own `time.created` (else the row's `time_created`), with the release
 * times in `Flavor.tokenRule` (opencode.ts and kilo.ts list the commits and
 * releases):
 * - Until OpenCode v1.3.16 (2026-04-06) and Kilo v7.2.6 (2026-04-14),
 *   getUsage stored `output: outputTokens`, the AI SDK's count, which already
 *   holds the reasoning tokens it also stored as `reasoning`. So for those
 *   messages output = stored output, and reasoning is a part of it. Adding
 *   reasoning again would count it twice in tokens, and in money wherever the
 *   stored cost is 0 and the tokens are priced instead (subscription, Copilot
 *   and free-model calls).
 * - Exception: under AI SDK v5 (OpenCode before v1.3.4 of 2026-03-29, Kilo
 *   before v7.2.5 of 2026-04-13), Google's `outputTokens` was
 *   `candidatesTokenCount`, without thoughts (`@ai-sdk/google` 2.0.x maps
 *   `thoughtsTokenCount` to `reasoningTokens` apart), while OpenAI's
 *   Responses and Chat models (`output_tokens`, `completion_tokens`) and
 *   OpenAI-compatible routers included reasoning. Messages of providerID
 *   `google` or `google-vertex` from then keep the add. AI SDK v6 counts
 *   reasoning in `outputTokens` for every provider.
 * - A message whose stored output is below its own reasoning cannot include
 *   it, whatever its date: reasoning is added. That covers providers that
 *   report reasoning outside the output count.
 * - A build that had not updated and wrote after a cut-over date is caught
 *   when the session row shows it: a session whose `version` is below the
 *   release and which was created after the release came out is read by the
 *   old rule, for the output rule and the input rules alike (`beforeCut`,
 *   with the inference it rests on). A stale build that only continued a
 *   session created before the release is not visible anywhere: its
 *   messages after the date are read by the new rule, and their reasoning is
 *   counted twice.
 * - Input before OpenCode v1.0.62 (2025-11-13): getUsage stored the AI
 *   SDK's `inputTokens` as reported, which under AI SDK v5 includes cache
 *   reads for OpenAI's Responses API (`input_tokens`), OpenAI-compatible
 *   routers (`prompt_tokens`) and Google (`promptTokenCount`), and excludes
 *   them for Anthropic and Bedrock. Messages of any provider id other than
 *   `anthropic` and `amazon-bedrock` from then get their cache subtracted,
 *   unless input is already below it. Inference: another provider id served
 *   through Anthropic's SDK (OpenCode Zen's Claude models) excluded cache
 *   too; its uncached input is usually below its cache reads, which keeps it
 *   as written, but a call whose uncached input is larger comes out low by
 *   the cache counts. Kilo's code base starts after this fix.
 * - Input: OpenCode v1.3.4 and v1.3.5 (2026-03-29, about 17 hours) left
 *   `input` as reported for Anthropic and Bedrock, which AI SDK v6 reports
 *   with cache reads and writes in it. Messages of providerID `anthropic` or
 *   `amazon-bedrock` from that window get the cache subtracted, unless input
 *   is already below the cache. Kilo took both changes in one release, so it
 *   has no such window.
 * Not corrected, with the reason: other providers served through Anthropic's
 * SDK in that 17-hour window (OpenCode Zen's Claude models, for one) carry the
 * same metadata but their provider id does not say so, and they are read as
 * net. A model routed through a provider id not listed above whose AI SDK v5
 * mapping excluded reasoning from `outputTokens` (Inference: none checked
 * besides Google) is caught only by the below-reasoning check. A stored
 * `cost` from before the reasoning fix that the agent priced from its model
 * catalogue was computed from the same doubled counts (getUsage priced
 * `output` and `reasoning` both at the output rate, e.g. OpenCode v1.3.3);
 * it is the agent's own record and is kept as written.
 *
 * Uncertain, v2: `SessionUsage.record` (packages/core/src/session/usage.ts
 * L43-66 at 1852322) stores `contextSizedTokens(billed, contextTokens)`:
 * when a provider reports a context size that differs from the billed
 * prompt, the stored input and cache counts are scaled to that context size,
 * not the billed counts, while the stored cost was computed from the billed
 * counts. A positive stored cost is still right; a zero one is priced here
 * from the stored counts, which then differ from what was billed. Which
 * providers report a context size was not checked, and the row does not say
 * whether its counts were scaled.
 *
 * A positive stored `cost` (US dollars, computed by the agent from its model
 * catalogue or reported by the endpoint) goes into `cost`; zero or missing
 * leaves it unset, because zero usually means "not priced". Messages whose
 * token counts are all zero and that cost nothing made no billed call: no
 * usage event. `dedupeKey` for a v1 or legacy message is a content key
 * (`<agent>:call:<hash>`, see `v1CallKey`), because 1.x forks copy messages
 * under fresh ids with nothing linking them back; it also makes a message read
 * from a legacy JSON file and from SQLite count once. v2 rows keep
 * `<agent>:<messageId>`, with fork copies mapped to the original's id.
 *
 * `line` on every event is the 1-based ordinal of its source record (a JSON
 * file, a table row) in read order.
 */
import { createHash } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import { list } from '../fsutil.js';
import { readJsonDoc } from '../jsondoc.js';
import type { Attachment, SessionEvent, SessionRef, TokenUsage } from '../schema.js';
import { openDb, type Db, type Row } from '../sqlite.js';
import { arr, checkTypes, defined, isNum, isObj, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import type { ReadContext } from './types.js';
import { CACHE_FIELDS, TOKEN_COUNTS, TOKEN_FIELDS, type Catalog } from './opencode-catalog.js';
import { listSessions, sessionTables, WHOLE_DB, type Cut, type Flavor, type V1TokenRule } from './opencode-find.js';

type Status = 'mapped' | 'passthrough' | 'unknown' | 'invalid';
type Base = { line: number; timestamp?: string; recordId?: string };

/** A number from a SQLite value (INTEGER can come back as bigint). */
const n = (v: unknown): number | undefined => (typeof v === 'bigint' ? Number(v) : num(v));

/** A JSON column: text, or bytes when a writer stored a BLOB. */
function jsonColumn(v: unknown): { value: unknown } | { error: string; raw: unknown } {
  const text = typeof v === 'string' ? v : v instanceof Uint8Array ? new TextDecoder().decode(v) : undefined;
  if (text === undefined) return v === null || v === undefined ? { value: undefined } : { value: v };
  const parsed = tryJson(text);
  return parsed === undefined ? { error: 'invalid JSON in data column', raw: text } : { value: parsed };
}

/** A row without its large JSON columns parsed: kept as `raw` on meta and unknown events. */
const rawRow = (row: Row): Obj => {
  const out: Obj = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? new TextDecoder().decode(v) : v;
  return out;
};

function fileAttachment(mime: string | undefined, source: string | undefined): Attachment {
  return defined({
    type: mime?.startsWith('image/') ? ('image' as const) : mime === 'application/pdf' ? ('document' as const) : ('file' as const),
    mediaType: mime,
    // Inline data URLs are content, not a reference: never copied into `source`.
    source: source && !source.startsWith('data:') ? source : undefined,
  });
}

/** Message text of a v1 or v2 error object (`{name, data: {message}}` or `{type, message}`). */
function errorText(e: Obj): { message: string; code?: string } {
  const data = obj(e.data);
  return defined({ message: str(data?.message) ?? str(e.message) ?? str(e.name) ?? str(e.type) ?? 'error', code: str(e.name) ?? str(e.type) });
}

class Mapper {
  line = 0;
  version: string | undefined;
  /** When the current session was created (ms), with `version` what the token rule knows about its build. */
  private sessionCreated: number | undefined;
  private sessionId: string | undefined;
  private model: string | undefined;
  private cwd: string | undefined;
  private title: string | undefined;
  private toolNames = new Map<string, string>();
  /** Message ids read so far (v1 and legacy), so v2 copies are recognised. */
  readonly seen = new Set<string>();
  readonly v1Prefixes = new Set<string>();
  /**
   * v2 forks: message id in this session to the id of the original call it copies (see forkAliases), so a
   * forked session's copies of its parent's model calls share the parent's dedupeKey.
   */
  aliases = new Map<string, string>();
  readonly cat: Catalog;

  // State of the v1 message being read.
  private cur: {
    id: string;
    role: string | undefined;
    base: Base;
    data: Obj;
    texts: string[];
    attachments: Attachment[];
    model?: string | undefined;
    summary: boolean;
  } | undefined;

  constructor(
    private readonly flavor: Flavor,
    private readonly ctx: ReadContext,
  ) {
    this.cat = flavor.catalog;
  }

  next(): number {
    return ++this.line;
  }

  report(type: string, status: Status, unknownFields: string[]): void {
    this.ctx.report(defined({ type, status, unknownFields, agentVersion: this.version }));
  }

  resetSession(): void {
    this.sessionId = this.model = this.cwd = this.title = this.version = undefined;
    this.sessionCreated = undefined;
    this.toolNames.clear();
    this.seen.clear();
    this.v1Prefixes.clear();
    this.aliases = new Map();
  }

  // ---------------------------------------------------------------- session

  /** A `session` / `session_v2` row (SQLite) or a legacy session JSON object. */
  sessionInfo(fields: {
    id?: string;
    cwd?: string;
    title?: string;
    version?: string;
    parent?: string;
    agent?: string;
    model?: string;
    created?: unknown;
  }, line: number): SessionEvent[] {
    if (fields.version) this.version = fields.version;
    const first = this.sessionId === undefined;
    if (first) this.sessionCreated = num(fields.created);
    const changed = defined({
      sessionId: first ? (fields.id ?? undefined) : undefined,
      cwd: fields.cwd && fields.cwd !== this.cwd ? fields.cwd : undefined,
      title: fields.title && fields.title !== this.title ? fields.title : undefined,
      agentVersion: first ? fields.version : undefined,
      model: fields.model && fields.model !== this.model ? fields.model : undefined,
      parentSessionId: first ? fields.parent : undefined,
      subagent: first && fields.parent ? defined({ type: fields.agent }) : undefined,
    });
    if (first) this.sessionId = fields.id ?? '';
    if (changed.cwd) this.cwd = changed.cwd;
    if (changed.title) this.title = changed.title;
    if (changed.model) this.model = changed.model;
    if (!Object.keys(changed).length) return [];
    return [{ kind: 'session_info', ...defined({ line, timestamp: toIso(fields.created) }), ...changed }];
  }

  sessionRow(row: Row, table: string, cols: Set<string>, extraUnknown: string[]): SessionEvent[] {
    const line = this.next();
    const unknownFields = [...extraUnknown, ...[...cols].filter((c) => !this.cat.sessionColumns.has(c)).map((c) => `column:${table}.${c}`)];
    checkTypes(row, ['id', 'directory', 'version'], isStr, `column:${table}.`, unknownFields);
    const modelCol = jsonColumn(row.model);
    const model = 'value' in modelCol ? obj(modelCol.value) : undefined;
    const version = str(row.version);
    if (version) this.version = version;
    const events = this.sessionInfo(defined({
      id: str(row.id),
      cwd: platformDirectory(str(row.directory) ?? '') || undefined,
      title: str(row.title) || undefined,
      version,
      parent: str(row.parent_id) || undefined,
      agent: str(row.agent) || undefined,
      model: str(model?.id),
      created: n(row.time_created),
    }), line);
    this.report(table, 'mapped', unknownFields);
    return events;
  }

  sessionJson(info: Obj, line: number): SessionEvent[] {
    const unknownFields = unknownKeys(info, this.cat.sessionJson);
    const model = obj(info.model);
    const events = this.sessionInfo(defined({
      id: str(info.id),
      cwd: str(info.directory) || undefined,
      title: str(info.title) || undefined,
      version: str(info.version),
      parent: str(info.parentID),
      agent: str(info.agent),
      model: str(model?.id),
      created: obj(info.time)?.created,
    }), line);
    this.report('session', 'mapped', unknownFields);
    return events;
  }

  // ------------------------------------------------------------- v1 messages

  /**
   * Start a v1 message (a `message` row or a legacy message file). `data` is
   * the parsed `data` column or file; undefined when it did not parse (then
   * `bad` holds the unknown event to emit).
   */
  beginV1(id: string, data: Obj | undefined, rowTime: number | undefined, unknownFields: string[], bad?: SessionEvent): SessionEvent[] {
    const line = this.next();
    this.seen.add(id);
    this.v1Prefixes.add(id.slice(0, 16));
    if (!data) {
      this.cur = { id, role: undefined, base: { line, recordId: id }, data: {}, texts: [], attachments: [], summary: false };
      this.report('message', 'invalid', unknownFields);
      return bad ? [bad] : [];
    }
    const role = str(data.role);
    const time = obj(data.time);
    const base: Base = defined({ line, recordId: id, timestamp: toIso(time?.created) ?? toIso(rowTime) });
    this.cur = { id, role, base, data, texts: [], attachments: [], summary: data.summary === true };
    const type = 'message:' + (role ?? '<missing>');
    if (role !== 'user' && role !== 'assistant') {
      this.report(type, 'unknown', unknownFields);
      return [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: data }];
    }
    const events: SessionEvent[] = [];
    if (role === 'user') {
      unknownFields.push(...unknownKeys(data, this.cat.user, 'data.'));
      const model = obj(data.model);
      this.cur.model = str(model?.modelID);
    } else {
      unknownFields.push(...unknownKeys(data, this.cat.assistant, 'data.'));
      checkTypes(data, ['modelID', 'providerID'], isStr, 'data.', unknownFields);
      if ('cost' in data && !isNum(data.cost)) unknownFields.push('data.cost:type');
      this.tokenDrift(data.tokens, 'data.tokens', unknownFields);
      const model = str(data.modelID);
      this.cur.model = model;
      const cwd = str(obj(data.path)?.cwd);
      events.push(...this.sessionInfo(defined({ cwd: cwd || undefined, model }), line));
      // The info event carries the message time, not the session's.
      for (const e of events) if (base.timestamp) e.timestamp = base.timestamp;
    }
    this.report(type, 'mapped', unknownFields);
    return events;
  }

  /** One v1 part (a `part` row or a legacy part file) of the current message. */
  partV1(data: Obj | undefined, rowTime: number | undefined, unknownFields: string[], raw: unknown, bad?: SessionEvent): SessionEvent[] {
    const line = this.next();
    const cur = this.cur;
    if (!data) {
      this.report('part', 'invalid', unknownFields);
      return bad ? [bad] : [];
    }
    const t = str(data.type) ?? '<missing>';
    const type = 'part:' + t;
    const known = this.cat.parts[t];
    const time = obj(data.time);
    const stateTime = obj(obj(data.state)?.time);
    const base: Base = defined({
      line,
      recordId: str(data.id),
      timestamp: toIso(time?.start) ?? toIso(stateTime?.start) ?? toIso(time?.created) ?? cur?.base.timestamp ?? toIso(rowTime),
    });
    if (!known) {
      this.report(type, 'unknown', unknownFields);
      return [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw }];
    }
    unknownFields.push(...unknownKeys(data, known, 'data.'));
    if (!cur || (cur.role !== 'user' && cur.role !== 'assistant')) {
      // A part of a message whose role is not known: kept, not guessed at.
      this.report(type, 'unknown', unknownFields);
      return [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw, detail: 'part of a message with an unknown role' }];
    }
    const messageId = cur.id;
    const events: SessionEvent[] = [];
    let status: Status = 'mapped';
    const meta = (): void => {
      events.push({ kind: 'meta', ...base, type, raw });
      status = 'passthrough';
    };
    switch (t) {
      case 'text': {
        const text = str(data.text) ?? '';
        if (data.ignored === true) meta();
        else if (data.synthetic === true) events.push({ kind: 'message', ...base, role: 'user', text, injected: true, messageId });
        else if (cur.role === 'user') {
          cur.texts.push(text);
          // The message event is emitted once all parts are read (endV1).
        } else {
          events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model: cur.model, messageId, compactSummary: cur.summary || undefined }));
        }
        break;
      }
      case 'reasoning':
        events.push(defined({ kind: 'reasoning' as const, ...base, text: str(data.text) ?? '', messageId }));
        break;
      case 'file':
        if (cur.role === 'user') cur.attachments.push(fileAttachment(str(data.mime), str(data.url) ?? str(data.filename)));
        else meta();
        break;
      case 'tool':
        events.push(...this.toolV1(data, base, messageId, unknownFields));
        break;
      case 'compaction':
        events.push(defined({ kind: 'compaction' as const, ...base, trigger: data.auto === true ? 'auto' : data.auto === false ? 'manual' : undefined }));
        break;
      case 'retry': {
        const err = obj(data.error);
        events.push(defined({ kind: 'agent_error' as const, ...base, message: err ? errorText(err).message : 'retry', code: 'retry' }));
        break;
      }
      case 'step-finish':
        // Per-step tokens and cost: the message carries the same numbers, counted there.
        this.tokenDrift(data.tokens, 'data.tokens', unknownFields);
        meta();
        break;
      default:
        // step-start, snapshot, patch, agent mentions, subtask requests.
        meta();
    }
    this.report(type, status, unknownFields);
    return events;
  }

  private toolV1(data: Obj, base: Base, messageId: string, unknownFields: string[]): SessionEvent[] {
    const state = obj(data.state) ?? {};
    unknownFields.push(...unknownKeys(state, this.cat.toolState, 'data.state.'));
    const callId = str(data.callID) ?? str(data.id) ?? `opencode-call-${base.line}`;
    const name = str(data.tool) ?? '';
    this.toolNames.set(callId, name);
    const status = str(state.status);
    const events: SessionEvent[] = [{ kind: 'tool_call', ...base, callId, name, input: state.input ?? tryJson(str(state.raw) ?? '') ?? state.raw, toolType: 'function', messageId }];
    if (status === 'completed' || status === 'error') {
      const end = toIso(obj(state.time)?.end);
      const attachments = (arr(state.attachments) ?? []).filter(isObj).map((f) => fileAttachment(str(f.mime), str(f.url) ?? str(f.filename)));
      events.push(defined({
        kind: 'tool_result' as const,
        line: base.line,
        timestamp: end ?? base.timestamp,
        callId,
        name,
        output: status === 'error' ? (str(state.error) ?? '') : (str(state.output) ?? ''),
        isError: status === 'error',
        attachments: attachments.length ? attachments : undefined,
        details: state.metadata,
      }));
    }
    return events;
  }

  /** Close the current v1 message: the user's typed text, then the assistant's error and usage. */
  endV1(): SessionEvent[] {
    const cur = this.cur;
    this.cur = undefined;
    if (!cur) return [];
    const events: SessionEvent[] = [];
    if (cur.role === 'user') {
      const text = cur.texts.join('\n\n');
      if (text || cur.attachments.length) {
        events.push(defined({ kind: 'message' as const, ...cur.base, role: 'user' as const, text, messageId: cur.id, attachments: cur.attachments.length ? cur.attachments : undefined }));
      }
    } else if (cur.role === 'assistant') {
      const err = obj(cur.data.error);
      if (err) events.push({ kind: 'agent_error', ...cur.base, ...errorText(err) });
      const done = toIso(obj(cur.data.time)?.completed) ?? cur.base.timestamp;
      // The message's creation time decides which token rule wrote it; a row without one falls back to its
      // `time_created` column (the same time the base timestamp came from).
      const fromBase = cur.base.timestamp ? Date.parse(cur.base.timestamp) : NaN;
      const created = num(obj(cur.data.time)?.created) ?? (Number.isFinite(fromBase) ? fromBase : undefined);
      const u = this.usage(cur.data.tokens, cur.data.cost, cur.id, { ...cur.base, ...defined({ timestamp: done }) }, cur.model, str(cur.data.providerID), { key: v1CallKey(cur.data), created });
      if (u) events.push(u);
    }
    return events;
  }

  // -------------------------------------------------------------- v2 rows

  /**
   * One `session_message` row, with its `session_part` rows when it is an
   * assistant message. Returns the events in order; reports each record.
   */
  v2Message(row: Row, parts: Row[], cols: Set<string>, partCols: Set<string>, v2Table: boolean): SessionEvent[] {
    const line = this.next();
    const id = str(row.id) ?? '';
    const rowType = str(row.type);
    const unknownFields = [...cols].filter((c) => !this.cat.sessionMessageColumns.has(c)).map((c) => `column:session_message.${c}`);
    const parsed = jsonColumn(row.data);
    const type = 'session_message:' + (rowType ?? '<missing>');
    const base: Base = defined({ line, recordId: id || undefined, timestamp: toIso(n(row.time_created)) });
    const partEvents = (copy: boolean): SessionEvent[] => {
      const out: SessionEvent[] = [];
      for (const p of parts) out.push(...this.v2PartRow(p, partCols, copy ? 'copy' : undefined, id));
      return out;
    };

    // A copy of a v1 message made by the v2 upgrade.
    const copied = this.seen.has(id) || (v2Table && (rowType === 'synthetic' || rowType === 'system') && this.v1Prefixes.has(id.slice(0, 16)) && !this.seen.has(id) && this.seen.size > 0);
    if (copied) {
      this.report(type, 'passthrough', unknownFields);
      return [{ kind: 'meta', ...base, type: 'v1-copy:' + (rowType ?? ''), raw: rawRow(row) }, ...partEvents(true)];
    }
    if ('error' in parsed || !isObj(parsed.value)) {
      this.report(type, 'invalid', unknownFields);
      const bad: SessionEvent = 'error' in parsed
        ? { kind: 'unknown', ...base, reason: 'invalid_json', type, raw: parsed.raw, detail: parsed.error }
        : { kind: 'unknown', ...base, reason: 'not_an_object', type, raw: rawRow(row) };
      return [bad, ...partEvents(false)];
    }
    const data = parsed.value;
    this.seen.add(id);
    const t = rowType ?? str(data.type) ?? '<missing>';
    const known = this.cat.v2[t];
    if (!known) {
      this.report(type, 'unknown', unknownFields);
      return [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rawRow(row) }, ...partEvents(false)];
    }
    unknownFields.push(...unknownKeys(data, known, 'data.'));
    const time = obj(data.time);
    if (toIso(time?.created)) base.timestamp = toIso(time?.created)!;
    const events: SessionEvent[] = [];
    const tail: SessionEvent[] = [];
    let status: Status = 'mapped';
    switch (t) {
      case 'user': {
        const attachments = (arr(data.files) ?? []).filter(isObj).map((f) => fileAttachment(str(f.mime), str(f.uri) ?? str(f.name)));
        events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text: str(data.text) ?? '', messageId: id, attachments: attachments.length ? attachments : undefined }));
        break;
      }
      case 'synthetic':
      case 'skill':
        events.push({ kind: 'message', ...base, role: 'user', text: str(data.text) ?? '', injected: true, messageId: id });
        break;
      case 'system':
        events.push({ kind: 'message', ...base, role: 'system', text: str(data.text) ?? '', injected: true, messageId: id });
        break;
      case 'shell': {
        const callId = str(data.shellID) ?? str(data.callID) ?? id;
        if (this.toolNames.has(callId)) {
          // Kilo with its experimental event system dual-writes a user `!` command: v1 messages with a tool part
          // and this row with a fresh id but the same call id. The v1 tool part was read first; this is its copy.
          this.report(type, 'passthrough', unknownFields);
          return [{ kind: 'meta', ...base, type: 'v1-copy:shell', raw: data }];
        }
        const command = str(data.command) ?? '';
        this.toolNames.set(callId, 'shell');
        events.push({ kind: 'tool_call', ...base, callId, name: 'shell', input: { command }, toolType: 'user_shell' });
        const out = data.output;
        const output = typeof out === 'string' ? out : str(obj(out)?.output);
        const shellStatus = str(data.status);
        const exit = num(data.exit);
        if (output !== undefined || (shellStatus && shellStatus !== 'running')) {
          events.push(defined({
            kind: 'tool_result' as const,
            line,
            timestamp: toIso(time?.completed) ?? base.timestamp,
            callId,
            name: 'shell',
            output: output ?? '',
            isError: exit !== undefined ? exit !== 0 : shellStatus === 'killed' || shellStatus === 'timeout' || undefined,
            details: defined({ exit, status: shellStatus }),
          }));
        }
        break;
      }
      case 'assistant': {
        const model = obj(data.model);
        const modelId = str(model?.id);
        checkTypes(model ?? {}, ['id', 'providerID'], isStr, 'data.model.', unknownFields);
        if ('cost' in data && !isNum(data.cost)) unknownFields.push('data.cost:type');
        this.tokenDrift(data.tokens, 'data.tokens', unknownFields);
        events.push(...this.sessionInfo(defined({ model: modelId }), line).map((e) => ({ ...e, ...defined({ timestamp: base.timestamp }) })));
        // Content split into session_part rows comes first, then any inline content (upstream `history.ts`).
        const inline: SessionEvent[] = [];
        for (const c of arr(data.content) ?? []) {
          if (!isObj(c)) continue;
          inline.push(...this.v2Content(c, base, id, modelId, unknownFields, 'data.content'));
        }
        tail.push(...inline);
        const err = obj(data.error);
        if (err) tail.push({ kind: 'agent_error', ...base, ...errorText(err) });
        const retry = obj(data.retry);
        const retryErr = obj(retry?.error);
        if (retryErr) tail.push({ kind: 'agent_error', ...base, message: errorText(retryErr).message, code: 'retry' });
        const u = this.usage(data.tokens, data.cost, id, { ...base, ...defined({ timestamp: toIso(time?.completed) ?? base.timestamp }) }, modelId, str(model?.providerID));
        if (u) tail.push(u);
        this.report(type, status, unknownFields);
        return [...events, ...parts.flatMap((p) => this.v2PartRow(p, partCols, undefined, id, modelId)), ...tail];
      }
      case 'compaction': {
        const summary = str(data.kilo_summary) ?? str(data.summary);
        events.push(defined({ kind: 'compaction' as const, ...base, summary: summary || undefined, trigger: str(data.reason) }));
        if (str(data.status) === 'failed') {
          const err = obj(data.error);
          events.push({ kind: 'agent_error', ...base, ...(err ? errorText(err) : { message: 'compaction failed' }) });
        }
        this.tokenDrift(data.tokens, 'data.tokens', unknownFields);
        const model = obj(data.model);
        // The compaction request is a model call of its own, with its own tokens and cost.
        const u = this.usage(data.tokens, data.cost, id, base, str(model?.id) ?? this.model, str(model?.providerID));
        if (u) events.push(u);
        break;
      }
      case 'idle': {
        const outcome = str(data.outcome);
        events.push(defined({ kind: 'turn' as const, ...base, phase: outcome === 'interrupted' ? ('aborted' as const) : ('end' as const), reason: outcome }));
        const err = obj(data.error);
        if (err) events.push({ kind: 'agent_error', ...base, ...errorText(err) });
        break;
      }
      case 'model-switched': {
        const modelId = str(obj(data.model)?.id);
        events.push(...this.sessionInfo(defined({ model: modelId }), line).map((e) => ({ ...e, ...defined({ timestamp: base.timestamp }) })));
        events.push({ kind: 'meta', ...base, type: t, raw: data });
        break;
      }
      default:
        // agent-switched, location-switched.
        events.push({ kind: 'meta', ...base, type: t, raw: data });
        status = 'passthrough';
    }
    this.report(type, status, unknownFields);
    return [...events, ...partEvents(false)];
  }

  /** One `session_part` row: an assistant content item of its own. */
  private v2PartRow(row: Row, cols: Set<string>, copy: 'copy' | undefined, messageId: string, model?: string): SessionEvent[] {
    const line = this.next();
    const unknownFields = [...cols].filter((c) => !this.cat.sessionPartColumns.has(c)).map((c) => `column:session_part.${c}`);
    const rowType = str(row.type) ?? '<missing>';
    const type = 'session_part:' + rowType;
    const base: Base = defined({ line, timestamp: toIso(n(row.time_created)), recordId: str(row.call_id) });
    if (copy) {
      this.report(type, 'passthrough', unknownFields);
      return [{ kind: 'meta', ...base, type: 'v1-copy:' + rowType, raw: rawRow(row) }];
    }
    const parsed = jsonColumn(row.data);
    if ('error' in parsed || !isObj(parsed.value)) {
      this.report(type, 'invalid', unknownFields);
      return ['error' in parsed
        ? { kind: 'unknown', ...base, reason: 'invalid_json', type, raw: parsed.raw, detail: parsed.error }
        : { kind: 'unknown', ...base, reason: 'not_an_object', type, raw: rawRow(row) }];
    }
    const events = this.v2Content(parsed.value, base, messageId, model, unknownFields, 'data');
    const unknown = events.some((e) => e.kind === 'unknown');
    this.report(type, unknown ? 'unknown' : 'mapped', unknownFields);
    return events;
  }

  /** A v2 assistant content item: text, reasoning or tool (call and, once settled, its result). */
  private v2Content(c: Obj, base0: Base, messageId: string, model: string | undefined, unknownFields: string[], prefix: string): SessionEvent[] {
    const t = str(c.type) ?? '<missing>';
    const known = this.cat.v2Content[t];
    if (!known) {
      unknownFields.push(`${prefix}:${t}`);
      return [{ kind: 'unknown', ...base0, reason: 'unknown_content_type', type: 'content:' + t, raw: c }];
    }
    unknownFields.push(...unknownKeys(c, known, prefix + '.'));
    const time = obj(c.time);
    const base: Base = { ...base0, ...defined({ timestamp: toIso(time?.created) }) };
    switch (t) {
      case 'text':
        return [defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text: str(c.text) ?? '', model, messageId })];
      case 'reasoning':
        return [{ kind: 'reasoning', ...base, text: str(c.text) ?? '', messageId }];
      default: {
        const callId = str(c.id) ?? `opencode-call-${base.line}`;
        const name = str(c.name) ?? '';
        this.toolNames.set(callId, name);
        const state = obj(c.state) ?? {};
        unknownFields.push(...unknownKeys(state, this.cat.v2ToolState, prefix + '.state.'));
        const input = typeof state.input === 'string' ? (tryJson(state.input) ?? state.input) : state.input;
        const provider = obj(c.provider);
        const executed = c.executed === true || provider?.executed === true;
        const events: SessionEvent[] = [{ kind: 'tool_call', ...base, callId, name, input, toolType: executed ? 'server' : 'function', messageId }];
        const status = str(state.status);
        if (status === 'completed' || status === 'error') {
          const texts: string[] = [];
          const attachments: Attachment[] = [];
          for (const item of arr(state.content) ?? []) {
            if (!isObj(item)) continue;
            const it = str(item.type);
            if (it === 'text') texts.push(str(item.text) ?? '');
            else if (it === 'file') attachments.push(fileAttachment(str(item.mime), str(item.uri) ?? str(item.name)));
            else unknownFields.push(`${prefix}.state.content:${it ?? '<missing>'}`);
          }
          const err = obj(state.error);
          events.push(defined({
            kind: 'tool_result' as const,
            line: base.line,
            timestamp: toIso(time?.completed) ?? base.timestamp,
            callId,
            name,
            output: texts.length ? texts.join('\n') : status === 'error' && err ? errorText(err).message : '',
            isError: status === 'error',
            attachments: attachments.length ? attachments : undefined,
            details: state.metadata ?? state.structured,
          }));
        }
        return events;
      }
    }
  }

  // ------------------------------------------------------------- side tables

  sideRow(table: string, row: Row, cols: Set<string>, known: ReadonlySet<string>): SessionEvent[] {
    const line = this.next();
    const unknownFields = [...cols].filter((c) => !known.has(c)).map((c) => `column:${table}.${c}`);
    this.report(table, 'passthrough', unknownFields);
    return [{ kind: 'meta', ...defined({ line, timestamp: toIso(n(row.time_created)) }), type: table, raw: rawRow(row) }];
  }

  // ------------------------------------------------------------------ usage

  /** Drift in a `tokens` object: unknown keys, and counts that are no longer numbers. */
  private tokenDrift(tokens: unknown, prefix: string, out: string[]): void {
    if (tokens === undefined || tokens === null) return;
    const t = obj(tokens);
    if (!t) {
      out.push(`${prefix}:type`);
      return;
    }
    out.push(...unknownKeys(t, TOKEN_FIELDS, prefix + '.'));
    checkTypes(t, TOKEN_COUNTS, isNum, prefix + '.', out);
    const cache = obj(t.cache);
    if (cache) {
      out.push(...unknownKeys(cache, CACHE_FIELDS, prefix + '.cache.'));
      checkTypes(cache, [...CACHE_FIELDS], isNum, prefix + '.cache.', out);
    } else if ('cache' in t) out.push(`${prefix}.cache:type`);
  }

  /**
   * One usage event from a message's `tokens` and `cost`. `v1` is set for v1
   * and legacy messages, which follow the dated rule in `v1TokenUsage`; v2
   * rows were only ever written under the current rule.
   */
  private usage(tokens: unknown, cost: unknown, messageId: string, base: Base, model: string | undefined, provider: string | undefined, v1?: { key: string | undefined; created: number | undefined }): SessionEvent | undefined {
    const t = obj(tokens);
    const c = num(cost);
    if (!t && !(c !== undefined && c > 0)) return undefined;
    const usage = v1 ? v1TokenUsage(t, v1.created, provider, this.flavor.tokenRule, defined({ version: this.version, created: this.sessionCreated })) : currentTokenUsage(t);
    const contentKey = v1?.key;
    if (!usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite && !(c !== undefined && c > 0)) return undefined;
    return defined({
      kind: 'usage' as const,
      ...base,
      model,
      provider,
      usage,
      cost: c !== undefined && c > 0 ? c : undefined,
      dedupeKey: contentKey ? `${this.flavor.agent}:call:${contentKey}` : `${this.flavor.agent}:${this.aliases.get(messageId) ?? messageId}`,
    });
  }
}

/**
 * A `directory` column value as the agent itself reads it back. OpenCode's
 * `directoryColumn` (packages/core/src/database/path.ts, at 1852322 and since
 * f0c7febb of 2026-06-02) stores a Windows path with forward slashes
 * (`C:/work/demo`, `//server/share`) and turns it back into backslashes when
 * it reads the row on Windows (`toPlatform`). Doing the same keeps `cwd` in
 * the form Windows tools and the other adapters use there. Elsewhere, or for
 * a POSIX path, the value is kept as stored. JSON values (a v1 message's
 * `path.cwd`) never went through that column type and are kept as written.
 */
export function platformDirectory(dir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32' || !(/^[A-Za-z]:\//.test(dir) || dir.startsWith('//'))) return dir;
  return dir.replaceAll('/', '\\');
}

/** Google's provider ids in OpenCode and Kilo (`@ai-sdk/google` and `@ai-sdk/google-vertex`). */
const GOOGLE_PROVIDERS = new Set(['google', 'google-vertex']);

/** Counts under the current rule: input net of cache, output without reasoning, so reasoning is added. */
function currentTokenUsage(t: Obj | undefined): TokenUsage {
  const cache = obj(t?.cache);
  const reasoning = num(t?.reasoning) ?? 0;
  return {
    input: num(t?.input) ?? 0,
    output: (num(t?.output) ?? 0) + reasoning,
    cacheRead: num(cache?.read) ?? 0,
    cacheWrite: num(cache?.write) ?? 0,
    reasoning,
  };
}

/** What the session row says about the build behind a message: the version that created the session, and when. */
export interface SessionBuild {
  version?: string;
  /** The session's creation time in ms. */
  created?: number;
}

/** `major.minor.patch` as numbers; undefined for anything else (a dev build, a channel suffix), which then falls back to dates. */
function release(version: string | undefined): [number, number, number] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/**
 * Whether a message was written by a build older than the release `cut`.
 *
 * By date: the message was created before the release was published. That
 * is the rule for every message, and it assumes builds update at release.
 *
 * By version, for the one case a date cannot see: a build that had not
 * updated and kept writing after the release. The session row names the
 * build that created the session. When that version is below the release
 * and the session was nevertheless created after the release came out, the
 * old build was provably still in use, so the session's own messages are
 * read by the old rule. "Own" means created at or after the session:
 * `Session.fork` copies older messages into a new session with their
 * creation times kept, and those were written by whatever build wrote the
 * original, which only their date can say.
 *
 * Inference, stated because it can be wrong: a session created by a stale
 * build is assumed to stay on that build. Someone who upgrades in the
 * middle of such a session gets its later messages read by the old rule
 * (for the reasoning change the below-reasoning check in `v1TokenUsage`
 * still catches the rows where that is visible). Sessions are short and
 * upgrades rare by comparison, and the other choice counts reasoning twice
 * for the whole session. A version that is not a plain release number (a
 * dev or preview build) says nothing here: the date decides.
 */
export function beforeCut(cut: Cut, created: number, session: SessionBuild = {}): boolean {
  const v = release(session.version);
  const c = release(cut.version);
  if (v && c && session.created !== undefined && session.created >= cut.at && created >= session.created) {
    const older = v[0] !== c[0] ? v[0] < c[0] : v[1] !== c[1] ? v[1] < c[1] : v[2] < c[2];
    if (older) return true;
  }
  return created < cut.at;
}

/**
 * Counts of a v1 or legacy message, read by the rule in force when it was
 * written (header, "Token rule"). `created` is the message's creation time
 * in ms; without one the current rule applies, since nothing says otherwise.
 * `session` is the session row's build and creation time (`beforeCut`).
 */
export function v1TokenUsage(t: Obj | undefined, created: number | undefined, provider: string | undefined, rule: V1TokenRule, session: SessionBuild = {}): TokenUsage {
  const usage = currentTokenUsage(t);
  if (created === undefined) return usage;
  const before = (cut: Cut): boolean => beforeCut(cut, created, session);
  const stored = num(t?.output) ?? 0;
  const reasoning = usage.reasoning ?? 0;
  // Before the fix, output was the AI SDK's outputTokens, reasoning included, except Google under AI SDK v5.
  let includesReasoning = before(rule.outputNet) && !(before(rule.aiSdk6) && provider !== undefined && GOOGLE_PROVIDERS.has(provider));
  // A stored output below its own reasoning cannot contain it, whatever the date or version says (a provider
  // that reports reasoning outside its output count).
  if (stored < reasoning) includesReasoning = false;
  if (includesReasoning) usage.output = stored;
  const n = rule.netInput;
  const gross = n && before(n.from) && !(provider !== undefined && n.exceptProviders.has(provider));
  const g = rule.grossInput;
  const inWindow = g && provider !== undefined && g.providers.has(provider) && !before(g.from) && before(g.until);
  const cache = usage.cacheRead + usage.cacheWrite;
  if ((gross || inWindow) && usage.input >= cache) usage.input -= cache;
  return usage;
}

/**
 * Content key of a v1 (or legacy JSON) assistant message, for de-duplicating
 * forks. OpenCode 1.x `Session.fork` (packages/opencode/src/session/session.ts
 * at v1.19.6) creates a new session with no link back to the original (no
 * parent or fork column; only the title gains " (fork #N)") and copies every
 * message with `{ ...msg.info, sessionID, id: MessageID.ascending(), parentID }`:
 * a new id and a new parent id, every other field kept. So the id cannot join
 * a copy to its original, but these fields are copied unchanged and together
 * pin one model call: the creation time in milliseconds, model and provider,
 * the working folder and root (`path`, the session lineage carried on each
 * message), the agent or mode, and the token counts and cost. The completion
 * time, finish reason and error are left out, because a fork taken while the
 * original was still finishing could differ there (Inference: a copy taken
 * before the step finished has zero tokens and makes no usage at all). The
 * same message stored as a legacy JSON file and as a SQLite row (the 1.2
 * upgrade left the files behind) also gets one key, as it did by id. Kilo
 * keeps OpenCode's v1 fork code, so the rule covers Kilo too. Without a
 * creation time there is nothing stable to key on: undefined, and the
 * message id is the key.
 */
export function v1CallKey(data: Obj): string | undefined {
  const created = num(obj(data.time)?.created);
  if (created === undefined) return undefined;
  const t = obj(data.tokens);
  const cache = obj(t?.cache);
  const path = obj(data.path);
  const parts = [
    created,
    str(data.modelID) ?? null,
    str(data.providerID) ?? null,
    str(path?.cwd) ?? null,
    str(path?.root) ?? null,
    str(data.agent) ?? str(data.mode) ?? null,
    num(t?.input) ?? null,
    num(t?.output) ?? null,
    num(t?.reasoning) ?? null,
    num(cache?.read) ?? null,
    num(cache?.write) ?? null,
    num(data.cost) ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

// ======================================================================= read

export async function* readOpenCode(flavor: Flavor, ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const m = new Mapper(flavor, ctx);
  if (ref.file.endsWith('.json')) {
    yield* readLegacy(m, ref, ctx);
    return;
  }
  const db = await openDb(ref.file);
  if (typeof db === 'string') {
    ctx.report({ type: '<database>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: db };
    return;
  }
  try {
    const tables = db.tables();
    if (!sessionTables(tables).length && !tables.has('message') && !tables.has('session_message')) {
      ctx.report({ type: '<database>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: 1, reason: 'read_error', detail: `no ${flavor.agent} session tables in ${basename(ref.file)}` };
      return;
    }
    const ids = ref.id === WHOLE_DB ? listSessions(db).map((r) => r.id) : [ref.id];
    for (const id of ids) {
      m.resetSession();
      yield* readDbSession(m, db, tables, id);
    }
  } catch (err) {
    // A locked or corrupt database, or a schema too far from the one expected.
    ctx.report({ type: '<database>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: m.line + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    db.close();
  }
}

/** Tables that look session related but are not in the agent's catalogue: drift, reported once per session. */
function unknownTables(tables: Set<string>, cat: Catalog): string[] {
  return [...tables].filter((t) => /session|message|part/.test(t) && !cat.knownTables.has(t) && !t.startsWith('sqlite_')).sort().map((t) => `table:${t}`);
}

function* readDbSession(m: Mapper, db: Db, tables: Set<string>, id: string): Generator<SessionEvent> {
  const cat = m.cat;
  let tableDrift = unknownTables(tables, cat);
  const v2Table = tables.has('session_v2');

  // Session rows: v1 (or older v2) `session` first, then `session_v2`.
  for (const table of sessionTables(tables)) {
    const cols = db.columns(table);
    for (const row of db.iterate(`SELECT * FROM "${table}" WHERE id = ?`, id)) {
      yield* m.sessionRow(row, table, cols, tableDrift);
      tableDrift = [];
    }
  }

  // v1 messages, each followed by its parts.
  if (tables.has('message')) {
    const cols = db.columns('message');
    const partCols = tables.has('part') ? db.columns('part') : new Set<string>();
    const colDrift = [...cols].filter((c) => !cat.messageColumns.has(c)).map((c) => `column:message.${c}`);
    const partDrift = [...partCols].filter((c) => !cat.partColumns.has(c)).map((c) => `column:part.${c}`);
    const order = cols.has('time_created') ? 'time_created, id' : 'id';
    for (const row of db.iterate(`SELECT * FROM message WHERE session_id = ? ORDER BY ${order}`, id)) {
      const mid = str(row.id) ?? '';
      const parsed = jsonColumn(row.data);
      const base = defined({ line: m.line + 1, recordId: mid || undefined, timestamp: toIso(n(row.time_created)) });
      if ('error' in parsed) {
        yield* m.beginV1(mid, undefined, n(row.time_created), [...colDrift], { kind: 'unknown', ...base, reason: 'invalid_json', type: 'message', raw: parsed.raw, detail: parsed.error });
      } else if (!isObj(parsed.value)) {
        yield* m.beginV1(mid, undefined, n(row.time_created), [...colDrift], { kind: 'unknown', ...base, reason: 'not_an_object', type: 'message', raw: rawRow(row) });
      } else yield* m.beginV1(mid, parsed.value, n(row.time_created), [...colDrift]);
      if (partCols.size) {
        const pOrder = partCols.has('id') ? 'id' : 'rowid';
        for (const p of db.iterate(`SELECT * FROM part WHERE message_id = ? ORDER BY ${pOrder}`, mid)) {
          const pp = jsonColumn(p.data);
          const pbase = defined({ line: m.line + 1, recordId: str(p.id), timestamp: toIso(n(p.time_created)) });
          if ('error' in pp) yield* m.partV1(undefined, n(p.time_created), [...partDrift], p, { kind: 'unknown', ...pbase, reason: 'invalid_json', type: 'part', raw: pp.raw, detail: pp.error });
          else if (!isObj(pp.value)) yield* m.partV1(undefined, n(p.time_created), [...partDrift], p, { kind: 'unknown', ...pbase, reason: 'not_an_object', type: 'part', raw: rawRow(p) });
          else yield* m.partV1(pp.value, n(p.time_created), [...partDrift], pp.value);
        }
      }
      yield* m.endV1();
    }
  }

  // v2 messages (copies of v1 rows become meta).
  if (tables.has('session_message')) {
    if (v2Table) m.aliases = forkAliases(db, id);
    const cols = db.columns('session_message');
    const partCols = tables.has('session_part') ? db.columns('session_part') : new Set<string>();
    const order = ['seq', 'time_created', 'id'].filter((c) => cols.has(c));
    const orderBy = order.length ? ` ORDER BY ${cols.has('seq') ? 'seq IS NULL, ' : ''}${order.join(', ')}` : '';
    for (const row of db.iterate(`SELECT * FROM session_message WHERE session_id = ?${orderBy}`, id)) {
      // Parts of one message are few; read them with the message so they can be placed before its inline content.
      const parts = partCols.size ? db.all('SELECT * FROM session_part WHERE message_id = ? ORDER BY ordinal', str(row.id) ?? '') : [];
      yield* m.v2Message(row, parts, cols, partCols, v2Table);
    }
  }

  // Session-scoped side tables, kept whole.
  for (const [table, known] of Object.entries(cat.sideTables)) {
    if (!tables.has(table)) continue;
    const cols = db.columns(table);
    if (!cols.has('session_id')) continue;
    for (const row of db.iterate(`SELECT * FROM "${table}" WHERE session_id = ? ORDER BY rowid`, id)) yield* m.sideRow(table, row, cols, known);
  }
}

/**
 * A v2 fork copies its parent's settled messages under new ids `<eventMessageId>_<seq>`, keeping each row's
 * `seq`, `tokens` and `cost` (`projectFork` in upstream `session/projector.ts`), while the fork's own totals
 * start at zero. Without a link those copies would count as new model calls. This maps each copied id to the
 * id of the original row at the same `seq` in the parent, following forks of forks back to the first session.
 * Ids are small; one map per session read.
 */
function forkAliases(db: Db, sessionId: string): Map<string, string> {
  const cols = db.columns('session_v2');
  if (!cols.has('fork_session_id') || !db.columns('session_message').has('seq')) return new Map();
  // Canonical id per seq for a session, resolved from the root of its fork chain down.
  const canonical = (sid: string, depth: number): Map<number, string> => {
    const out = new Map<number, string>();
    if (depth > 32) return out;
    const parent = str(db.all('SELECT fork_session_id FROM session_v2 WHERE id = ?', sid)[0]?.fork_session_id);
    const inherited = parent && parent !== sid ? canonical(parent, depth + 1) : new Map<number, string>();
    for (const r of db.iterate('SELECT id, seq FROM session_message WHERE session_id = ?', sid)) {
      const id = str(r.id);
      const seq = n(r.seq);
      if (!id || seq === undefined) continue;
      const original = id.endsWith(`_${seq}`) ? inherited.get(seq) : undefined;
      out.set(seq, original ?? id);
    }
    return out;
  };
  const parent = str(db.all('SELECT fork_session_id FROM session_v2 WHERE id = ?', sessionId)[0]?.fork_session_id);
  if (!parent) return new Map();
  const aliases = new Map<string, string>();
  const inherited = canonical(parent, 1);
  // An original that was migrated from v1 keeps its v1 id, and its v1 row is
  // what counted (under its content key, v1CallKey): the copy takes that key.
  const v1 = db.tables().has('message');
  const v1Key = (id: string): string => {
    if (!v1) return id;
    const parsed = jsonColumn(db.all('SELECT data FROM message WHERE id = ?', id)[0]?.data);
    const key = 'value' in parsed && isObj(parsed.value) && str(parsed.value.role) === 'assistant' ? v1CallKey(parsed.value) : undefined;
    return key ? `call:${key}` : id;
  };
  for (const r of db.iterate('SELECT id, seq FROM session_message WHERE session_id = ?', sessionId)) {
    const id = str(r.id);
    const seq = n(r.seq);
    if (id && seq !== undefined && id.endsWith(`_${seq}`) && inherited.has(seq)) aliases.set(id, v1Key(inherited.get(seq)!));
  }
  return aliases;
}

/** A legacy session: its JSON file, then `storage/message/<id>/*.json`, each followed by `storage/part/<messageID>/*.json`. */
async function* readLegacy(m: Mapper, ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const storage = dirname(dirname(dirname(ref.file)));
  const max = ctx.maxLineBytes;
  const doc = await readJsonDoc(ref.file, max);
  let sessionId = ref.id;
  if ('value' in doc && isObj(doc.value)) {
    sessionId = str(doc.value.id) ?? sessionId;
    yield* m.sessionJson(doc.value, m.next());
  } else {
    const line = m.next();
    m.report('session', 'invalid', []);
    yield 'value' in doc
      ? { kind: 'unknown', line, reason: 'not_an_object', type: 'session', raw: doc.value }
      : defined({ kind: 'unknown' as const, line, reason: doc.reason, type: 'session', raw: doc.raw, detail: doc.detail });
  }
  const msgDir = join(storage, 'message', sessionId);
  for (const f of await list(msgDir)) {
    if (!f.file || !f.name.endsWith('.json')) continue;
    const mid = f.name.slice(0, -5);
    const md = await readJsonDoc(join(msgDir, f.name), max);
    if ('value' in md && isObj(md.value)) yield* m.beginV1(str(md.value.id) ?? mid, md.value, undefined, []);
    else {
      const line = m.line + 1;
      yield* m.beginV1(mid, undefined, undefined, [], 'value' in md
        ? { kind: 'unknown', line, recordId: mid, reason: 'not_an_object', type: 'message', raw: md.value }
        : defined({ kind: 'unknown' as const, line, recordId: mid, reason: md.reason, type: 'message', raw: md.raw, detail: md.detail }));
    }
    const partDir = join(storage, 'part', mid);
    for (const p of await list(partDir)) {
      if (!p.file || !p.name.endsWith('.json')) continue;
      const pd = await readJsonDoc(join(partDir, p.name), max);
      if ('value' in pd && isObj(pd.value)) yield* m.partV1(pd.value, undefined, [], pd.value);
      else {
        const line = m.line + 1;
        yield* m.partV1(undefined, undefined, [], undefined, 'value' in pd
          ? { kind: 'unknown', line, reason: 'not_an_object', type: 'part', raw: pd.value }
          : defined({ kind: 'unknown' as const, line, reason: pd.reason, type: 'part', raw: pd.raw, detail: pd.detail }));
      }
    }
    yield* m.endV1();
  }
}
