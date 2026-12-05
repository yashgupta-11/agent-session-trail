#!/usr/bin/env node
/**
 * Regenerates src/pricing-data.ts from LiteLLM's public price list
 * (model_prices_and_context_window.json), the source ccusage and most cost
 * trackers use. Run by a maintainer when prices change:
 *
 *   node scripts/update-prices.mjs            # latest commit of the file
 *   node scripts/update-prices.mjs <sha>      # a pinned commit
 *   node scripts/update-prices.mjs --file x.json --sha <sha> --date YYYY-MM-DD   # offline, from a saved copy
 *
 * Network is needed here only. The library reads the generated table and
 * never goes online. Needs `gh` (for the commit lookup) unless --file is used.
 *
 * Only first-party providers are kept (the price a direct API customer
 * pays), keyed by the bare model name agents write in their logs. Resellers
 * (Bedrock, Azure, OpenRouter, Vertex for Claude) charge differently and
 * would make one model name ambiguous.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FILE = 'model_prices_and_context_window.json';
const REPO = 'BerriAI/litellm';
/** Providers in order of preference when two give the same bare name. */
const PROVIDERS = ['anthropic', 'openai', 'gemini', 'vertex_ai-language-models', 'xai', 'deepseek', 'mistral', 'dashscope', 'moonshot', 'zai'];

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

