/**
 * Cursor (closed source, no documentation of its local storage). Everything
 * here comes from two open parsers, read at pinned commits:
 * codeburn (getagentseal/codeburn 60f2bee6: src/providers/cursor.ts,
 * src/providers/cursor-agent.ts, src/editor-data-dir.ts, their tests and
 * docs/providers/cursor*.md) and jazzyalex/agent-sessions (a Swift app, at
 * 387c34ad: AgentSessions/Cursor/CursorChatMetaReader.swift,
 * AgentSessions/Services/CursorSessionDiscovery.swift,
 * CursorSessionParser.swift and fixtures, docs/guides/
 * cursor-agent-local-history.html). The adapter has not been run against a
 * real Cursor file yet; it is tested on hand-made files of the shapes those
 * parsers read. Claims name their source file;
 * anything else is marked "Inference".
 *
 * Two stores, one adapter (folders in cursor-find.ts):
 *
 * 1. IDE conversations (cursor-ide.ts): the global SQLite
 *    `<user dir>/User/globalStorage/state.vscdb`, table
 *    `cursorDiskKV(key, value)`. `composerData:<composerId>` is one
 *    conversation's header and `bubbleId:<composerId>:<bubbleId>` one
 *    message: `type` 1 user, 2 assistant, `text`, `createdAt`, `requestId`,
 *    `modelInfo.modelName`, `codeBlocks`, `tokenCount {inputTokens,
 *    outputTokens}` (codeburn cursor.ts L343-358). A ref is one conversation
 *    (`file` = the database, `id` = the composer id); a bare database path
 *    (`id` "*") reads them all. Records and `line`: the 1-based ordinal of
 *    the row in read order (the composer row, then its bubbles). The cwd is
 *    not on the bubble: it comes from the workspace whose
 *    `workspaceStorage/<hash>/state.vscdb` lists the composer (codeburn
 *    cursor.ts L104-120). Subagent conversations carry `subagentInfo`
 *    (codeburn cursor.ts L504); their parent conversation is not resolved,
 *    since only `subagentInfo.parentRequestId` (a request, not a
 *    conversation) is known and finding it would scan every bubble. The
 *    agent stream (`agentKv:blob:*` rows, codeburn cursor.ts L360-378) is
 *    keyed by content, not by conversation, and is not read.
 *    Inference: `toolFormerData` (tool calls and results), `thinking`,
 *    `name` (title), `modelConfig.modelName`, `lastUpdatedAt`, `_v` (shown
 *    as the agent version `composerData-v<n>`), the bubble order list
 *    `fullConversationHeadersOnly`, and bubbles kept inline in older
 *    builds' `composerData.conversation`. Agent sessions reports that some
 *    IDE chats keep their bodies only in protobuf blobs (cursor-agent-local-
 *    history.html); those bubbles read with empty text.
 *
 * 2. Agent CLI and Agents Window (cursor-cli.ts): JSONL transcripts
 *    `{role, message: {content}}` with `text` and `tool_use` blocks and
 *    `turn_ended` lines (codeburn cursor-agent.ts L262-337), legacy `.txt`
 *    transcripts, and `chats/<hash>/<id>/store.db`. A store is read for
 *    title, model and start time when its session has a transcript, and as
 *    the session itself when it has none: its JSON message blobs are read;
 *    its protobuf blobs (conversation roots holding the message order and
 *    the workspace URI) are kept as `meta` with id and size, not decoded.
 *    cwd: the transcript's project slug, confirmed against the MD5 folder
 *    names under `chats/` (cursor-find.ts cwdFromSlug).
 *
 * Usage, plainly: Cursor stores no usable token counts on disk today.
 * Current builds leave every bubble's `tokenCount` at `{0, 0}` ("Cursor
 * leaves the per-bubble tokenCount at {0,0} on current builds", codeburn
 * cursor.ts L490-495; "no bubble carries a real tokenCount", codeburn
 * docs/providers/cursor.md), and the CLI's transcripts and stores hold none
 * at all (codeburn docs/providers/cursor-agent.md). So a usage event is
 * emitted only for a bubble whose count is above zero (older builds wrote
 * real ones: codeburn's test "skips the meter when any bubble carries real
 * tokenCounts"), one per assistant bubble with counts, dedupe key
 * `cursor:<composerId>:<bubbleId>`. A user bubble's counts join the reply
 * that follows in the same request (Inference: prompt and reply bubbles
 * of one request describe one model call), so one request is one call. Nothing is estimated from text length (codeburn does that;
 * here a guess would read as a measurement). Cache reads and writes are not
 * recorded, so `cacheRead` and `cacheWrite` are 0 and `input` is Cursor's
 * `inputTokens` as written (Inference: it may include cached tokens).
 * `composerData.promptTokenBreakdown` and `contextTokensUsed` are a context
 * meter snapshot, not per-call usage (codeburn cursor.ts L490-495), and
 * stay in the composer's `meta` event. No cost: Cursor records none locally.
 * Every session without a nonzero count says so with `usageRecorded: false`
 * (a closing `session_info` for IDE conversations, the opening one for CLI
 * sessions), which `Session.usageRecorded` and doctor's
 * `sessionsWithoutUsage` carry, so zero tokens never reads as free. Exact
 * usage lives only in Cursor's account (its usage export or Admin API,
 * codeburn docs/providers/cursor.md).
 *
 * Fingerprint (usage cache): a database adds its `-wal`. An IDE conversation
 * shares `state.vscdb` with every other, and no stat shows which one
 * changed (a per-conversation stamp would mean reading content, which
 * fingerprints must not), so the whole database's size and mtimes key every
 * conversation: a write to any chat rereads all Cursor chats. Coarse, never
 * stale. Transcripts use their own file; stores their database and WAL.
 */
import { fileFingerprint, pathsFingerprint } from '../fsutil.js';
import type { SessionRef } from '../schema.js';
import { readLegacyText, readStore, readTranscript } from './cursor-cli.js';
import { cursorClaims, cursorRefFor, cursorSniff, findCursor } from './cursor-find.js';
import { readIde } from './cursor-ide.js';
import type { Adapter } from './types.js';

type Kind = 'ide' | 'store' | 'text' | 'jsonl';
const kindOf = (ref: SessionRef): Kind =>
  ref.file.endsWith('.vscdb') ? 'ide' : ref.file.endsWith('.db') ? 'store' : ref.file.endsWith('.txt') ? 'text' : 'jsonl';

export const cursor: Adapter = {
  agent: 'cursor',
  find: findCursor,
  refFor: cursorRefFor,
  read: (ref, ctx) => {
    switch (kindOf(ref)) {
      case 'ide':
        return readIde(ref, ctx);
      case 'store':
        return readStore(ref, ctx);
      case 'text':
        return readLegacyText(ref, ctx);
      default:
        return readTranscript(ref, ctx);
    }
  },
  fingerprint: (ref) => {
    const k = kindOf(ref);
    return k === 'ide' || k === 'store' ? pathsFingerprint([ref.file, ref.file + '-wal']) : fileFingerprint(ref);
  },
  claims: cursorClaims,
  sniff: cursorSniff,
};
