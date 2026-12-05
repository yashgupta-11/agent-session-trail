/**
 * Dollar cost of a model call from its token usage. Prices come from the
 * generated table in pricing-data.ts (LiteLLM's public price list, see
 * PRICE_SOURCE for the commit and date), with the hand-kept entries of
 * pricing-overrides.ts (each with its source and date) laid over it, and
 * need no network at runtime. Update the table with
 * `node scripts/update-prices.mjs`.
 *
 * Rules, matching how the providers bill:
 * - `input` is billed at the input price, `cacheRead` at the cache-read
 *   price, `cacheWrite` at the cache-write price, with the one-hour subset
 *   (`cacheWrite1h`) at its own higher price; `output` (which includes
 *   reasoning) at the output price.
 * - A price the table lacks falls back: cache read and cache write to the
 *   input price (the tokens were still processed), one-hour writes to the
 *   five-minute write price.
 * - Prompt-length tiers: when the call's whole prompt (input + cache read +
 *   cache write) is over the model's `tier.above` (Claude Haiku 5.5 100,000;
 *   Gemini and Claude Sonnet 4.5 and 4 200,000; OpenAI GPT-5.4 and later
 *   272,000), the tier's prices apply to every token of that call, as each
 *   provider bills. A price the tier lacks falls back to the base price.
 *   Alibaba's Qwen models have several such steps (`tiers`), chosen the same
 *   way, and some bill reasoning output at its own price (`reasoningOutput`).
 * - Speed: a call the provider served in another mode than the standard one
 *   (`UsageEvent.speed`, today Anthropic's fast mode, "fast") is priced only
 *   from that mode's own rates (`ModelPrice.fast`). A model with no rates for
 *   the mode, or a speed this table has no rates for at all, has no price:
 *   the call is unpriced, never billed at the standard rate, which would
 *   understate it.
 * Agent-recorded dollar costs (UsageEvent.cost) are used as they are by the
 * aggregator; this module only prices tokens.
 */
import { PRICES as GENERATED } from './pricing-data.js';
import { PRICE_OVERRIDES } from './pricing-overrides.js';
import type { TokenUsage } from './schema.js';

/** US dollars per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  /** Higher prices for calls whose prompt is over `above` tokens. */
  tier?: PriceTier;
  /**
   * Several prompt-length steps, lowest first (Alibaba's Qwen models have up
   * to three): the call is billed whole at the last step its prompt is over.
   * A model has `tier` or `tiers`, not both.
   */
  tiers?: readonly PriceTier[];
  /**
   * Price of the reasoning part of the output, for models that bill it
   * apart from the rest (Qwen Plus in thinking mode). Absent: reasoning is
   * billed at the output price, as everywhere else.
   */
  reasoningOutput?: number;
  /** Prices for calls served in fast mode (`UsageEvent.speed` "fast"), for the models that have one. */
  fast?: SpeedPrice;
}

/** A whole set of prices for one serving speed; missing cache prices fall back as in `costOf`. */
export interface SpeedPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  tier?: PriceTier;
}

/** Prices for calls whose prompt (input + cache read + cache write) is over `above` tokens. */
export interface PriceTier {
  above: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  reasoningOutput?: number;
}

/** Where a price table came from. */
export interface PriceSource {
  name: string;
  url: string;
  commit: string;
  /** Date of the source commit, YYYY-MM-DD. */
  date: string;
  providers: readonly string[];
}

export { PRICE_SOURCE } from './pricing-data.js';
export { PRICE_OVERRIDES, UNPRICED_MODELS, type PriceOverride, type UnpricedModel } from './pricing-overrides.js';

/** A model's dated snapshot key: the name plus `-YYYYMMDD`, as Anthropic names snapshots. */
const isSnapshotOf = (key: string, model: string): boolean => key.length === model.length + 9 && key.startsWith(model + '-') && /^\d{8}$/.test(key.slice(model.length + 1));

/**
 * The price table in use: the generated LiteLLM table with every override
 * laid over it.
 *
 * An override reaches the model it names and every dated snapshot of that
 * model the generated table holds. Agents record whichever spelling the
 * provider returned (`claude-opus-4-7` or `claude-opus-4-7-20260416`), the
 * lookup stops at the first key it finds, and the generated table has a key
 * of its own for each snapshot: an override that named only the undated key
 * left the dated one without the added rates (a fast mode call recorded
 * under the dated name had no price although the rate was in the table).
 * Snapshots of one model share its price, so the override is theirs too.
 */
export const PRICES: Readonly<Record<string, ModelPrice>> = (() => {
  const out: Record<string, ModelPrice> = { ...GENERATED };
  for (const o of PRICE_OVERRIDES) {
    const targets = new Set<string>(o.models);
    for (const model of o.models) for (const key of Object.keys(GENERATED)) if (isSnapshotOf(key, model)) targets.add(key);
    for (const model of targets) {
      const base = out[model];
      const merged = { ...base, ...o.price };
      if (merged.input === undefined || merged.output === undefined) throw new Error(`price override for ${model} has no base price`);
      out[model] = merged as ModelPrice;
    }
  }
  return out;
})();

