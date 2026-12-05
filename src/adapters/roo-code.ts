import { ROO_CATALOG } from './roo-catalog.js';
import { findRooTasks, rooClaims, rooFingerprint, rooRefFor, type RooFlavor } from './roo-find.js';
import { readRooTask } from './roo-read.js';
import type { Adapter } from './types.js';

/**
 * Roo Code (RooCodeInc/Roo-Code, archived 2026-05-15), the VS Code
 * extension `RooVeterinaryInc.roo-cline` and its nightly build
 * `RooVeterinaryInc.roo-code-nightly` (apps/vscode-nightly: package name
 * `roo-code-nightly`, so its settings section and globalStorage folder carry
 * that name). See roo-find.ts for where tasks live and roo-read.ts for how
 * they are read and how usage is normalised.
 */
export const ROO: RooFlavor = {
  agent: 'roo-code',
  extensionIds: ['rooveterinaryinc.roo-cline', 'rooveterinaryinc.roo-code-nightly'],
  settingKeys: ['roo-cline.customStoragePath', 'roo-code-nightly.customStoragePath'],
  storageDirs: (o) => o.rooStorageDirs,
  catalog: ROO_CATALOG,
  // Roo 3.29.5 shipped `tokensIn` including cache (GitHub release published 2025-11-01T19:38:12Z).
  grossFrom: Date.parse('2025-11-01T19:38:12Z'),
  // Roo v3.25.11 fixed openai-native's input count (tag commit 2025-08-11T21:09:15Z).
  openAiNativeFixedFrom: Date.parse('2025-08-11T21:09:15Z'),
};

export const rooCode: Adapter = {
  agent: 'roo-code',
  find: (options) => findRooTasks(ROO, options),
  refFor: (path) => rooRefFor(ROO, path),
  read: (ref, ctx) => readRooTask(ROO, ref, ctx),
  claims: (path) => rooClaims(ROO, path),
  fingerprint: rooFingerprint,
};
