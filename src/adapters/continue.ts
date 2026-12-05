/**
 * Continue (continuedev/continue): the IDE extensions and the `cn` CLI.
 *
 * Storage: one whole JSON `Session` document per session at
 * `<global>/sessions/<sessionId>.json`, rewritten on every save, plus an
 * index `<global>/sessions/sessions.json` (`BaseSessionMetadata[]`: title,
 * dateCreated in ms, workspaceDirectory). `<global>` is `$CONTINUE_GLOBAL_DIR`
 * (a relative value is resolved against the working directory, as
 * core/util/paths.ts does) or `~/.continue` on every OS. The `cn` CLI writes
 * the same `Session` shape into the same folder: its `getSessionDir()`
 * (extensions/cli/src/session.ts) is `$CONTINUE_GLOBAL_DIR/sessions` or
 * `~/.continue/sessions`, and it saves through core's `historyManager`, so
 * one listing covers both. (`$HOME/.continue/sessions` under
 * CONTINUE_CLI_TEST is the CLI's own test mode and is not searched.)
 *
 * The document has no version field, so no agent version is reported.
 *
 * Records and `line`: the format is one JSON document, read whole (it must
 * be parsed whole; memory grows with the session). Record 1 is the session
 * object itself (its fields other than `history`); history item `i`
 * (0-based) is record `i + 2`. Every event carries the ordinal of the record
 * it came from.
 *
 * Model: the `cn` CLI stores the model id on each assistant message's
 * usage (`usage.model`, streamChatResponse.ts), and that wins. The IDE GUI
 * stores no model id: `chatModelTitle` (session) and
 * `promptLogs[].modelTitle` (per call) are the user-configured display title
 * of the model, which defaults to the model id when the config gives no
 * title (core/llm/index.ts `this.title ?? completionOptions.model`). Without
 * a usage model, an assistant message gets the `modelTitle` of the prompt
 * log the GUI attaches to the last item of the same turn, else the session's
 * `chatModelTitle`. `modelProvider` from the prompt log becomes the usage
 * `provider`.
 *
 * Usage, normalised (input excludes cache reads and writes):
 * - camelCase `Usage` (core providers, the session roll-up): Continue's own
 *   cost code (core/llm/utils/calculateRequestCost.ts) prices
 *   `promptTokens` in full at the input rate and `cachedTokens` /
 *   `cacheWriteTokens` separately, and core's Anthropic provider fills
 *   `promptTokens` from Anthropic's `input_tokens`, which excludes cache.
 *   So `input = promptTokens`, `cacheRead = cachedTokens`,
 *   `cacheWrite = cacheWriteTokens`.
 * - snake_case usage (the CLI stores the API chunk's `usage` on assistant
 *   messages): without `cache_read_tokens`, `prompt_tokens` follows
 *   OpenAI's rule and includes `cached_tokens`, so
 *   `input = prompt_tokens - cached_tokens`. Two writers add
 *   `cache_read_tokens` and `cache_write_tokens` (with `cached_tokens` equal
 *   to the reads), read at continuedev/continue 5522c6f:
 *   - The Anthropic adapter (packages/openai-adapters/src/apis/Anthropic.ts
 *     L340-345 and L385-393): `prompt_tokens = input_tokens`, cache excluded.
 *   - The AI SDK path (vercelStreamConverter.ts L165-205), used for models
 *     with `provider: ai-sdk` and, when CONTINUE_USE_AI_SDK is set, for
 *     `openai` and `anthropic` (src/index.ts L84-95):
 *     `prompt_tokens = totalUsage.inputTokens`, which in AI SDK v6 includes
 *     cache reads and writes.
 *   The row does not name the writer: `total_tokens` is prompt plus
 *   completion in both. The one sign is `usage.model`, the configured model,
 *   which for `provider: ai-sdk` must be `<provider>/<model>` (AiSdk.ts
 *   L59-66) and for `provider: anthropic` is a bare id. So a row is read as
 *   the AI SDK path's, cache subtracted, only when its model has a `/` and
 *   its `prompt_tokens` is at least its cache reads plus writes (the AI SDK
 *   total always is); every other `cache_read_tokens` row is read as the
 *   Anthropic adapter's, cache excluded. Comparing the prompt with the cache
 *   alone does not work: the adapter marks only `text` parts of the last two
 *   user messages for caching (AnthropicUtils.ts L99-120), tool results are
 *   user messages with no text part, so after two tool rounds only the
 *   system prompt and tools are cached and the uncached conversation is
 *   routinely larger than the cache. Not corrected: `openai` and `anthropic`
 *   models run through the AI SDK path because CONTINUE_USE_AI_SDK is set
 *   (opt-in) store a bare model id and are read as the Anthropic adapter's,
 *   so their input comes out high by the cache counts. The CLI's leftover
 *   usage (below) has its cache subtracted only when a remaining message was
 *   read as the AI SDK path's.
 * - `output = completionTokens` (OpenAI and Anthropic both count reasoning
 *   in it); `reasoning` from `reasoningTokens` when present.
 * One usage event per assistant message that carries usage, with the
 * CLI's `cost_cents / 100` as its recorded cost. The session roll-up `usage`
 * (with `totalCost`) sums every call, including calls whose messages are no
 * longer in the file: the CLI's compaction replaces the whole history with a
 * summary message, and a reply with no content and no tool calls writes no
 * message. So one more usage event carries the roll-up minus the per-message
 * usage, compared in Continue's own units, when tokens are left over (all of
 * the roll-up when no message carries usage, as in GUI sessions). No call is
 * counted twice.
 *
 * Timestamps: the format has almost none. The session start is the index's
 * `dateCreated`; an item's time is its `reasoning.endAt`/`startAt` (ms).
 * Usage events without their own time take the last time seen before them,
 * else the file's modification time (the last save), so day totals stay
 * usable. Inference: that dates such calls to the last save, which can be
 * later than the call.
 */
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileFingerprint, homeOf, envValue, list, makeRef, refAt } from '../fsutil.js';
import { memoJsonDoc, readJsonDoc } from '../jsondoc.js';
import type { FindOptions } from '../options.js';
import type { Attachment, SessionEvent, SessionRef, TokenUsage, UsageEvent } from '../schema.js';
import { arr, checkTypes, defined, isNum, isObj, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  COMPLETION_DETAILS_FIELDS,
  FINAL_TOOL_STATUSES,
  INDEX_FIELDS,
  ITEM_FIELDS,
  MESSAGE_FIELDS,
  PART_TYPES,
  PROMPT_DETAILS_FIELDS,
  REASONING_FIELDS,
  SESSION_FIELDS,
  TOOL_CALL_FIELDS,
  TOOL_CALL_STATE_FIELDS,
  TOOL_FUNCTION_FIELDS,
  USAGE_COUNTS,
  USAGE_FIELDS,
  WIRE_COMPLETION_DETAILS_FIELDS,
  WIRE_PROMPT_DETAILS_FIELDS,
  WIRE_USAGE_COUNTS,
  WIRE_USAGE_FIELDS,
} from './continue-catalog.js';
import type { Adapter, ReadContext } from './types.js';

