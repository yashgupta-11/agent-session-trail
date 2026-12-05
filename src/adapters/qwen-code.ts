import { fileFingerprint } from '../fsutil.js';
import type { SessionEvent, SessionRef, SubagentInfo, TokenUsage } from '../schema.js';
import { arr, checkTypes, defined, isStr, num, obj, str, unknownKeys, type Obj } from '../util.js';
import { geminiCwdResolver } from './gemini-find.js';
import { checkUsageMetadata, geminiParts, geminiUsage, n0, type Parts } from './gemini-parts.js';
import { readConversationFile } from './gemini-replay.js';
import { readJsonl } from './jsonl.js';
import {
  COMPRESSION_FIELDS,
  CONTENT_FIELDS,
  EXECUTION_CONTEXT_FIELDS,
  RECORD_FIELDS,
  RECORD_TYPES,
  SUBTYPES,
  TOOL_CALL_RESULT_FIELDS,
  TYPED_USER_SUBTYPES,
} from './qwen-catalog.js';
import { findQwen, qwenClaims, qwenRefFor, qwenSniff } from './qwen-find.js';
import type { Adapter, RecordParser, RecordResult } from './types.js';

/**
 * Qwen Code (QwenLM/qwen-code, read at cd7089c4).
 *
 * Current sessions are append-only JSONL of `ChatRecord`s
 * (services/chatRecordingService.ts): `uuid`/`parentUuid` chain, `cwd`,
 * `version`, `gitBranch` on every record, `message` as a Gemini `Content`
 * (`{role, parts}`), raw Gemini `usageMetadata` on assistant records, tool
 * results as `tool_result` records with `toolCallResult`, and `system`
 * records with about 45 subtypes. Like Claude Code, a rewind or a
 * compression appends records and never rewrites the file, so every record
 * is read in file order and streamed (memory bounded by one record).
 * Subagent transcripts (agents/agent-transcript.ts) use the same records,
 * with `isSidechain: true`, `agentId`, and the parent's `sessionId`.
 * Pre-JSONL sessions (`tmp/<hash>/chats/*.json`) are Gemini CLI
 * ConversationRecords and are replayed by gemini-replay.ts.
 *
 * `line`: 1-based JSONL line; for a `.json` session, the 1-based ordinal of
 * the record in read order (1 the document, 2 + i its `messages[i]`).
 *
 * Usage, one event per assistant record that carries `usageMetadata` (each
 * is one model response; the `ui_telemetry` api_response events repeat the
 * same counts and stay meta):
 *   - `promptTokenCount` includes cache reads, and on the Anthropic backend
 *     cache writes too (anthropicContentGenerator/usage.ts sums input, cache
 *     read and cache creation). Cache writes are not persisted (they live in
 *     an in-memory WeakMap, telemetry/gen-ai-usage.ts), so they stay inside
 *     `input` and `cacheWrite` is 0. input = prompt - cached + tool-use prompt.
 *   - Output follows Qwen Code's own `outputTokenCount`
 *     (telemetry/gen-ai-usage.ts): when `totalTokenCount - promptTokenCount`
 *     lies between candidates and candidates + thoughts it is the output;
 *     otherwise thoughts are already inside candidates for the auth types
 *     openai, openai-responses, qwen-oauth and qwen-subscription, and added
 *     to them for every other (Gemini, Vertex, Anthropic, unknown). The auth
 *     type in force comes from the latest user record's `executionContext`
 *     or a `session_model` record. reasoning = min(thoughts, output).
 *   - dedupeKey `qwen-code:<uuid>`: `/branch` copies records verbatim into
 *     a new session with a new `sessionId` but the same `uuid` (see
 *     `forkedFrom`), and archived sessions can exist in both folders, so the
 *     session id is left out of the key.
 */
export const qwenCode: Adapter = {
  agent: 'qwen-code',
  find: findQwen,
  refFor: qwenRefFor,
  async *read(ref, ctx) {
    if (ref.file.endsWith('.json')) {
      yield* readConversationFile(ref, ctx, { agent: 'qwen-code', ref, cwdFor: await geminiCwdResolver(ref) });
      return;
    }
    yield* readJsonl(ref, ctx, new QwenParser(ref));
  },
  fingerprint: fileFingerprint,
  claims: qwenClaims,
  sniff: qwenSniff,
};

