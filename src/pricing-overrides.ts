/**
 * Prices the generated LiteLLM table (pricing-data.ts) lacks, kept by hand.
 * Each entry names the provider's own page it was read from and the day it
 * was read. pricing.ts lays these over the generated table: an override's
 * fields replace the generated ones for the models it names, so a model the
 * table lacks needs a full price and a model it has needs only the missing
 * fields (a long-context `tier`, the `fast` mode rates).
 *
 * Retired models are priced at the last rates their provider published. A
 * model whose price changed while it was on sale is priced at the later
 * rate for all its calls, and the entry's note says so: the table holds one
 * price per model, not a history.
 *
 * Keep this list small. When LiteLLM gains a price listed here, drop the
 * entry. Never put an estimate here: a model without a published rate goes in
 * UNPRICED_MODELS, so stats lists it instead of guessing.
 */
import type { ModelPrice } from './pricing.js';

export interface PriceOverride {
  /** Table keys as agents write the model name (see `findPrice` for the spellings it tries). */
  models: readonly string[];
  price: Partial<ModelPrice>;
  /** The provider's page the prices were read from (an archived copy when the page no longer shows them). */
  source: string;
  /** Day the source was read, YYYY-MM-DD. */
  date: string;
  note: string;
}

const ANTHROPIC_PRICING = 'https://platform.claude.com/docs/en/about-claude/pricing';
/** The same page on 2026-03-21, the last copy that lists the Sonnet 4.5 and Sonnet 4 long-context rates. */
const ANTHROPIC_PRICING_2026_03 = 'https://web.archive.org/web/20260321153527/https://platform.claude.com/docs/en/about-claude/pricing';

/** Sonnet 4.5 and Sonnet 4 with the 1M context beta: a prompt over 200k tokens costs $6 input and $22.50 output, cache multipliers on top. */
const SONNET_4_LONG_CONTEXT = { above: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5, cacheWrite1h: 12 };

/** Anthropic's price table on 2025-09-12, the last copy on docs.anthropic.com that lists every Claude 3.x model with its cache prices. */
const ANTHROPIC_PRICING_2025_09 = 'https://web.archive.org/web/20250912143005/https://docs.anthropic.com/en/docs/about-claude/pricing';
/** Anthropic's fast mode page: "Fast mode is priced at a multiplier on standard rates across the full context window"; "Prompt caching multipliers apply on top of fast mode pricing". */
const ANTHROPIC_FAST = 'https://platform.claude.com/docs/en/build-with-claude/fast-mode';
const FAST_NOTE = 'Fast mode rates (usage.speed "fast"), the same over 200k input tokens. The page prints input and output only and says the prompt caching multipliers apply on top, so pricing.ts takes the cache rates from the model\'s own multipliers.';
const GEMINI_PRICING = 'https://ai.google.dev/gemini-api/docs/pricing';
const wayback = (stamp: string, url: string): string => `https://web.archive.org/web/${stamp}/${url}`;

