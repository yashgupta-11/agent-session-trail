/**
 * Claude Code (Anthropic's CLI agent). Learned from real transcripts of
 * Claude Code 2.1.285 to 2.1.337, read by structure (record types and key
 * names, never content), plus the record shapes of older public releases;
 * the catalogue of known types and fields is claude-code-catalog.ts.
 *
 * Storage: one JSONL file per session at
 * `<config>/projects/<encoded project folder>/<session id>.jsonl`, where
 * `<config>` is each folder in `CLAUDE_CONFIG_DIR` (comma-separated), else
 * `~/.config/claude` and `~/.claude`. Subagent transcripts sit beside it in
 * `<session id>/subagents/agent-<id>.jsonl` (and under `subagents/workflows/
 * <run>/`), each with an optional `agent-<id>.meta.json` sidecar giving its
 * type, description and the tool call that launched it. Subagent records
 * carry the parent's `sessionId`; their id is the `agent-<id>` file stem.
 * See claude-code-find.ts.
 *
 * Usage rule: `input_tokens` already excludes cache reads
 * (`cache_read_input_tokens`) and cache writes (`cache_creation_input_tokens`),
 * so the counts map one to one. `cache_creation.ephemeral_1h_input_tokens` is
 * the one-hour subset of cache writes (`cacheWrite1h`, priced apart);
 * `output_tokens_details.thinking_tokens`, when present, is `reasoning`.
 * Claude Code writes one assistant record per content block of a message,
 * each repeating the message's usage, and `output_tokens` grows on later
 * blocks. So one usage event is emitted per `message.id`, with the values of
 * its last record, when the next message of the same chain starts or the
 * file ends (see `flushFor`). The records of two messages can interleave
 * (A1, B1, A2, B2) where two subagents answer at the same time and their
 * records share a file: releases that wrote Task subagents into the
 * session's own file, marked `isSidechain` and with no agent id. Such a
 * message is held back until the main chain speaks again, the file ends, or
 * `PARK_LIMIT` records have passed without a record of it, so that its last
 * counts are the ones reported; handing each over at the other's next record
 * gave one event per run, with the counts of the first. That shape is read
 * from how those releases worked: no real file of the releases checked
 * (2.1.285 and later) repeats a message's
 * usage, their subagents each having a file of their own. Messages
 * with model `<synthetic>` are written by Claude Code itself (an interruption
 * notice, an API error) and made no model call: no usage.
 *
 * Dedupe: `claude-code:<message.id>:<requestId>`. Resumed and forked
 * sessions copy earlier messages, usage included, into the new file; the key
 * lets stats count each model call once.
 *
 * Injected text: user-role records marked `isMeta` are injected. Claude Code
 * also writes some user-role text itself without that mark (interruption
 * notices, local command and shell output); those are recognised by their
 * leading text (`SELF_WRITTEN`) and marked injected too. Typed slash commands
 * stay typed. A queued prompt is injected when it is marked `isMeta` or its
 * origin names something other than a person.
 *
 * Titles: `custom-title` wins over `ai-title`; older `summary` records are
 * titles too. `api-request-blob` records hold copies of request messages
 * and are kept as meta, never as messages.
 *
 * The usage fields are those of the usage object in Anthropic's Messages
 * API responses, which Claude Code stores with each assistant record.
 *
 * Speed: `usage.speed` says how the call was served, and fast mode is billed
 * at higher rates, so the value is carried on the usage event (`speed`) and
 * decides the price (pricing.ts). "standard" is the one value seen in real
 * transcripts (about 128,000 records of one history, no other value): such a
 * call, like one with no `speed` at all, is priced as always and carries no
 * `speed`. "fast" has not been seen in a real file; it is the value
 * Anthropic's API documentation gives for fast mode, and a call that has it
 * is priced at the fast rates. Any other value is carried as written, is
 * never priced at the standard rate (stats lists the call as unpriced), and
 * is reported to doctor as `message.usage.speed:<value>`, the way a new
 * field is, so that a new speed shows up the day it is first written.
 */
