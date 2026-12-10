/**
 * agent-session-trail: read coding agents' session histories into one normalised,
 * versioned schema. See schema.ts for the types.
 */
export * from './schema.js';
export { findSessions, refForFile, detectAgent, claudeDirs, codexHome, type FindOptions } from './discover.js';
export { ADAPTERS, adapterFor } from './adapters/registry.js';
export { readJsonl } from './adapters/jsonl.js';
export type { Adapter, ReadContext, RecordParser, RecordResult } from './adapters/types.js';
export { readEvents, readSession, peekSession, SessionBuilder, type ReadOptions } from './read.js';
export { readLines, zstdAvailable, ZSTD_MISSING, DEFAULT_MAX_LINE_BYTES, type LineItem, type LineOptions } from './lines.js';
export { UsageAggregator, CallIndex, dayOf, type UsageRow, type UsageOptions } from './stats.js';
export {
  collectUsage,
  usageOf,
  readUsage,
  usageCacheDir,
  compactUsage,
  expandUsage,
  type CollectUsageOptions,
  type UsageReport,
  type CompactUsage,
  type ReadFailure,
} from './usage.js';
export {
  PRICES,
  PRICE_SOURCE,
  PRICE_OVERRIDES,
  UNPRICED_MODELS,
  findPrice,
  costOf,
  priceCall,
  STANDARD_SPEED,
  type SpeedPrice,
  type ModelPrice,
  type PriceTier,
  type PriceSource,
  type PriceOverride,
  type UnpricedModel,
} from './pricing.js';
export { fileFingerprint, pathsFingerprint, mtimeSettled, MTIME_SETTLE_MS, type Fingerprint } from './fsutil.js';
export {
  runDoctor,
  DoctorAggregator,
  compareVersions,
  strictFailure,
  type DoctorReport,
  type AgentReport,
  type VersionReport,
  type DoctorOptions,
} from './doctor.js';
