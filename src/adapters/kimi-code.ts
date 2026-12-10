import { dirname, join } from 'node:path';
import { fileFingerprint } from '../fsutil.js';
import type { Attachment, SessionEvent, SessionInfoEvent, SessionRef, SubagentInfo, TokenUsage, UsageEvent } from '../schema.js';
import { arr, checkTypes, defined, isNum, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  KC_COMMON,
  KC_LOOP_FIELDS,
  KC_MESSAGE_FIELDS,
  KC_METADATA_FIELDS,
  KC_ORIGINS,
  KC_PART_FIELDS,
  KC_RECORD_FIELDS,
  KC_TOOL_CALL_FIELDS,
  KC_TOOL_RESULT_FIELDS,
  KC_TYPED_ORIGINS,
  KC_USAGE_FIELDS,
  KL_CONTEXT_FIELDS,
  KL_CONTEXT_ROLES,
  KL_ENVELOPE_FIELDS,
  KL_FUNCTION_FIELDS,
  KL_PART_FIELDS,
  KL_PAYLOAD_FIELDS,
  KL_RECORD_FIELDS,
  KL_RETURN_FIELDS,
  KL_USAGE_FIELDS,
} from './kimi-catalog.js';
import { findKimi, kimiClaims, kimiCliSubagentLogs, kimiCliSubagentModel, kimiCliWorkDir, kimiPlace, kimiRefFor, kimiSniff, readSidecar } from './kimi-find.js';
import { readJsonl } from './jsonl.js';
import type { Adapter, RecordParser, RecordResult } from './types.js';

/**
 * Kimi Code (MoonshotAI/kimi-code, read at 2dc6a9a9, TypeScript, MIT) and
 * the older Python Kimi CLI it replaces (MoonshotAI/kimi-cli, read at
 * 9ab1286b, Apache-2.0), under one agent id: Kimi Code imports Kimi CLI
 * sessions (`kimi migrate`), so they are one product's history.
 * Locations: kimi-find.ts. Known types and fields: kimi-catalog.ts.
 *
 * Kimi Code `agents/<agentId>/wire.jsonl`: a header line `{"type":
 * "metadata", "protocol_version", "min_protocol_version", "created_at"}`,
 * then one record per line, `{"type", ...payload, "time"}` with `time` in
 * epoch milliseconds (packages/agent-core-v2/docs/wire-manifest.d.ts, the
 * generated list of all 68 persisted types at protocol 1.5; the official
 * reader apps/vis/server/src/lib/wire-reader.ts). Each agent (the main one
 * and every subagent) has its own file. How records become events:
 *   - `context.append_message`: one context message. Role user (a typed
 *     prompt only when `origin.kind` is "user"; reminders, skill and
 *     command expansions, subagent tasks and the rest are injected), system,
 *     assistant (text, `think` parts as reasoning, `toolCalls`) or tool (a
 *     result). The prompt is also in `turn.prompt.input`; only this record
 *     becomes the message, so it is not counted twice. Sessions imported
 *     from Kimi CLI (protocol 1.0) hold whole assistant messages here, with
 *     the 1.0 tool call shape `{id, function: {name, arguments}}`.
 *   - `context.append_loop_event`: the model's output as it streams, one
 *     record per finished block: `content.part` (text, `think` as reasoning,
 *     media), `tool.call` (`args`, else `argsRaw` parsed), `tool.result`;
 *     `step.begin`/`step.end` are bookkeeping (`step.end.usage` repeats the
 *     step's `usage.record` and is never counted).
 *   - `context.apply_compaction`: compaction (summary text, `tokensBefore`),
 *     triggered as the preceding `full_compaction.begin.source` says.
 *   - `turn.prompt` and `turn.ended`: turn start and end (`reason`
 *     cancelled is an aborted turn); a `turn.ended.error`, a
 *     `full_compaction.cancel.error`, a `turn.step.retrying` (a failed model
 *     request that was retried) and `mcp.server_failed` are agent errors.
 *   - Every other known type is kept whole as a meta event.
 *
 * Usage, Kimi Code: one event per `usage.record`, the record the runtime
 * writes once per finished model request (features/usage/session/
 * usageAgentModel.ts, called from agent/loop/requestObservation.ts), with
 * `usageScope` "turn" (a step of a turn), "session" (compaction and other
 * requests outside a turn) or "prediction" (prompt prediction). All three
 * are counted: each is a request the provider billed. (ccusage counts
 * "turn" only.) `TokenUsage {inputOther, output, inputCacheRead,
 * inputCacheCreation}` already follows this library's rule: the decoder of
 * every protocol (decode.ts under core/src/llm/builtin/protocol/) subtracts
 * cached tokens from `inputOther`, and `output` holds reasoning
 * (OpenAI `completion_tokens`, Anthropic `output_tokens`, Gemini candidates
 * plus thoughts); no reasoning count is persisted. A record whose counts
 * are all zero is a request whose provider reported no usage
 * (`usage ?? emptyUsage()`), not a call; a negative or non-number count
 * makes the line unknown, raw kept.
 *   - Model: `usage.record.model` is the model alias from config.toml
 *     ("kimi-code/kimi-for-coding"), not the model id (codeburn #2021).
 *     The id comes from `llm.request` (`modelAlias` to `model`) when the
 *     file has one, else from the turn's `turn.ended.modelSteps` (entries
 *     with role "step", in order; `replyModel` when there are none): turn
 *     usage is held until the turn ends, and gets the turn's model when the
 *     turn used one model, or the step's model by position when the counts
 *     match. Otherwise the alias stays. A resolved alias is remembered for
 *     the rest of the file.
 *   - dedupeKey `kimi-code:<agentId>:<time>:<alias>:<four counts>`: the
 *     record has no request id, and a fork (`/fork`, sessionLifecycleService
 *     `forkSession`) copies the source's wire records with their times into
 *     the new session's files before its `forked` marker, so the key leaves
 *     the session out. Without a `time` there is no key.
 *   - `subagent.completed.usage` is the subagent's total, also counted from
 *     its own file: meta only. Imported Kimi CLI sessions carry no usage.
 *   - Model ids of the Kimi Code membership plan (kimi-for-coding, k3) have
 *     no per-token price: see UNPRICED_MODELS.
 *
 * Kimi CLI `wire.jsonl` (src/kimi_cli/wire/file.py, types.py): a header
 * `{"type": "metadata", "protocol_version"}` (from protocol 1.2 on; 1.1
 * files have none), then `{"timestamp": <epoch seconds>, "message":
 * {"type": <class name>, "payload": {...}}}`. Content and tool call
 * fragments are merged before they are written (wire/__init__.py), so a
 * `ContentPart` is a whole block and a `ToolCall` has its whole arguments.
 * `TurnBegin` and `SteerInput` are the typed prompt, `TurnEnd` and
 * `StepInterrupted` end a turn, `StepRetry` is an agent error,
 * `CompactionEnd` a compaction, `ContentPart`, `ToolCall` and `ToolResult`
 * the model's output and tools.
 * Usage, Kimi CLI: `StatusUpdate.token_usage`, written once per model step
 * (soul/kimisoul.py) with kosong's `TokenUsage {input_other, output,
 * input_cache_read, input_cache_creation}`: `input_other` excludes cache
 * reads and writes, `output` is the total output. One exception the log
 * cannot show: kosong's Gemini provider (contrib/chat_provider/
 * google_genai.py, `usage`) writes the whole `prompt_token_count` as
 * `input_other` (cache reads included, so they count twice) and
 * `candidates_token_count` as `output` (thoughts left out). The log names no
 * provider, so such calls are read as written. Compaction requests write
 * no usage. dedupeKey `kimi-code:<message_id>` (the provider's message id).
 * Since subagents/store.py, a subagent's events are written to its own
 * `subagents/<id>/wire.jsonl` (created, empty, when the subagent is
 * launched, before any of its events) and also wrapped in `SubagentEvent`
 * in the parent's log. A wrapped `StatusUpdate` therefore counts only when
 * the session has no `subagents/<agent_id>/wire.jsonl` (older releases
 * wrote subagent events to the parent's log alone); everything else
 * wrapped stays meta.
 * The log names no model: a subagent's model comes from its `meta.json`,
 * a main session's stays unknown.
 * Kimi CLI `context.jsonl`, read only for sessions with no wire log: kosong
 * `Message` lines plus `_system_prompt`, `_checkpoint` and `_usage` lines
 * (the context size, not a model call). No timestamps, no usage.
 *
 * `line`: 1-based JSONL line. Neither format has an agent version in the
 * file, so drift is reported without one.
 */