import type {
  Attachment,
  SessionEvent,
  SessionInfoEvent,
  SessionRef,
  TokenUsage,
  UsageEvent,
} from '../schema.js';
import { arr, bool, checkTypes, defined, isNum, isObj, isStr, num, obj, str, unknownKeys, type Obj } from '../util.js';
import {
  ASSISTANT_FIELDS,
  ATTACHMENT_FIELDS,
  ATTACHMENT_SUBTYPES,
  BLOCK_FIELDS,
  MESSAGE_FIELDS,
  PASSTHROUGH_TYPES,
  QUEUED_COMMAND_FIELDS,
  SYSTEM_SUBTYPES,
  TITLE_TYPES,
  USAGE_FIELDS,
  USER_FIELDS,
} from './claude-code-catalog.js';
import { claudeRefFor, findClaudeCode } from './claude-code-find.js';
import { fileFingerprint } from '../fsutil.js';
import { readJsonl } from './jsonl.js';
import type { Adapter, RecordParser, RecordResult } from './types.js';

/** Model name Claude Code writes on messages it made up itself (API errors, interruptions). */
const SYNTHETIC_MODEL = '<synthetic>';

/** Server-side tool result blocks: `<name>_tool_result`, joined to a `server_tool_use` call. */
const isServerResult = (t: string): boolean => t.endsWith('_tool_result') && t !== 'tool_result';

export const claudeCode: Adapter = {
  agent: 'claude-code',
  find: findClaudeCode,
  refFor: claudeRefFor,
  read: (ref, ctx) => readJsonl(ref, ctx, new ClaudeCodeParser(ref)),
  fingerprint: fileFingerprint,
};

/** How many records may pass after a held message's last record before it is handed over as it stands. */
const PARK_LIMIT = 256;
/** The chain of a sidechain record that names no agent. */
const UNNAMED_SUBAGENT = 'subagent';
/** Which writer a record belongs to: the main chain, one subagent by its id, or a subagent that is not named. */
const chainOf = (rec: Obj): string => (bool(rec.isSidechain) ? (str(rec.agentId) !== undefined ? `agent:${str(rec.agentId)}` : UNNAMED_SUBAGENT) : 'main');

interface PendingUsage {
  messageId: string;
  chain: string;
  /** Ordinal of the last record of this message, for `PARK_LIMIT`. */
  lastRecord: number;
  requestId: string | undefined;
  model: string | undefined;
  usage: TokenUsage;
  speed: string | undefined;
  line: number;
  timestamp: string | undefined;
  sidechain: boolean | undefined;
}

/** `usage.speed` values this adapter knows the meaning of (header, "Speed"). */
const STANDARD_SPEED = 'standard';
const KNOWN_SPEEDS = new Set([STANDARD_SPEED, 'fast']);

class ClaudeCodeParser implements RecordParser {
  agentVersion: string | undefined;
  private cwd: string | undefined;
  private branch: string | undefined;
  private started = false;
  private customTitle = false;
  private toolNames = new Map<string, string>();
  /**
   * Messages whose usage has not been handed over yet, by `message.id`, in
   * the order they began. Almost always one. More only while subagents with
   * no agent id answer at the same time; never more than the messages that
   * had a record among the last `PARK_LIMIT` records.
   */
  private pending = new Map<string, PendingUsage>();
  private records = 0;

  constructor(private readonly ref: SessionRef) {}

  record(rec: Obj, line: number): RecordResult {
    this.records++;
    const type = str(rec.type) ?? '<missing>';
    const events: SessionEvent[] = [];
    const v = str(rec.version);
    if (v) this.agentVersion = v;
    const info = this.sessionInfo(rec, line);
    if (info) events.push(info);
    const base = defined({
      line,
      timestamp: str(rec.timestamp),
      recordId: str(rec.uuid),
      sidechain: bool(rec.isSidechain) || undefined,
    });