const THOUGHTS_IN_CANDIDATES = new Set(['openai', 'openai-responses', 'qwen-oauth', 'qwen-subscription']);

type Base = { line: number; timestamp?: string; recordId?: string; sidechain?: boolean };

class QwenParser implements RecordParser {
  agentVersion: string | undefined;
  private sessionId: string | undefined;
  private parentSessionId: string | undefined;
  private subagentSent = false;
  private cwd: string | undefined;
  private gitBranch: string | undefined;
  private lastVersionSent: string | undefined;
  private model: string | undefined;
  private authType: string | undefined;
  private toolNames = new Map<string, string>();
  private synthetic = 0;

  constructor(private readonly ref: SessionRef) {}

  record(rec: Obj, line: number): RecordResult {
    const type = str(rec.type);
    const subtype = str(rec.subtype);
    const reportType = type === undefined ? '<untyped>' : subtype ? `${type}:${subtype}` : type;
    const sidechain = rec.isSidechain === true;
    const base: Base = defined({ line, timestamp: str(rec.timestamp), recordId: str(rec.uuid), sidechain: sidechain || undefined });
    if (type === undefined || !RECORD_TYPES.has(type) || (subtype !== undefined && !SUBTYPES.has(subtype))) {
      return { events: [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type: reportType, raw: rec }], type: reportType, status: 'unknown' };
    }
    const unknownFields = this.check(rec);
    const events: SessionEvent[] = [];
    const version = str(rec.version);
    if (version && version !== 'unknown') this.agentVersion = version;
    this.sessionInfo(rec, base, sidechain, events);