export const kimiCode: Adapter = {
  agent: 'kimi-code',
  find: findKimi,
  refFor: kimiRefFor,
  async *read(ref, ctx) {
    yield* readJsonl(ref, ctx, new KimiParser(ref, await sessionFacts(ref)));
  },
  fingerprint: fileFingerprint,
  claims: kimiClaims,
  sniff: kimiSniff,
};

/** What the files beside a session's log say about it, emitted before its first record. */
interface Facts {
  info: Omit<SessionInfoEvent, 'kind' | 'line'>;
  /** The model a Kimi CLI subagent ran on. */
  model?: string;
  /** Kimi CLI subagents of this session that have their own wire log. */
  subagentLogs?: ReadonlySet<string>;
}

async function sessionFacts(ref: SessionRef): Promise<Facts> {
  const p = kimiPlace(ref.file);
  const base = defined({ sessionId: ref.id, parentSessionId: ref.parentSessionId, subagent: ref.subagent });
  if (p.layout === 'kimi-code' && p.sessionDir) {
    const state = await readSidecar(join(p.sessionDir, 'state.json'));
    const custom = obj(state?.custom);
    const origin = custom?.imported_from_kimi_cli === true ? 'kimi-cli import' : str(state?.clientKind);
    return {
      info: defined({
        ...base,
        cwd: str(state?.cwd) || undefined,
        title: p.agentId === undefined ? str(state?.title) || undefined : undefined,
        // A fork names its source; a subagent's parent is its own session.
        parentSessionId: ref.parentSessionId ?? (str(state?.forkedFrom) || undefined),
        origin: origin || undefined,
        // `kimi migrate` copies messages only: the token counts stay in the Kimi CLI files.
        usageRecorded: custom?.imported_from_kimi_cli === true ? false : undefined,
      }),
    };
  }
  if (p.layout === 'kimi-cli') {
    const state = p.sessionDir ? await readSidecar(join(p.sessionDir, 'state.json')) : undefined;
    const cwd = p.root && p.project ? await kimiCliWorkDir(p.root, p.project) : undefined;
    const model = p.agentId !== undefined ? await kimiCliSubagentModel(dirname(ref.file)) : undefined;
    const subagentLogs = p.agentId === undefined && p.sessionDir ? await kimiCliSubagentLogs(p.sessionDir) : undefined;
    return defined({
      info: defined({
        ...base,
        cwd,
        title: p.agentId === undefined ? str(state?.custom_title) || undefined : undefined,
        // A context file holds messages only; token counts were never written for these sessions.
        usageRecorded: ref.file.endsWith('wire.jsonl') ? undefined : false,
      }),
      model,
      subagentLogs,
    });
  }
  return { info: base };
}

