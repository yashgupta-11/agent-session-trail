/**
 * Reader for Cline SDK sessions (the Cline CLI and the SDK bundle of the VS
 * Code extension): `<sessions>/<root>/<id>.messages.json` plus, for a root
 * session, the manifest `<root>.json` and the compaction state
 * `<root>.compaction.json`. Subagent and team-task transcripts sit in the
 * root's folder and read the root's manifest for the working folder.
 *
 * Each file is one JSON document rewritten whole, so it is read into memory
 * whole (bounded by `maxLineBytes`).
 *
 * Source records, in read order, numbered 1.. as `line` (the ordinal of the
 * record): the manifest, the messages file header (object form only), each
 * element of `messages`, then the compaction state.
 *
 * The `sessions.db` row is not read here: everything it holds that matters
 * (cwd, model, provider, parent, agent kind) is also in the manifest and the
 * messages file header, and reading only the session's own files keeps the
 * reader working without node:sqlite. Discovery reads the database.
 *
 * Usage. One usage event per message with `metrics` (the SDK's per-call delta,
 * `usageDelta` in sdk/packages/agents/src/agent-runtime.ts), cost as
 * recorded. `metrics.inputTokens` is the full prompt, cache reads and writes
 * included (sdk/packages/core/src/services/usage.ts `getCurrentContextSize`;
 * agent-events.ts `legacyTokenUsageFromUsageEvent`), so input = max(0,
 * inputTokens - cacheReadTokens - cacheWriteTokens), Cline's own rule.
 * That holds from 7aba1ef2 ("report raw input tokens in usage metrics",
 * 2026-04-01), first published in `@clinebot/llms` 0.0.25
 * (2026-04-02T04:33Z). Before it the handlers (openai-base,
 * openai-responses, bedrock-base, r1-base and the AI SDK bases) stored
 * `inputTokens` with the cache already taken out; 0.0.0 (2026-03-18) and
 * 0.0.24 (2026-03-31) were checked in their published files, the versions
 * between are inferred. Subtracting again would leave such a call's input
 * at zero, so a row whose `inputTokens` is below its own cache reads plus
 * writes, which cannot include them, is read as already uncached. A row
 * from those versions whose uncached input is at least its cache is still
 * read as inclusive and comes out low by the cache counts: nothing in the
 * row says which version wrote it. The AI-SDK
 * path subtracts reasoning from `outputTokens` and the persistence codec
 * drops `reasoningTokenCount` (agent-message-codec.ts), so stored output
 * excludes reasoning and the reasoning count is lost; when a file does carry
 * `reasoningTokenCount` it is added back to output and reported as reasoning.
 * Dedupe key `cline:<message id>`: forks copy messages with their ids.
 *
 * Two copies never count: messages before the SDK's legacy-resume warning are
 * a classic task's history copied in, and the last of them carries the whole
 * classic task's roll-up as `metrics` (legacy-task-handling.ts), which the
 * legacy reader already counts per request; and the manifest's
 * `metadata.usage` roll-up, used only when no message carries metrics (an
 * interrupted or older session) and the session is not a resumed classic
 * task (its roll-up starts from the classic totals).
 */
import { readJsonDoc } from '../jsondoc.js';
import type { Role, SessionEvent, SessionRef, SubagentInfo, TokenUsage } from '../schema.js';
import { arr, checkTypes, defined, isNum, isStr, num, obj, str, toIso, unknownKeys, type Obj } from '../util.js';
import {
  COMPACTION_FILE_FIELDS,
  LEGACY_RESUME_WARNING,
  MANIFEST_FIELDS,
  MESSAGES_FILE_FIELDS,
  ORIGIN_FIELDS,
  SDK_BLOCK_FIELDS,
  SDK_MESSAGE_FIELDS,
  SDK_METRICS_COUNTS,
  SDK_METRICS_FIELDS,
  SDK_MODEL_INFO_FIELDS,
  SDK_SYNTHETIC_KINDS,
} from './cline-catalog.js';
import { flatten, mapMessage, writtenByCline, type Base } from './cline-content.js';
import { sdkLayout, sdkSessionFiles } from './cline-find.js';
import type { ReadContext } from './types.js';

type Doc = { value: unknown } | { reason: 'read_error' | 'line_too_long' | 'invalid_json'; detail: string; raw?: string };

export async function* readSdkSession(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  yield* new SdkReader(ref, ctx).run();
}

