import { dirname } from 'node:path';
import type { Attachment, SessionEvent, SessionRef, TokenUsage } from '../schema.js';
import { arr, checkTypes, defined, isNum, isObj, num, obj, str, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  ACCOUNTING_FIELDS,
  CONTEXT_FIELDS,
  DATA_FIELDS,
  ENVELOPE_FIELDS,
  EXTRA_TYPES,
  MODEL_METRIC_FIELDS,
  MODEL_METRIC_REQUEST_FIELDS,
  MODEL_METRIC_USAGE_FIELDS,
  SCHEMA_TYPES,
  TOOL_ERROR_FIELDS,
  TOOL_REQUEST_FIELDS,
  TOOL_RESULT_FIELDS,
  USAGE_COUNT_FIELDS,
  USAGE_FIELDS,
  USAGE_RECORD_FIELDS,
  WORKSPACE_FIELDS,
} from './copilot-cli-catalog.js';
import {
  copilotClaims,
  copilotFingerprint,
  copilotRefFor,
  copilotSniff,
  findCopilotCli,
  isFolderLayout,
  readWorkspace,
} from './copilot-cli-find.js';
import { readJsonl } from './jsonl.js';
import type { Adapter, ReadContext, RecordParser, RecordResult } from './types.js';

/**
 * GitHub Copilot CLI (closed source). The event schema is public through the
 * Copilot SDK, generated from the CLI's session-events.schema.json
 * (microsoft/copilot-sdk @ b66e831; see copilot-cli-catalog.ts). Parsers read
 * for edge cases: ccusage rust/adapters/copilot @ b3a135b, codeburn
 * providers/copilot.ts @ 60f2bee, splitrail analyzers/copilot_cli.rs @
 * 7e27f21, jazzyalex/agent-sessions AgentSessions/Copilot @ 387c34a.
 *
 * Storage: one JSONL event log per session (`events.jsonl` in a session
 * folder, or a flat `<uuid>.jsonl` before CLI 1.0.11), plus the folder's
 * `workspace.yaml`. Every line is an envelope `{type, data, id, parentId,
 * timestamp, agentId?, ephemeral?, checkpoint?, occurredAt?}`. Event `line`
 * numbers are 1-based JSONL lines; workspace.yaml is reported as one extra
 * source record and its session_info event carries line 1.
 *
 * Usage (the hard part; parsers disagree, so the rules are spelled out):
 *
 * - Per-call usage with input and cache counts is `assistant.usage` data. The
 *   schema marks that event `ephemeral: true` ("not persisted to the session
 *   event log on disk"), so it normally never reaches events.jsonl. What is
 *   persisted per call is `session.usage_record`, whose `data.usage` has the
 *   same shape (not in the pinned schema; ccusage reads it as the per-call
 *   receipt, see EXTRA_TYPES). Both become one usage event per call.
 *   `inputTokens` "includes cache-read and cache-write tokens" (schema), so
 *   input = inputTokens - cacheReadTokens - cacheWriteTokens. Reasoning tokens
 *   are part of outputTokens (ccusage: "already included in output tokens").
 *   dedupeKey `copilot-cli:<sourceSessionId>:<sequence>` from the receipt's
 *   accounting identity, which the CLI assigns once per call across files
 *   (ccusage #2108); without one, `copilot-cli:event:<event id>`. A second copy
 *   of a key in the same file becomes meta, so it is never counted twice.
 * - `assistant.message.outputTokens` is output only (codeburn: input is "never
 *   written there"; absent in CLI 1.0.8x). It is not emitted as usage: the
 *   receipts or the shutdown roll-up carry the same output with its input.
 * - Roll-ups: `session.shutdown.modelMetrics` (per model, cumulative over the
 *   session: a resumed process restores the last shutdown's totals and writes
 *   a new shutdown with the grown totals; ccusage README), and
 *   `session.usage_checkpoint` (nano-AIU and accounting state, no per-model
 *   tokens in older releases). Both are always kept as meta.
 * - Fallback: a shutdown becomes usage only while the file has shown no
 *   per-call usage and no positive `usageAccountingWatermarks` (a watermark
 *   says the totals include receipts, possibly stored in another session's
 *   file). Then each model's usage is the shutdown's cumulative totals minus
 *   the previous shutdown's for that model (first shutdown: whole), stamped
 *   with the shutdown's own timestamp, because the roll-up does not say when
 *   inside the leg the calls happened. dedupeKey
 *   `copilot-cli:shutdown:<event id>:<model>`. When a total shrinks (codeburn
 *   saw compaction reset the counters in CLI 1.0.78) or `sessionStartTime`
 *   changes between shutdowns (jazzyalex/agent-sessions reads each shutdown as one
 *   process's own totals), the shutdown is taken whole instead.
 *   This fallback can undercount: calls of a process that ended without a
 *   shutdown (killed, crashed, still running) are in no roll-up, and calls
 *   before a counter reset are lost. It can overcount if a release writes
 *   per-process totals without changing sessionStartTime. Older shutdowns
 *   with no per-model `usage` fall back to the session-wide `tokenDetails`
 *   (fresh input, cache_read, cache_write, output) under `currentModel`.
 * - `cost` is never set: Copilot records premium-request multipliers
 *   (`usage.cost`, `requests.cost`) and nano-AIU credits, not US dollars.
 * - Not counted: `tool.execution_complete.toolUsage` (a separately metered
 *   tool operation; kept in the result details) and
 *   `session.compaction_complete.compactionTokensUsed` (the summary call; its
 *   receipt or the roll-up already includes it). Inference: both would double
 *   count if emitted beside receipts or roll-ups.
 *
 * Sub-agents run inside the parent's log: their events carry the envelope
 * `agentId` (older releases: `data.parentToolCallId`) and become events with
 * `sidechain: true`. `subagent.started/completed/failed` carry the
 * `toolCallId` of the launching tool call, which is the link to the parent's
 * `tool_call` event; they are kept as meta (failed also as agent_error).
 *
 * Records with `checkpoint: true` belong "to a replay checkpoint rather than
 * original session history" (schema): they are copies, kept as meta and never
 * mapped, so a replayed message or receipt is not counted twice.
 */
