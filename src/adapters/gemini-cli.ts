import { fileFingerprint } from '../fsutil.js';
import { findGemini, geminiClaims, geminiCwdResolver, geminiRefFor, geminiSniff } from './gemini-find.js';
import { readConversationFile, readConversationJsonl } from './gemini-replay.js';
import type { Adapter } from './types.js';

/**
 * Gemini CLI (google-gemini/gemini-cli, read at 52ea5bea, 0.73.0-nightly).
 *
 * Sessions: `<home>/.gemini/tmp/<project>/chats/session-<time>-<shortId>.jsonl`
 * (an event log since 2026-04; see gemini-replay.ts for the replay rules),
 * legacy whole-JSON `session-*.json` with the same ConversationRecord shape,
 * and subagents at `chats/<parentSessionId>/<sessionId>.jsonl`. `<project>`
 * is a slug from `projects.json` or, before slugs, the SHA-256 of the path;
 * both map back to the cwd (gemini-find.ts). The file has no CLI version,
 * so drift reports fall under version "unknown".
 *
 * `line`: 1-based JSONL line; for a legacy `.json`, the 1-based ordinal of
 * the record in read order (1 the document, 2 + i its `messages[i]`).
 */
export const geminiCli: Adapter = {
  agent: 'gemini-cli',
  find: findGemini,
  refFor: geminiRefFor,
  async *read(ref, ctx) {
    const opts = { agent: 'gemini-cli' as const, ref, cwdFor: await geminiCwdResolver(ref) };
    yield* ref.file.endsWith('.json') ? readConversationFile(ref, ctx, opts) : readConversationJsonl(ref, ctx, opts);
  },
  fingerprint: fileFingerprint,
  claims: geminiClaims,
  sniff: geminiSniff,
};
