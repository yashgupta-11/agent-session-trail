/**
 * Cursor IDE conversations (Composer and agent chats) from the global
 * `state.vscdb`. See cursor.ts for the rules and the sources.
 *
 * Memory: the database can be gigabytes, so it is never loaded whole. A
 * conversation is read as: its `composerData:<id>` row (one key lookup), the
 * keys of its `bubbleId:<id>:` rows with each one's `createdAt` (one index
 * range; SQLite extracts the time, the values stay in the database), then
 * each bubble by its key, in conversation order. Only the key list of one
 * conversation and one bubble at a time are held.
 */
import type { SessionEvent, SessionRef, UsageEvent } from '../schema.js';
import { openDb, type Db } from '../sqlite.js';
import { arr, checkTypes, defined, isNum, isObj, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  BUBBLE_FIELDS,
  BUBBLE_TYPES,
  COMPOSER_FIELDS,
  IDE_TABLES,
  KV_COLUMNS,
  KV_PREFIXES,
  MODEL_INFO_FIELDS,
  SUBAGENT_INFO_FIELDS,
  THINKING_FIELDS,
  TOKEN_COUNT_FIELDS,
  TOOL_FORMER_FIELDS,
} from './cursor-catalog.js';
import { ALL_SESSIONS, conversationIds, cwdOf, hasKeyIndex, jsonValue, keyPrefixes, rawText, userDirOf, workspaceMap } from './cursor-find.js';
import type { ReadContext } from './types.js';

type Status = 'mapped' | 'passthrough' | 'unknown' | 'invalid';
type Report = (type: string, status: Status, unknownFields: string[], agentVersion?: string) => void;
type Base = { line: number; timestamp?: string; recordId?: string };