export const PRICE_OVERRIDES: readonly PriceOverride[] = [
  {
    models: ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'],
    price: { tier: SONNET_4_LONG_CONTEXT },
    source: ANTHROPIC_PRICING_2026_03,
    date: '2026-12-04',
    note: 'Long-context rate for prompts over 200k tokens (1M context beta, header context-1m-2025-08-07). The 0.1x, 1.25x and 2x cache multipliers apply on top, as the page states. LiteLLM has no tier for it.',
  },
  {
    models: ['claude-sonnet-4', 'claude-sonnet-4-0', 'claude-sonnet-4-20250514'],
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6, tier: SONNET_4_LONG_CONTEXT },
    source: ANTHROPIC_PRICING_2026_03,
    date: '2026-12-04',
    note: 'Retired model, missing from the generated table; base rates as on the current page, long-context rate as for Sonnet 4.5.',
  },
  {
    models: ['claude-opus-4-1', 'claude-opus-4-1-20250805', 'claude-opus-4', 'claude-opus-4-0', 'claude-opus-4-20250514'],
    price: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, cacheWrite1h: 30 },
    source: ANTHROPIC_PRICING,
    date: '2026-12-04',
    note: 'Retired models, missing from the generated table; rates as the current page lists them.',
  },
  {
    models: ['claude-3-7-sonnet', 'claude-3-7-sonnet-latest', 'claude-3-7-sonnet-20250219', 'claude-3-5-sonnet', 'claude-3-5-sonnet-latest', 'claude-3-5-sonnet-20241022', 'claude-3-5-sonnet-20240620'],
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
    source: ANTHROPIC_PRICING_2025_09,
    date: '2026-12-04',
    note: 'Retired. Rows "Claude Sonnet 3.7" and "Claude Sonnet 3.5 (deprecated)"; the page has one Sonnet 3.5 row for both snapshots, and the models page of 2025-01-01 (web.archive.org/web/20250101035229/https://docs.anthropic.com/en/docs/about-claude/models) gives both ids the same $3 / $15.',
  },
  {
    models: ['claude-3-5-haiku', 'claude-3-5-haiku-latest', 'claude-3-5-haiku-20241022'],
    price: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, cacheWrite1h: 1.6 },
    source: ANTHROPIC_PRICING_2025_09,
    date: '2026-12-04',
    note: 'Retired. Row "Claude Haiku 3.5". From its launch until about 2024-12-03 the model cost $1 input and $5 output (anthropic.com/pricing as archived on 2024-12-03); calls from those weeks are priced here at the later, lower rate.',
  },
  {
    models: ['claude-3-opus', 'claude-3-opus-latest', 'claude-3-opus-20240229'],
    price: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, cacheWrite1h: 30 },
    source: ANTHROPIC_PRICING_2025_09,
    date: '2026-12-04',
    note: 'Retired. Row "Claude Opus 3 (deprecated)".',
  },
  {
    models: ['claude-3-haiku', 'claude-3-haiku-20240307'],
    price: { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3, cacheWrite1h: 0.5 },
    source: ANTHROPIC_PRICING_2025_09,
    date: '2026-12-04',
    note: 'Retired. Row "Claude Haiku 3"; the page prints the cache read price rounded to $0.03.',
  },
  {
    models: ['claude-3-sonnet', 'claude-3-sonnet-20240229'],
    price: { input: 3, output: 15 },
    source: wayback('20250101035229', 'https://docs.anthropic.com/en/docs/about-claude/models'),
    date: '2026-12-04',
    note: 'Retired. Input and output only: no Anthropic page lists cache prices for Claude 3 Sonnet (prompt caching was offered for 3.5 Sonnet, 3 Opus and 3 Haiku), so a record of this model with cache tokens would have them priced at the input rate.',
  },
  {
    models: ['claude-fable-5-2', 'claude-mythos-5-2'],
    price: { fast: { input: 16, output: 80 } },
    source: ANTHROPIC_FAST,
    date: '2026-12-04',
    note: FAST_NOTE,
  },
  {
    models: ['claude-opus-5-5'],
    price: { fast: { input: 8, output: 40 } },
    source: ANTHROPIC_FAST,
    date: '2026-12-04',
    note: FAST_NOTE,
  },
  {
    models: ['claude-opus-5', 'claude-opus-4-8'],
    price: { fast: { input: 10, output: 50 } },
    source: wayback('20261107112234', ANTHROPIC_FAST),
    date: '2026-12-04',
    note: FAST_NOTE + ' Row "Claude Opus 5 / Claude Opus 4.8" of the page as archived on 2026-11-07; the live page still lists Opus 5 at these rates, and fast mode on Opus 4.8 ended on 2026-11-30.',
  },
  {
    models: ['claude-opus-4-7', 'claude-opus-4-6'],
    price: { fast: { input: 30, output: 150 } },
    source: wayback('20260519163139', ANTHROPIC_FAST),
    date: '2026-12-04',
    note: FAST_NOTE + ' "Pricing for Claude Opus 4.6 and Claude Opus 4.7 with fast mode", page as archived on 2026-05-19. From 2026-02-07 until a day between then and 2026-03-13 an Opus 4.6 fast call over 200k input tokens cost $60 and $225 instead; the day that ended is not published, so such calls are priced here at the lower rate.',
  },
  {
    models: ['codex-mini-latest'],
    price: { input: 1.5, output: 6, cacheRead: 0.375 },
    source: 'https://developers.openai.com/api/docs/models/codex-mini-latest',
    date: '2026-12-04',
    note: 'Shut down; its model page still prints the rates, and the pricing page as archived on 2026-07-02 has the same row.',
  },
  {
    models: ['gemini-2.0-flash', 'gemini-2.0-flash-001'],
    price: { input: 0.1, output: 0.4, cacheRead: 0.025 },
    source: wayback('20260501160638', GEMINI_PRICING),
    date: '2026-12-04',
    note: 'Shut down 2026-06-01. Paid tier, text, image and video input; audio input cost $0.70 and its cache reads $0.175, which session files do not tell apart.',
  },
  {
    models: ['gemini-1.5-pro', 'gemini-1.5-pro-latest', 'gemini-1.5-pro-001', 'gemini-1.5-pro-002'],
    price: { input: 1.25, output: 5, cacheRead: 0.3125, tier: { above: 128_000, input: 2.5, output: 10, cacheRead: 0.625 } },
    source: wayback('20250211163751', GEMINI_PRICING),
    date: '2026-12-04',
    note: 'Retired. Paid tier, with the higher rates for prompts over 128k tokens. Before 2024-10-01 the model cost $3.50 input and $10.50 output ($7 and $21 over 128k); calls from before that day are priced here at the later, lower rate.',
  },
  {
    models: ['gemini-1.5-flash', 'gemini-1.5-flash-latest', 'gemini-1.5-flash-001', 'gemini-1.5-flash-002'],
    price: { input: 0.075, output: 0.3, cacheRead: 0.01875, tier: { above: 128_000, input: 0.15, output: 0.6, cacheRead: 0.0375 } },
    source: wayback('20250211163751', GEMINI_PRICING),
    date: '2026-12-04',
    note: 'Retired. Paid tier, with the higher rates for prompts over 128k tokens. Until August 2024 the model cost $0.35 input and $1.05 output ($0.70 and $2.10 over 128k); calls from before the cut are priced here at the later, lower rate.',
  },
  {
    models: ['gemini-3-pro-preview'],
    price: { input: 2, output: 12, cacheRead: 0.2, tier: { above: 200_000, input: 4, output: 18, cacheRead: 0.4 } },
    source: wayback('20260301091320', GEMINI_PRICING),
    date: '2026-12-04',
    note: 'Shut down 2026-03-09. Paid tier; output includes thinking tokens; higher rates for prompts over 200k tokens.',
  },
  {
    models: ['gemini-2.5-pro-preview-03-25', 'gemini-2.5-pro-preview-05-06'],
    price: { input: 1.25, output: 10, cacheRead: 0.31, tier: { above: 200_000, input: 2.5, output: 15, cacheRead: 0.625 } },
    source: wayback('20250603033208', GEMINI_PRICING),
    date: '2026-12-04',
    note: 'Section "Gemini 2.5 Pro Preview", which links to gemini-2.5-pro-preview-05-06 (and to -03-25 in the copy of 2025-05-02). Same as the released gemini-2.5-pro except the cache read price. The page names no gemini-2.5-pro-preview-06-05, which stays unpriced.',
  },
];