type Base = { line: number; timestamp?: string; recordId?: string; sidechain?: boolean };

/** One parser for every Kimi file: each line's shape says which format it is. */
class KimiParser implements RecordParser {
  readonly agentVersion: string | undefined = undefined;
  private factsSent = false;
  private readonly code: CodeParser;
  private readonly cli: CliParser;

  constructor(
    ref: SessionRef,
    private readonly facts: Facts,
  ) {
    const tools = new ToolNames(ref.agent);
    this.code = new CodeParser(tools, facts.info.cwd);
    this.cli = new CliParser(tools, facts.model, facts.subagentLogs ?? new Set());
  }

  record(rec: Obj, line: number): RecordResult {
    const result = this.dispatch(rec, line);
    if (!this.factsSent) {
      this.factsSent = true;
      if (Object.keys(this.facts.info).length) result.events.unshift({ kind: 'session_info', line, ...this.facts.info });
    }
    return result;
  }

  private dispatch(rec: Obj, line: number): RecordResult {
    if (rec.type === 'metadata') {
      // Kimi CLI's header is a subset of Kimi Code's.
      const unknownFields = unknownKeys(rec, KC_METADATA_FIELDS);
      checkTypes(rec, ['protocol_version'], isStr, '', unknownFields);
      return { events: [{ kind: 'meta', line, type: 'metadata', raw: rec }], type: 'metadata', status: 'passthrough', unknownFields };
    }
    if (rec.type === undefined && 'message' in rec && 'timestamp' in rec) return this.cli.record(rec, line);
    if (rec.type === undefined && typeof rec.role === 'string') return this.cli.contextLine(rec, line);
    return this.code.record(rec, line);
  }

  end(): SessionEvent[] {
    return this.code.end();
  }
}

/** Tool names by call id, for results; and synthetic ids for calls without one. */
class ToolNames {
  private names = new Map<string, string>();
  private n = 0;
  constructor(private readonly agent: string) {}
  set(id: string, name: string): void {
    this.names.set(id, name);
  }
  get(id: string): string | undefined {
    return this.names.get(id);
  }
  synthetic(): string {
    return `${this.agent}-synthetic-${++this.n}`;
  }
}

function result(events: SessionEvent[], type: string, status: RecordResult['status'], unknownFields: string[]): RecordResult {
  return { events, type, status, unknownFields };
}

