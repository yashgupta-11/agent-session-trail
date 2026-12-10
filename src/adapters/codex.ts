/**
 * Codex CLI (OpenAI). Learned from real rollouts of Codex 0.128.0 to
 * 0.158.0-alpha, read by structure (record types and key names, never
 * content), plus the shapes of older public releases: the 2025 layout where
 * the first line is bare session metadata, later lines are bare response
 * items, and `{"record_type":"state"}` lines mark state. The catalogue of
 * known types and fields is codex-catalog.ts.
 *
 * Storage: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl`
 * and `$CODEX_HOME/archived_sessions/` (`CODEX_HOME` defaults to `~/.codex`).
 * The session id is the uuid in the file name. Subagent rollouts are ordinary
 * rollouts whose `session_meta` names the parent (`parent_thread_id`,
 * `source.subagent`), so they are known only after reading. See
 * codex-find.ts.
 *
 * Usage rule: usage comes from `event_msg` `token_count` records.
 * `input_tokens` includes cached tokens (`cached_input_tokens`) and cache
 * writes (`cache_write_input_tokens`); both are subtracted so `input` counts
 * neither, as everywhere in the schema. `reasoning_output_tokens` is the
 * reasoning subset of `output_tokens`. Each call's counts are
 * `last_token_usage`; releases that lack it get the difference of two
 * running totals (`total_token_usage`). Codex repeats `token_count` with
 * unchanged totals when only rate limits change: those repeats are skipped
 * (meta). A `token_count` whose `info` has no `total_token_usage` becomes an
 * unknown record with its raw data, so usage that moved can never vanish
 * silently, and one with a negative count is unknown too (a damaged line).
 * When the context window overflows Codex resets its running totals and
 * writes that as a `token_count` with no tokens in it: not a call (meta).
 * `token_usage_record` (0.153 and later) duplicates `token_count`
 * and is meta. The model comes from `turn_context` or
 * `thread_settings_applied`.
 *
 * Dedupe: `codex:<origin session id>:<running totals>`. A fork (`/fork`,
 * `codex fork`, a subagent started with the parent's context) writes a new
 * rollout that copies the parent's records, token_count lines included, with
 * new timestamps; the origin is the session whose session_meta the copied
 * lines follow, so the copies match the parent's keys and count once, and
 * forks of forks resolve the same way (see `usageKey`).
 *
 * Date of a copied call (a known approximation). The original call is dated
 * by its own line. A copy cannot be: Codex stamps every line with the time
 * it writes it (rollout/src/recorder.rs, JsonlWriter::write_rollout_item
 * uses now_utc at rust-v0.150.0), so every copied line carries the moment of
 * the fork. When the origin's file is read first, the copies are dropped as
 * duplicates and the date does not matter; discovery lists `sessions` and
 * `archived_sessions` in one order by file name (which starts with the
 * creation time) so a parent always comes before its forks. When the origin
 * is not read (a `--since` window that starts after its last write, a file
 * that was deleted, or compressed and read on a Node without zstd), the copy is the only record of the call,
 * and dating it on the fork day would move old spend into the window. What
 * a copied line keeps of the original time is inside the payloads, which are
 * copied whole: the turn's `started_at` on `task_started` (Unix seconds,
 * protocol.rs TurnStartedEvent) and the origin's start in its copied
 * session_meta (`payload.timestamp`). So a copied call is dated at the start
 * of the turn it belongs to, else at the start of its origin session. A
 * release that wrote neither (before 0.119) leaves the line's own time. A
 * call a subagent inherited in a turn with no start line has no time at all
 * ("Inherited calls with no turn start", below). The
 * turn start is earlier than the call by the length of the turn so far, and
 * the session start by more; neither can be later than the call.
 *
 * So that an early date is never mistaken for the day, a copied call also
 * carries the latest moment it can have been made (`latestTimestamp`): the
 * end of its turn, which the copied `task_complete` or `turn_aborted` keeps
 * as `completed_at` (from 0.119, like `started_at`), else the moment of the
 * fork. Totals per day count a copy on a day only when both ends fall on
 * that day; a turn that ran over midnight, or a copy from a release that
 * records no turn times, is of no known day (stats.ts): it is left out of a
 * date window and counted as left out, and shown as "unknown" without one.
 * To learn a turn's end the copied calls of a turn are handed over at the
 * line that closes it, after the turn's other events, with their own line
 * numbers.
 *
 * Own turns. From 0.119 a turn records when it started, and a session
 * cannot have started a turn before it existed. So a call inside a turn that
 * began at or after this file's own session was created is not dated as a
 * copy, whatever else the file suggests: it keeps its line's time and is
 * not marked `copied`. This is what real subagent rollouts of 0.144 to 0.148
 * need (seen by structure only: record types, offsets, counts). Such a file
 * holds one session_meta, its own, naming its parent only under
 * `source.subagent`; its settings lines carry no thread id; and its lines
 * show no pause to tell a copied burst from the session's own work, because
 * a rollout is written when it is flushed, not as each record is made, and a
 * subagent's first turn can start before its first flush. Nothing ever
 * switched `origin` back in such a file, so every call the subagent made
 * was dated and marked as a copy of its parent's, although the parent's file
 * held none of those calls.
 *
 * The key is a separate matter and does not follow this rule. In those same
 * files a turn that began at the session's creation is followed by calls
 * the parent made: the source queues what a subagent inherits before the
 * subagent's own turn (core/src/session/session.rs awaits the inherited
 * history while the session is built), the real files show a turn start at
 * creation ahead of the inherited records and again after them, and the
 * first inherited turn has lost its own start line either way
 * (thread_rollout_truncation.rs keeps a turn from its user message on).
 * Keyed by the file's id those copies would no longer match the parent's
 * and would be counted twice (96 calls in that history). So until a line
 * names the file's session, a file that names a source keeps keying by the
 * source.
 *
 * One call, two owners. Two files can still name different sessions for one
 * call. A fork written before 0.152 keys its own calls by the session it
 * was forked from; a subagent of that fork, given some of its turns, keys
 * them by the fork, the only session its file names; and turns that reach
 * back before the fork are the first session's in the fork's file and the
 * fork's in the subagent's. So each usage event also says which session its
 * key names (`dedupeOwner`) and which sessions its file ties together
 * (`lineage`: its own and its source), and totals take two keys with equal
 * running totals for one call when their owners are of one family
 * (`CallIndex` in stats.ts). The cost: a call of the file's own can be taken
 * for another's only when a session of the same family reached the very same
 * six running totals, as two siblings starting from one point could.
 *
 * Inherited calls with no turn start. The first turn a subagent inherits has
 * no start line, so nothing in the file says when its calls were made; they
 * can be days old when the parent is itself a fork. In a release that
 * records turn times (0.119 on, read from `cli_version`) such a call is a
 * copy with no time of its own, only the latest it can have been made (its
 * line): totals leave it undated when its origin's file is not read. Where
 * it lies inside the file's first own turn (the real layout), the calls of
 * that turn are held until the file shows which they are: the same turn
 * starting again, or the file's own settings line, means the ones before
 * were inherited; the turn's own end, a pause, or the end of the file means
 * they were the file's own.
 *
 * Not covered:
 * - A subagent's own call that follows an inherited turn's start line with
 *   no start line of its own in between is dated as part of that inherited
 *   turn. Neither the source's order nor the real files show that layout.
 * - A subagent of a fork whose file is gone, with no other fork of it read:
 *   nothing ties the fork to its source, so calls the subagent inherited
 *   from before the fork are counted again beside the source's own.
 * - A subagent file in the real layout whose inherited part is not followed
 *   by a second start of its first turn or by its own settings line: its
 *   inherited calls with no turn start count on the day it was spawned.
 *
 * Which lines are copies, where no own turn says. The key follows `origin`, which switches back to
 * the fork only at a `thread_settings_applied` that names it, and releases
 * before 0.152 write no such line (the event is in protocol.rs by 0.135.0,
 * its `thread_id` from 0.152.0; `started_at` on `task_started` from
 * 0.119.0). In a fork
 * from those releases every later line still has the parent as its origin,
 * the fork's own calls included, and their own line times are the true ones:
 * re-dating them would move real spend to the parent's start day. So the
 * date rule does not go by `origin` alone. Codex writes the copied records
 * in one burst when the fork's file is made, each stamped with that same
 * moment, and the fork's own lines follow at the pace of a conversation. A
 * line is treated as a copy from the fork's first line until the first gap
 * of a second or more between two consecutive lines (or the settings line
 * naming the fork, whichever comes first); every call after that keeps its
 * own line time. If a very large copy ever paused for a second while being
 * written, the copies after the pause would be dated at the fork time, as
 * all of them were before this rule; if a fork's first own call were
 * recorded within a second of the copy, it would be dated as a copy.
 *
 * Messages: Codex logs each message twice, as a `response_item` and as an
 * `event_msg` mirror for its UI (`user_message`, `agent_message`,
 * `item_completed`); only response items become messages. Context Codex
 * injects as user-role text is recognised by its own wrapper tags
 * (`INJECTED_TAGS`) or a leading `# AGENTS.md`, never by any leading tag,
 * because people type prompts that start with one ("<button> overlaps the
 * footer"). A new wrapper tag reads as typed until it is added.
 *
 * References instead of copies. A fork or a reverted thread can instead be
 * written as a rollout whose session_meta carries `history_base`, a pointer
 * into an earlier rollout, and which holds no copied record. Such a file's
 * lines are all its own (no origin switch, no copy burst), and the history
 * it points to is read from the other file and put after its session_meta,
 * marked `inheritedFrom` (`readRollout`; the rules are in codex-history.ts).
 *
 * Inference: the meaning of `subagent_history_start_ordinal` is unverified,
 * so records before it are not treated as copies of the parent's usage.
 */