    switch (type) {
      case 'user':
        return this.user(rec, base, events);
      case 'assistant':
        return this.assistant(rec, base, events, line);
      case 'system':
        return this.system(rec, base, events);
      case 'attachment':
        return this.attachment(rec, base, events);
    }
    const title = TITLE_TYPES[type];
    if (title) {
      const unknownFields = unknownKeys(rec, title.known);
      checkTypes(rec, [title.field], isStr, '', unknownFields);
      const text = str(rec[title.field]);
      if (text !== undefined && (type === 'custom-title' || !this.customTitle)) {
        if (type === 'custom-title') this.customTitle = true;
        events.push({ kind: 'session_info', ...base, title: text });
      }
      return { events, type, status: 'mapped', unknownFields };
    }
    const known = PASSTHROUGH_TYPES[type];
    if (known) {
      events.push({ kind: 'meta', ...base, type, raw: rec });
      return { events, type, status: 'passthrough', unknownFields: unknownKeys(rec, known) };
    }
    events.push({ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rec });
    return { events, type, status: 'unknown' };
  }

  end(): SessionEvent[] {
    return this.flushFor(undefined, undefined);
  }

  /** Emit a session_info event the first time, and whenever cwd or branch changes. */
  private sessionInfo(rec: Obj, line: number): SessionInfoEvent | undefined {
    const cwd = str(rec.cwd);
    const branch = str(rec.gitBranch);
    const sessionId = str(rec.sessionId);
    if (!this.started) {
      // Bookkeeping records carry only a sessionId; wait for a transcript record with a cwd.
      if (!cwd) return undefined;
      this.started = true;
      this.cwd = cwd;
      this.branch = branch;
      const sub = this.ref.subagent;
      // Subagent transcripts carry the parent's sessionId on every record.
      const isSub = sub !== undefined || (sessionId !== undefined && sessionId !== this.ref.id);
      return defined({
        kind: 'session_info' as const,
        line,
        timestamp: str(rec.timestamp),
        sessionId: this.ref.id,
        cwd,
        gitBranch: branch || undefined,
        agentVersion: this.agentVersion,
        origin: str(rec.entrypoint),
        parentSessionId: isSub ? (this.ref.parentSessionId ?? sessionId) : undefined,
        subagent: sub ?? (isSub ? defined({ agentId: str(rec.agentId) }) : undefined),
      });
    }
    const changed: Partial<SessionInfoEvent> = {};
    if (cwd !== undefined && cwd !== this.cwd) changed.cwd = this.cwd = cwd;
    if (branch && branch !== this.branch) changed.gitBranch = this.branch = branch;
    if (Object.keys(changed).length === 0) return undefined;
    return defined({ kind: 'session_info' as const, line, timestamp: str(rec.timestamp), ...changed, agentVersion: this.agentVersion });
  }