    const content = obj(rec.message);
    const p = geminiParts(content ? content.parts : undefined);
    let status: RecordResult['status'] = 'mapped';
    switch (type) {
      case 'user': {
        const ctxObj = obj(rec.executionContext);
        if (ctxObj) {
          this.authType = str(ctxObj.authType) ?? this.authType;
          this.model = str(ctxObj.modelId) ?? this.model;
        }
        const payload = obj(rec.systemPayload);
        const typed =
          (subtype === undefined || TYPED_USER_SUBTYPES.has(subtype)) &&
          (rec.provenance === undefined || rec.provenance === 'real_user' || (rec.provenance === 'mod_prompt' && payload?.asUser === true));
        // A subagent's user-role records are its launch prompt and messages from other agents, never typed.
        this.userMessage(p, base, !typed || sidechain, events);
        break;
      }
      case 'assistant':
        this.assistant(rec, p, base, events);
        break;
      case 'tool_result':
        this.toolResult(rec, p, base, events);
        break;
      case 'system':
        status = this.system(rec, subtype, base, events);
        break;
    }
    return { events, type: reportType, status, unknownFields };
  }

  end(): SessionEvent[] {
    return [];
  }

  /** Unknown keys and changed types, for drift. */
  private check(rec: Obj): string[] {
    const out = unknownKeys(rec, RECORD_FIELDS);
    checkTypes(rec, ['uuid', 'sessionId', 'timestamp', 'type', 'subtype', 'cwd', 'version', 'gitBranch', 'model'], isStr, '', out);
    const m = obj(rec.message);
    if (m) {
      out.push(...unknownKeys(m, CONTENT_FIELDS, 'message.'));
      out.push(...geminiParts(m.parts).unknownParts.map((k) => 'message.' + k));
    }
    const u = obj(rec.usageMetadata);
    if (u) checkUsageMetadata(u, 'usageMetadata.', out);
    else if (rec.usageMetadata !== undefined && rec.usageMetadata !== null) out.push('usageMetadata:type');
    const t = obj(rec.toolCallResult);
    if (t) {
      out.push(...unknownKeys(t, TOOL_CALL_RESULT_FIELDS, 'toolCallResult.'));
      out.push(...geminiParts(t.responseParts).unknownParts.map((k) => 'toolCallResult.responseParts.' + k));
    }
    const c = obj(rec.executionContext);
    if (c) out.push(...unknownKeys(c, EXECUTION_CONTEXT_FIELDS, 'executionContext.'));
    if (rec.subtype === 'chat_compression') {
      const sp = obj(rec.systemPayload);
      if (sp) out.push(...unknownKeys(sp, COMPRESSION_FIELDS, 'systemPayload.'));
    }
    return out;
  }

  /** Session facts, emitted when first seen and when they change. */
  private sessionInfo(rec: Obj, base: Base, sidechain: boolean, events: SessionEvent[]): void {
    const changed: { sessionId?: string; cwd?: string; gitBranch?: string; agentVersion?: string; parentSessionId?: string; subagent?: SubagentInfo } = {};
    const sid = str(rec.sessionId);
    if (sidechain) {
      // Subagent records carry the parent session's id.
      if (sid && sid !== this.parentSessionId) changed.parentSessionId = this.parentSessionId = sid;
      if (!this.subagentSent && (str(rec.agentId) || str(rec.agentName))) {
        this.subagentSent = true;
        changed.subagent = defined({ agentId: str(rec.agentId), type: str(rec.agentName) });
      }
      if (this.sessionId === undefined) changed.sessionId = this.sessionId = this.ref.id;
    } else if (sid && sid !== this.sessionId) changed.sessionId = this.sessionId = sid;
    const cwd = str(rec.cwd);
    if (cwd && cwd !== this.cwd) changed.cwd = this.cwd = cwd;
    const branch = str(rec.gitBranch);
    if (branch && branch !== this.gitBranch) changed.gitBranch = this.gitBranch = branch;
    if (this.agentVersion && this.agentVersion !== this.lastVersionSent) changed.agentVersion = this.lastVersionSent = this.agentVersion;
    if (Object.keys(changed).length) events.push({ kind: 'session_info', ...base, ...changed });
  }

  private userMessage(p: Parts, base: Base, injected: boolean, events: SessionEvent[]): void {
    const text = p.texts.join('\n');
    if (text || p.attachments.length || !p.responses.length) {
      events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text, injected: injected || undefined, attachments: p.attachments.length ? p.attachments : undefined }));
    }
    for (const r of p.responses) this.result(r.id, r.output, r.isError, undefined, base, events);
  }

  private assistant(rec: Obj, p: Parts, base: Base, events: SessionEvent[]): void {
    const model = str(rec.model) ?? this.model;
    const messageId = str(rec.uuid);
    for (const t of p.thoughts) events.push(defined({ kind: 'reasoning' as const, ...base, text: t, messageId }));
    const text = p.texts.join('\n');
    if (text || (!p.calls.length && !p.thoughts.length && rec.usageMetadata === undefined)) {
      events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model, messageId, attachments: p.attachments.length ? p.attachments : undefined }));
    }
    for (const c of p.calls) {
      const callId = c.id ?? this.syntheticId();
      this.toolNames.set(callId, c.name);
      events.push(defined({ kind: 'tool_call' as const, ...base, callId, name: c.name, input: c.args, messageId }));
    }
    const u = obj(rec.usageMetadata);
    if (u) {
      const usage = this.usage(u);
      if (usage) events.push(defined({ kind: 'usage' as const, ...base, model, usage, dedupeKey: messageId ? `qwen-code:${messageId}` : undefined }));
    }
  }

  private usage(u: Obj): TokenUsage | undefined {
    const prompt = n0(u.promptTokenCount);
    const candidates = n0(u.candidatesTokenCount);
    const thoughts = n0(u.thoughtsTokenCount);
    const total = n0(u.totalTokenCount);
    const cached = n0(u.cachedContentTokenCount);
    if (prompt === 0 && candidates === 0 && thoughts === 0 && total === 0) return undefined;
    // Qwen Code's outputTokenCount, telemetry/gen-ai-usage.ts.
    const derived = total - prompt;
    const output =
      total > 0 && derived >= candidates && derived <= candidates + thoughts
        ? derived
        : THOUGHTS_IN_CANDIDATES.has(this.authType ?? '') ? candidates : candidates + thoughts;
    return geminiUsage({ prompt, cached, candidates, thoughts, tool: n0(u.toolUsePromptTokenCount) }, output);
  }

  private toolResult(rec: Obj, p: Parts, base: Base, events: SessionEvent[]): void {
    const t = obj(rec.toolCallResult);
    const parts = p.responses.length || !t ? p : geminiParts(t.responseParts);
    const callId = str(t?.callId) ?? parts.responses[0]?.id;
    let output = [...parts.responses.map((r) => r.output), ...parts.texts].join('\n');
    if (!output && typeof t?.resultDisplay === 'string') output = t.resultDisplay;
    const err = t?.error;
    const isError = t?.status === 'error' || (err !== undefined && err !== null && err !== '') || parts.responses.some((r) => r.isError);
    const details = t ? defined({ status: t.status, resultDisplay: t.resultDisplay, errorType: t.errorType }) : undefined;
    this.result(callId, output, isError, details && Object.keys(details).length ? details : undefined, base, events, parts);
  }

  private result(callId: string | undefined, output: string, isError: boolean, details: unknown, base: Base, events: SessionEvent[], parts?: Parts): void {
    const id = callId ?? this.syntheticId();
    const name = this.toolNames.get(id);
    events.push(defined({
      kind: 'tool_result' as const,
      ...base,
      callId: id,
      name,
      output,
      isError: isError || undefined,
      attachments: parts?.attachments.length ? parts.attachments : undefined,
      orphan: name === undefined || undefined,
      details,
    }));
  }

  private system(rec: Obj, subtype: string | undefined, base: Base, events: SessionEvent[]): RecordResult['status'] {
    const sp = obj(rec.systemPayload);
    const type = subtype ? `system:${subtype}` : 'system';
    switch (subtype) {
      case 'chat_compression': {
        // The summary is the first retained content of the compressed history.
        const first = obj(arr(sp?.compressedHistory)?.[0]);
        const summary = first ? geminiParts(first.parts).texts.join('\n') : '';
        events.push(defined({ kind: 'compaction' as const, ...base, summary: summary || undefined, preTokens: num(obj(sp?.info)?.originalTokenCount) }));
        events.push({ kind: 'meta', ...base, type, raw: rec });
        return 'mapped';
      }
      case 'custom_title': {
        const title = str(sp?.customTitle);
        if (title) events.push({ kind: 'session_info', ...base, title });
        return 'mapped';
      }
      case 'parent_session': {
        const parent = str(sp?.parentSessionId);
        if (parent) events.push({ kind: 'session_info', ...base, parentSessionId: parent });
        return 'mapped';
      }
      case 'session_source': {
        const origin = str(sp?.sourceType);
        if (origin) events.push({ kind: 'session_info', ...base, origin });
        events.push({ kind: 'meta', ...base, type, raw: rec });
        return 'mapped';
      }
      case 'session_model': {
        const model = str(sp?.modelId);
        this.authType = str(sp?.authType) ?? this.authType;
        if (model && model !== this.model) {
          this.model = model;
          events.push({ kind: 'session_info', ...base, model });
        }
        events.push({ kind: 'meta', ...base, type, raw: rec });
        return 'mapped';
      }
      case 'turn_result': {
        const state = str(sp?.state);
        const started = num(sp?.startedAt);
        const ended = num(sp?.endedAt);
        events.push(defined({
          kind: 'turn' as const,
          ...base,
          phase: state === 'cancelled' ? ('aborted' as const) : ('end' as const),
          turnId: str(sp?.promptId),
          durationMs: started !== undefined && ended !== undefined ? ended - started : undefined,
          reason: str(sp?.stopReason) ?? str(sp?.cancelReason),
        }));
        if (state === 'error') {
          const err = sp?.error;
          events.push(defined({ kind: 'agent_error' as const, ...base, message: str(obj(err)?.message) ?? str(err) ?? 'turn failed', code: str(obj(err)?.code) }));
        }
        return 'mapped';
      }
      case 'agent_launch_prompt': {
        // The task a subagent was launched with, written by the launcher.
        events.push({ kind: 'message', ...base, role: 'user', text: str(sp?.displayText) ?? '', injected: true });
        return 'mapped';
      }
    }
    // Recognised bookkeeping (snapshots, telemetry, slash and @ commands, rewinds, goals): kept whole.
    events.push({ kind: 'meta', ...base, type, raw: rec });
    return 'passthrough';
  }

  private syntheticId(): string {
    return `qwen-code-synthetic-${++this.synthetic}`;
  }
}

