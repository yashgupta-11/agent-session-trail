import { OPENCODE_CATALOG } from './opencode-catalog.js';
import { findOpenCode, openCodeClaims, openCodeFingerprint, openCodeRefFor, openCodeSniff, type Flavor } from './opencode-find.js';
import { readOpenCode } from './opencode-read.js';
import type { Adapter } from './types.js';

/**
 * OpenCode (anomalyco/opencode, formerly sst/opencode). All three storage eras
 * in one data folder: legacy JSON files (before 1.2), v1 SQLite and v2 SQLite,
 * read so that each message appears once (see opencode-read.ts). Database:
 * `$OPENCODE_DB` (absolute or relative to the data folder), else
 * `opencode.db`, plus channel databases `opencode-<channel>.db`.
 */
export const OPENCODE: Flavor = {
  agent: 'opencode',
  app: 'opencode',
  dataDir: (o) => o.opencodeDataDir,
  dbEnv: 'OPENCODE_DB',
  mainDb: 'opencode.db',
  channelDb: /^opencode-[A-Za-z0-9._-]+\.db$/,
  catalog: OPENCODE_CATALOG,
  // Release publish times on github.com/anomalyco/opencode, each checked to contain its commit:
  // - v1.3.16 (2026-04-06T03:45:09Z) first carries 280eb16e "fix: ensure reasoning tokens arent double counted"
  //   (getUsage `output: outputTokens` became `outputTokens - reasoningTokens`); v1.3.15 does not.
  // - v1.3.4 (2026-03-29T01:01:07Z) first carries c33d9996 "feat: AI SDK v6 support"; v1.3.3 pinned AI SDK v5.
  // - v1.3.4 and v1.3.5 kept the v5-era `excludesCachedTokens` test (input left as reported when the provider
  //   metadata is Anthropic's or Bedrock's), but AI SDK v6 reports their input with cache in it; 72c77d0e fixed
  //   it, first released in v1.3.6 (2026-03-29T18:02:43Z).
  // - v1.0.62 (2025-11-13T00:13:31Z) first carries c8bda598 "correct cache cost for OpenRouter and other
  //   OpenAI-compatible providers", which added `excludesCachedTokens` and subtracted cache from every other
  //   provider's input; through v1.0.61 getUsage stored `input: inputTokens` as reported.
  tokenRule: {
    netInput: { from: { at: Date.parse('2025-11-13T00:13:31Z'), version: '1.0.62' }, exceptProviders: new Set(['anthropic', 'amazon-bedrock']) },
    outputNet: { at: Date.parse('2026-04-06T03:45:09Z'), version: '1.3.16' },
    aiSdk6: { at: Date.parse('2026-03-29T01:01:07Z'), version: '1.3.4' },
    grossInput: {
      from: { at: Date.parse('2026-03-29T01:01:07Z'), version: '1.3.4' },
      until: { at: Date.parse('2026-03-29T18:02:43Z'), version: '1.3.6' },
      providers: new Set(['anthropic', 'amazon-bedrock']),
    },
  },
};

export const opencode: Adapter = {
  agent: 'opencode',
  find: (options) => findOpenCode(OPENCODE, options),
  refFor: (path) => openCodeRefFor(OPENCODE, path),
  read: (ref, ctx) => readOpenCode(OPENCODE, ref, ctx),
  fingerprint: openCodeFingerprint,
  claims: (path) => openCodeClaims(OPENCODE, path),
  sniff: openCodeSniff,
};
