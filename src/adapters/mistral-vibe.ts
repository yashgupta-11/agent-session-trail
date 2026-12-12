import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathsFingerprint } from '../fsutil.js';
import type { SessionEvent } from '../schema.js';
import { arr, bool, checkTypes, defined, isStr, num, obj, str, tryJson, unknownKeys, type Obj } from '../util.js';
import { readJsonl } from './jsonl.js';
import { FUNCTION_FIELDS, MESSAGE_FIELDS, MESSAGE_ROLES, META_FIELDS, STATS_FIELDS, TOOL_FIELDS } from './mistral-vibe-catalog.js';
import { findVibe, META, vibeClaims, vibeRefFor } from './mistral-vibe-find.js';
import type { Adapter, RecordParser, RecordResult } from './types.js';

/**
 * Mistral Vibe v2.9.6 (mistralai/mistral-vibe at 626f905186637a5e528e0c647b1c9f517378a98c).
 * SessionLogger.save_interaction appends LLMMessage objects, then atomically
 * replaces meta.json with cumulative AgentStats. Emit one usage event, never
 * add the repeated last-turn or derived total fields. Inference: the log
 * does not retain cache/reasoning splits, so use the provider's prompt and
 * completion totals as written (prompt can include cached tokens). Vibe's
 * session_cost is recalculated from current rates, not a charged dollar
 * amount; do not emit it as cost. Do not attribute a whole session to the
 * last configured model. Deduplicate whole snapshots by Vibe's session id.
 * Inference: the folder's shortened id is the ref id until metadata is read;
 * malformed calls without an id get a line-local id and cannot join results.
 */