class SdkReader {
  private ordinal = 0;
  private version: string | undefined;
  private model: string | undefined;
  private provider: string | undefined;
  private rollup: { usage: TokenUsage; cost?: number; line: number; timestamp?: string } | undefined;
  private sawMetrics = false;
  private resumedLegacy = false;
  private sawCompaction = false;
  private toolNames = new Map<string, string>();
  private readonly layout: ReturnType<typeof sdkLayout>;
  private sessionId: string;

  constructor(private readonly ref: SessionRef, private readonly ctx: ReadContext) {
    this.layout = sdkLayout(ref.file);
    this.sessionId = ref.id;
  }

  private next(): number {
    return ++this.ordinal;
  }

  private report(type: string, status: 'mapped' | 'passthrough' | 'unknown' | 'invalid', unknownFields: string[]): void {
    this.ctx.report(defined({ type, status, unknownFields: [...new Set(unknownFields)], agentVersion: this.version }));
  }

  private async load(path: string): Promise<Doc | undefined> {
    const doc = await readJsonDoc(path, this.ctx.maxLineBytes);
    if ('reason' in doc && doc.reason === 'read_error' && /ENOENT/.test(doc.detail)) return undefined;
    return doc;
  }

  private bad(doc: Exclude<Doc, { value: unknown }>, type: string): SessionEvent {
    this.report('<invalid>', 'invalid', []);
    return defined({ kind: 'unknown' as const, line: this.next(), reason: doc.reason, type, raw: doc.raw, detail: doc.detail });
  }

  async *run(): AsyncGenerator<SessionEvent> {
    const files = sdkSessionFiles(this.ref.file);
    yield* this.manifest(files.manifest);

    const doc = await this.load(this.ref.file);
    if (!doc) {
      this.report('<missing>', 'invalid', []);
      yield { kind: 'unknown', line: this.next(), reason: 'read_error', detail: `missing ${this.ref.file}` };
    } else if (!('value' in doc)) {
      yield this.bad(doc, 'messages_file');
    } else {
      yield* this.messagesFile(doc.value);
    }

    if (files.compaction) {
      const c = await this.load(files.compaction);
      if (c) {
        if ('value' in c) yield* this.compactionFile(c.value);
        else yield this.bad(c, 'compaction_state');
      }
    }

    // A resumed classic task seeds its roll-up with the classic task's totals
    // (local-runtime-host.ts: initialUsage = summarizeUsageFromMessages of the
    // copied history), which the task folder already counts per request. The
    // roll-up cannot be split, so it is not used for such a session.
    if (!this.sawMetrics && this.rollup && !this.resumedLegacy) {
      yield defined({
        kind: 'usage' as const,
        line: this.rollup.line,
        timestamp: this.rollup.timestamp,
        model: this.model,
        provider: this.provider,
        usage: this.rollup.usage,
        cost: this.rollup.cost,
        dedupeKey: `cline:${this.sessionId}:rollup`,
      });
    }
  }

  // ------------------------------------------------------------ manifest