export const copilotCli: Adapter = {
  agent: 'copilot-cli',
  find: findCopilotCli,
  refFor: copilotRefFor,
  read: readCopilot,
  fingerprint: copilotFingerprint,
  claims: copilotClaims,
  sniff: copilotSniff,
};

async function* readCopilot(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  if (isFolderLayout(ref)) {
    const ws = await readWorkspace(dirname(ref.file));
    if (ws) {
      const unknownFields = unknownKeys(Object.fromEntries(ws.keys.map((k) => [k, true])), WORKSPACE_FIELDS);
      unknownFields.push(...ws.badLines.map((n) => `<unparsed line ${n}>`));
      ctx.report({ type: 'workspace.yaml', status: 'mapped', unknownFields });
      const v = ws.values;
      const title = v.name ?? v.summary?.split('\n')[0];
      yield defined({
        kind: 'session_info' as const,
        line: 1,
        sessionId: v.id ?? ref.id,
        cwd: v.cwd,
        gitBranch: v.branch,
        title: title || undefined,
      });
    }
  }
  yield* readJsonl(ref, ctx, new CopilotParser(ref));
}

type Base = { line: number; timestamp?: string; recordId?: string; sidechain?: boolean };

/** Cumulative token counts of one roll-up entry, input including cache (as Copilot writes it). */
interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
}

/** Copilot's placeholder for "model chosen per request"; never a real model. */
const AUTO_MODEL = 'auto';
/** Baseline key for session-wide tokenDetails totals (not a model name). */
const SESSION_TOTALS = '\0session';
const realModel = (m: string | undefined): string | undefined => (m && m !== AUTO_MODEL ? m : undefined);

class CopilotParser implements RecordParser {
  agentVersion: string | undefined;
  private sessionId: string | undefined;
  private model: string | undefined;
  private cwd: string | undefined;
  private branch: string | undefined;
  private toolNames = new Map<string, string>();
  private usageKeys = new Set<string>();
  /** True once the file shows per-call usage or a roll-up that includes receipts. */
  private perCall = false;
  private prevTotals = new Map<string, Totals>();
  private prevStart: number | undefined;
  /**
   * Last assistant.reasoning text per agent ('' is the main agent), not yet
   * matched by a message. A message's reasoningText equal to it is the same
   * thinking and is not emitted twice. Keyed per agent because a background
   * sub-agent's events interleave with the main agent's.
   */
  private pendingReasoning = new Map<string, string>();
  private syntheticIds = 0;