export const mistralVibe: Adapter = {
  agent: 'mistral-vibe',
  find: findVibe,
  refFor: vibeRefFor,
  claims: vibeClaims,
  fingerprint: (ref) => pathsFingerprint([ref.file, join(dirname(ref.file), META)]),
  async *read(ref, ctx) {
    const path = join(dirname(ref.file), META);
    const cap = ctx.maxLineBytes ?? 4 * 1024 * 1024;
    let metadata: Obj | undefined;
    try {
      const file = await open(path, 'r');
      try {
        const { size } = await file.stat();
        if (size > cap) {
          ctx.report({ type: 'metadata', status: 'invalid', unknownFields: [] });
          yield { kind: 'unknown', line: 1, reason: 'line_too_long', detail: 'meta.json exceeds the record limit' };
        } else {
          // The writer atomically replaces the file; cap reads even if an
          // external writer mutates the currently open file in place.
          const buffer = Buffer.alloc(Math.min(size + 1, cap + 1));
          let length = 0;
          while (length < buffer.length) {
            const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
            if (bytesRead === 0) break;
            length += bytesRead;
          }
          if (length > size) {
            ctx.report({ type: 'metadata', status: 'invalid', unknownFields: [] });
            yield { kind: 'unknown', line: 1, reason: 'read_error', detail: 'meta.json grew during the read; retry for a complete snapshot' };
          } else {
            const text = buffer.subarray(0, length).toString('utf8');
            metadata = obj(tryJson(text));
            if (!metadata) {
              ctx.report({ type: 'metadata', status: 'invalid', unknownFields: [] });
              yield { kind: 'unknown', line: 1, reason: 'malformed_record', type: 'metadata', raw: text };
            }
          }
        }
      } finally {
        await file.close();
      }
    } catch (err) {
      ctx.report({ type: 'metadata', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
    }
    if (metadata) {
      const unknownFields = unknownKeys(metadata, META_FIELDS);
      const stats = obj(metadata.stats);
      if (stats) {
        unknownFields.push(...unknownKeys(stats, STATS_FIELDS, 'stats.'));
        checkTypes(stats, [...STATS_FIELDS], (v) => num(v) !== undefined, 'stats.', unknownFields);
      } else if (metadata.stats !== undefined) unknownFields.push('stats:type');
      const prompt = token(stats?.session_prompt_tokens);
      const completion = token(stats?.session_completion_tokens);
      const usageRecorded = prompt !== undefined && completion !== undefined;
      ctx.report({ type: 'metadata', status: 'mapped', unknownFields });
      yield defined({
        kind: 'session_info' as const, line: 1, timestamp: str(metadata.start_time),
        sessionId: str(metadata.session_id) ?? ref.id,
        parentSessionId: str(metadata.parent_session_id), cwd: str(obj(metadata.environment)?.working_directory),
        gitBranch: str(metadata.git_branch), gitCommit: str(metadata.git_commit),
        title: str(metadata.title), usageRecorded,
      });
      if (prompt !== undefined && completion !== undefined) {
        const id = str(metadata.session_id);
        yield defined({
          kind: 'usage' as const, line: 1, timestamp: str(metadata.end_time),
          usage: { input: prompt, output: completion, cacheRead: 0, cacheWrite: 0 },
          dedupeKey: id ? 'mistral-vibe:' + id : undefined,
        });
      }
    }
    yield* readJsonl(ref, ctx, new VibeMessages());
  },
};

function token(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

class VibeMessages implements RecordParser {
  readonly agentVersion = undefined;
  private readonly toolNames = new Map<string, string>();

  record(rec: Obj, line: number): RecordResult {
    const role = str(rec.role);
    const type = role ?? '<untyped>';
    const unknownFields = unknownKeys(rec, MESSAGE_FIELDS);
    if (!role || !MESSAGE_ROLES.has(role)) {
      return { type, status: 'unknown', unknownFields, events: [{ kind: 'unknown', line, reason: 'unknown_record_type', type, raw: rec }] };
    }
    checkTypes(rec, ['content', 'reasoning_content', 'name', 'tool_call_id', 'message_id', 'reasoning_signature', 'reasoning_message_id'], isStr, '', unknownFields);
    checkTypes(rec, ['reasoning_state', 'tool_calls'], Array.isArray, '', unknownFields);
    checkTypes(rec, ['injected'], (v) => bool(v) !== undefined, '', unknownFields);
    const events: SessionEvent[] = [];
    const text = str(rec.content) ?? '';
    const messageId = str(rec.message_id);
    const reasoning = str(rec.reasoning_content);
    const encrypted = str(rec.reasoning_signature) !== undefined || arr(rec.reasoning_state) !== undefined;
    const calls = arr(rec.tool_calls) ?? [];
    if (role === 'tool') {
      const callId = str(rec.tool_call_id) ?? 'vibe-result:' + line;
      const name = this.toolNames.get(callId);
      this.toolNames.delete(callId);
      events.push(defined({ kind: 'tool_result' as const, line, callId, name: name ?? str(rec.name), output: text, orphan: name === undefined || undefined }));
    } else if (role === 'assistant' || role === 'user' || role === 'system') {
      if (reasoning || encrypted) events.push(defined({ kind: 'reasoning' as const, line, text: reasoning ?? '', messageId, encrypted: encrypted || undefined }));
      if (text || (!calls.length && !reasoning && !encrypted)) {
        events.push(defined({ kind: 'message' as const, line, role: role as typeof role, text, messageId, injected: rec.injected === true || undefined }));
      }
    }
    for (const [i, value] of calls.entries()) {
      const tool = obj(value);
      const fn = obj(tool?.function);
      const prefix = 'tool_calls[].';
      if (tool) unknownFields.push(...unknownKeys(tool, TOOL_FIELDS, prefix));
      if (fn) {
        unknownFields.push(...unknownKeys(fn, FUNCTION_FIELDS, prefix + 'function.'));
        checkTypes(fn, ['name', 'arguments'], isStr, prefix + 'function.', unknownFields);
      }
      const name = str(fn?.name);
      if (!tool || tool.type !== 'function' || !name) {
        events.push({ kind: 'unknown', line, reason: 'malformed_record', type: 'tool_call', raw: value });
        continue;
      }
      const rawId = str(tool.id);
      const callId = rawId ?? 'vibe-call:' + line + ':' + i;
      if (rawId) this.toolNames.set(rawId, name);
      const args = str(fn?.arguments);
      const parsed = args === undefined ? {} : tryJson(args);
      const input = parsed === undefined ? args : parsed;
      events.push(defined({ kind: 'tool_call' as const, line, callId, name, input, messageId }));
    }
    return { type, status: 'mapped', events, unknownFields };
  }

  end(): SessionEvent[] { return []; }
}