function unknownRecord(rec: Obj, base: Base, type: string): RecordResult {
  return { events: [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
}

/** Text, reasoning and attachments of a part list; parts of an unknown type are named in `unknown`. */
interface Parts {
  texts: string[];
  thoughts: { text: string; encrypted: boolean }[];
  attachments: Attachment[];
  unknown: string[];
}

/** Kimi Code parts use camelCase media keys (`imageUrl`), Kimi CLI parts snake_case (`image_url`). */
function readParts(content: unknown, catalog: ReadonlyMap<string, ReadonlySet<string>>, fieldsOut?: { prefix: string; out: string[] }): Parts {
  const p: Parts = { texts: [], thoughts: [], attachments: [], unknown: [] };
  if (typeof content === 'string') {
    if (content) p.texts.push(content);
    return p;
  }
  for (const raw of arr(content) ?? []) {
    const part = obj(raw);
    const type = str(part?.type);
    if (!part || type === undefined || !catalog.has(type)) {
      p.unknown.push(type ?? '<untyped>');
      continue;
    }
    if (fieldsOut) fieldsOut.out.push(...unknownKeys(part, catalog.get(type)!, `${fieldsOut.prefix}part:${type}.`));
    if (type === 'text') {
      const t = str(part.text);
      if (t) p.texts.push(t);
    } else if (type === 'think') {
      const t = str(part.think) ?? '';
      const encrypted = (typeof part.encrypted === 'string' && part.encrypted !== '') || undefined;
      if (t || encrypted) p.thoughts.push({ text: t, encrypted: !!encrypted });
    } else {
      const media = obj(part.imageUrl ?? part.image_url ?? part.audioUrl ?? part.audio_url ?? part.videoUrl ?? part.video_url);
      p.attachments.push(attachment(type, str(media?.url)));
    }
  }
  return p;
}

function attachment(type: string, url: string | undefined): Attachment {
  const kind: Attachment['type'] = type === 'image_url' ? 'image' : 'other';
  if (url?.startsWith('data:')) {
    const mediaType = /^data:([^;,]+)/.exec(url)?.[1];
    return defined({ type: kind, mediaType });
  }
  return defined({ type: kind, source: url });
}

/** `<path>:type` when a content field is present but is neither a part list nor a string, so moved content is drift, never silently empty. */
function checkContent(v: unknown, path: string, out: string[]): void {
  if (v !== undefined && v !== null && typeof v !== 'string' && !Array.isArray(v)) out.push(`${path}:type`);
}

/** `<path>:type` when a list field is present but is not an array. */
function checkList(v: unknown, path: string, out: string[]): void {
  if (v !== undefined && v !== null && !Array.isArray(v)) out.push(`${path}:type`);
}

function partsText(p: Parts): string {
  return p.texts.join('\n');
}

/** Tool arguments: parsed JSON when they parse, else the string as written. */
function parseArgs(v: unknown): unknown {
  if (typeof v !== 'string') return v ?? {};
  const parsed = tryJson(v);
  return parsed === undefined ? v : parsed;
}

/** A tool output: a string, or a part list (text parts joined). */
function outputText(v: unknown): { text: string; attachments: Attachment[] } {
  if (typeof v === 'string') return { text: v, attachments: [] };
  // Both formats name the same part types; only their media keys differ, and readParts takes either.
  const p = readParts(v, KC_PART_FIELDS);
  return { text: partsText(p), attachments: p.attachments };
}

/** A non-negative whole token count, undefined when absent, NaN when present but not one. */
function count(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = num(v);
  return n !== undefined && n >= 0 ? n : Number.NaN;
}

interface Counts {
  usage: TokenUsage;
  /** The four counts in the agent's order, for the dedupe key. */
  key: string;
}

/** TokenUsage from four counts. undefined when all are zero; 'bad' when one is not a count. */
function counts(input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown): Counts | undefined | 'bad' {
  const c = [count(input), count(output), count(cacheRead), count(cacheWrite)];
  if (c.some((x) => Number.isNaN(x))) return 'bad';
  const [i = 0, o = 0, r = 0, w = 0] = c;
  if (i + o + r + w === 0) return undefined;
  return { usage: { input: i, output: o, cacheRead: r, cacheWrite: w }, key: `${i}:${o}:${r}:${w}` };
}

// ---------------------------------------------------------------- Kimi Code

interface HeldUsage {
  event: UsageEvent;
  alias: string | undefined;
}

class CodeParser {
  /** Model alias to model id, from llm.request or a turn that used one model. */
  private aliasModel = new Map<string, string>();
  private alias: string | undefined;
  private lastModel: string | undefined;
  private held: HeldUsage[] = [];
  private compactionTrigger: string | undefined;

  constructor(
    private readonly tools: ToolNames,
    private cwd: string | undefined,
  ) {}

  record(rec: Obj, line: number): RecordResult {
    const type = str(rec.type);
    const timestamp = toIso(rec.time);
    const base: Base = defined({ line, timestamp });
    const fields = type === undefined ? undefined : KC_RECORD_FIELDS.get(type);
    if (type === undefined || !fields) return unknownRecord(rec, base, type ?? '<untyped>');
    const unknownFields = unknownKeys(rec, new Set([...KC_COMMON, ...fields]));
    checkTypes(rec, ['time'], isNum, '', unknownFields);
    const events: SessionEvent[] = [];
    const meta = (): void => void events.push({ kind: 'meta', ...base, type, raw: rec });

    switch (type) {
      case 'context.append_message':
        return this.appendMessage(rec, base, unknownFields);
      case 'context.append_loop_event':
        return this.loopEvent(rec, base, unknownFields);
      case 'usage.record':
        return this.usageRecord(rec, base, unknownFields);
      case 'context.apply_compaction': {
        const summary = rec.summary;
        const text = typeof summary === 'string' ? summary : partsText(readParts(obj(summary)?.content, KC_PART_FIELDS));
        events.push(defined({
          kind: 'compaction' as const,
          ...base,
          summary: text || str(rec.contextSummary) || undefined,
          trigger: this.compactionTrigger,
          preTokens: num(rec.tokensBefore),
        }));
        this.compactionTrigger = undefined;
        meta();
        return result(events, type, 'mapped', unknownFields);
      }
      case 'full_compaction.begin':
        this.compactionTrigger = str(rec.source);
        meta();
        return result(events, type, 'passthrough', unknownFields);
      case 'full_compaction.cancel': {
        const err = obj(rec.error);
        if (err) events.push(defined({ kind: 'agent_error' as const, ...base, message: str(err.message) || 'compaction failed', code: str(err.code) }));
        meta();
        return result(events, type, 'mapped', unknownFields);
      }
      case 'turn.prompt': {
        // A turn that never ended: its usage is settled before the next one starts.
        events.push(...this.release(undefined));
        const turnId = num(rec.turnId);
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'start' as const, turnId: turnId !== undefined ? String(turnId) : str(rec.promptId) }));
        const origin = str(obj(rec.origin)?.kind);
        if (origin !== undefined && !KC_ORIGINS.has(origin)) unknownFields.push(`origin.kind:${origin}`);
        return result(events, type, 'mapped', unknownFields);
      }
      case 'turn.ended': {
        checkList(rec.modelSteps, 'modelSteps', unknownFields);
        events.push(...this.release(rec));
        const reason = str(rec.reason);
        const turnId = num(rec.turnId);
        events.push(defined({
          kind: 'turn' as const,
          ...base,
          phase: reason === 'cancelled' ? ('aborted' as const) : ('end' as const),
          turnId: turnId !== undefined ? String(turnId) : undefined,
          durationMs: num(rec.durationMs),
          reason,
        }));
        const err = obj(rec.error);
        if (err || reason === 'failed') events.push(defined({ kind: 'agent_error' as const, ...base, message: str(err?.message) || 'turn failed', code: str(err?.code) }));
        return result(events, type, 'mapped', unknownFields);
      }
      case 'turn.step.retrying':
        events.push(defined({
          kind: 'agent_error' as const,
          ...base,
          message: str(rec.errorMessage) || str(rec.errorName) || 'model request failed',
          code: num(rec.statusCode) !== undefined ? String(rec.statusCode) : str(rec.errorName),
        }));
        meta();
        return result(events, type, 'mapped', unknownFields);
      case 'mcp.server_failed':
        events.push({ kind: 'agent_error', ...base, message: `MCP server ${str(rec.serverName) ?? ''} failed${str(rec.error) ? `: ${str(rec.error)}` : ''}` });
        meta();
        return result(events, type, 'mapped', unknownFields);
      case 'llm.request': {
        const alias = str(rec.modelAlias);
        const model = str(rec.model);
        if (alias && model) this.aliasModel.set(alias, model);
        this.modelInfo(model, base, events);
        meta();
        return result(events, type, 'mapped', unknownFields);
      }
      case 'profile.bind':
      case 'config.update': {
        const alias = str(rec.modelAlias);
        if (alias) this.alias = alias;
        this.modelInfo(alias ? this.aliasModel.get(alias) : undefined, base, events);
        this.cwdInfo(str(obj(rec.environmentDisclosure)?.cwd), base, events);
        meta();
        return result(events, type, 'mapped', unknownFields);
      }
      case 'environment.set_binding':
        this.cwdInfo(str(rec.cwd), base, events);
        meta();
        return result(events, type, 'mapped', unknownFields);
      case 'subagent.completed':
        this.checkUsage(obj(rec.usage), 'usage.', unknownFields);
        meta();
        return result(events, type, 'passthrough', unknownFields);
    }
    // Recognised bookkeeping (permissions, goals, plans, tasks, MCP, tools, token counts, file history, forks): kept whole.
    meta();
    return result(events, type, 'passthrough', unknownFields);
  }

  end(): SessionEvent[] {
    return this.release(undefined);
  }

  private modelInfo(model: string | undefined, base: Base, events: SessionEvent[]): void {
    if (model && model !== this.lastModel) {
      this.lastModel = model;
      events.push({ kind: 'session_info', ...base, model });
    }
  }

  private cwdInfo(cwd: string | undefined, base: Base, events: SessionEvent[]): void {
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      events.push({ kind: 'session_info', ...base, cwd });
    }
  }

  private checkUsage(u: Obj | undefined, prefix: string, out: string[]): void {
    if (!u) return;
    out.push(...unknownKeys(u, KC_USAGE_FIELDS, prefix));
    checkTypes(u, ['inputOther', 'output', 'inputCacheRead', 'inputCacheCreation'], isNum, prefix, out);
  }

  private appendMessage(rec: Obj, base: Base, unknownFields: string[]): RecordResult {
    const type = 'context.append_message';
    const m = obj(rec.message);
    const role = str(m?.role);
    if (!m || (role !== 'user' && role !== 'assistant' && role !== 'tool' && role !== 'system')) {
      return { events: [{ kind: 'unknown', ...base, reason: 'unknown_content_type', type: `${type}:${role ?? '<no role>'}`, raw: rec }], type, status: 'unknown', unknownFields };
    }
    unknownFields.push(...unknownKeys(m, KC_MESSAGE_FIELDS, 'message.'));
    checkContent(m.content, 'message.content', unknownFields);
    checkList(m.toolCalls, 'message.toolCalls', unknownFields);
    this.checkUsage(obj(m.usage), 'message.usage.', unknownFields);
    const fieldsOut = { prefix: 'message.', out: unknownFields };
    const p = readParts(m.content, KC_PART_FIELDS, fieldsOut);
    unknownFields.push(...p.unknown.map((t) => `message.part:${t}`));
    const b: Base = defined({ ...base, recordId: str(m.id) });
    const events: SessionEvent[] = [];
    const text = partsText(p);
    const attachments = p.attachments.length ? p.attachments : undefined;
    const origin = str(obj(m.origin)?.kind);
    if (origin !== undefined && !KC_ORIGINS.has(origin)) unknownFields.push(`message.origin.kind:${origin}`);
    switch (role) {
      case 'user':
        events.push(defined({
          kind: 'message' as const,
          ...b,
          role: 'user' as const,
          text,
          injected: !KC_TYPED_ORIGINS.has(origin ?? 'user') || undefined,
          compactSummary: origin === 'compaction_summary' || undefined,
          attachments,
        }));
        break;
      case 'system':
        events.push(defined({ kind: 'message' as const, ...b, role: 'system' as const, text, injected: true, attachments }));
        break;
      case 'tool': {
        const callId = str(m.toolCallId) ?? this.tools.synthetic();
        const name = this.tools.get(callId);
        events.push(defined({
          kind: 'tool_result' as const,
          ...b,
          callId,
          name,
          output: text,
          isError: m.isError === true || undefined,
          attachments,
          orphan: name === undefined || undefined,
        }));
        break;
      }
      case 'assistant': {
        const model = this.model();
        const messageId = str(m.providerMessageId) ?? str(m.id);
        for (const t of p.thoughts) events.push(defined({ kind: 'reasoning' as const, ...b, text: t.text, encrypted: t.encrypted || undefined, messageId }));
        const calls = arr(m.toolCalls) ?? [];
        if (text || attachments || (!calls.length && !p.thoughts.length)) {
          events.push(defined({ kind: 'message' as const, ...b, role: 'assistant' as const, text, model, messageId, attachments }));
        }
        for (const raw of calls) {
          const c = obj(raw);
          if (!c) continue;
          unknownFields.push(...unknownKeys(c, KC_TOOL_CALL_FIELDS, 'message.toolCalls.'));
          // Protocol 1.0 wraps name and arguments in `function`; 1.1 on writes them flat.
          const fn = obj(c.function);
          if (fn) unknownFields.push(...unknownKeys(fn, KL_FUNCTION_FIELDS, 'message.toolCalls.function.'));
          const callId = str(c.id) ?? this.tools.synthetic();
          const name = str(c.name) ?? str(fn?.name) ?? '';
          this.tools.set(callId, name);
          events.push(defined({ kind: 'tool_call' as const, ...b, callId, name, input: parseArgs(c.arguments ?? fn?.arguments), toolType: str(c.type), messageId }));
        }
        break;
      }
    }
    return result(events, type, 'mapped', unknownFields);
  }

  private loopEvent(rec: Obj, base: Base, unknownFields: string[]): RecordResult {
    const ev = obj(rec.event);
    const sub = str(ev?.type);
    const type = `context.append_loop_event:${sub ?? '<untyped>'}`;
    const fields = sub === undefined ? undefined : KC_LOOP_FIELDS.get(sub);
    if (!ev || !fields) return unknownRecord(rec, base, type);
    unknownFields.push(...unknownKeys(ev, fields, 'event.'));
    const b: Base = defined({ ...base, recordId: str(ev.uuid) });
    const events: SessionEvent[] = [];
    const messageId = str(ev.stepUuid);
    switch (sub) {
      case 'content.part': {
        const p = readParts([ev.part], KC_PART_FIELDS, { prefix: 'event.', out: unknownFields });
        unknownFields.push(...p.unknown.map((t) => `event.part:${t}`));
        for (const t of p.thoughts) events.push(defined({ kind: 'reasoning' as const, ...b, text: t.text, encrypted: t.encrypted || undefined, messageId }));
        const text = partsText(p);
        if (text || p.attachments.length) {
          events.push(defined({
            kind: 'message' as const,
            ...b,
            role: 'assistant' as const,
            text,
            model: this.model(),
            messageId,
            attachments: p.attachments.length ? p.attachments : undefined,
          }));
        }
        if (!events.length) events.push({ kind: 'meta', ...b, type, raw: rec });
        return result(events, type, 'mapped', unknownFields);
      }
      case 'tool.call': {
        const callId = str(ev.toolCallId) ?? this.tools.synthetic();
        const name = str(ev.name) ?? '';
        this.tools.set(callId, name);
        events.push(defined({ kind: 'tool_call' as const, ...b, callId, name, input: ev.args !== undefined ? ev.args : parseArgs(ev.argsRaw), messageId }));
        return result(events, type, 'mapped', unknownFields);
      }
      case 'tool.result': {
        const r = obj(ev.result);
        if (r) unknownFields.push(...unknownKeys(r, KC_TOOL_RESULT_FIELDS, 'event.result.'));
        checkContent(r?.output, 'event.result.output', unknownFields);
        const callId = str(ev.toolCallId) ?? this.tools.synthetic();
        const name = this.tools.get(callId);
        const out = outputText(r?.output);
        const details = r ? defined({ note: str(r.note), stopTurn: r.stopTurn === true || undefined, durationMs: num(r.durationMs) }) : undefined;
        events.push(defined({
          kind: 'tool_result' as const,
          ...b,
          callId,
          name,
          output: out.text,
          isError: r?.isError === true || undefined,
          attachments: out.attachments.length ? out.attachments : undefined,
          orphan: name === undefined || undefined,
          details: details && Object.keys(details).length ? details : undefined,
        }));
        return result(events, type, 'mapped', unknownFields);
      }
      case 'step.end':
        this.checkUsage(obj(ev.usage), 'event.usage.', unknownFields);
        break;
    }
    // step.begin and step.end: bookkeeping; step.end's usage repeats the step's usage.record.
    events.push({ kind: 'meta', ...b, type, raw: rec });
    return result(events, type, 'passthrough', unknownFields);
  }

  private usageRecord(rec: Obj, base: Base, unknownFields: string[]): RecordResult {
    const type = 'usage.record';
    const u = obj(rec.usage);
    checkTypes(rec, ['model', 'agentId', 'usageScope'], isStr, '', unknownFields);
    if (!u) {
      if (rec.usage !== undefined) unknownFields.push('usage:type');
      return result([{ kind: 'meta', ...base, type, raw: rec }], type, 'mapped', unknownFields);
    }
    unknownFields.push(...unknownKeys(u, KC_USAGE_FIELDS, 'usage.'));
    const c = counts(u.inputOther, u.output, u.inputCacheRead, u.inputCacheCreation);
    if (c === 'bad') return unknownRecord(rec, base, type);
    if (c === undefined) return result([{ kind: 'meta', ...base, type, raw: rec }], type, 'mapped', unknownFields);
    const alias = str(rec.model);
    const time = num(rec.time);
    const agentId = str(rec.agentId) ?? 'main';
    const event: UsageEvent = defined({
      kind: 'usage' as const,
      ...base,
      model: alias,
      usage: c.usage,
      dedupeKey: time !== undefined ? `kimi-code:${agentId}:${time}:${alias ?? ''}:${c.key}` : undefined,
    });
    const known = alias === undefined ? undefined : this.aliasModel.get(alias);
    if (known !== undefined || rec.usageScope !== 'turn') {
      if (known !== undefined) event.model = known;
      return result([event], type, 'mapped', unknownFields);
    }
    // A step of a turn: its model id is known when the turn ends.
    this.held.push({ event, alias });
    return result([], type, 'mapped', unknownFields);
  }

  /** Emit held turn usage, with model ids from the turn's `turn.ended` when it has them. */
  private release(ended: Obj | undefined): UsageEvent[] {
    if (!this.held.length) return [];
    const held = this.held;
    this.held = [];
    const steps: string[] = [];
    for (const s of arr(ended?.modelSteps) ?? []) {
      const o = obj(s);
      const m = str(o?.model);
      if (m && (o?.role === undefined || o.role === 'step')) steps.push(m);
    }
    if (!steps.length) {
      const reply = str(obj(ended?.replyModel)?.model);
      if (reply) steps.push(reply);
    }
    const distinct = new Set(steps);
    const aliases = new Set(held.map((h) => h.alias));
    held.forEach((h, i) => {
      const known = h.alias === undefined ? undefined : this.aliasModel.get(h.alias);
      const model = known ?? (distinct.size === 1 ? steps[0] : steps.length === held.length ? steps[i] : undefined);
      if (model) h.event.model = model;
    });
    // One alias, one model in this turn: the alias names that model for the rest of the file.
    if (distinct.size === 1 && aliases.size === 1) {
      const alias = [...aliases][0];
      if (alias !== undefined && !this.aliasModel.has(alias)) this.aliasModel.set(alias, steps[0]!);
    }
    return held.map((h) => h.event);
  }

  /** The model id in force for messages: only a resolved alias, never the alias itself. */
  private model(): string | undefined {
    return this.alias === undefined ? undefined : this.aliasModel.get(this.alias);
  }
}