export async function* readIde(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const db = await openDb(ref.file);
  if (typeof db === 'string') {
    ctx.report({ type: '<open-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: db };
    return;
  }
  const counter = { n: 0 };
  try {
    yield* readIdeDb(db, ref, ctx, counter);
  } catch (err) {
    // A corrupt or locked file, or a table changed under us.
    ctx.report({ type: '<read-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: counter.n + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    db.close();
  }
}

async function* readIdeDb(db: Db, ref: SessionRef, ctx: ReadContext, counter: { n: number }): AsyncGenerator<SessionEvent> {
  const report: Report = (type, status, unknownFields, agentVersion) => ctx.report(defined({ type, status, unknownFields, agentVersion }));
  const tables = db.tables();
  const drift: string[] = [];
  for (const t of tables) if (!IDE_TABLES.has(t) && !t.startsWith('sqlite_')) drift.push('table:' + t);
  if (!tables.has('cursorDiskKV')) {
    report('<no-cursorDiskKV-table>', 'unknown', drift);
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: 'no cursorDiskKV table: not a Cursor state database' };
    return;
  }
  for (const c of db.columns('cursorDiskKV')) if (!KV_COLUMNS.has(c)) drift.push('column:cursorDiskKV.' + c);
  if (hasKeyIndex(db)) {
    const { prefixes, truncated } = keyPrefixes(db);
    for (const p of prefixes) if (!KV_PREFIXES.has(p)) drift.push('key:' + p);
    if (truncated) drift.push('key:<too many prefixes>');
  }
  let ids: string[];
  let projects: ReadonlyMap<string, string> | undefined;
  if (ref.id === ALL_SESSIONS) {
    const { composers, orphans } = conversationIds(db);
    ids = [...composers, ...orphans].sort();
    projects = await workspaceMap(userDirOf(ref.file));
  } else {
    ids = [ref.id];
  }
  for (const id of ids) yield* readConversation(db, id, projects ? projects.get(id) : ref.project, drift, report, counter);
}

/** `createdAt` of a value, extracted by SQLite: JSON text (also when stored as a BLOB) or JSONB; NULL for anything else, so one bad row cannot fail the query. */
const CREATED_AT = `CASE
  WHEN typeof(value) = 'text' THEN CASE WHEN json_valid(value) THEN json_extract(value, '$.createdAt') END
  WHEN typeof(value) = 'blob' THEN CASE
    WHEN json_valid(CAST(value AS TEXT)) THEN json_extract(CAST(value AS TEXT), '$.createdAt')
    WHEN json_valid(value, 8) THEN json_extract(value, '$.createdAt')
  END
END`;

/**
 * Bubble keys of one conversation in conversation order. When the composer
 * lists its bubbles (`fullConversationHeadersOnly`, Inference) that order
 * wins, and bubbles it does not list follow. Otherwise bubbles sort by
 * `createdAt` (codeburn reads it as the bubble's time, cursor.ts L343-358).
 * Row order is no help: VS Code-style tables replace a row on every write
 * (`ON CONFLICT REPLACE`), which gives it a new rowid, and codeburn notes
 * Cursor rewrites bubbles in place when a reply completes (cursor.ts
 * L886-890). Bubbles with no time keep row order; when any bubble lacks a
 * time, all keep row order, since a mixed order would be arbitrary.
 */
function bubbleKeys(db: Db, id: string, composer: Obj | undefined): string[] {
  const prefix = `bubbleId:${id}:`;
  const rows = db.all(`SELECT key, rowid AS r, ${CREATED_AT} AS t FROM cursorDiskKV WHERE key >= ? AND key < ?`, prefix, `bubbleId:${id};`);
  const keyed = rows
    .filter((r) => typeof r.key === 'string')
    .map((r) => ({ key: r.key as string, r: Number(r.r), t: toIso(typeof r.t === 'bigint' ? Number(r.t) : r.t) }));
  const dated = keyed.every((k) => k.t !== undefined);
  keyed.sort((a, b) => (dated && a.t !== b.t ? (a.t! < b.t! ? -1 : 1) : a.r - b.r));
  const headers = arr(composer?.fullConversationHeadersOnly)?.map((h) => str(obj(h)?.bubbleId)).filter((b): b is string => !!b);
  if (!headers?.length) return keyed.map((k) => k.key);
  const present = new Set(keyed.map((k) => k.key));
  const listed = headers.map((b) => prefix + b).filter((k) => present.has(k));
  const listedSet = new Set(listed);
  return [...new Set(listed), ...keyed.map((k) => k.key).filter((k) => !listedSet.has(k))];
}

function* readConversation(db: Db, id: string, project: string | undefined, drift: readonly string[], report: Report, counter: { n: number }): Generator<SessionEvent> {
  const line = ++counter.n;
  const row = db.all('SELECT value FROM cursorDiskKV WHERE key = ?', 'composerData:' + id)[0];
  const parsed = row ? jsonValue(db, row.value) : undefined;
  const composer = obj(parsed);
  const keys = bubbleKeys(db, id, composer);
  if (!row && !keys.length) {
    report('composerData', 'unknown', []);
    yield { kind: 'unknown', line, reason: 'read_error', detail: `conversation ${id} not found` };
    return;
  }
  const v = num(composer?._v);
  const version = v !== undefined ? `composerData-v${v}` : undefined;
  if (row && !composer) {
    report('composerData', 'invalid', [...drift]);
    yield { kind: 'unknown', line, reason: parsed === undefined ? 'invalid_json' : 'not_an_object', type: 'composerData', raw: parsed ?? rawText(row.value) };
  } else if (composer) {
    const fields = [...drift, ...unknownKeys(composer, COMPOSER_FIELDS)];
    const sub = obj(composer.subagentInfo);
    if (sub) fields.push(...unknownKeys(sub, SUBAGENT_INFO_FIELDS, 'subagentInfo.'));
    checkTypes(composer, ['name', 'latestChatGenerationUUID'], isStr, '', fields);
    checkTypes(composer, ['contextTokensUsed', 'lastUpdatedAt', '_v'], isNum, '', fields);
    checkTypes(composer, ['createdAt'], (x) => isNum(x) || isStr(x), '', fields);
    report('composerData', 'mapped', fields, version);
  } else {
    // Bubbles with no composerData row (see conversationIds).
    report('bubbles-without-composerData', 'passthrough', [...drift]);
  }
  const composerModel = modelName(str(obj(composer?.modelConfig)?.modelName));
  const sub = composer && isObj(composer.subagentInfo);
  yield defined({
    kind: 'session_info' as const,
    line,
    timestamp: toIso(composer?.createdAt),
    sessionId: id,
    cwd: cwdOf(project),
    title: str(composer?.name) || undefined,
    model: composerModel,
    subagent: sub || (!composer && id.startsWith('task-')) ? {} : undefined,
    agentVersion: version,
  });
  if (composer) yield { kind: 'meta', line, type: 'composerData', raw: composer };

  const state = new BubbleState(id, composerModel);
  if (keys.length) {
    for (const key of keys) {
      const value = db.all('SELECT value FROM cursorDiskKV WHERE key = ?', key)[0]?.value;
      if (value === undefined) continue; // deleted since the key list was read
      const bubbleLine = ++counter.n;
      const b = jsonValue(db, value);
      const bubbleId = key.slice(`bubbleId:${id}:`.length);
      yield* state.bubble(b, value, bubbleId, bubbleLine, report, version, 'bubble');
    }
  } else {
    // Older builds kept bubbles inside composerData.conversation (Inference).
    // A bubble with no id is named by its position in its own conversation, so the dedupe key is the same in a single and a whole-database read.
    let position = 0;
    for (const b of arr(composer?.conversation) ?? []) {
      const bubbleLine = ++counter.n;
      position++;
      yield* state.bubble(b, b, str(obj(b)?.bubbleId) ?? `#${position}`, bubbleLine, report, version, 'conversation');
    }
  }
  yield* state.end(line);
}

/** `default` is Cursor's Auto setting, not a model (codeburn cursor.ts L333-341); kept as written, since it is what Cursor recorded. */
const modelName = (m: string | undefined): string | undefined => m || undefined;

type Pending = { input: number; output: number; requestId: string | undefined; event: UsageEvent };

/**
 * Maps bubbles of one conversation. Holds the latest model and the token
 * counts of a user bubble, which belong to the reply that follows: in older
 * builds the prompt bubble carried `inputTokens` and the reply
 * `outputTokens` (codeburn's fixture in cursor-real-tokens.test.ts "skips
 * the meter when any bubble carries real tokenCounts"). Inference: both
 * describe one model call when they share a `requestId` (or either lacks
 * one), so they become one usage event on the reply; otherwise the prompt's
 * counts stand alone.
 */
class BubbleState {
  private lastModel: string | undefined;
  private pending: Pending | undefined;
  private usageSeen = false;
  private toolNames = new Map<string, string>();

  constructor(private composerId: string, private composerModel: string | undefined) {}

  *bubble(b: unknown, raw: unknown, bubbleId: string, line: number, report: Report, version: string | undefined, source: string): Generator<SessionEvent> {
    if (!isObj(b)) {
      report(`<invalid-${source}>`, 'invalid', [], version);
      yield { kind: 'unknown', line, recordId: bubbleId, reason: b === undefined ? 'invalid_json' : 'not_an_object', raw: b ?? rawText(raw) };
      return;
    }
    const typeNum = num(b.type);
    const role = typeNum !== undefined ? BUBBLE_TYPES[typeNum] : undefined;
    const type = `${source}:${role ?? String(b.type)}`;
    if (!role) {
      report(type, 'unknown', [], version);
      yield { kind: 'unknown', line, recordId: bubbleId, reason: 'unknown_record_type', type, raw: b };
      return;
    }
    const fields = unknownKeys(b, BUBBLE_FIELDS);
    const tc = obj(b.tokenCount);
    if (tc) {
      fields.push(...unknownKeys(tc, TOKEN_COUNT_FIELDS, 'tokenCount.'));
      checkTypes(tc, ['inputTokens', 'outputTokens'], isNum, 'tokenCount.', fields);
    }
    const mi = obj(b.modelInfo);
    if (mi) fields.push(...unknownKeys(mi, MODEL_INFO_FIELDS, 'modelInfo.'));
    const th = obj(b.thinking);
    if (th) fields.push(...unknownKeys(th, THINKING_FIELDS, 'thinking.'));
    const tf = obj(b.toolFormerData);
    if (tf) fields.push(...unknownKeys(tf, TOOL_FORMER_FIELDS, 'toolFormerData.'));
    checkTypes(b, ['text', 'requestId', 'bubbleId'], isStr, '', fields);
    checkTypes(b, ['createdAt'], (x) => isNum(x) || isStr(x), '', fields);
    report(type, 'mapped', fields, version);

    const base: Base = defined({ line, timestamp: toIso(b.createdAt), recordId: str(b.bubbleId) ?? bubbleId });
    const requestId = str(b.requestId) || undefined;
    const model = role === 'assistant' ? modelName(str(mi?.modelName)) : undefined;
    if (model) this.lastModel = model;
    // A held prompt count from another request stands alone, before this bubble.
    if (this.pending && (role === 'user' || (requestId && this.pending.requestId && requestId !== this.pending.requestId))) yield* this.flush();

    const text = str(b.text) ?? '';
    if (th) {
      const t = str(th.text) ?? '';
      yield defined({ kind: 'reasoning' as const, ...base, text: t, encrypted: !t && !!str(th.signature) ? true : undefined, messageId: requestId });
    }
    if (text || role === 'user') yield defined({ kind: 'message' as const, ...base, role, text, model, messageId: requestId });
    if (tf) yield* this.tool(tf, base, bubbleId, requestId);
    const blocks = codeBlocks(b.codeBlocks);
    if (blocks?.length) yield { kind: 'meta', ...base, type: 'bubble:codeBlocks', raw: blocks };

    // Only real counts: current builds write {0, 0} (codeburn cursor.ts L490-495), which is unknown, not zero.
    const input = Math.max(0, num(tc?.inputTokens) ?? 0);
    const output = Math.max(0, num(tc?.outputTokens) ?? 0);
    const event = (i: number, o: number, m: string | undefined): UsageEvent =>
      defined({ kind: 'usage' as const, ...base, model: m, usage: { input: i, output: o, cacheRead: 0, cacheWrite: 0 }, dedupeKey: `cursor:${this.composerId}:${bubbleId}` });
    if (role === 'user') {
      if (input > 0 || output > 0) this.pending = { input, output, requestId, event: event(input, output, undefined) };
      return;
    }
    const held = this.pending;
    this.pending = undefined;
    const i = input + (held?.input ?? 0);
    const o = output + (held?.output ?? 0);
    if (i > 0 || o > 0) {
      this.usageSeen = true;
      yield event(i, o, model ?? this.composerModel ?? this.lastModel);
    }
  }

  /**
   * Inference (not read by either parser): an agent tool call lives on the
   * bubble as `toolFormerData` with the tool's name, call id, arguments
   * (`rawArgs` JSON text or `params`), status and `result`.
   */
  private *tool(tf: Obj, base: Base, bubbleId: string, requestId: string | undefined): Generator<SessionEvent> {
    const callId = str(tf.toolCallId) ?? `${bubbleId}:tool`;
    const name = str(tf.name) ?? (num(tf.tool) !== undefined ? String(tf.tool) : '');
    const args = typeof tf.rawArgs === 'string' ? tryJson(tf.rawArgs) ?? tf.rawArgs : tf.rawArgs;
    const params = typeof tf.params === 'string' ? tryJson(tf.params) ?? tf.params : tf.params;
    const known = this.toolNames.has(callId);
    if (!known) {
      this.toolNames.set(callId, name);
      yield defined({ kind: 'tool_call' as const, ...base, callId, name, input: args ?? params ?? {}, messageId: requestId });
    }
    if (tf.result === undefined || tf.result === null) return;
    const parsed = typeof tf.result === 'string' ? tryJson(tf.result) : tf.result;
    const status = str(tf.status);
    yield defined({
      kind: 'tool_result' as const,
      ...base,
      callId,
      name: this.toolNames.get(callId) ?? name,
      output: typeof tf.result === 'string' ? tf.result : JSON.stringify(tf.result),
      isError: status === 'error' || undefined,
      details: isObj(parsed) || Array.isArray(parsed) ? parsed : undefined,
    });
  }

  /** A held prompt count with no reply to join: its own event, on the conversation's model. */
  private *flush(): Generator<SessionEvent> {
    const p = this.pending;
    this.pending = undefined;
    if (!p) return;
    this.usageSeen = true;
    const model = this.composerModel ?? this.lastModel;
    yield model !== undefined ? { ...p.event, model } : p.event;
  }

  *end(line: number): Generator<SessionEvent> {
    yield* this.flush();
    // No bubble carried a nonzero count: tell consumers the zero is unknown, not free.
    if (!this.usageSeen) yield { kind: 'session_info', line, usageRecorded: false };
  }
}

/** `codeBlocks` as an array: stored as an array, or as JSON text of one (codeburn's fixtures write `'[]'`). */
function codeBlocks(v: unknown): unknown[] | undefined {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return arr(tryJson(v));
  return undefined;
}