/**
 * The models Kimi Code's `/login` sets up on its managed provider
 * (`managed:kimi-code`, https://api.kimi.com/coding/v1). Kimi Code records
 * either the model id or the config alias `kimi-code/<id>` (see
 * kimi-code.ts), so both spellings are listed.
 */
function kimiCodePlan(): Record<string, UnpricedModel> {
  const out: Record<string, UnpricedModel> = {};
  for (const id of ['kimi-for-coding', 'kimi-for-coding-highspeed', 'k3']) {
    const entry: UnpricedModel = {
      reason: 'a Kimi Code sign-in model (the managed:kimi-code provider); Moonshot publishes no per-token rate for this id and LiteLLM has no entry for it',
      source: 'https://moonshotai.github.io/kimi-code/en/configuration/config-files.html',
      date: '2026-12-10',
    };
    out[id] = entry;
    out[`kimi-code/${id}`] = entry;
  }
  return out;
}

export interface UnpricedModel {
  reason: string;
  source: string;
  /** Day the source was checked, YYYY-MM-DD. */
  date: string;
}

/** Models agents record that have no published per-token rate. `stats` lists their calls as unpriced, with this reason. */
export const UNPRICED_MODELS: Readonly<Record<string, UnpricedModel>> = {
  ...kimiCodePlan(),
  'codex-auto-review': {
    reason: 'the model behind Codex Auto-review, which checks approval requests; OpenAI publishes no per-token rate for it',
    source: 'https://developers.openai.com/codex/sandboxing/auto-review',
    date: '2026-12-04',
  },
  'gpt-5-codex-mini': {
    reason: 'offered inside Codex only (announced 2025-11-07 with API support "coming soon"); OpenAI never listed a per-token rate for it, and its model page does not exist',
    source: 'https://developers.openai.com/api/docs/models/gpt-5-codex-mini',
    date: '2026-12-04',
  },
};