// ---------------------------------------------------------------- Kimi CLI

class CliParser {
  constructor(
    private readonly tools: ToolNames,
    private readonly model: string | undefined,
    private readonly subagentLogs: ReadonlySet<string>,
  ) {}

  record(rec: Obj, line: number): RecordResult {
    const envelope = obj(rec.message);
    const type = str(envelope?.type);
    const base: Base = defined({ line, timestamp: toIso(rec.timestamp) });
    const fields = type === undefined ? undefined : KL_PAYLOAD_FIELDS.get(type);
    if (!envelope || type === undefined || !fields) return unknownRecord(rec, base, type ?? '<untyped>');
    const unknownFields = [...unknownKeys(rec, KL_RECORD_FIELDS), ...unknownKeys(envelope, KL_ENVELOPE_FIELDS, 'message.')];
    checkTypes(rec, ['timestamp'], isNum, '', unknownFields);
    const p = obj(envelope.payload) ?? {};
    unknownFields.push(...unknownKeys(p, fields, 'message.payload.'));
    const events: SessionEvent[] = [];
    const status = this.map(type, p, base, events, unknownFields, 'message.payload.', false);
    if (status === 'passthrough' || type === 'SubagentEvent' || type === 'StatusUpdate') events.push({ kind: 'meta', ...base, type, raw: rec });
    return result(events, type, status, unknownFields);
  }