let sha = opt('--sha') ?? args.find((a) => /^[0-9a-f]{40}$/.test(a));
let date = opt('--date');
let data;
if (opt('--file')) {
  if (!sha || !date) throw new Error('--file needs --sha and --date to record where the prices came from');
  data = JSON.parse(readFileSync(opt('--file'), 'utf8'));
} else {
  const query = sha ? `repos/${REPO}/commits/${sha}` : `repos/${REPO}/commits?path=${FILE}&per_page=1`;
  const commit = JSON.parse(execFileSync('gh', ['api', query], { encoding: 'utf8' }));
  const c = Array.isArray(commit) ? commit[0] : commit;
  sha = c.sha;
  date = c.commit.committer.date.slice(0, 10);
  const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${sha}/${FILE}`);
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  data = await res.json();
}

/** USD per token to USD per million tokens, without float noise (0.000004 * 1e6 = 4.000000000000001). */
const perM = (v) => (typeof v === 'number' && Number.isFinite(v) ? Number((v * 1e6).toPrecision(10)) : undefined);

/**
 * Prompt-length tier fields, as LiteLLM names them: `<field>_above_<N>k_tokens`
 * (Anthropic Haiku 5.5 above 100k, Gemini above 200k, OpenAI GPT-5.4 and later
 * above 272k). Batch, flex and priority variants end differently and are
 * skipped: agents' logs do not say which service tier a call used.
 */
const TIER_FIELDS = {
  input_cost_per_token: 'input',
  output_cost_per_token: 'output',
  cache_read_input_token_cost: 'cacheRead',
  cache_creation_input_token_cost: 'cacheWrite',
  cache_creation_input_token_cost_above_1hr: 'cacheWrite1h',
};
function tierOf(v) {
  const byThreshold = new Map();
  for (const [field, value] of Object.entries(v)) {
    const m = /^(.+)_above_(\d+)k_tokens$/.exec(field);
    const name = m && TIER_FIELDS[m[1]];
    const p = perM(value);
    if (!name || p === undefined) continue;
    const above = Number(m[2]) * 1000;
    const t = byThreshold.get(above) ?? { above };
    t[name] = p;
    byThreshold.set(above, t);
  }
  // One tier per model in the source today; should a model ever carry several, the lowest is kept and the run says so.
  const tiers = [...byThreshold.values()].filter((t) => t.input !== undefined && t.output !== undefined).sort((a, b) => a.above - b.above);
  if (tiers.length > 1) process.stderr.write(`note: several prompt tiers for one model (${tiers.map((t) => t.above).join(', ')}); kept the lowest\n`);
  if (!tiers.length) return undefined;
  const { above, input, output, ...rest } = tiers[0];
  return { above, input, output, ...rest };
}

/**
 * Prices given only as a list of prompt-length ranges (`tiered_pricing`:
 * Alibaba's Qwen models on DashScope, which have no single top-level price).
 * The rule is Alibaba's, as LiteLLM states it in its tiered_pricing.py
 * (litellm/litellm_core_utils/llm_cost_calc/ at the pinned commit, later
 * litellm/cost/shared/): the range is chosen by the total
 * input tokens of the request, `start < tokens <= end`, and every token of
 * the request, input and output, is billed at that one range's rates; a
 * request over the last range uses the last. That is the whole-call rule
 * the single `tier` of other models follows, with several steps: the first
 * range becomes the base price and each later one a tier above its start.
 * A range may price reasoning output apart (`output_cost_per_reasoning_token`).
 */
const RANGE_FIELDS = {
  cache_read_input_token_cost: 'cacheRead',
  cache_creation_input_token_cost: 'cacheWrite',
  cache_creation_input_token_cost_above_1hr: 'cacheWrite1h',
  output_cost_per_reasoning_token: 'reasoningOutput',
};
function rangedPrice(v) {
  if (!Array.isArray(v.tiered_pricing)) return undefined;
  const ranges = [];
  for (const r of v.tiered_pricing) {
    const start = Array.isArray(r?.range) ? Number(r.range[0]) : NaN;
    const input = perM(r?.input_cost_per_token);
    const output = perM(r?.output_cost_per_token);
    // A range this script cannot read makes the whole model unpriced rather than half priced.
    if (!Number.isFinite(start) || input === undefined || output === undefined) return undefined;
    const price = { input, output };
    for (const [field, name] of Object.entries(RANGE_FIELDS)) {
      const p = perM(r[field]);
      if (p !== undefined) price[name] = p;
    }
    ranges.push({ start, price });
  }
  ranges.sort((a, b) => a.start - b.start);
  if (!ranges.length || ranges[0].start !== 0) return undefined;
  const price = { ...ranges[0].price };
  if (ranges.length > 1) price.tiers = ranges.slice(1).map((r) => ({ above: r.start, ...r.price }));
  return price;
}

const chosen = new Map(); // bare name -> { rank, price }
for (const [key, v] of Object.entries(data)) {
  if (!v || typeof v !== 'object') continue;
  if (v.mode !== 'chat' && v.mode !== 'responses') continue;
  const rank = PROVIDERS.indexOf(v.litellm_provider);
  if (rank < 0) continue;
  const input = perM(v.input_cost_per_token);
  const output = perM(v.output_cost_per_token);
  const ranged = input === undefined || output === undefined ? rangedPrice(v) : undefined;
  if ((input === undefined || output === undefined) && !ranged) continue;
  const bare = key.includes('/') ? key.slice(key.lastIndexOf('/') + 1) : key;
  const prefixed = key !== bare;
  const prev = chosen.get(bare);
  // Preferred provider first; for one provider, the bare key over a prefixed duplicate.
  if (prev && (prev.rank < rank || (prev.rank === rank && !prev.prefixed))) continue;
  if (ranged) {
    chosen.set(bare, { rank, prefixed, price: ranged });
    continue;
  }
  const price = { input, output };
  const add = (name, value) => {
    const p = perM(value);
    if (p !== undefined) price[name] = p;
  };
  add('cacheRead', v.cache_read_input_token_cost);
  add('cacheWrite', v.cache_creation_input_token_cost);
  add('cacheWrite1h', v.cache_creation_input_token_cost_above_1hr);
  const tier = tierOf(v);
  if (tier) price.tier = tier;
  chosen.set(bare, { rank, prefixed, price });
}

const names = [...chosen.keys()].sort();
const lines = names.map((n) => `  ${JSON.stringify(n)}: ${JSON.stringify(chosen.get(n).price).replace(/"(\w+)":/g, '$1: ').replace(/,/g, ', ')},`);
const out = `/**
 * Model prices in US dollars per million tokens. GENERATED by
 * scripts/update-prices.mjs from LiteLLM's ${FILE}; edit by
 * rerunning the script, never by hand: prices LiteLLM lacks go in
 * src/pricing-overrides.ts with their source. Read at runtime with no network access.
 */
import type { ModelPrice, PriceSource } from './pricing.js';

export const PRICE_SOURCE: PriceSource = {
  name: 'LiteLLM ${FILE}',
  url: 'https://github.com/${REPO}/blob/${sha}/${FILE}',
  commit: '${sha}',
  date: '${date}',
  providers: ${JSON.stringify(PROVIDERS).replace(/,/g, ', ')},
};

export const PRICES: Readonly<Record<string, ModelPrice>> = {
${lines.join('\n')}
};
`;
const target = fileURLToPath(new URL('../src/pricing-data.ts', import.meta.url));
writeFileSync(target, out);
process.stdout.write(`${names.length} models from ${sha} (${date}) written to src/pricing-data.ts\n`);