import type { Attachment, Role, SessionEvent, SessionRef, SubagentInfo, TokenUsage, UsageEvent } from '../schema.js';
import { arr, checkTypes, defined, isNum, isObj, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  COMPACTED_FIELDS,
  CONTENT_TYPES,
  EVENT_MSG_TYPES,
  LINE_FIELDS,
  PASSTHROUGH_TYPES,
  RESPONSE_ITEM_FIELDS,
  SESSION_META_FIELDS,
  TOKEN_INFO_FIELDS,
  TOKEN_USAGE_FIELDS,
  TURN_CONTEXT_FIELDS,
} from './codex-catalog.js';
import { COMPRESSED_NOT_READ, codexClaims, codexRefFor, codexSniff, findCodex, isCompressedRollout } from './codex-find.js';
import { fileFingerprint } from '../fsutil.js';
import { readJsonl } from './jsonl.js';
import { HISTORY_NOT_READ, resolveHistory, type HistorySegment } from './codex-history.js';
import { readLines, zstdAvailable, type LineOptions } from '../lines.js';
import type { Adapter, ReadContext, RecordParser, RecordResult } from './types.js';

export const codex: Adapter = {
  agent: 'codex',
  find: findCodex,
  refFor: codexRefFor,
  read: (ref, ctx) => (isCompressedRollout(ref.file) && !zstdAvailable() ? compressedRollout(ref, ctx) : readRollout(ref, ctx)),
  fingerprint: fileFingerprint,
  claims: codexClaims,
  sniff: codexSniff,
};

type Base = { line: number; timestamp?: string; recordId?: string };

/**
 * A `.jsonl.zst` rollout on a Node without zstd. Codex can compress rollouts
 * older than seven days (feature `local_thread_store_compression`,
 * codex-rs/rollout/src/compression.rs at rust-v0.174.0: one zstd frame of
 * the plain file, level 3). Where Node's zlib has a zstd decoder (22.15 and
 * later, 23.8 and later) such a rollout is read like a plain one: readLines
 * decompresses it as it streams, so every reader (events, peek, usage,
 * doctor, the cache's fingerprint of the compressed file) treats it alike.
 * On an older Node the file is still listed (discovery finds it, so it is
 * not silently missing) and read as one unknown event saying why. `doctor`
 * counts these as not read and `doctor --strict` fails on them; stats counts
 * the session as unreadable.
 */
async function* compressedRollout(ref: SessionRef, ctx: Parameters<Adapter['read']>[1]): AsyncGenerator<SessionEvent> {
  ctx.report({ type: '<compressed>', status: 'invalid', unknownFields: [] });
  yield { kind: 'unknown', line: 1, reason: 'read_error', detail: `${COMPRESSED_NOT_READ}: ${ref.file.split(/[\\/]/).pop()} is zstd-compressed and Node ${process.versions.node} has no zstd decoder; reading it needs Node 22.15 or later (23.8 or later on Node 23)` };
}