  constructor(private readonly ref: SessionRef) {}

  record(rec: Obj, line: number): RecordResult {
    const type = str(rec.type);
    if (type === undefined) {
      return { events: [{ kind: 'unknown', line, reason: 'unknown_record_type', raw: rec }], type: '<untyped>', status: 'unknown' };
    }
    const data = obj(rec.data);
    const agentId = str(rec.agentId);
    const base: Base = defined({
      line,
      // A sub-agent event forwarded to its parent is stamped when copied; occurredAt is when it happened.
      timestamp: str(rec.occurredAt) ?? str(rec.timestamp),
      recordId: str(rec.id),
      sidechain: agentId !== undefined || str(data?.parentToolCallId) !== undefined || undefined,
    });
    if (!SCHEMA_TYPES.has(type) && !EXTRA_TYPES.has(type)) {
      return { events: [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
    }
    const unknownFields = unknownKeys(rec, ENVELOPE_FIELDS);
    if (rec.data !== undefined && !data) unknownFields.push('data:type');
    const known = type === 'session.usage_record' ? USAGE_RECORD_FIELDS : DATA_FIELDS[type];
    if (known && data) unknownFields.push(...unknownKeys(data, known, 'data.'));
    const d = data ?? {};
    const meta = (): SessionEvent => ({ kind: 'meta', ...base, type, raw: rec });

    if (rec.checkpoint === true) return { events: [meta()], type, status: 'passthrough', unknownFields };

    const events: SessionEvent[] = [];
    const done = (status: RecordResult['status'] = 'mapped'): RecordResult => ({ events, type, status, unknownFields });

    switch (type) {
      case 'session.start': {
        const ctx = this.context(d.context, 'data.context.', unknownFields);
        const id = str(d.sessionId);
        if (this.sessionId !== undefined && id !== undefined && id !== this.sessionId) {
          // A second start for another session (a fork or a pasted log): keep it, do not let it rename this one.
          events.push(meta());
          return done('passthrough');
        }
        this.sessionId ??= id;
        this.agentVersion = str(d.copilotVersion) ?? this.agentVersion;
        this.model = realModel(str(d.selectedModel)) ?? this.model;
        events.push(defined({
          kind: 'session_info' as const,
          ...base,
          sessionId: this.sessionId ?? this.ref.id,
          cwd: this.cwd = ctx.cwd ?? this.cwd,
          gitBranch: this.branch = ctx.branch ?? this.branch,
          gitCommit: ctx.commit,
          agentVersion: this.agentVersion,
          model: this.model,
          origin: str(d.producer),
          parentSessionId: str(d.detachedFromSpawningParentSessionId),
        }));
        return done();
      }
      case 'session.resume': {
        const ctx = this.context(d.context, 'data.context.', unknownFields);
        this.infoChanges(events, base, ctx, realModel(str(d.selectedModel)));
        events.push(meta());
        return done();
      }
      case 'session.context_changed': {
        const ctx = this.context(d, 'data.', []);
        this.infoChanges(events, base, ctx, undefined);
        return done();
      }
      case 'session.model_change':
        this.infoChanges(events, base, {}, realModel(str(d.newModel)));
        events.push(meta());
        return done();
      case 'session.title_changed': {
        const title = str(d.title);
        events.push(title ? { kind: 'session_info', ...base, title } : meta());
        return done();
      }
      case 'user.message': {
        const atts = attachments(d.attachments);
        const source = str(d.source);
        // Agent-written user-role text: inter-agent prompts (`agent-<id>`), hidden skill injection (`skill-*`),
        // autopilot continuations and messages the schema flags as agent-authored. A person's prompt has none.
        const injected = d.agentAuthored === true || d.isAutopilotContinuation === true || (source !== undefined && /^(agent-|skill-)/.test(source));
        events.push(defined({
          kind: 'message' as const,
          ...base,
          role: 'user' as const,
          text: str(d.content) ?? '',
          injected: injected || undefined,
          attachments: atts.length ? atts : undefined,
          messageId: str(d.messageId),
        }));
        return done();
      }
      case 'system.message':
        events.push({ kind: 'message', ...base, role: str(d.role) === 'developer' ? 'developer' : 'system', text: str(d.content) ?? '', injected: true });
        return done();
      case 'system.notification':
        // Runtime notices (a background task finished) delivered to the model as context.
        events.push({ kind: 'message', ...base, role: 'user', text: str(d.content) ?? '', injected: true });
        return done();
      case 'assistant.turn_start': {
        this.pendingReasoning.clear();
        this.infoChanges(events, base, {}, realModel(str(d.model)));
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'start' as const, turnId: str(d.turnId) }));
        return done();
      }
      case 'assistant.turn_end':
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'end' as const, turnId: str(d.turnId) }));
        return done();
      case 'abort':
        this.pendingReasoning.clear();
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'aborted' as const, reason: str(d.reason) }));
        return done();
      case 'assistant.message':
        this.assistantMessage(d, base, events, unknownFields, agentKey(rec, d));
        return done();
      case 'assistant.reasoning':
        this.pendingReasoning.set(agentKey(rec, d), str(d.content) ?? '');
        events.push({ kind: 'reasoning', ...base, text: str(d.content) ?? '' });
        return done();
      case 'tool.user_requested':
        this.toolCall(events, base, str(d.toolCallId), str(d.toolName), d.arguments, 'user', undefined, undefined);
        return done();
      case 'tool.execution_start': {
        const server = str(d.mcpServerName);
        this.toolCall(events, base, str(d.toolCallId), str(d.toolName), d.arguments, server ? 'mcp' : 'function', server, undefined);
        return done();
      }
      case 'tool.execution_complete':
        this.toolResult(d, base, events, unknownFields);
        return done();
      case 'subagent.started':
      case 'subagent.completed':
        events.push(meta());
        return done();
      case 'subagent.failed':
        events.push(defined({ kind: 'agent_error' as const, ...base, message: str(d.error) ?? 'sub-agent failed', code: 'subagent.failed' }));
        events.push(meta());
        return done();
      case 'session.compaction_start':
        events.push(meta());
        return done('passthrough');
      case 'session.compaction_complete':
        if (d.success === false) {
          events.push(defined({ kind: 'agent_error' as const, ...base, message: str(d.error) ?? str(d.failureReason) ?? 'compaction failed', code: 'compaction_failed' }));
        } else {
          events.push(defined({
            kind: 'compaction' as const,
            ...base,
            summary: str(d.summaryContent) || undefined,
            trigger: str(d.trigger),
            preTokens: num(d.preCompactionTokens),
          }));
        }
        return done();
      case 'session.truncation':
        // Older messages were dropped from the model's context (they stay in the log).
        events.push(defined({ kind: 'compaction' as const, ...base, trigger: 'truncation', preTokens: num(d.preTruncationTokensInMessages) }));
        return done();
      case 'session.snapshot_rewind':
        // Ephemeral by schema: the CLI rewrites the log itself on rewind. Kept so a stray copy is visible.
        events.push(meta());
        return done();
      case 'session.error':
        events.push(defined({ kind: 'agent_error' as const, ...base, message: str(d.message) ?? 'error', code: str(d.errorCode) ?? str(d.errorType) }));
        return done();
      case 'assistant.usage':
        this.callUsage(d, 'data.', base, events, unknownFields, meta);
        return done();
      case 'session.usage_record': {
        const u = obj(d.usage);
        if (!u) {
          // The receipt's usage is not where it was: report it rather than lose the call silently.
          events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type, raw: rec, detail: 'usage_record without a usage object' });
          return done('unknown');
        }
        this.callUsage(u, 'data.usage.', base, events, unknownFields, meta);
        return done();
      }
      case 'session.usage_checkpoint':
        if (hasWatermark(d.usageAccountingWatermarks)) this.perCall = true;
        events.push(meta());
        return done();
      case 'session.shutdown':
        this.shutdown(d, base, events, unknownFields);
        events.push(meta());
        return done();
    }
    events.push(meta());
    return done('passthrough');
  }

  end(): SessionEvent[] {
    return [];
  }

  /** Read a WorkingDirectoryContext, recording unknown fields. */
  private context(v: unknown, prefix: string, unknownFields: string[]): { cwd?: string; branch?: string; commit?: string } {
    const c = obj(v);
    if (!c) {
      if (v !== undefined) unknownFields.push(prefix.slice(0, -1) + ':type');
      return {};
    }
    unknownFields.push(...unknownKeys(c, CONTEXT_FIELDS, prefix));
    return defined({ cwd: str(c.cwd) ?? str(c.gitRoot), branch: str(c.branch), commit: str(c.headCommit) });
  }

  /** Emit a session_info with whatever changed (cwd, branch, model). */
  private infoChanges(events: SessionEvent[], base: Base, ctx: { cwd?: string; branch?: string; commit?: string }, model: string | undefined): void {
    const changed: { cwd?: string; gitBranch?: string; gitCommit?: string; model?: string } = {};
    if (ctx.cwd && ctx.cwd !== this.cwd) changed.cwd = this.cwd = ctx.cwd;
    if (ctx.branch && ctx.branch !== this.branch) changed.gitBranch = this.branch = ctx.branch;
    if (ctx.commit) changed.gitCommit = ctx.commit;
    if (model && model !== this.model) changed.model = this.model = model;
    if (Object.keys(changed).length) events.push({ kind: 'session_info', ...base, ...changed });
  }

  private assistantMessage(d: Obj, base: Base, events: SessionEvent[], unknownFields: string[], agent: string): void {
    const model = realModel(str(d.model));
    if (model) this.model = model;
    const messageId = str(d.messageId);
    const text = str(d.content) ?? '';
    const requests = arr(d.toolRequests) ?? [];
    // A message that only requests tools has empty content; it is not a reply.
    if (text || !requests.length) events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model: this.model, messageId }));
    // assistant.reasoning, when written, holds the same thinking as reasoningText: emit it once.
    const thinking = str(d.reasoningText) ?? '';
    const opaque = !!(str(d.encryptedContent) || str(d.reasoningOpaque));
    const pending = this.pendingReasoning.get(agent);
    this.pendingReasoning.delete(agent);
    // assistant.reasoning already carried this thinking: skip the copy. Only an encrypted-only message adds nothing then.
    const duplicate = pending !== undefined && (thinking === pending || !thinking);
    if ((thinking || opaque) && !duplicate) events.push(defined({ kind: 'reasoning' as const, ...base, text: thinking, encrypted: opaque || undefined, messageId }));
    for (const r of requests) {
      const t = obj(r);
      if (!t) continue;
      unknownFields.push(...unknownKeys(t, TOOL_REQUEST_FIELDS, 'data.toolRequests[].'));
      const server = str(t.mcpServerName);
      const kind = str(t.type) === 'custom' ? 'custom' : server ? 'mcp' : 'function';
      this.toolCall(events, base, str(t.toolCallId), str(t.name), t.arguments, kind, server, messageId);
    }
  }

  /**
   * One tool_call per toolCallId. The model's request (assistant.message
   * toolRequests) and the run (tool.execution_start) describe the same call;
   * whichever comes first emits it (older logs write the start first).
   */
  private toolCall(events: SessionEvent[], base: Base, id: string | undefined, name: string | undefined, args: unknown, toolType: string, namespace: string | undefined, messageId: string | undefined): void {
    const callId = id ?? `copilot-synthetic-${++this.syntheticIds}`;
    if (this.toolNames.has(callId)) return;
    const toolName = name ?? '';
    this.toolNames.set(callId, toolName);
    const input = typeof args === 'string' ? (tryJson(args) ?? args) : args;
    events.push(defined({ kind: 'tool_call' as const, ...base, callId, name: toolName, input, toolType, namespace, messageId }));
  }

  private toolResult(d: Obj, base: Base, events: SessionEvent[], unknownFields: string[]): void {
    const callId = str(d.toolCallId) ?? '';
    const name = this.toolNames.get(callId);
    const result = obj(d.result);
    const error = obj(d.error);
    if (result) unknownFields.push(...unknownKeys(result, TOOL_RESULT_FIELDS, 'data.result.'));
    else if (d.result !== undefined && d.result !== null) unknownFields.push('data.result:type');
    if (error) unknownFields.push(...unknownKeys(error, TOOL_ERROR_FIELDS, 'data.error.'));
    const output = str(result?.content) ?? str(error?.message) ?? '';
    const detailParts = defined({
      detailedContent: result?.detailedContent ?? undefined,
      structuredContent: result?.structuredContent,
      contents: result?.contents,
      error: d.error,
      toolUsage: d.toolUsage,
      shellExecution: d.shellExecution,
    });
    events.push(defined({
      kind: 'tool_result' as const,
      ...base,
      callId,
      name,
      output,
      isError: typeof d.success === 'boolean' ? !d.success : undefined,
      orphan: name === undefined || undefined,
      details: Object.keys(detailParts).length ? detailParts : undefined,
    }));
  }

  /** One billed model call (assistant.usage data, or a usage_record's data.usage). */
  private callUsage(u: Obj, prefix: string, base: Base, events: SessionEvent[], unknownFields: string[], meta: () => SessionEvent): void {
    if (prefix !== 'data.') unknownFields.push(...unknownKeys(u, USAGE_FIELDS, prefix));
    checkTypes(u, USAGE_COUNT_FIELDS, isNum, prefix, unknownFields);
    const acct = obj(u.accounting);
    if (acct) unknownFields.push(...unknownKeys(acct, ACCOUNTING_FIELDS, prefix + 'accounting.'));
    this.perCall = true;
    const source = str(acct?.sourceSessionId);
    const seq = num(acct?.sequence);
    const key = source && seq !== undefined && seq > 0 ? `copilot-cli:${source}:${seq}` : base.recordId ? `copilot-cli:event:${base.recordId}` : undefined;
    if (key !== undefined) {
      if (this.usageKeys.has(key)) {
        events.push(meta());
        return;
      }
      this.usageKeys.add(key);
    }
    const cacheRead = num(u.cacheReadTokens) ?? 0;
    const cacheWrite = num(u.cacheWriteTokens) ?? 0;
    const usage: TokenUsage = defined({
      input: Math.max(0, (num(u.inputTokens) ?? 0) - cacheRead - cacheWrite),
      output: num(u.outputTokens) ?? 0,
      cacheRead,
      cacheWrite,
      reasoning: num(u.reasoningTokens),
    });
    events.push(defined({
      kind: 'usage' as const,
      ...base,
      model: str(u.model) ?? this.model,
      provider: str(u.modelProvider) ?? str(obj(u.provider)?.kind),
      usage,
      dedupeKey: key,
    }));
  }

  /** Roll-up fallback; see the header comment for the rules. */
  private shutdown(d: Obj, base: Base, events: SessionEvent[], unknownFields: string[]): void {
    if (str(d.shutdownType) === 'error') {
      events.push({ kind: 'agent_error', ...base, message: str(d.errorReason) ?? 'session ended with an error', code: 'shutdown_error' });
    }
    if (hasWatermark(d.usageAccountingWatermarks)) this.perCall = true;
    const totals = new Map<string, Totals>();
    const metrics = obj(d.modelMetrics);
    if (!metrics && d.modelMetrics !== undefined) unknownFields.push('data.modelMetrics:type');
    for (const [model, m] of Object.entries(metrics ?? {})) {
      const mo = obj(m);
      if (!mo) {
        unknownFields.push('data.modelMetrics.*:type');
        continue;
      }
      unknownFields.push(...unknownKeys(mo, MODEL_METRIC_FIELDS, 'data.modelMetrics.*.'));
      const req = obj(mo.requests);
      if (req) unknownFields.push(...unknownKeys(req, MODEL_METRIC_REQUEST_FIELDS, 'data.modelMetrics.*.requests.'));
      // Older releases (jazzyalex/agent-sessions fixture, CLI 1.0.77) wrote the request count as a bare number.
      else if (mo.requests !== undefined && num(mo.requests) === undefined) unknownFields.push('data.modelMetrics.*.requests:type');
      const u = obj(mo.usage);
      if (!u) {
        if (mo.usage !== undefined) unknownFields.push('data.modelMetrics.*.usage:type');
        continue;
      }
      unknownFields.push(...unknownKeys(u, MODEL_METRIC_USAGE_FIELDS, 'data.modelMetrics.*.usage.'));
      checkTypes(u, USAGE_COUNT_FIELDS, isNum, 'data.modelMetrics.*.usage.', unknownFields);
      totals.set(model, defined({
        input: num(u.inputTokens) ?? 0,
        output: num(u.outputTokens) ?? 0,
        cacheRead: num(u.cacheReadTokens) ?? 0,
        cacheWrite: num(u.cacheWriteTokens) ?? 0,
        reasoning: num(u.reasoningTokens),
      }));
    }
    let sessionModel: string | undefined;
    if (!totals.size) {
      // Older shutdowns: no per-model usage, only session-wide counts whose `input` is already fresh.
      const td = obj(d.tokenDetails);
      const count = (k: string): number => num(obj(td?.[k])?.tokenCount) ?? 0;
      const t: Totals = { input: count('input'), output: count('output'), cacheRead: count('cache_read'), cacheWrite: count('cache_write') };
      t.input += t.cacheRead + t.cacheWrite;
      const model = realModel(str(d.currentModel)) ?? this.model;
      // One session-level baseline: keying it by currentModel would re-count everything when the model changed.
      if (td && t.input + t.output > 0) {
        totals.set(SESSION_TOTALS, t);
        sessionModel = model;
      }
    }
    const start = num(d.sessionStartTime);
    const sameProcessChain = this.prevStart === undefined || start === undefined || start === this.prevStart;
    if (this.perCall) return;
    if (!sameProcessChain) this.prevTotals.clear();
    for (const [model, cum] of totals) {
      const prev = this.prevTotals.get(model);
      const reset = prev !== undefined && (cum.input < prev.input || cum.output < prev.output);
      const p = reset ? undefined : prev;
      const delta = (a: number, b: number | undefined): number => Math.max(0, a - (b ?? 0));
      const cacheRead = delta(cum.cacheRead, p?.cacheRead);
      const cacheWrite = delta(cum.cacheWrite, p?.cacheWrite);
      const usage: TokenUsage = defined({
        input: Math.max(0, delta(cum.input, p?.input) - cacheRead - cacheWrite),
        output: delta(cum.output, p?.output),
        cacheRead,
        cacheWrite,
        reasoning: cum.reasoning !== undefined ? delta(cum.reasoning, p?.reasoning) : undefined,
      });
      this.prevTotals.set(model, cum);
      if (!usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite) continue;
      events.push(defined({
        kind: 'usage' as const,
        ...base,
        model: model === SESSION_TOTALS ? sessionModel : model,
        usage,
        dedupeKey: base.recordId ? `copilot-cli:shutdown:${base.recordId}:${model === SESSION_TOTALS ? '*session' : model}` : undefined,
      }));
    }
    if (start !== undefined) this.prevStart = start;
  }
}