  private user(rec: Obj, base: Base, events: SessionEvent[]): RecordResult {
    const unknownFields = unknownKeys(rec, USER_FIELDS);
    const message = obj(rec.message);
    if (!message) {
      events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type: 'user', raw: rec, detail: 'no message object' });
      return { events, type: 'user', status: 'unknown', unknownFields };
    }
    unknownFields.push(...unknownKeys(message, MESSAGE_FIELDS, 'message.'));
    const originKind = str(obj(rec.origin)?.kind) ?? str(rec.origin);
    const compactSummary = bool(rec.isCompactSummary) === true;
    const injected =
      bool(rec.isMeta) === true ||
      compactSummary ||
      (originKind !== undefined && originKind !== 'human') ||
      writtenByClaudeCode(message.content);
    const content = message.content;
    if (typeof content !== 'string' && !Array.isArray(content)) {
      events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type: 'user', raw: rec, detail: 'message.content is neither text nor a list' });
      return { events, type: 'user', status: 'unknown', unknownFields };
    }
    if (typeof content === 'string') {
      events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text: content, injected: injected || undefined, compactSummary: compactSummary || undefined }));
      return { events, type: 'user', status: 'mapped', unknownFields };
    }
    const blocks = arr(content) ?? [];
    const texts: string[] = [];
    const attachments: Attachment[] = [];
    const results: SessionEvent[] = [];
    for (const b of blocks) {
      const block = obj(b);
      const bt = str(block?.type) ?? '<missing>';
      const known = BLOCK_FIELDS[bt];
      if (!block || !known) {
        unknownFields.push('block:' + bt);
        results.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type: 'user/' + bt, raw: b });
        continue;
      }
      unknownFields.push(...unknownKeys(block, known, `block:${bt}.`));
      if (bt === 'text') {
        checkTypes(block, ['text'], isStr, 'block:text.', unknownFields);
        texts.push(str(block.text) ?? '');
      }
      else if (bt === 'image' || bt === 'document') attachments.push(attachmentOf(block));
      else if (bt === 'tool_result' || bt === 'mcp_tool_result' || isServerResult(bt)) {
        results.push(this.toolResult(block, base, blocks.length === 1 ? rec.toolUseResult : undefined));
      } else {
        unknownFields.push('block:' + bt);
        results.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type: 'user/' + bt, raw: b });
      }
    }
    if (texts.length || attachments.length) {
      events.push(defined({
        kind: 'message' as const,
        ...base,
        role: 'user' as const,
        text: texts.join('\n'),
        injected: injected || undefined,
        compactSummary: compactSummary || undefined,
        attachments: attachments.length ? attachments : undefined,
      }));
    }
    events.push(...results);
    return { events, type: 'user', status: 'mapped', unknownFields };
  }

  private toolResult(block: Obj, base: Base, details: unknown): SessionEvent {
    const callId = str(block.tool_use_id) ?? '';
    const name = this.toolNames.get(callId);
    const { text, attachments } = flattenContent(block.content);
    return defined({
      kind: 'tool_result' as const,
      ...base,
      callId,
      name,
      output: text,
      isError: bool(block.is_error),
      attachments: attachments.length ? attachments : undefined,
      orphan: name === undefined || undefined,
      details,
    });
  }

  private assistant(rec: Obj, base: Base, events: SessionEvent[], line: number): RecordResult {
    const unknownFields = unknownKeys(rec, ASSISTANT_FIELDS);
    const message = obj(rec.message);
    if (!message) {
      events.unshift(...this.flushFor(undefined, undefined));
      events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type: 'assistant', raw: rec, detail: 'no message object' });
      return { events, type: 'assistant', status: 'unknown', unknownFields };
    }
    unknownFields.push(...unknownKeys(message, MESSAGE_FIELDS, 'message.'));
    const messageId = str(message.id);
    const model = str(message.model);
    const realModel = model && model !== SYNTHETIC_MODEL ? model : undefined;

    events.unshift(...this.flushFor(messageId, chainOf(rec)));

    if (typeof message.content !== 'string' && !Array.isArray(message.content)) {
      events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type: 'assistant', raw: rec, detail: 'message.content is neither text nor a list' });
      return { events, type: 'assistant', status: 'unknown', unknownFields };
    }

    if (bool(rec.isApiErrorMessage)) {
      const { text } = flattenContent(message.content);
      events.push(defined({ kind: 'agent_error' as const, ...base, message: text, code: str(rec.error) ?? str(obj(rec.apiError)?.type) }));
      return { events, type: 'assistant', status: 'mapped', unknownFields };
    }

    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (arr(message.content) ?? []);
    const withId = defined({ messageId });
    for (const b of blocks) {
      const block = obj(b);
      const bt = str(block?.type) ?? '<missing>';
      const known = BLOCK_FIELDS[bt];
      if (!block || !known) {
        unknownFields.push('block:' + bt);
        events.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type: 'assistant/' + bt, raw: b });
        continue;
      }
      unknownFields.push(...unknownKeys(block, known, `block:${bt}.`));
      switch (bt) {
        case 'text':
          checkTypes(block, ['text'], isStr, 'block:text.', unknownFields);
          events.push(defined({ kind: 'message' as const, ...base, ...withId, role: 'assistant' as const, text: str(block.text) ?? '', model: realModel }));
          break;
        case 'thinking': {
          const text = str(block.thinking) ?? '';
          events.push(defined({ kind: 'reasoning' as const, ...base, ...withId, text, encrypted: (!text && !!str(block.signature)) || undefined }));
          break;
        }
        case 'redacted_thinking':
          events.push({ kind: 'reasoning', ...base, ...withId, text: '', encrypted: true });
          break;
        case 'tool_use':
        case 'server_tool_use':
        case 'mcp_tool_use': {
          const callId = str(block.id) ?? '';
          const name = str(block.name) ?? '';
          this.toolNames.set(callId, name);
          const toolType = bt === 'tool_use' ? (name.startsWith('mcp__') ? 'mcp' : 'function') : bt === 'server_tool_use' ? 'server' : 'mcp';
          events.push({ kind: 'tool_call', ...base, ...withId, callId, name, input: block.input, toolType });
          break;
        }
        default:
          if (isServerResult(bt) || bt === 'tool_result' || bt === 'mcp_tool_result') events.push(this.toolResult(block, base, undefined));
          else if (bt === 'image' || bt === 'document') {
            events.push(defined({ kind: 'message' as const, ...base, ...withId, role: 'assistant' as const, text: '', model: realModel, attachments: [attachmentOf(block)] }));
          } else {
            unknownFields.push('block:' + bt);
            events.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type: 'assistant/' + bt, raw: b });
          }
      }
    }

    const usage = obj(message.usage);
    // Messages Claude Code writes itself (model "<synthetic>", such as an
    // interruption notice) made no model call: no usage event.
    if (usage && messageId && model !== SYNTHETIC_MODEL) {
      unknownFields.push(...unknownKeys(usage, USAGE_FIELDS, 'message.usage.'));
      checkTypes(usage, USAGE_COUNTS, isNum, 'message.usage.', unknownFields);
      // A speed that is not a string, or not one of the known ones, is drift:
      // it changes what the call cost, and nothing here knows by how much.
      // The value is part of the report (cut short: it is free text from a file).
      // A value that is not text at all (the API documents text or null) is
      // carried as its JSON, so that the call is still not priced as standard.
      const present = usage.speed !== undefined && usage.speed !== null;
      const speed = !present ? undefined : (str(usage.speed) ?? JSON.stringify(usage.speed)).slice(0, 40);
      if (present && typeof usage.speed !== 'string') unknownFields.push('message.usage.speed:type');
      else if (speed !== undefined && !KNOWN_SPEEDS.has(speed)) unknownFields.push(`message.usage.speed:${speed}`);
      // Claude Code writes one record per content block, each repeating the
      // message's usage; output_tokens grows on later blocks. Keep the last
      // and emit once per message when the next message starts.
      // The last record's values, line and time stand for the call.
      this.pending.set(messageId, {
        messageId,
        chain: chainOf(rec),
        lastRecord: this.records,
        requestId: str(rec.requestId),
        model: realModel,
        usage: claudeUsage(usage),
        speed: speed === undefined || speed === STANDARD_SPEED ? undefined : speed,
        line,
        timestamp: base.timestamp,
        sidechain: base.sidechain,
      });
    }
    return { events, type: 'assistant', status: 'mapped', unknownFields };
  }

  /**
   * The usage events that are due when a record of message `messageId` on
   * chain `chain` arrives (both undefined: everything, at the end of the
   * file or at a record with no message).
   *
   * One chain writes one message at a time, so a held message is finished
   * when its own chain starts another: the main chain (records not marked
   * `isSidechain`), or one subagent known by its agent id. It is also
   * finished when the kind of chain changes, because the main agent waits
   * for the subagents it started and they start only after its message.
   * What cannot be told apart is two subagents with no agent id, the shape
   * of releases that wrote them into the session's file: their messages are
   * held side by side, each updated by its own later records, and handed
   * over when the main chain speaks, at the end of the file, or once
   * `PARK_LIMIT` records have passed since the message's last record, which
   * bounds what is held however long the file is.
   */
  private flushFor(messageId: string | undefined, chain: string | undefined): UsageEvent[] {
    const out: UsageEvent[] = [];
    for (const [id, p] of this.pending) {
      if (id === messageId) continue;
      const bothUnnamedSubagents = messageId !== undefined && chain === UNNAMED_SUBAGENT && p.chain === UNNAMED_SUBAGENT;
      const otherNamedSubagent = messageId !== undefined && chain !== p.chain && chain?.startsWith('agent:') === true && p.chain?.startsWith('agent:') === true;
      if ((bothUnnamedSubagents || otherNamedSubagent) && this.records - p.lastRecord <= PARK_LIMIT) continue;
      this.pending.delete(id);
      out.push(this.usageEvent(p));
    }
    return out;
  }

  private usageEvent(p: PendingUsage): UsageEvent {
    return defined({
      kind: 'usage' as const,
      line: p.line,
      timestamp: p.timestamp,
      sidechain: p.sidechain,
      model: p.model,
      usage: p.usage,
      speed: p.speed,
      dedupeKey: `claude-code:${p.messageId}:${p.requestId ?? ''}`,
    });
  }

  private system(rec: Obj, base: Base, events: SessionEvent[]): RecordResult {
    const subtype = str(rec.subtype) ?? '<missing>';
    const type = 'system:' + subtype;
    const known = SYSTEM_SUBTYPES[subtype];
    if (!known) {
      events.push({ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rec });
      return { events, type, status: 'unknown' };
    }
    const unknownFields = unknownKeys(rec, known);
    switch (subtype) {
      case 'compact_boundary':
      case 'microcompact_boundary': {
        const meta = obj(rec.compactMetadata) ?? obj(rec.microcompactMetadata);
        events.push(defined({
          kind: 'compaction' as const,
          ...base,
          trigger: str(meta?.trigger) ?? (subtype === 'microcompact_boundary' ? 'micro' : undefined),
          preTokens: num(meta?.preTokens),
        }));
        return { events, type, status: 'mapped', unknownFields };
      }
      case 'turn_duration':
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'end' as const, durationMs: num(rec.durationMs) }));
        return { events, type, status: 'mapped', unknownFields };
      case 'api_error': {
        const err = obj(rec.error);
        const msg = str(err?.message) ?? str(obj(err?.error)?.message) ?? str(rec.content) ?? 'API error';
        events.push(defined({ kind: 'agent_error' as const, ...base, message: msg, code: str(err?.status) ?? (num(err?.status) !== undefined ? String(err?.status) : undefined) }));
        return { events, type, status: 'mapped', unknownFields };
      }
      case 'model_refusal_no_fallback':
        events.push(defined({ kind: 'agent_error' as const, ...base, message: str(rec.content) ?? 'model refusal', code: str(rec.apiRefusalCategory) ?? 'refusal' }));
        return { events, type, status: 'mapped', unknownFields };
      default:
        events.push({ kind: 'meta', ...base, type, raw: rec });
        return { events, type, status: 'passthrough', unknownFields };
    }
  }

  private attachment(rec: Obj, base: Base, events: SessionEvent[]): RecordResult {
    const att = obj(rec.attachment);
    const sub = str(att?.type) ?? '<missing>';
    const type = 'attachment:' + sub;
    if (!att || !ATTACHMENT_SUBTYPES.has(sub)) {
      events.push({ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rec });
      return { events, type, status: 'unknown' };
    }
    const unknownFields = unknownKeys(rec, ATTACHMENT_FIELDS);
    if (sub === 'queued_command') {
      // A prompt that arrived while the agent was busy: typed by a person
      // (origin human) or delivered by a task notification, a lead agent or a peer.
      unknownFields.push(...unknownKeys(att, QUEUED_COMMAND_FIELDS, 'attachment.'));
      const originKind = str(obj(att.origin)?.kind) ?? str(att.origin);
      const { text, attachments } = flattenContent(att.prompt);
      events.push(defined({
        kind: 'message' as const,
        ...base,
        role: 'user' as const,
        text,
        injected: bool(att.isMeta) === true || (originKind !== undefined && originKind !== 'human') || undefined,
        attachments: attachments.length ? attachments : undefined,
      }));
      return { events, type, status: 'mapped', unknownFields };
    }
    events.push({ kind: 'meta', ...base, type, raw: rec });
    return { events, type, status: 'passthrough', unknownFields };
  }
}