/**
 * A rollout, with the history it holds by reference (`history_base`,
 * codex-history.ts) read in from the referenced rollouts. The inherited
 * events come right after the rollout's own session metadata and before its
 * next line, oldest rollout first, each marked `inheritedFrom`.
 *
 * Inherited records give no usage events: their calls are in the
 * referenced files, which count them when they are read (a reference fork
 * copies no calls, so the fork's own file never held them), and this
 * rollout's usage cache is keyed on its own file only. Inherited records
 * are not reported to `ctx.report` either: they are checked for drift when
 * their own file is read. When the referenced history cannot be read whole,
 * the rollout yields one `read_error` unknown event saying why
 * (`HISTORY_NOT_READ`), on the line of its session metadata, and its own
 * lines only.
 */
async function* readRollout(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const parser = new CodexParser(ref);
  let pending = true;
  const inherit = (): AsyncGenerator<SessionEvent> => {
    pending = false;
    return inheritedHistory(ref, parser.historyBase, parser.historyBaseLine, ctx);
  };
  for await (const e of readJsonl(ref, ctx, parser)) {
    // The first event of a line after the one holding history_base, by line
    // number: a line readJsonl turns into an unknown event itself (invalid
    // JSON, over-long) never reaches the parser.
    if (pending && parser.historyBase !== undefined && e.line > parser.historyBaseLine) yield* inherit();
    yield e;
  }
  if (pending && parser.historyBase !== undefined) yield* inherit();
}

async function* inheritedHistory(ref: SessionRef, base: unknown, baseLine: number, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const options: LineOptions = {};
  if (ctx.maxLineBytes !== undefined) options.maxLineBytes = ctx.maxLineBytes;
  if (ctx.highWaterMark !== undefined) options.highWaterMark = ctx.highWaterMark;
  const resolved = await resolveHistory(ref.file, base, options);
  if ('problem' in resolved) {
    yield { kind: 'unknown', line: baseLine, reason: 'read_error', detail: `${HISTORY_NOT_READ}: ${resolved.problem}` };
    return;
  }
  for (const segment of resolved.segments) yield* segmentEvents(segment, options);
}

/**
 * The events of one referenced rollout up to its cut: its own session
 * metadata is read (the parser needs it) but gives nothing, every other
 * line gives what the parser makes of it, marked as inherited, except usage.
 * Lines the cut leaves out, lines without a record number in a numbered
 * file, repeated record numbers and lines that are not JSON objects are
 * skipped, as Codex skips them; the file's own read reports them.
 */
async function* segmentEvents(segment: HistorySegment, options: LineOptions): AsyncGenerator<SessionEvent> {
  const sref: SessionRef = { agent: 'codex', id: segment.sessionId, file: segment.file, size: 0, modifiedAt: new Date(0).toISOString() };
  const parser = new CodexParser(sref);
  const inheritedFrom = { sessionId: segment.sessionId, file: segment.file };
  const keep = (events: SessionEvent[]): SessionEvent[] =>
    events.filter((e) => e.kind !== 'usage').map((e) => ({ ...e, inheritedFrom }));
  let header = true;
  let next: number | undefined;
  for await (const item of readLines(segment.file, options, segment.endByte)) {
    if (!('text' in item) || !item.text.trim()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(item.text);
    } catch {
      continue;
    }
    if (!isObj(rec)) continue;
    if (segment.endOrdinal !== undefined) {
      const ordinal = num(rec.ordinal);
      if (ordinal === undefined || (next !== undefined && ordinal < next)) continue;
      if (ordinal >= segment.endOrdinal) break;
      next = ordinal + 1;
    }
    let events: SessionEvent[];
    try {
      events = parser.record(rec, item.line).events;
    } catch {
      continue;
    }
    if (header) {
      header = false;
      continue;
    }
    yield* keep(events);
  }
  try {
    yield* keep(parser.end());
  } catch {
    // The rollout's own read reports a parser failure.
  }
}

/**
 * Wrapper tags Codex puts around context it injects as user-role text. Only
 * these count: a prompt a person types can start with a tag too ("<button>
 * overlaps the footer"). A new wrapper tag shows up as a typed message until
 * it is added here.
 */
const INJECTED_TAGS = new Set([
  'environment_context', 'user_instructions', 'INSTRUCTIONS', 'system-reminder', 'recommended_plugins',
  'codex_delegation', 'external_codex_apps_open_page', 'send_user_message_question_reply', 'turn_aborted',
  'subagent_notification', 'user_shell_command', 'no retained transcript delta entries',
]);

/** True when every text part of a user-role message is Codex's own wrapper (or an AGENTS.md block). */
function looksInjected(texts: string[]): boolean {
  return (
    texts.length > 0 &&
    texts.every((t) => {
      const tag = /^\s*<([^<>]{1,60})>/.exec(t)?.[1];
      return (tag !== undefined && INJECTED_TAGS.has(tag)) || /^\s*# AGENTS\.md/.test(t);
    })
  );
}

/** A pause this long between two lines ends a fork's burst of copied records (header, "Which lines are copies"). */
const COPY_GAP_MS = 1000;

