import { KILO_CATALOG } from './opencode-catalog.js';
import { findOpenCode, openCodeClaims, openCodeFingerprint, openCodeRefFor, type Flavor } from './opencode-find.js';
import { readOpenCode } from './opencode-read.js';
import { KILO_CODE_CATALOG } from './roo-catalog.js';
import { findRooTasks, isTaskFolderRef, isTaskPath, rooClaims, rooFingerprint, rooRefFor, type RooFlavor } from './roo-find.js';
import { readRooTask } from './roo-read.js';
import type { Adapter } from './types.js';

/**
 * Kilo (Kilo-Org/kilocode, the current CLI and editor extensions), a fork of
 * OpenCode on the v1 SQLite schema plus its own tables (`todo`,
 * `session_input`, `session_context_epoch`) and a `session_message` table.
 * The OpenCode reader serves it with Kilo's paths and catalogue. Database:
 * `$KILO_DB` (absolute or relative to the data folder), else `kilo.db`, plus
 * channel databases `kilo-<channel>.db` and the `opencode-<channel>.db` Kilo
 * falls back to in its own folder. Assistant rows without a `time` object are
 * kept (dated by the row's `time_created`).
 */
export const KILO: Flavor = {
  agent: 'kilo',
  app: 'kilo',
  dataDir: (o) => o.kiloDataDir,
  dbEnv: 'KILO_DB',
  mainDb: 'kilo.db',
  channelDb: /^(kilo|opencode)-[A-Za-z0-9._-]+\.db$/,
  catalog: KILO_CATALOG,
  // Kilo merges OpenCode releases into its own. It took OpenCode 1.3.4 (AI SDK v6) and 1.3.6 (the Anthropic and
  // Bedrock input fix) in the same release, v7.2.5 (published 2026-04-13T22:33:39Z; v7.2.4 still pinned ai 5.0.124),
  // so no Kilo release stored input with cache in it. The reasoning fix (OpenCode 280eb16e, `output: outputTokens -
  // reasoningTokens`) reached Kilo in v7.2.6 (published 2026-04-14T15:19:29Z; packages/opencode/src/session/session.ts
  // at Kilo 4f54b94 has it, v7.2.5 does not contain the commit).
  tokenRule: {
    outputNet: { at: Date.parse('2026-04-14T15:19:29Z'), version: '7.2.6' },
    aiSdk6: { at: Date.parse('2026-04-13T22:33:39Z'), version: '7.2.5' },
  },
};

/**
 * The legacy Kilo Code extension (4.x and 5.x, Kilo-Org/kilocode-legacy,
 * last tag v5.16.2), a Roo Code fork with Roo's task folders under
 * `globalStorage/kilocode.kilo-code` (or `kilo-code.customStoragePath`),
 * read by the Roo reader with Kilo's catalogue and cut-over date.
 *
 * It is the same product as current Kilo, so it shares the `kilo` agent id,
 * as Cline's classic and SDK formats share `cline`: current Kilo's own
 * extension imports these tasks into its database
 * (packages/kilo-vscode/src/legacy-migration in Kilo-Org/kilocode) as
 * sessions `ses_migrated_<hash>` whose assistant messages carry zero tokens
 * and model `legacy`, so usage comes from the task folders only and is not
 * counted twice. Kilo Code never wrote `history_item.json`; its task list is
 * in VS Code globalState.
 */
export const KILO_CODE: RooFlavor = {
  agent: 'kilo',
  extensionIds: ['kilocode.kilo-code'],
  settingKeys: ['kilo-code.customStoragePath'],
  storageDirs: (o) => o.kiloCodeStorageDirs,
  catalog: KILO_CODE_CATALOG,
  // Kilo Code 4.119.0 took Roo's change that made `tokensIn` include cache (tag commit 2025-11-12T18:03:51Z).
  grossFrom: Date.parse('2025-11-12T18:03:51Z'),
  // Kilo Code v4.82.0 took Roo's openai-native input fix (tag commit 2025-08-18T23:23:27Z; v4.81.0 still sent the uncached count).
  openAiNativeFixedFrom: Date.parse('2025-08-18T23:23:27Z'),
};

export const kilo: Adapter = {
  agent: 'kilo',
  async *find(options) {
    yield* findOpenCode(KILO, options);
    yield* findRooTasks(KILO_CODE, options);
  },
  // A task folder or task file is read as legacy Kilo Code wherever it lies (the caller named the agent, or
  // the path is under Kilo Code's storage); anything else is an OpenCode-format session.
  refFor: (path) => (rooClaims(KILO_CODE, path) || isTaskPath(path) ? rooRefFor(KILO_CODE, path) : openCodeRefFor(KILO, path)),
  read: (ref, ctx) => (isTaskFolderRef(ref) ? readRooTask(KILO_CODE, ref, ctx) : readOpenCode(KILO, ref, ctx)),
  fingerprint: (ref) => (isTaskFolderRef(ref) ? rooFingerprint(ref) : openCodeFingerprint(ref)),
  claims: (path) => openCodeClaims(KILO, path) || rooClaims(KILO_CODE, path),
};