  private async *manifest(path: string): AsyncGenerator<SessionEvent> {
    const doc = await this.load(path);
    if (!doc) return;
    if (!('value' in doc)) {
      yield this.bad(doc, 'manifest');
      return;
    }
    const line = this.next();
    const m = obj(doc.value);
    if (!m) {
      this.report('manifest', 'invalid', []);
      yield { kind: 'unknown', line, reason: 'not_an_object', type: 'manifest', raw: doc.value };
      return;
    }
    const unknownFields = unknownKeys(m, MANIFEST_FIELDS);
    checkTypes(m, ['session_id', 'cwd', 'model', 'provider', 'source', 'started_at'], isStr, '', unknownFields);
    if (m.version !== undefined && m.version !== 1) unknownFields.push(`version:${typeof m.version === 'object' ? JSON.stringify(m.version) : String(m.version)}`);
    const metadata = obj(m.metadata);
    this.version = str(obj(metadata?.sessionHistoryOrigin)?.version) ?? this.version;
    const own = !this.layout.subagent;
    if (own) {
      this.model = str(m.model) || undefined;
      this.provider = str(m.provider) || undefined;
      this.sessionId = str(m.session_id) ?? this.sessionId;
      const usage = obj(metadata?.usage);
      if (usage) {
        const counts = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens };
        const u = sdkUsage(counts);
        const cost = num(usage.totalCost) ?? num(metadata?.totalCost);
        // Dated when the session ended (else started), so per-day stats can place it.
        const timestamp = str(m.ended_at) ?? str(m.started_at);
        if (u.input || u.output || u.cacheRead || u.cacheWrite || (cost ?? 0) > 0) this.rollup = defined({ usage: u, cost, line, timestamp });
      }
    }
    this.report('manifest', 'mapped', unknownFields);
    // A subagent's transcript reads its root's manifest only for the working folder.
    yield own
      ? defined({
          kind: 'session_info' as const,
          line,
          timestamp: str(m.started_at),
          sessionId: this.sessionId,
          cwd: str(m.cwd) || str(m.workspace_root) || undefined,
          model: this.model,
          agentVersion: this.version,
          title: str(metadata?.title),
          origin: str(m.source),
          // Cline Cloud runs record the branch they worked on (sdk-task-history.ts).
          gitBranch: str(metadata?.branch),
        })
      : defined({ kind: 'session_info' as const, line, cwd: str(m.cwd) || str(m.workspace_root) || undefined, agentVersion: this.version });
    yield { kind: 'meta', line, type: own ? 'manifest' : 'root_manifest', raw: m };
  }

  // ------------------------------------------------------------ messages

  private *messagesFile(value: unknown): Generator<SessionEvent> {
    let messages = arr(value);
    const payload = obj(value);
    if (!messages && payload) {
      // The object form: a header, then the messages.
      const line = this.next();
      const unknownFields = unknownKeys(payload, MESSAGES_FILE_FIELDS);
      const origin = obj(payload.origin);
      if (origin) unknownFields.push(...unknownKeys(origin, ORIGIN_FIELDS, 'origin.'));
      if (payload.version !== undefined && payload.version !== 1) unknownFields.push(`version:${typeof payload.version === 'object' ? JSON.stringify(payload.version) : String(payload.version)}`);
      this.version = str(origin?.version) ?? this.version;
      messages = arr(payload.messages);
      if (!messages) unknownFields.push('messages:type');
      this.report('messages_file', 'mapped', unknownFields);
      const agent = str(payload.agent);
      const sub = agent === 'subagent' || agent === 'teammate' || this.layout.subagent !== undefined;
      const subagent: SubagentInfo | undefined = sub
        ? defined({ agentId: str(origin?.subagent) ?? this.layout.subagent?.agentId, type: agent ?? this.layout.subagent?.type })
        : undefined;
      yield defined({
        kind: 'session_info' as const,
        line,
        timestamp: str(payload.updated_at),
        sessionId: str(payload.sessionId) ?? this.sessionId,
        agentVersion: this.version,
        origin: str(origin?.source),
        parentSessionId: sub ? (str(origin?.parentThreadId) ?? this.ref.parentSessionId ?? this.layout.rootId) : undefined,
        subagent,
      });
      const { messages: _m, ...header } = payload;
      yield { kind: 'meta', line, type: 'messages_file', raw: header };
    }
    if (!messages) {
      if (!payload) {
        this.report('messages_file', 'invalid', []);
        yield { kind: 'unknown', line: this.next(), reason: 'malformed_record', type: 'messages_file', raw: value, detail: 'neither a list of messages nor an object' };
      }
      return;
    }
    // Messages before the legacy-resume warning are a copied classic history.
    const warning = messages.findIndex((m) => obj(m)?.role === 'user' && flatten(obj(m)?.content).text.includes(LEGACY_RESUME_WARNING));
    this.resumedLegacy = warning >= 0;
    for (let i = 0; i < messages.length; i++) yield* this.message(messages[i], i < warning);
  }

  private *message(raw: unknown, legacyCopy: boolean): Generator<SessionEvent> {
    const line = this.next();
    const rec = obj(raw);
    if (!rec) {
      this.report('<not-an-object>', 'invalid', []);
      yield { kind: 'unknown', line, reason: 'not_an_object', raw };
      return;
    }
    const roleRaw = str(rec.role);
    const type = `message:${roleRaw ?? '<missing>'}`;
    if (roleRaw !== 'user' && roleRaw !== 'assistant') {
      this.report(type, 'unknown', []);
      yield defined({ kind: 'unknown' as const, line, reason: 'unknown_record_type' as const, type, raw: rec });
      return;
    }
    const role: Role = roleRaw;
    const unknownFields = unknownKeys(rec, SDK_MESSAGE_FIELDS);
    const modelInfo = obj(rec.modelInfo);
    if (modelInfo) {
      unknownFields.push(...unknownKeys(modelInfo, SDK_MODEL_INFO_FIELDS, 'modelInfo.'));
      checkTypes(modelInfo, ['id', 'provider'], isStr, 'modelInfo.', unknownFields);
    }
    const metrics = obj(rec.metrics);
    if (metrics) {
      unknownFields.push(...unknownKeys(metrics, SDK_METRICS_FIELDS, 'metrics.'));
      checkTypes(metrics, SDK_METRICS_COUNTS, isNum, 'metrics.', unknownFields);
    }
    if (typeof rec.content !== 'string' && !Array.isArray(rec.content)) {
      this.report(type, 'unknown', unknownFields);
      yield { kind: 'unknown', line, reason: 'malformed_record', type, raw: rec, detail: 'content is neither text nor a list' };
      return;
    }
    const ts = num(rec.ts);
    const base: Base = defined({ line, timestamp: toIso(ts), recordId: str(rec.id) });
    const metadata = obj(rec.metadata);
    const kind = str(metadata?.kind);
    const compactSummary = kind === 'compaction_summary';
    const model = str(modelInfo?.id) || undefined;
    const out = mapMessage(defined({
      role,
      content: rec.content,
      base,
      blocks: SDK_BLOCK_FIELDS,
      toolNames: this.toolNames,
      injected: (texts: string[]) => (kind !== undefined && SDK_SYNTHETIC_KINDS.has(kind)) || writtenByCline(texts),
      model: role === 'assistant' ? (model ?? this.model) : undefined,
      messageId: str(rec.id),
      compactSummary: compactSummary || undefined,
    }));
    unknownFields.push(...out.unknownFields);
    const events: SessionEvent[] = [];
    if (compactSummary || kind === 'compaction') {
      this.sawCompaction = true;
      const text = str(metadata?.summary) ?? (compactSummary ? flatten(rec.content).text : undefined);
      events.push(defined({ kind: 'compaction' as const, ...base, summary: text || undefined, trigger: str(metadata?.trigger) }));
    }
    events.push(...out.events);
    if (metrics) {
      if (legacyCopy) {
        // The classic task's roll-up, already counted per request by the legacy reader.
        events.push({ kind: 'meta', ...base, type: 'legacy_rollup_metrics', raw: metrics });
      } else {
        const usage = sdkUsage(metrics);
        const cost = num(metrics.cost);
        if (usage.input || usage.output || usage.cacheRead || usage.cacheWrite || (cost ?? 0) > 0) {
          this.sawMetrics = true;
          events.push(defined({
            kind: 'usage' as const,
            ...base,
            model: model ?? this.model,
            provider: str(modelInfo?.provider) || this.provider,
            usage,
            cost,
            dedupeKey: str(rec.id) ? `cline:${str(rec.id)}` : undefined,
          }));
        }
      }
    }
    // The compaction message keeps the usage of the messages it folded away; kept, not counted.
    if (kind === 'compaction' && metadata?.usageBefore !== undefined) events.push({ kind: 'meta', ...base, type: 'compaction_usage_before', raw: metadata.usageBefore });
    this.report(type, 'mapped', unknownFields);
    yield* events;
  }

  // ------------------------------------------------------------ compaction state

  private *compactionFile(value: unknown): Generator<SessionEvent> {
    const line = this.next();
    const c = obj(value);
    if (!c) {
      this.report('compaction_state', 'invalid', []);
      yield { kind: 'unknown', line, reason: 'not_an_object', type: 'compaction_state', raw: value };
      return;
    }
    const unknownFields = unknownKeys(c, COMPACTION_FILE_FIELDS);
    if (c.version !== undefined && c.version !== 1) unknownFields.push(`version:${typeof c.version === 'object' ? JSON.stringify(c.version) : String(c.version)}`);
    // The state is the model's compacted view: a summary message plus kept
    // copies of transcript messages. The copies are not messages again.
    const summary = (arr(c.messages) ?? []).map(obj).find((m): m is Obj => !!m && str(obj(m.metadata)?.kind) === 'compaction_summary');
    const text = summary ? (str(obj(summary.metadata)?.summary) ?? flatten(summary.content).text) : undefined;
    this.report('compaction_state', 'mapped', unknownFields);
    if (!this.sawCompaction) yield defined({ kind: 'compaction' as const, line, timestamp: str(c.updated_at), summary: text || undefined });
    yield { kind: 'meta', line, type: 'compaction_state', raw: c };
  }
}

/** Normalise SDK metrics; see the header. */
export function sdkUsage(m: Obj): TokenUsage {
  const cacheRead = num(m.cacheReadTokens) ?? 0;
  const cacheWrite = num(m.cacheWriteTokens) ?? 0;
  const reasoning = num(m.reasoningTokenCount);
  return defined({
    // Below its own cache it cannot include it: written by a version that stored uncached input (header).
    input: (num(m.inputTokens) ?? 0) < cacheRead + cacheWrite ? (num(m.inputTokens) ?? 0) : (num(m.inputTokens) ?? 0) - cacheRead - cacheWrite,
    output: (num(m.outputTokens) ?? 0) + (reasoning ?? 0),
    cacheRead,
    cacheWrite,
    reasoning,
  });
}