/**
 * `workspaceDirectory` as a folder path. Continue writes a plain path in some
 * sessions and a `file://` URI in others (the IDE extensions pass VS Code's
 * workspace URI through), while `cwd` and `project` everywhere else in the
 * schema are paths. A URI is converted with the platform's own rules; when
 * that fails (on Windows a URI with no drive letter is refused) its decoded
 * path is used, and a value that does not parse as a URI is kept as written.
 */
export function workspacePath(value: unknown): string | undefined {
  const v = str(value);
  if (!v) return undefined;
  if (!/^file:\/\//i.test(v)) return v;
  try {
    return fileURLToPath(v);
  } catch {
    try {
      return decodeURIComponent(new URL(v).pathname) || v;
    } catch {
      return v;
    }
  }
}

/** The Continue global folder that would be searched. */
export function continueDir(options: Pick<FindOptions, 'continueDir' | 'env' | 'home'> = {}): string {
  if (options.continueDir) return options.continueDir;
  const fromEnv = envValue(options, 'CONTINUE_GLOBAL_DIR');
  if (fromEnv) return isAbsolute(fromEnv) ? fromEnv : resolve(process.cwd(), fromEnv);
  return join(homeOf(options), '.continue');
}

const INDEX_FILE = 'sessions.json';

/**
 * Every `<id>.json` in the sessions folder except the index. The index is
 * read too (it is small: one short entry per session) to file each session
 * under its workspace folder (`project`), but the listing is the truth:
 * entries without a file are deleted sessions, and a file the index lacks
 * (an index rewrite that failed) is still a session.
 */
async function* findContinue(options: FindOptions): AsyncGenerator<SessionRef> {
  const dir = join(continueDir(options), 'sessions');
  const entries = await list(dir);
  if (!entries.length) return;
  const index = await readIndex(join(dir, INDEX_FILE));
  for (const e of entries) {
    if (!e.file || !e.name.endsWith('.json') || e.name === INDEX_FILE) continue;
    const id = e.name.slice(0, -'.json'.length);
    const project = workspacePath(index?.get(id)?.workspaceDirectory);
    const ref = await makeRef('continue', join(dir, e.name), id, defined({ project }), options.modifiedSince);
    if (ref) yield ref;
  }
}

/**
 * sessions.json by session id, kept by size and mtime so reading many
 * sessions parses it once, but only once the file has settled
 * (`memoJsonDoc`). Continue rewrites the whole index on every save of any
 * session, and `dateCreated` is always 13 digits: two saves inside one tick
 * of the file system's clock leave the same size and mtime over different
 * content, and a copy keyed on those alone would keep dating usage by the
 * older one.
 */
const readIndex = memoJsonDoc((doc): Map<string, Obj> => {
  const byId = new Map<string, Obj>();
  // Continue's own list() skips the pre-2024 format, whose entries carry a string `session_id`.
  if ('value' in doc) for (const e of arr(doc.value) ?? []) if (isObj(e) && str(e.sessionId) && typeof e.session_id !== 'string') byId.set(str(e.sessionId)!, e);
  return byId;
});

const sessionFileId = (path: string): string => basename(path).replace(/\.json$/, '');

export const continueRefFor = (path: string): Promise<SessionRef> => refAt('continue', path, sessionFileId(path), {});

/** `<anything>/.continue/sessions/<id>.json`, not the index. */
export const continueClaims = (path: string): boolean =>
  /[\\/]\.continue[\\/]sessions[\\/][^\\/]+\.json$/.test(path) && basename(path) !== INDEX_FILE;

/**
 * history.ts writes `sessionId` first, pretty-printed, then title,
 * workspaceDirectory and history. Gemini CLI's chat files also open with
 * `sessionId`, but carry `projectHash` and `messages`, never
 * `workspaceDirectory`.
 */
export const continueSniff = (head: string): boolean =>
  /^\s*\{\s*"sessionId"\s*:/.test(head) && /"(workspaceDirectory|history)"\s*:/.test(head) && !/"projectHash"\s*:/.test(head);

export const continueAgent: Adapter = {
  agent: 'continue',
  find: findContinue,
  refFor: continueRefFor,
  read: readContinue,
  /**
   * The session file, plus this session's `dateCreated` from sessions.json:
   * it dates usage that carries no time of its own (and the roll-up
   * remainder). The index's own stats are left out, because every save of
   * any session rewrites it.
   */
  fingerprint: async (ref) => {
    const file = await fileFingerprint(ref);
    if (file === undefined) return undefined;
    const entry = (await readIndex(join(ref.file, '..', INDEX_FILE)))?.get(ref.id);
    // The index's own mtime stays out of `newestMs`: the one value taken
    // from it is in the key itself, so a rewrite is seen by value.
    return { key: `${file.key}|${JSON.stringify(entry?.dateCreated ?? null)}`, newestMs: file.newestMs };
  },
  claims: continueClaims,
  sniff: continueSniff,
};

type Base = { line: number; timestamp?: string; recordId?: string };

function textOf(content: unknown, attachments: Attachment[], unknownParts: Obj[]): string {
  if (typeof content === 'string') return content;
  const texts: string[] = [];
  for (const p of arr(content) ?? []) {
    if (!isObj(p)) continue;
    const type = str(p.type);
    if (type === 'text') texts.push(str(p.text) ?? '');
    else if (type === 'imageUrl') {
      const url = str(obj(p.imageUrl)?.url);
      const media = url ? /^data:([^;,]+)/.exec(url)?.[1] : undefined;
      // Inline data URLs are the image bytes: keep the media type, not the data.
      attachments.push(defined({ type: 'image' as const, mediaType: media, source: url && !url.startsWith('data:') ? url : undefined }));
    } else unknownParts.push(p);
  }
  return texts.join('\n');
}

/** Context items (files, snippets, URLs) attached to a user message, as references only. */
function contextAttachments(items: unknown): Attachment[] {
  const out: Attachment[] = [];
  for (const c of arr(items) ?? []) {
    if (!isObj(c)) continue;
    const uri = obj(c.uri);
    out.push(defined({ type: str(uri?.type) === 'file' ? ('file' as const) : ('other' as const), source: str(uri?.value) }));
  }
  return out;
}

/** Text of a tool call state's output (`ContextItem[]`). */
const outputText = (output: unknown): string =>
  (arr(output) ?? [])
    .map((c) => (isObj(c) ? (str(c.content) ?? '') : ''))
    .filter((t) => t)
    .join('\n');

/**
 * Normalise a camelCase `Usage` or the CLI's snake_case API usage.
 * See the header for the cache rules. Returns undefined when the object has
 * no token counts at all, and adds drift (unknown and retyped fields).
 */
export interface ContinueUsage {
  usage: TokenUsage;
  /** Recorded cost in dollars: `totalCost` (roll-up) or the CLI's `cost_cents` / 100 (per message, rounded to cents). */
  cost?: number;
  /** Model id the CLI stores on per-message usage. */
  model?: string;
  /**
   * The counts in Continue's own units, as its session roll-up sums them
   * (session.ts `trackUsage` adds `prompt_tokens`, `completion_tokens`,
   * `cache_read_tokens` as cachedTokens and `cache_write_tokens`), so the
   * roll-up can be compared with the per-message usage.
   */
  raw: { prompt: number; completion: number; cached: number; cacheWrite: number };
  /** A `cache_read_tokens` row read as written by the AI SDK path: its `prompt_tokens` holds the cache. */
  promptHoldsCache?: boolean;
}

/**
 * Whether a prompt count can include its own cache: there is cache, and the
 * prompt is at least the cache reads plus writes. Necessary for the AI SDK
 * reading, not enough on its own (see the header).
 */
export function promptWithCache(prompt: number, cacheRead: number, cacheWrite: number): boolean {
  const cache = cacheRead + cacheWrite;
  return cache > 0 && prompt >= cache;
}

export function continueUsage(u: Obj, prefix: string, drift: string[]): ContinueUsage | undefined {
  if ('prompt_tokens' in u || 'completion_tokens' in u) {
    drift.push(...unknownKeys(u, WIRE_USAGE_FIELDS, prefix));
    checkTypes(u, WIRE_USAGE_COUNTS, isNum, prefix, drift);
    checkTypes(u, ['model'], isStr, prefix, drift);
    const pd = obj(u.prompt_tokens_details) ?? {};
    const cd = obj(u.completion_tokens_details) ?? {};
    drift.push(...unknownKeys(pd, WIRE_PROMPT_DETAILS_FIELDS, prefix + 'prompt_tokens_details.'));
    drift.push(...unknownKeys(cd, WIRE_COMPLETION_DETAILS_FIELDS, prefix + 'completion_tokens_details.'));
    checkTypes(pd, ['cached_tokens', 'cache_read_tokens', 'cache_write_tokens'], isNum, prefix + 'prompt_tokens_details.', drift);
    const prompt = num(u.prompt_tokens) ?? 0;
    const cacheWrite = num(pd.cache_write_tokens) ?? 0;
    let input: number;
    let cacheRead: number;
    let holds = false;
    if (num(pd.cache_read_tokens) !== undefined) {
      // Continue's Anthropic adapter (prompt_tokens without cache) or its AI SDK path (with cache): see the header.
      cacheRead = num(pd.cache_read_tokens)!;
      holds = (str(u.model) ?? '').includes('/') && promptWithCache(prompt, cacheRead, cacheWrite);
      input = holds ? prompt - cacheRead - cacheWrite : prompt;
    } else {
      // Plain OpenAI usage: prompt_tokens includes cached_tokens.
      cacheRead = num(pd.cached_tokens) ?? 0;
      input = Math.max(0, prompt - cacheRead);
    }
    const reasoning = num(cd.reasoning_tokens);
    const output = num(u.completion_tokens) ?? 0;
    const cents = num(u.cost_cents);
    return defined({
      usage: defined({ input, output, cacheRead, cacheWrite, reasoning }),
      cost: cents !== undefined ? cents / 100 : undefined,
      model: str(u.model) || undefined,
      raw: { prompt, completion: output, cached: num(pd.cache_read_tokens) ?? 0, cacheWrite },
      promptHoldsCache: holds || undefined,
    });
  }
  drift.push(...unknownKeys(u, USAGE_FIELDS, prefix));
  checkTypes(u, USAGE_COUNTS, isNum, prefix, drift);
  const pd = obj(u.promptTokensDetails) ?? {};
  const cd = obj(u.completionTokensDetails) ?? {};
  drift.push(...unknownKeys(pd, PROMPT_DETAILS_FIELDS, prefix + 'promptTokensDetails.'));
  drift.push(...unknownKeys(cd, COMPLETION_DETAILS_FIELDS, prefix + 'completionTokensDetails.'));
  checkTypes(pd, ['cachedTokens', 'cacheWriteTokens'], isNum, prefix + 'promptTokensDetails.', drift);
  if (!('promptTokens' in u) && !('completionTokens' in u)) return undefined;
  const usage: TokenUsage = defined({
    input: num(u.promptTokens) ?? 0,
    output: num(u.completionTokens) ?? 0,
    cacheRead: num(pd.cachedTokens) ?? 0,
    cacheWrite: num(pd.cacheWriteTokens) ?? 0,
    reasoning: num(cd.reasoningTokens),
  });
  return defined({
    usage,
    cost: num(u.totalCost),
    raw: { prompt: usage.input, completion: usage.output, cached: usage.cacheRead, cacheWrite: usage.cacheWrite },
  });
}

const hasTokens = (u: TokenUsage): boolean => u.input + u.output + u.cacheRead + u.cacheWrite > 0;

async function* readContinue(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const doc = await readJsonDoc(ref.file, ctx.maxLineBytes);
  if (!('value' in doc)) {
    ctx.report({ type: doc.reason === 'invalid_json' ? '<invalid-json>' : doc.reason === 'line_too_long' ? '<too-large>' : '<read-error>', status: 'invalid', unknownFields: [] });
    yield defined({ kind: 'unknown' as const, line: 1, reason: doc.reason, detail: doc.detail, raw: doc.raw });
    return;
  }
  const s = doc.value;
  if (!isObj(s)) {
    ctx.report({ type: '<not-an-object>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'not_an_object', raw: s };
    return;
  }
  yield* mapSession(s, ref, ctx, await readIndex(join(ref.file, '..', INDEX_FILE)));
}

function* mapSession(s: Obj, ref: SessionRef, ctx: ReadContext, index: Map<string, Obj> | undefined): Generator<SessionEvent> {
  const sessionId = str(s.sessionId) ?? ref.id;
  const entry = index?.get(sessionId);
  const created = toIso(Number(str(entry?.dateCreated) ?? num(entry?.dateCreated) ?? NaN));
  const chatModel = str(s.chatModelTitle) || undefined;
  const history = arr(s.history);
  const items = history ?? [];

  // Session record.
  const drift = unknownKeys(s, SESSION_FIELDS);
  checkTypes(s, ['sessionId', 'title', 'workspaceDirectory'], isStr, '', drift);
  if (s.history !== undefined && !history) drift.push('history:type');
  if (entry) drift.push(...unknownKeys(entry, INDEX_FIELDS, 'index.'));
  const rollupObj = obj(s.usage);
  const rollup = rollupObj ? continueUsage(rollupObj, 'usage.', drift) : undefined;
  ctx.report({ type: 'session', status: 'mapped', unknownFields: drift });
  const head: Base = defined({ line: 1, timestamp: created });
  yield defined({
    kind: 'session_info' as const,
    ...head,
    sessionId,
    cwd: workspacePath(s.workspaceDirectory),
    title: str(s.title) || undefined,
    model: chatModel,
  });
  const { history: _h, ...top } = s;
  yield { kind: 'meta', ...head, type: 'session', raw: top };

  // The GUI attaches prompt logs (model title and provider per call) to the
  // last item of a turn, after the assistant messages they describe. Scan
  // back so each item knows its turn's log; a user message ends a turn.
  const turnLog: (Obj | undefined)[] = new Array(items.length);
  let pending: Obj | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = obj(items[i]);
    const logs = arr(it?.promptLogs);
    const last = logs?.length ? obj(logs[logs.length - 1]) : undefined;
    if (last) pending = last;
    turnLog[i] = pending;
    if (str(obj(it?.message)?.role) === 'user') pending = undefined;
  }

  // Tool results: the GUI writes `tool` messages; a CLI item may only hold
  // the result in `toolCallStates[].output`. Synthesise a result from the
  // state only when no tool message answers that call.
  const answered = new Set<string>();
  for (const it of items) {
    const m = obj(obj(it)?.message);
    if (str(m?.role) === 'tool' && str(m?.toolCallId)) answered.add(str(m!.toolCallId)!);
  }
  const seen = { prompt: 0, completion: 0, cached: 0, cacheWrite: 0, cost: 0, model: undefined as string | undefined, promptHoldsCache: false };

  const toolNames = new Map<string, string>();
  const toolStatus = new Map<string, string>();
  let lastTime = created;
  for (let i = 0; i < items.length; i++) {
    const line = i + 2;
    const it = items[i];
    if (!isObj(it)) {
      ctx.report({ type: '<not-an-object>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line, reason: 'not_an_object', raw: it };
      continue;
    }
    const m = obj(it.message);
    const role = str(m?.role) ?? '<missing>';
    const type = 'history:' + role;
    const known = MESSAGE_FIELDS[role];
    if (!m || !known) {
      ctx.report({ type, status: 'unknown', unknownFields: [] });
      yield { kind: 'unknown', line, reason: 'unknown_record_type', type, raw: it };
      continue;
    }
    const fields = unknownKeys(it, ITEM_FIELDS);
    fields.push(...unknownKeys(m, known, 'message.'));
    const reasoning = obj(it.reasoning);
    if (reasoning) fields.push(...unknownKeys(reasoning, REASONING_FIELDS, 'reasoning.'));
    const itemTime = toIso(num(reasoning?.endAt) ?? num(reasoning?.startAt));
    if (itemTime) lastTime = itemTime;
    const base: Base = defined({ line, timestamp: itemTime, recordId: str(m.id) });
    const events: SessionEvent[] = [];
    const attachments: Attachment[] = [];
    const unknownParts: Obj[] = [];
    const log = turnLog[i];
    const u = role === 'assistant' ? obj(m.usage) : undefined;
    const mapped = u ? continueUsage(u, 'message.usage.', fields) : undefined;
    // The CLI stores the model id on the usage; the GUI only a title.
    const model = mapped?.model ?? (str(log?.modelTitle) || chatModel);

    switch (role) {
      case 'user':
      case 'system': {
        const text = textOf(m.content, attachments, unknownParts);
        if (role === 'user') attachments.push(...contextAttachments(it.contextItems));
        events.push(defined({
          kind: 'message' as const,
          ...base,
          role,
          text,
          injected: role === 'system' ? true : undefined,
          attachments: attachments.length ? attachments : undefined,
        }));
        break;
      }
      case 'assistant': {
        if (reasoning && str(reasoning.text)) events.push(defined({ kind: 'reasoning' as const, ...base, text: str(reasoning.text)! }));
        const text = textOf(m.content, attachments, unknownParts);
        events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model, attachments: attachments.length ? attachments : undefined }));
        events.push(...toolCalls(m, it, base, fields, toolNames, toolStatus, answered));
        if (mapped) {
          seen.prompt += mapped.raw.prompt;
          seen.completion += mapped.raw.completion;
          seen.cached += mapped.raw.cached;
          seen.cacheWrite += mapped.raw.cacheWrite;
          seen.cost += mapped.cost ?? 0;
          seen.model = model ?? seen.model;
          seen.promptHoldsCache ||= mapped.promptHoldsCache === true;
          events.push(defined({
            kind: 'usage' as const,
            ...base,
            timestamp: itemTime ?? lastTime ?? ref.modifiedAt,
            model,
            provider: str(log?.modelProvider) || undefined,
            usage: mapped.usage,
            cost: mapped.cost,
            dedupeKey: `continue:${sessionId}:${str(m.id) ?? `item${i}`}`,
          }));
        }
        break;
      }
      case 'thinking': {
        const text = textOf(m.content, attachments, unknownParts);
        events.push(defined({ kind: 'reasoning' as const, ...base, text, encrypted: str(m.redactedThinking) ? true : undefined }));
        events.push(...toolCalls(m, it, base, fields, toolNames, toolStatus, answered));
        break;
      }
      case 'tool': {
        const callId = str(m.toolCallId) ?? '';
        const name = toolNames.get(callId);
        const status = toolStatus.get(callId);
        events.push(defined({
          kind: 'tool_result' as const,
          ...base,
          callId,
          name,
          output: typeof m.content === 'string' ? m.content : textOf(m.content, attachments, unknownParts),
          isError: status === 'errored' || status === 'canceled' ? true : undefined,
          orphan: name === undefined ? true : undefined,
        }));
        break;
      }
    }
    if (str(it.conversationSummary)) events.push({ kind: 'compaction', ...base, summary: str(it.conversationSummary)! });
    for (const p of unknownParts) {
      fields.push('content:' + (str(p.type) ?? '<untyped>'));
      events.push(defined({ kind: 'unknown' as const, ...base, reason: 'unknown_content_type' as const, type: str(p.type), raw: p }));
    }
    const logs = arr(it.promptLogs);
    if (logs?.length) events.push({ kind: 'meta', ...base, type: 'promptLogs', raw: logs });
    const rules = arr(it.appliedRules);
    if (rules?.length) events.push({ kind: 'meta', ...base, type: 'appliedRules', raw: rules });
    ctx.report({ type, status: 'mapped', unknownFields: fields });
    yield* events;
  }

  // The part of the roll-up no message accounts for: all of it when no
  // message carries usage (the GUI), else calls whose messages are gone (the
  // CLI's compaction replaces the whole history with one summary message, and
  // a reply with no content and no tool calls writes no message), the same
  // idea as Goose's carried-forward ledger row.
  if (rollup) {
    const r = rollup.raw;
    const rest = {
      prompt: Math.max(0, r.prompt - seen.prompt),
      completion: Math.max(0, r.completion - seen.completion),
      cached: Math.max(0, r.cached - seen.cached),
      cacheWrite: Math.max(0, r.cacheWrite - seen.cacheWrite),
    };
    const whole = seen.prompt + seen.completion + seen.cached + seen.cacheWrite === 0;
    // The leftover sums calls the CLI made through the same path as the messages that remain. When one of those
    // messages was read as the AI SDK path's (prompt holding the cache), the leftover's prompt holds its cache too
    // (unless it is below it). With no such message there is no evidence, and the camelCase rule stands, as it does
    // for a GUI roll-up.
    const gross = seen.promptHoldsCache && promptWithCache(rest.prompt, rest.cached, rest.cacheWrite);
    const usage: TokenUsage = { input: gross ? rest.prompt - rest.cached - rest.cacheWrite : rest.prompt, output: rest.completion, cacheRead: rest.cached, cacheWrite: rest.cacheWrite };
    if (whole && rollup.usage.reasoning !== undefined) usage.reasoning = rollup.usage.reasoning;
    if (hasTokens(usage)) {
      const lastLog = turnLog.find((l) => l);
      // Per-message costs are rounded to cents, so the leftover cost is only
      // trusted alongside leftover tokens; a cent-rounding gap alone is dropped.
      const cost = rollup.cost !== undefined ? Math.max(0, rollup.cost - seen.cost) : undefined;
      const e: UsageEvent = defined({
        kind: 'usage' as const,
        line: 1,
        // Inference: whole roll-up at the last save; calls lost to compaction predate the messages that remain.
        timestamp: whole ? ref.modifiedAt : (created ?? ref.modifiedAt),
        model: seen.model ?? chatModel ?? (str(lastLog?.modelTitle) || undefined),
        usage,
        cost,
        dedupeKey: `continue:${sessionId}:session-usage`,
      });
      yield e;
    }
  }
}

/** Tool calls on an assistant or thinking message, joined with their states. */
function toolCalls(
  m: Obj,
  it: Obj,
  base: Base,
  fields: string[],
  toolNames: Map<string, string>,
  toolStatus: Map<string, string>,
  answered: ReadonlySet<string>,
): SessionEvent[] {
  const events: SessionEvent[] = [];
  const states = new Map<string, Obj>();
  for (const st of arr(it.toolCallStates) ?? []) {
    if (!isObj(st)) continue;
    fields.push(...unknownKeys(st, TOOL_CALL_STATE_FIELDS, 'toolCallStates.'));
    const id = str(st.toolCallId) ?? str(obj(st.toolCall)?.id);
    if (id) states.set(id, st);
  }
  const calls = arr(m.toolCalls) ?? [];
  const seen = new Set<string>();
  const emit = (callId: string, name: string, args: unknown): void => {
    seen.add(callId);
    toolNames.set(callId, name);
    const st = states.get(callId);
    const status = str(st?.status);
    if (status) toolStatus.set(callId, status);
    const input = typeof args === 'string' ? (tryJson(args) ?? args) : (args ?? st?.parsedArgs);
    events.push({ kind: 'tool_call', ...base, callId, name, input, toolType: 'function' });
    if (st && status && FINAL_TOOL_STATUSES.has(status) && !answered.has(callId)) {
      events.push(defined({
        kind: 'tool_result' as const,
        ...base,
        callId,
        name,
        output: outputText(st.output),
        isError: status !== 'done' ? true : undefined,
        details: status !== 'done' ? { status } : undefined,
      }));
    }
  };
  for (const c of calls) {
    if (!isObj(c)) continue;
    fields.push(...unknownKeys(c, TOOL_CALL_FIELDS, 'message.toolCalls.'));
    const fn = obj(c.function) ?? {};
    fields.push(...unknownKeys(fn, TOOL_FUNCTION_FIELDS, 'message.toolCalls.function.'));
    const callId = str(c.id);
    if (!callId) continue;
    emit(callId, str(fn.name) ?? '', fn.arguments);
  }
  // States whose call is not on the message (streamed deltas without ids).
  for (const [id, st] of states) {
    if (seen.has(id)) continue;
    const fn = obj(obj(st.toolCall)?.function) ?? {};
    emit(id, str(fn.name) ?? '', fn.arguments);
  }
  return events;
}