type Base = { line: number; timestamp?: string; recordId?: string; sidechain?: boolean };

const USAGE_COUNTS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

/**
 * User-role text that Claude Code writes itself without marking it isMeta:
 * its interruption notice and the output of local and shell commands.
 * (A typed slash command or `!` shell input stays a typed message.)
 */
const SELF_WRITTEN = /^\s*(\[Request interrupted by user|<local-command-stdout>|<local-command-stderr>|<bash-stdout>|<bash-stderr>)/;

function writtenByClaudeCode(content: unknown): boolean {
  if (typeof content === 'string') return SELF_WRITTEN.test(content);
  const texts = (arr(content) ?? []).filter((b) => isObj(b) && b.type === 'text').map((b) => str((b as Obj).text) ?? '');
  return texts.length > 0 && texts.every((t) => SELF_WRITTEN.test(t));
}

function claudeUsage(u: Obj): TokenUsage {
  const thinking = num(obj(u.output_tokens_details)?.thinking_tokens);
  // One-hour cache writes cost more than five-minute ones; the split is in cache_creation.
  const oneHour = num(obj(u.cache_creation)?.ephemeral_1h_input_tokens);
  return defined({
    input: num(u.input_tokens) ?? 0,
    output: num(u.output_tokens) ?? 0,
    cacheRead: num(u.cache_read_input_tokens) ?? 0,
    cacheWrite: num(u.cache_creation_input_tokens) ?? 0,
    reasoning: thinking,
    cacheWrite1h: oneHour ? oneHour : undefined,
  });
}

function attachmentOf(block: Obj): Attachment {
  const source = obj(block.source);
  const type = str(block.type) === 'document' ? 'document' : 'image';
  return defined({
    type: type as Attachment['type'],
    mediaType: str(source?.media_type),
    source: str(source?.url) ?? str(source?.file_id) ?? (str(source?.type) === 'base64' ? undefined : str(source?.path)),
  });
}

/** Text of a string or content-block array; images and documents become attachments. */
export function flattenContent(content: unknown): { text: string; attachments: Attachment[] } {
  if (typeof content === 'string') return { text: content, attachments: [] };
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  for (const b of arr(content) ?? []) {
    if (typeof b === 'string') texts.push(b);
    else if (isObj(b)) {
      const t = str(b.type);
      if (t === 'text') texts.push(str(b.text) ?? '');
      else if (t === 'image' || t === 'document') attachments.push(attachmentOf(b));
      else if (t === 'tool_reference') texts.push(str(b.tool_name) ?? '');
      else if (str(b.text) !== undefined) texts.push(str(b.text)!);
    }
  }
  return { text: texts.join('\n'), attachments };
}