/** Candidate table keys for a model name as agents write it, most specific first. */
function candidates(model: string): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    if (s && !out.includes(s)) out.push(s);
  };
  let m = model.trim();
  push(m);
  m = m.toLowerCase();
  push(m);
  // Provider-routed names: "anthropic/claude-x", "openrouter/google/gemini-y", "models/gemini-z".
  if (m.includes('/')) m = m.slice(m.lastIndexOf('/') + 1);
  push(m);
  // Context-size and mode markers some agents append: "claude-opus-4-6[1m]", "x:thinking", "x-thinking".
  m = m.replace(/\[[^\]]*\]$/, '').replace(/:thinking$/, '');
  push(m);
  // Bedrock and Vertex spellings: "us.anthropic.claude-x-v1:0", "claude-x@20250929".
  m = m.replace(/^(us|eu|apac|au|jp|global|us-gov)\./, '').replace(/^anthropic\./, '').replace(/-v\d+(:\d+)?$/, '').replace(/@.*$/, '');
  push(m);
  // Dotted versions some agents write for Claude ("claude-sonnet-4.5").
  if (m.startsWith('claude-')) push(m.replace(/(\d)\.(\d)/g, '$1-$2'));
  // Date-stamped snapshots priced like their base model.
  push(m.replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, ''));
  push(m.replace(/-thinking$/, ''));
  return out;
}

const lookupCache = new Map<string, { key: string; price: ModelPrice } | null>();

/** The table entry for a model name, or undefined when the model is not priced. */
export function findPrice(model: string, table: Readonly<Record<string, ModelPrice>> = PRICES): { key: string; price: ModelPrice } | undefined {
  const useCache = table === PRICES;
  if (useCache && lookupCache.has(model)) return lookupCache.get(model) ?? undefined;
  let hit: { key: string; price: ModelPrice } | undefined;
  for (const c of candidates(model)) {
    const price = table[c];
    if (price) {
      hit = { key: c, price };
      break;
    }
  }
  if (useCache) lookupCache.set(model, hit ?? null);
  return hit;
}

/** Dollar cost of one model call's usage at a given price. */
export function costOf(usage: TokenUsage, price: ModelPrice): number {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  // The last step the prompt is over: `prompt > above`, so a prompt of
  // exactly the threshold stays below it, as the providers word it.
  let t: PriceTier | undefined;
  for (const step of price.tiers ?? (price.tier ? [price.tier] : [])) if (prompt > step.above && (!t || step.above > t.above)) t = step;
  const input = t ? t.input : price.input;
  const output = t ? t.output : price.output;
  // Reasoning is part of `output`; where it has its own price that part is billed at it.
  const reasoningRate = t ? t.reasoningOutput : price.reasoningOutput;
  const reasoning = reasoningRate === undefined ? 0 : Math.min(usage.reasoning ?? 0, usage.output);
  const cacheRead = t?.cacheRead ?? price.cacheRead ?? input;
  const cacheWrite = t?.cacheWrite ?? price.cacheWrite ?? input;
  const oneHour = Math.min(usage.cacheWrite1h ?? 0, usage.cacheWrite);
  const cacheWrite1h = t?.cacheWrite1h ?? price.cacheWrite1h ?? cacheWrite;
  return (
    (usage.input * input +
      (usage.output - reasoning) * output +
      reasoning * (reasoningRate ?? 0) +
      usage.cacheRead * cacheRead +
      (usage.cacheWrite - oneHour) * cacheWrite +
      oneHour * cacheWrite1h) /
    1e6
  );
}

/** The speed every price in the table is for unless it says otherwise; a call with no recorded speed ran at it. */
export const STANDARD_SPEED = 'standard';

/**
 * Dollar cost of a model call by model name; undefined when the model is not
 * in the table, or when the call was served at a `speed` the table has no
 * rates for (see "Speed" above). `speed` absent or "standard" is the
 * ordinary case.
 */
export function priceCall(model: string | undefined, usage: TokenUsage, table?: Readonly<Record<string, ModelPrice>>, speed?: string): number | undefined {
  if (!model) return undefined;
  const hit = findPrice(model, table);
  if (!hit) return undefined;
  if (speed === undefined || speed === STANDARD_SPEED) return costOf(usage, hit.price);
  const rates = speed === 'fast' ? fastRates(hit.price) : undefined;
  return rates ? costOf(usage, rates) : undefined;
}

/**
 * A model's fast mode prices with the cache prices filled in. Anthropic
 * prints fast input and output rates only and states that the prompt caching
 * multipliers apply on top of them (pricing-overrides.ts has the page), and
 * those multipliers differ by model (a cache read is 0.1x input on most,
 * 0.05x or 0.025x on some). So each cache price the entry does not give is
 * the model's standard one scaled by fast input over standard input, which
 * is that multiplier applied to the fast rate. Fast mode has no
 * prompt-length tier of its own.
 */
function fastRates(price: ModelPrice): SpeedPrice | undefined {
  const fast = price.fast;
  if (!fast) return undefined;
  const scale = (standard: number | undefined): number | undefined => (standard === undefined || !(price.input > 0) ? undefined : (standard * fast.input) / price.input);
  const rates: SpeedPrice = { input: fast.input, output: fast.output };
  const cacheRead = fast.cacheRead ?? scale(price.cacheRead);
  const cacheWrite = fast.cacheWrite ?? scale(price.cacheWrite);
  const cacheWrite1h = fast.cacheWrite1h ?? scale(price.cacheWrite1h);
  if (cacheRead !== undefined) rates.cacheRead = cacheRead;
  if (cacheWrite !== undefined) rates.cacheWrite = cacheWrite;
  if (cacheWrite1h !== undefined) rates.cacheWrite1h = cacheWrite1h;
  if (fast.tier) rates.tier = fast.tier;
  return rates;
}