  /** Map one wire message; returns the report status. `nested` is true inside a SubagentEvent. */
  private map(type: string, p: Obj, base: Base, events: SessionEvent[], out: string[], prefix: string, nested: boolean): RecordResult['status'] {
    switch (type) {
      case 'TurnBegin':
      case 'SteerInput': {
        checkContent(p.user_input, `${prefix}user_input`, out);
        const parts = readParts(p.user_input, KL_PART_FIELDS, { prefix, out });
        out.push(...parts.unknown.map((t) => `${prefix}part:${t}`));
        if (type === 'TurnBegin') events.push({ kind: 'turn', ...base, phase: 'start' });
        events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text: partsText(parts), attachments: parts.attachments.length ? parts.attachments : undefined }));
        return 'mapped';
      }
      case 'TurnEnd':
        events.push({ kind: 'turn', ...base, phase: 'end' });
        return 'mapped';
      case 'StepInterrupted':
        events.push({ kind: 'turn', ...base, phase: 'aborted', reason: 'step interrupted' });
        return 'mapped';
      case 'StepRetry':
        events.push(defined({
          kind: 'agent_error' as const,
          ...base,
          message: str(p.error_type) ?? 'model request failed',
          code: num(p.status_code) !== undefined ? String(p.status_code) : undefined,
        }));
        return 'mapped';
      case 'CompactionEnd':
        events.push({ kind: 'compaction', ...base });
        return 'mapped';
      case 'StatusUpdate': {
        const u = obj(p.token_usage);
        if (!u) {
          if (p.token_usage !== undefined && p.token_usage !== null) out.push(`${prefix}token_usage:type`);
          return 'passthrough';
        }
        out.push(...unknownKeys(u, KL_USAGE_FIELDS, `${prefix}token_usage.`));
        const c = counts(u.input_other, u.output, u.input_cache_read, u.input_cache_creation);
        if (c === 'bad') {
          out.push(`${prefix}token_usage:type`);
          return 'mapped';
        }
        const id = str(p.message_id);
        if (c) {
          events.push(defined({ kind: 'usage' as const, ...base, model: this.model, usage: c.usage, dedupeKey: id ? `kimi-code:${id}` : undefined }));
        }
        return 'mapped';
      }
      case 'ContentPart': {
        const parts = readParts([p], KL_PART_FIELDS);
        out.push(...parts.unknown.map((t) => `${prefix}part:${t}`));
        for (const t of parts.thoughts) events.push(defined({ kind: 'reasoning' as const, ...base, text: t.text, encrypted: t.encrypted || undefined }));
        const text = partsText(parts);
        if (text || parts.attachments.length) {
          events.push(defined({
            kind: 'message' as const,
            ...base,
            role: 'assistant' as const,
            text,
            model: this.model,
            attachments: parts.attachments.length ? parts.attachments : undefined,
          }));
        }
        return events.length || parts.unknown.length ? 'mapped' : 'passthrough';
      }
      case 'ToolCall': {
        const fn = obj(p.function);
        if (fn) out.push(...unknownKeys(fn, KL_FUNCTION_FIELDS, `${prefix}function.`));
        const callId = str(p.id) ?? this.tools.synthetic();
        const name = str(fn?.name) ?? '';
        this.tools.set(callId, name);
        events.push(defined({ kind: 'tool_call' as const, ...base, callId, name, input: parseArgs(fn?.arguments), toolType: str(p.type) }));
        return 'mapped';
      }
      case 'ToolResult': {
        const rv = obj(p.return_value);
        if (rv) out.push(...unknownKeys(rv, KL_RETURN_FIELDS, `${prefix}return_value.`));
        checkContent(rv?.output, `${prefix}return_value.output`, out);
        const callId = str(p.tool_call_id) ?? this.tools.synthetic();
        const name = this.tools.get(callId);
        const o = outputText(rv?.output);
        const message = str(rv?.message);
        events.push(defined({
          kind: 'tool_result' as const,
          ...base,
          callId,
          name,
          output: o.text,
          isError: rv?.is_error === true || undefined,
          attachments: o.attachments.length ? o.attachments : undefined,
          orphan: name === undefined || undefined,
          details: message ? { message } : undefined,
        }));
        return 'mapped';
      }
      case 'SubagentEvent': {
        const inner = obj(p.event);
        const innerType = str(inner?.type);
        const innerFields = innerType === undefined ? undefined : KL_PAYLOAD_FIELDS.get(innerType);
        if (!inner || !innerType || !innerFields) {
          out.push(`${prefix}event.type:${innerType ?? '<untyped>'}`);
          return 'mapped';
        }
        const innerPayload = obj(inner.payload) ?? {};
        out.push(...unknownKeys(inner, KL_ENVELOPE_FIELDS, `${prefix}event.`));
        out.push(...unknownKeys(innerPayload, innerFields, `${prefix}event.payload.`));
        // Only usage is taken from a wrapped event, and only when the subagent has no log of its own.
        const agentId = str(p.agent_id);
        if (innerType === 'StatusUpdate' && !(agentId && this.subagentLogs.has(agentId))) {
          const sub: SessionEvent[] = [];
          this.map(innerType, innerPayload, base, sub, out, `${prefix}event.payload.`, true);
          for (const e of sub) events.push({ ...e, sidechain: true });
        }
        return 'mapped';
      }
    }
    // StepBegin, CompactionBegin, approvals, questions, hooks, MCP loading, notifications, plans, /btw, ToolCallPart.
    return nested ? 'mapped' : 'passthrough';
  }

  /** One line of a context.jsonl file (no wire log in the session). */
  contextLine(rec: Obj, line: number): RecordResult {
    const role = str(rec.role)!;
    const type = `context:${role}`;
    const base: Base = { line };
    if (!KL_CONTEXT_ROLES.has(role)) return unknownRecord(rec, base, type);
    const unknownFields = unknownKeys(rec, KL_CONTEXT_FIELDS);
    checkContent(rec.content, 'content', unknownFields);
    checkList(rec.tool_calls, 'tool_calls', unknownFields);
    const events: SessionEvent[] = [];
    if (role.startsWith('_')) {
      // _system_prompt, _checkpoint, and _usage (the context size, not a model call).
      events.push({ kind: 'meta', ...base, type, raw: rec });
      return result(events, type, 'passthrough', unknownFields);
    }
    const parts = readParts(rec.content, KL_PART_FIELDS, { prefix: '', out: unknownFields });
    unknownFields.push(...parts.unknown.map((t) => `part:${t}`));
    const text = partsText(parts);
    const attachments = parts.attachments.length ? parts.attachments : undefined;
    if (role === 'tool') {
      const callId = str(rec.tool_call_id) ?? this.tools.synthetic();
      const name = this.tools.get(callId);
      events.push(defined({ kind: 'tool_result' as const, ...base, callId, name, output: text, attachments, orphan: name === undefined || undefined }));
      return result(events, type, 'mapped', unknownFields);
    }
    if (role === 'user' || role === 'system') {
      events.push(defined({ kind: 'message' as const, ...base, role: role as 'user' | 'system', text, injected: role === 'system' || undefined, attachments }));
      return result(events, type, 'mapped', unknownFields);
    }
    for (const t of parts.thoughts) events.push(defined({ kind: 'reasoning' as const, ...base, text: t.text, encrypted: t.encrypted || undefined }));
    const calls = arr(rec.tool_calls) ?? [];
    if (text || attachments || (!calls.length && !parts.thoughts.length)) {
      events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model: this.model, attachments }));
    }
    for (const raw of calls) {
      const c = obj(raw);
      if (!c) continue;
      const fn = obj(c.function);
      const callId = str(c.id) ?? this.tools.synthetic();
      const name = str(fn?.name) ?? '';
      this.tools.set(callId, name);
      events.push(defined({ kind: 'tool_call' as const, ...base, callId, name, input: parseArgs(fn?.arguments), toolType: str(c.type) }));
    }
    return result(events, type, 'mapped', unknownFields);
  }
}