class CodexParser implements RecordParser {
  agentVersion: string | undefined;
  private sessionId: string | undefined;
  private model: string | undefined;
  private cwd: string | undefined;
  private lastTotal: string | undefined;
  private prevTotal: Obj | undefined;
  /**
   * The session whose model calls the current lines record. A fork's file
   * starts with its own session_meta, then holds the parent's records copied
   * whole (its session_meta included, every line re-stamped with the fork
   * time), then a thread_settings_applied naming the fork, then the fork's
   * own turns. Usage is keyed by this origin, so the copies share the
   * parent's keys and count once (see `usageKey`).
   */
  private origin: string | undefined;
  /** The session this file says it was forked or spawned from (`forked_from_id`, else the parent thread), when it names one. */
  private source: string | undefined;
  /** When this file's own session was created, in ms (see `sessionMeta`). */
  private createdMs: number | undefined;
  /** The current turn began after that (see `ownTurn`). */
  private turnIsOwn = false;
  /** Every session id this file holds a session_meta for (its own and copied ones). */
  private metaIds = new Set<string>();
  /** Start time of each session this file holds a session_meta for, from the payload (which a copy keeps), not the line. */
  private startOf = new Map<string, string>();
  /** Start of the turn the current lines belong to, from `task_started.started_at`; undefined when the turn did not record one. */
  private turnStart: string | undefined;
  /**
   * True while the lines read may be the burst of records a fork copied from
   * its source: from the first line until the first gap of `COPY_GAP_MS`
   * between two lines, or the settings line naming this file's session. Only
   * calls inside the burst are re-dated (header, "Which lines are copies").
   */
  private inCopyBurst = true;
  private lastLineMs: number | undefined;
  /**
   * Copied calls of the turn being read, kept back until the line that
   * closes the turn, because that line holds the other half of what a copy
   * keeps of the original time: `completed_at` (header, "Date of a copied
   * call"). Each with the time of its own line, the fallback.
   */
  private held: { event: UsageEvent; lineTime: string | undefined }[] = [];
  /**
   * Calls of the file's first own turn, kept back while it is not yet clear
   * whether they are the file's own or inherited (header, "Inherited calls
   * with no turn start"), with `collecting` true while that turn runs.
   */
  private unsettled: { event: UsageEvent; lineTime: string | undefined }[] = [];
  private collecting = false;
  /** A turn with a recorded start has been seen: the file is from 0.119 or later. */
  private turnTimesSeen = false;
  private ownStarts = 0;
  private firstOwnStart: number | undefined;
  private firstOwnTurnId: string | undefined;
  private toolNames = new Map<string, string>();
  private records = 0;
  /** The `history_base` of this file's own session_meta, when it has one (codex-history.ts), the count of records read up to it, and its line. */
  historyBase: unknown;
  historyBaseRecord = 0;
  historyBaseLine = 1;
  private syntheticIds = 0;

  constructor(private readonly ref: SessionRef) {}

  /** Records parsed so far. */
  get recordCount(): number {
    return this.records;
  }

  record(rec: Obj, line: number): RecordResult {
    // Copied calls of a turn wait for the line that closes it (see `held`).
    const payload = obj(rec.payload);
    const sub = str(rec.type) === 'event_msg' ? str(payload?.type) : undefined;
    const closesTurn = sub === 'task_complete' || sub === 'turn_aborted';
    const wasInBurst = this.inCopyBurst;
    const result = this.recordLine(rec, line);
    if (this.held.length && (closesTurn || sub === 'task_started' || str(rec.type) === 'session_meta' || (wasInBurst && !this.inCopyBurst))) {
      result.events = [...this.releaseHeld(closesTurn ? toIso(num(payload?.completed_at)) : undefined), ...result.events];
    }
    // A pause in the file: what the first own turn held so far was its own.
    if (wasInBurst && !this.inCopyBurst) result.events = [...this.settle(false), ...result.events];
    return result;
  }

  /**
   * Hand over the calls held from the file's first own turn (`unsettled`):
   * as the file's own, or as inherited ones, which are copies of calls made
   * at a time the file does not record. Those carry no time of their own,
   * only the latest they can have been made (their line, written when the
   * subagent was spawned), so totals per day leave them undated rather than
   * put them on the day of the spawn, which can be days after the call.
   */
  private settle(inherited: boolean): UsageEvent[] {
    const out = this.unsettled.map(({ event, lineTime }): UsageEvent => {
      if (!inherited) return event;
      const { timestamp: _lineTime, ...rest } = event;
      return defined({ ...rest, copied: true as const, latestTimestamp: lineTime });
    });
    this.unsettled = [];
    this.collecting = false;
    return out;
  }

  /**
   * Give the held copied calls their latest possible time and hand them
   * over: the end of their turn when the line closing it records one, else
   * the time of their own line, which is the moment of the fork. An end that
   * is not after the start (a damaged value) is not used.
   */
  private releaseHeld(turnEnd: string | undefined): UsageEvent[] {
    const out = this.held.map(({ event, lineTime }) => {
      const usable = turnEnd !== undefined && event.timestamp !== undefined && Date.parse(turnEnd) >= Date.parse(event.timestamp) - 1000;
      const latest = usable ? turnEnd : lineTime;
      return latest === undefined ? event : { ...event, latestTimestamp: latest };
    });
    this.held = [];
    return out;
  }