/** Which agent a record belongs to: the envelope agentId, an older data.parentToolCallId, or '' for the main agent. */
function agentKey(rec: Obj, d: Obj): string {
  return str(rec.agentId) ?? str(d.parentToolCallId) ?? '';
}

/** True when any source session's accounting watermark is above zero. */
function hasWatermark(v: unknown): boolean {
  const w = obj(v);
  return !!w && Object.values(w).some((x) => (num(x) ?? 0) > 0);
}

/** User attachments as references; inline blob bytes are never copied. */
function attachments(v: unknown): Attachment[] {
  const out: Attachment[] = [];
  for (const a of arr(v) ?? []) {
    if (!isObj(a)) continue;
    const mime = str(a.mimeType);
    switch (str(a.type)) {
      case 'file':
        out.push(defined({ type: mime?.startsWith('image/') ? ('image' as const) : ('file' as const), source: str(a.path), mediaType: mime }));
        break;
      case 'blob':
        out.push(defined({ type: mime?.startsWith('image/') ? ('image' as const) : ('document' as const), mediaType: mime }));
        break;
      case 'directory':
        out.push(defined({ type: 'other' as const, source: str(a.path) }));
        break;
      case 'selection':
        out.push(defined({ type: 'other' as const, source: str(a.filePath) }));
        break;
      default:
        out.push(defined({ type: 'other' as const, source: str(a.url) ?? str(a.path) }));
    }
  }
  return out;
}