  private recordLine(rec: Obj, line: number): RecordResult {
    this.records++;
    const ts = str(rec.timestamp);
    const lineMs = ts === undefined ? NaN : Date.parse(ts);
    if (Number.isFinite(lineMs)) {
      if (this.lastLineMs !== undefined && lineMs - this.lastLineMs >= COPY_GAP_MS) this.inCopyBurst = false;
      this.lastLineMs = lineMs;
    }
    const base: Base = defined({ line, timestamp: ts });
    const type = str(rec.type);

    if (type === undefined) return this.legacyUntyped(rec, base);

    const payload = obj(rec.payload);
    // Older releases wrote response items bare, without the {type, payload} wrapper.
    if (!payload && RESPONSE_ITEM_FIELDS[type] && rec.payload === undefined) {
      return this.responseItem(rec, base, [], 'response_item:' + type);
    }
    const unknownFields = unknownKeys(rec, LINE_FIELDS);

    switch (type) {
      case 'session_meta':
        return this.sessionMeta(payload ?? {}, base, unknownFields);
      case 'turn_context':
        return this.turnContext(payload ?? {}, base, unknownFields);
      case 'response_item': {
        const r = this.responseItem(payload ?? {}, base, unknownFields, 'response_item:' + (str(payload?.type) ?? '<missing>'));
        if (r.status === 'unknown') r.events = r.events.map((e) => (e.kind === 'unknown' ? { ...e, raw: rec } : e));
        return r;
      }
      case 'compacted': {
        const p = payload ?? {};
        unknownFields.push(...unknownKeys(p, COMPACTED_FIELDS, 'payload.'));
        const events: SessionEvent[] = [defined({ kind: 'compaction' as const, ...base, summary: str(p.message) || undefined })];
        return { events, type, status: 'mapped', unknownFields };
      }
      case 'event_msg':
        return this.eventMsg(rec, payload ?? {}, base, unknownFields);
    }
    if (PASSTHROUGH_TYPES.has(type)) {
      return { events: [{ kind: 'meta', ...base, type, raw: rec }], type, status: 'passthrough', unknownFields };
    }
    return { events: [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
  }

  end(): SessionEvent[] {
    // A file that stops inside a copied turn (a fork made and never used,
    // whose source was mid-turn) still hands its copied calls over.
    return [...this.releaseHeld(undefined), ...this.settle(false)];
  }

  /** The 2025 layout: bare metadata on the first line, `record_type` state markers. */
  private legacyUntyped(rec: Obj, base: Base): RecordResult {
    if (str(rec.record_type) !== undefined) {
      const type = 'legacy:' + str(rec.record_type);
      return { events: [{ kind: 'meta', ...base, type, raw: rec }], type, status: 'passthrough' };
    }
    if (this.records === 1 && str(rec.id) && rec.timestamp !== undefined) {
      this.sessionId = str(rec.id);
      this.origin = this.sessionId;
      const git = obj(rec.git);
      const event = defined({
        kind: 'session_info' as const,
        ...base,
        timestamp: str(rec.timestamp),
        sessionId: this.sessionId,
        gitBranch: str(git?.branch),
        gitCommit: str(git?.commit_hash),
      });
      return { events: [event], type: 'legacy:session_meta', status: 'mapped', unknownFields: unknownKeys(rec, new Set(['id', 'timestamp', 'instructions', 'git'])) };
    }
    return { events: [{ kind: 'unknown', ...base, reason: 'unknown_record_type', raw: rec }], type: '<untyped>', status: 'unknown' };
  }

  private sessionMeta(p: Obj, base: Base, unknownFields: string[]): RecordResult {
    unknownFields.push(...unknownKeys(p, SESSION_META_FIELDS, 'payload.'));
    const id = str(p.id);
    if (id) {
      this.origin = id;
      this.metaIds.add(id);
      const started = toIso(p.timestamp);
      if (started) this.startOf.set(id, started);
    }
    // A session_meta opens another session's records: a turn start seen
    // before it belongs to the previous one.
    this.turnStart = undefined;
    this.turnIsOwn = false;
    if (this.sessionId !== undefined && id !== this.sessionId) {
      // A forked or resumed rollout repeats the metadata of the session it came from.
      return { events: [{ kind: 'meta', ...base, type: 'session_meta', raw: { type: 'session_meta', payload: p } }], type: 'session_meta', status: 'passthrough', unknownFields };
    }
    if (this.sessionId !== undefined) return { events: [], type: 'session_meta', status: 'mapped', unknownFields };
    this.sessionId = id;
    this.agentVersion = str(p.cli_version) ?? this.agentVersion;
    this.cwd = str(p.cwd);
    const git = obj(p.git);
    const source = p.source;
    const spawn = obj(obj(obj(source)?.subagent)?.thread_spawn);
    const parent = str(p.parent_thread_id) ?? str(spawn?.parent_thread_id);
    // A file that names its source (a fork, or a subagent started with some of
    // its parent's turns) may copy the source's records before its own, and a
    // subagent started with only its parent's last turns copies them without
    // the parent's session_meta (codex-rs/core/src/thread_rollout_truncation.rs
    // truncate_rollout_to_last_n_fork_turns at rust-v0.150.0 to 0.158.0 keeps
    // only items from a user message on). So until this file's own
    // thread_settings_applied, its lines are keyed as the source's; a copied
    // session_meta still names its own origin.
    const copiedFrom = str(p.forked_from_id) ?? parent;
    // A rollout that holds its history by reference (`history_base`) holds
    // no copies: every line in it is its own session's, keyed and dated as
    // such. The referenced history is read from its own file (`readRollout`).
    const historyBase = p.history_base;
    if (historyBase !== undefined && historyBase !== null) {
      this.historyBase = historyBase;
      this.historyBaseRecord = this.records;
      this.historyBaseLine = base.line;
      if (copiedFrom && copiedFrom !== id) this.source = copiedFrom;
    } else if (copiedFrom && copiedFrom !== id) this.origin = this.source = copiedFrom;
    // When this session came to be, for `ownTurn`: the time its metadata
    // carries. The first line's stamp will not do: a file is first written
    // at its first flush, which can be well after the session was created
    // and after its first turn began.
    const metaTime = Date.parse(str(p.timestamp) ?? '');
    this.createdMs = Number.isFinite(metaTime) ? metaTime : undefined;
    let subagent: SubagentInfo | undefined;
    if (parent || obj(source)?.subagent !== undefined) {
      subagent = defined({
        type: str(spawn?.agent_role) ?? str(p.agent_role) ?? str(spawn?.agent_nickname) ?? str(p.agent_nickname) ?? str(obj(obj(source)?.subagent)?.other),
        description: str(spawn?.agent_path) ?? str(p.agent_path),
        depth: num(spawn?.depth),
      });
    }
    const event = defined({
      kind: 'session_info' as const,
      ...base,
      timestamp: str(p.timestamp) ?? base.timestamp,
      sessionId: id ?? this.ref.id,
      cwd: this.cwd,
      gitBranch: str(git?.branch),
      gitCommit: str(git?.commit_hash),
      agentVersion: this.agentVersion,
      origin: str(p.originator) ?? str(source),
      parentSessionId: parent,
      subagent,
    });
    return { events: [event], type: 'session_meta', status: 'mapped', unknownFields };
  }

  private turnContext(p: Obj, base: Base, unknownFields: string[]): RecordResult {
    unknownFields.push(...unknownKeys(p, TURN_CONTEXT_FIELDS, 'payload.'));
    const events: SessionEvent[] = [];
    const model = str(p.model);
    const cwd = str(p.cwd);
    const changed: { model?: string; cwd?: string } = {};
    if (model && model !== this.model) changed.model = this.model = model;
    if (cwd && cwd !== this.cwd) changed.cwd = this.cwd = cwd;
    if (Object.keys(changed).length) events.push({ kind: 'session_info', ...base, ...changed });
    events.push({ kind: 'meta', ...base, type: 'turn_context', raw: p });
    return { events, type: 'turn_context', status: 'mapped', unknownFields };
  }

  private responseItem(p: Obj, base0: Base, unknownFields: string[], type: string): RecordResult {
    const itemType = str(p.type) ?? '<missing>';
    const known = RESPONSE_ITEM_FIELDS[itemType];
    const base: Base = defined({ ...base0, recordId: str(p.id) });
    if (!known) {
      return { events: [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: p }], type, status: 'unknown' };
    }
    unknownFields.push(...unknownKeys(p, known, 'payload.'));
    const events: SessionEvent[] = [];
    switch (itemType) {
      case 'message': {
        const { texts, attachments, unknownParts } = parts(p.content);
        unknownFields.push(...unknownParts.map((t) => 'content:' + t));
        const roleRaw = str(p.role);
        const role: Role = roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'developer' || roleRaw === 'system' ? roleRaw : 'user';
        events.push(defined({
          kind: 'message' as const,
          ...base,
          role,
          text: texts.join('\n'),
          model: role === 'assistant' ? this.model : undefined,
          injected: role === 'developer' || role === 'system' || (role === 'user' && looksInjected(texts)) || undefined,
          attachments: attachments.length ? attachments : undefined,
        }));
        break;
      }
      case 'agent_message': {
        // A message from another agent in a multi-agent run, delivered to this one.
        const { texts, attachments } = parts(p.content);
        events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text: texts.join('\n'), injected: true, attachments: attachments.length ? attachments : undefined }));
        break;
      }
      case 'reasoning': {
        const texts: string[] = [];
        for (const s of arr(p.summary) ?? []) if (isObj(s) && str(s.text) !== undefined) texts.push(str(s.text)!);
        for (const c of arr(p.content) ?? []) if (isObj(c) && str(c.text) !== undefined) texts.push(str(c.text)!);
        events.push(defined({ kind: 'reasoning' as const, ...base, text: texts.join('\n'), encrypted: str(p.encrypted_content) ? true : undefined }));
        break;
      }
      case 'function_call': {
        const callId = str(p.call_id) ?? str(p.id) ?? this.syntheticId();
        const name = str(p.name) ?? '';
        const args = p.arguments;
        const input = typeof args === 'string' ? (tryJson(args) ?? args) : args;
        const namespace = str(p.namespace);
        this.toolNames.set(callId, name);
        events.push(defined({ kind: 'tool_call' as const, ...base, callId, name, input, toolType: namespace ? 'mcp' : 'function', namespace }));
        break;
      }
      case 'custom_tool_call': {
        const callId = str(p.call_id) ?? str(p.id) ?? this.syntheticId();
        const name = str(p.name) ?? '';
        this.toolNames.set(callId, name);
        events.push({ kind: 'tool_call', ...base, callId, name, input: p.input, toolType: 'custom' });
        break;
      }
      case 'local_shell_call': {
        const callId = str(p.call_id) ?? str(p.id) ?? this.syntheticId();
        this.toolNames.set(callId, 'local_shell');
        events.push({ kind: 'tool_call', ...base, callId, name: 'local_shell', input: p.action, toolType: 'local_shell' });
        break;
      }
      case 'web_search_call': {
        // Run by the model provider; no separate result item is written.
        const callId = str(p.id) ?? this.syntheticId();
        events.push({ kind: 'tool_call', ...base, callId, name: 'web_search', input: p.action, toolType: 'web_search' });
        break;
      }
      case 'tool_search_call': {
        const callId = str(p.call_id) ?? str(p.id) ?? this.syntheticId();
        this.toolNames.set(callId, 'tool_search');
        events.push({ kind: 'tool_call', ...base, callId, name: 'tool_search', input: p.arguments, toolType: 'tool_search' });
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'tool_search_output': {
        const callId = str(p.call_id) ?? '';
        const name = this.toolNames.get(callId);
        let output = '';
        let attachments: Attachment[] = [];
        let details: unknown;
        let isError: boolean | undefined;
        if (itemType === 'tool_search_output') {
          details = p.tools;
          output = (arr(p.tools) ?? []).map((t) => str(obj(t)?.name) ?? '').filter(Boolean).join('\n');
        } else if (typeof p.output === 'string') {
          // Older releases wrapped shell output as JSON: {"output": "...", "metadata": {"exit_code": 0}}.
          const parsed = obj(tryJson(p.output));
          if (parsed && typeof parsed.output === 'string') {
            output = parsed.output;
            details = parsed.metadata;
            const code = num(obj(parsed.metadata)?.exit_code);
            if (code !== undefined) isError = code !== 0;
          } else output = p.output;
        } else if (isObj(p.output)) {
          const o = p.output;
          const r = parts(o.content);
          output = typeof o.content === 'string' ? o.content : r.texts.join('\n');
          attachments = r.attachments;
          if (typeof o.success === 'boolean') isError = !o.success;
        } else {
          const r = parts(p.output);
          output = r.texts.join('\n');
          attachments = r.attachments;
          unknownFields.push(...r.unknownParts.map((t) => 'output:' + t));
        }
        events.push(defined({
          kind: 'tool_result' as const,
          ...base,
          callId,
          name,
          output,
          isError,
          attachments: attachments.length ? attachments : undefined,
          orphan: name === undefined || undefined,
          details,
        }));
        break;
      }
      case 'compaction':
        events.push({ kind: 'compaction', ...base, trigger: 'remote' });
        break;
    }
    return { events, type, status: 'mapped', unknownFields };
  }

  private eventMsg(rec: Obj, p: Obj, base: Base, unknownFields: string[]): RecordResult {
    const sub = str(p.type) ?? '<missing>';
    const type = 'event_msg:' + sub;
    if (!(sub in EVENT_MSG_TYPES)) {
      return { events: [{ kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
    }
    const known = EVENT_MSG_TYPES[sub];
    if (known) unknownFields.push(...unknownKeys(p, known, 'payload.'));
    const events: SessionEvent[] = [];
    switch (sub) {
      case 'token_count': {
        const info = obj(p.info);
        if (info) {
          unknownFields.push(...unknownKeys(info, TOKEN_INFO_FIELDS, 'payload.info.'));
          for (const k of ['total_token_usage', 'last_token_usage']) {
            const u = obj(info[k]);
            if (u) {
              unknownFields.push(...unknownKeys(u, TOKEN_USAGE_FIELDS, `payload.info.${k}.`));
              checkTypes(u, [...TOKEN_USAGE_FIELDS], isNum, `payload.info.${k}.`, unknownFields);
            } else if (k in info) unknownFields.push(`payload.info.${k}:type`);
          }
          if (!obj(info.total_token_usage)) {
            // Usage is present but not where it used to be: the tokens would be lost silently.
            events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type, raw: rec, detail: 'token_count info without total_token_usage' });
            return { events, type, status: 'unknown', unknownFields };
          }
          // Codex's counts are sums of what the provider reported and are
          // never below zero. A negative one is a damaged line, and passed on
          // it would lower one total and raise another (cached tokens are
          // taken out of input). The record is kept whole as unknown.
          for (const k of ['total_token_usage', 'last_token_usage']) {
            const u = obj(info[k]);
            if (u && [...TOKEN_USAGE_FIELDS].some((f) => (num(u[f]) ?? 0) < 0)) {
              events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type, raw: rec, detail: `token_count with a negative count in ${k}` });
              return { events, type, status: 'unknown', unknownFields };
            }
          }
        } else if (p.info !== null && p.info !== undefined) unknownFields.push('payload.info:type');
        const usage = this.tokenCount(p);
        if (usage) {
          const total = obj(obj(p.info)?.total_token_usage);
          const when = this.callTime(base.timestamp);
          const event: UsageEvent = defined({
            kind: 'usage' as const,
            ...base,
            ...when,
            model: this.model,
            usage,
            dedupeKey: this.usageKey(total),
            dedupeOwner: this.origin ?? this.sessionId ?? this.ref.id,
            lineage: [this.sessionId ?? this.ref.id, ...(this.source !== undefined ? [this.source] : [])],
          });
          // A copy dated by its turn's start waits for the turn's end; one
          // dated by its origin session's start has no turn to wait for, and
          // the latest it can have been made is the fork itself (this line).
          if (when.copied && when.timestamp === undefined) {
            // Inherited with nothing that says when it was made: no time, only the latest it can be.
            const { timestamp: _lineTime, ...rest } = event;
            events.push(defined({ ...rest, latestTimestamp: base.timestamp }));
          } else if (when.copied && this.turnStart !== undefined) this.held.push({ event, lineTime: base.timestamp });
          else if (this.collecting && this.turnIsOwn && this.origin !== this.sessionId) this.unsettled.push({ event, lineTime: base.timestamp });
          else events.push(when.copied && base.timestamp !== undefined ? { ...event, latestTimestamp: base.timestamp } : event);
          return { events, type, status: 'mapped', unknownFields };
        }
        // Rate-limit only update, or a repeat of the previous totals.
        events.push({ kind: 'meta', ...base, type, raw: rec });
        return { events, type, status: 'mapped', unknownFields };
      }
      case 'task_started':
        // Unix seconds; kept by a fork's copy of this line, unlike the line's
        // own timestamp (see "Date of a copied call" in the header). A turn
        // with no start recorded must not inherit the previous turn's.
        this.turnStart = (num(p.started_at) ?? 0) > 0 ? toIso(num(p.started_at)) : undefined;
        if (this.turnStart !== undefined) this.turnTimesSeen = true;
        this.ownTurn(num(p.started_at));
        if (this.turnIsOwn) {
          // The same turn starting a second time, with nothing closing it in
          // between: what lay between the two start lines was inherited.
          const again = this.ownStarts > 0 && num(p.started_at) === this.firstOwnStart && this.collecting;
          events.push(...this.settle(again));
          if (this.ownStarts++ === 0) {
            this.firstOwnStart = num(p.started_at);
            this.firstOwnTurnId = str(p.turn_id);
            // Only where copies can lie at all: a file that names a source, still in its first burst.
            this.collecting = this.inCopyBurst && this.origin !== this.sessionId;
          }
        }
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'start' as const, turnId: str(p.turn_id) }));
        break;
      case 'task_complete': {
        events.push(...this.settleAtTurnEnd(p));
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'end' as const, turnId: str(p.turn_id), durationMs: num(p.duration_ms) }));
        const err = obj(p.error);
        if (err) events.push(defined({ kind: 'agent_error' as const, ...base, message: str(err.message) ?? 'turn failed', code: str(err.codex_error_info) }));
        break;
      }
      case 'turn_aborted':
        events.push(...this.settleAtTurnEnd(p));
        events.push(defined({ kind: 'turn' as const, ...base, phase: 'aborted' as const, turnId: str(p.turn_id), durationMs: num(p.duration_ms), reason: str(p.reason) }));
        break;
      case 'thread_settings_applied': {
        // Every session writes this line naming itself: when a setting
        // changes, on each resume, and, in a fork, right after the copied
        // records. A fork copies its source's settings lines with the rest,
        // so the line says whose records follow (`origin`), and only one
        // naming this file's own session says the copies are over. Taking
        // any known id for that ended the burst at the first settings line
        // the source had written, and every copied call after it was dated
        // at the fork time again.
        const threadId = str(p.thread_id);
        if (threadId && this.metaIds.has(threadId)) {
          // A turn start belongs to the session whose turn it is. A settings
          // line in the middle of a turn (a steer) names the same session
          // and must leave the turn's start in place for its later calls.
          if (threadId !== this.origin) this.turnStart = undefined;
          this.origin = threadId;
          if (threadId === this.sessionId) {
            // The file's own settings line closes what it inherited: calls held
            // from before it, inside a first own turn, were inherited ones.
            events.push(...this.settle(true));
            this.inCopyBurst = false;
          }
        }
        // Newer releases announce the model here, sometimes before any turn_context.
        const model = str(obj(p.thread_settings)?.model);
        if (model && model !== this.model) {
          this.model = model;
          events.push({ kind: 'session_info', ...base, model });
        }
        events.push({ kind: 'meta', ...base, type, raw: rec });
        break;
      }
      case 'error':
      case 'stream_error':
        events.push(defined({ kind: 'agent_error' as const, ...base, message: str(p.message) ?? sub, code: str(p.codex_error_info) ?? sub }));
        break;
      default:
        events.push({ kind: 'meta', ...base, type, raw: rec });
        return { events, type, status: 'passthrough', unknownFields };
    }
    return { events, type, status: 'mapped', unknownFields };
  }

  /**
   * Usage of the latest model call. Codex repeats a token_count event with
   * unchanged totals when only rate limits change; those are skipped. When
   * `last_token_usage` is missing, the delta of the running totals is used.
   */
  private tokenCount(p: Obj): TokenUsage | undefined {
    const info = obj(p.info);
    const total = obj(info?.total_token_usage);
    if (!info || !total) return undefined;
    const key = JSON.stringify(total);
    if (key === this.lastTotal) return undefined;
    this.lastTotal = key;
    let last = obj(info.last_token_usage);
    if (!last) {
      const prev = this.prevTotal;
      last = {};
      for (const k of ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens']) {
        last[k] = Math.max(0, (num(total[k]) ?? 0) - (num(prev?.[k]) ?? 0));
      }
    }
    this.prevTotal = total;
    // Not a model call: when the context window overflows Codex sets the
    // running totals to the window size with every other count at zero and
    // writes that as a token_count whose last usage is all zeros but
    // `total_tokens` (protocol.rs TokenUsageInfo::fill_to_context_window at
    // rust-v0.158.0). A real call always sends input. The totals are still
    // remembered above, since the next call counts on from them.
    if (!['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'].some((k) => (num(last![k]) ?? 0) > 0)) return undefined;
    // Codex input_tokens includes cached (and cache-write) tokens; the schema counts them apart.
    const cached = num(last.cached_input_tokens) ?? 0;
    const written = num(last.cache_write_input_tokens) ?? 0;
    return defined({
      input: Math.max(0, (num(last.input_tokens) ?? 0) - cached - written),
      output: num(last.output_tokens) ?? 0,
      cacheRead: cached,
      cacheWrite: written,
      reasoning: num(last.reasoning_output_tokens),
    });
  }

  /**
   * The dedupe key of one model call: the session that made it (`origin`)
   * and the running totals after it. Codex forks copy the parent's
   * token_count lines verbatim but re-stamp their times (rollout/src/
   * recorder.rs writes every line with the time of writing; core/src/session/
   * mod.rs record_initial_history persists the copied items), so neither the
   * file's own session id nor the timestamp can be in the key. Within one
   * session the totals only grow: every call adds tokens, a recount that
   * changes nothing repeats the totals and is skipped as a repeat, so two
   * calls never share them. The numbers are read field by field in a fixed
   * order rather than as the JSON text, so a copy written by a newer release
   * with an extra field still matches.
   */
  private usageKey(total: Obj | undefined): string {
    const totals = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens']
      .map((k) => num(total?.[k]) ?? '')
      .join(',');
    return `codex:${this.origin ?? this.sessionId ?? this.ref.id}:${totals}`;
  }

  /**
   * A line that closes a turn settles the held calls as the file's own when
   * the turn it closes is the file's first own one: it ended after the
   * session was created, or, where no end time is recorded, it carries that
   * turn's id. The end of an inherited turn (it ended before the session
   * existed) settles nothing.
   */
  private settleAtTurnEnd(p: Obj): UsageEvent[] {
    if (!this.unsettled.length) return [];
    const ended = num(p.completed_at);
    const own = ended !== undefined && ended > 0
      ? this.createdMs !== undefined && ended * 1000 > this.createdMs + 999
      : this.firstOwnTurnId !== undefined && str(p.turn_id) === this.firstOwnTurnId;
    return own ? this.settle(false) : [];
  }

  /** Whether the release that wrote this file records turn times (`started_at`, `completed_at`: from 0.119.0), by its `cli_version`. */
  private recordsTurnTimes(): boolean {
    const m = /^(\d+)\.(\d+)\./.exec(this.agentVersion ?? '');
    return m !== null && (Number(m[1]) > 0 || Number(m[2]) >= 119);
  }

  /**
   * The time of the model call a token_count line records. The file's own
   * calls: the line's time. Calls copied from another session (the origin is
   * not this file's session, and the line is in the copy burst at the start
   * of the file): the line's time is the moment of the fork, so the turn's
   * start, else the origin session's start, both of which the copy keeps;
   * such an event is marked `copied`, because its time is not a moment of
   * this session. A copy that keeps neither is one with no time (from 0.119)
   * or, before that, stays at the line time, unmarked.
   * See "Date of a copied call" in the header.
   */
  private callTime(lineTime: string | undefined): { timestamp?: string; copied?: true } {
    const own = defined({ timestamp: lineTime });
    if (this.origin === undefined || this.sessionId === undefined || this.origin === this.sessionId) return own;
    // A turn that began after this session was created is its own (`ownTurn`):
    // the line's time stands, whoever the key says made the call.
    if (this.turnIsOwn) return own;
    // Past the burst the line was written when the call was made.
    if (!this.inCopyBurst) return own;
    const kept = this.turnStart ?? this.startOf.get(this.origin);
    if (kept !== undefined) return { timestamp: kept, copied: true };
    // A call in the copied burst with no turn start and no origin metadata
    // (the first turn a subagent inherits has lost its start line). From
    // 0.119 every turn records its start, so a call without one here is an
    // inherited one, made at a time the file does not record. Before 0.119
    // nothing separates it from the file's own first call: the line stands.
    return this.turnTimesSeen || this.recordsTurnTimes() ? { copied: true } : own;
  }

  /**
   * Whether the turn that starts here is this file's own, decided by when it
   * started (header, "Own turns"): at or after the file's own session was
   * created. `started_at` is in whole seconds, rounded down, and the
   * creation time is exact, so a turn counts as begun up to a second after
   * its recorded start. A turn with no recorded start says nothing.
   */
  private ownTurn(startedAt: number | undefined): void {
    this.turnIsOwn = startedAt !== undefined && startedAt > 0 && this.createdMs !== undefined && startedAt * 1000 + 999 >= this.createdMs;
  }

  private syntheticId(): string {
    return `codex-synthetic-${++this.syntheticIds}`;
  }
}

function parts(content: unknown): { texts: string[]; attachments: Attachment[]; unknownParts: string[] } {
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  const unknownParts: string[] = [];
  if (typeof content === 'string') return { texts: [content], attachments, unknownParts };
  for (const c of arr(content) ?? []) {
    if (!isObj(c)) continue;
    const t = str(c.type) ?? '<missing>';
    if (!CONTENT_TYPES.has(t)) unknownParts.push(t);
    if (t === 'input_text' || t === 'output_text') texts.push(str(c.text) ?? '');
    else if (t === 'refusal') texts.push(str(c.refusal) ?? '');
    else if (t === 'input_image') {
      const url = str(c.image_url);
      attachments.push(defined({ type: 'image' as const, source: url && !url.startsWith('data:') ? url : undefined, mediaType: url?.startsWith('data:') ? url.slice(5, url.indexOf(';')) || undefined : undefined }));
    } else if (str(c.text) !== undefined) texts.push(str(c.text)!);
  }
  return { texts, attachments, unknownParts };
}
