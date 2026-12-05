import { STANDARD_SPEED, priceCall } from './pricing.js';
import type { AgentId, TokenUsage, UsageEvent } from './schema.js';

export interface UsageRow {
  /** Calendar day, YYYY-MM-DD, in local time or UTC as configured. */
  date: string;
  agent: AgentId;
  /** Model name, or "unknown" when the agent did not record one. */
  model: string;
  /**
   * Set on rows of calls the provider served at another speed than the
   * standard one ("fast" for Anthropic's fast mode): they are billed at
   * different rates, so they get rows of their own. Absent on ordinary rows.
   */
  speed?: string;
  /** Number of model calls. */
  calls: number;
  usage: Required<TokenUsage>;
  /**
   * Cost in US dollars: the agent's own recorded cost where it records one,
   * else tokens priced from the table in pricing-data.ts. Calls with neither
   * (a model the table lacks, or a speed it has no rates for) add nothing and
   * are counted in `unpricedCalls`.
   */
  cost: number;
  /** The part of `cost` the agent recorded itself. */
  recordedCost: number;
  /** Calls with no recorded cost that could not be priced: the model is not in the price table, or it has no rates for the row's `speed`. */
  unpricedCalls: number;
}

export interface UsageOptions {
  /** Group days in UTC instead of local time. */
  utc?: boolean;
  /** Only usage on or after this day (YYYY-MM-DD, same clock as grouping). */
  since?: string;
  /** Only usage on or before this day. */
  until?: string;
}

type KeyedCall = Pick<UsageEvent, 'dedupeKey' | 'dedupeOwner' | 'lineage'>;

/**
 * Which model calls have been seen, by `dedupeKey`, for counting each once.
 *
 * Most keys are compared as they are. A key that names the session that
 * made the call (`dedupeOwner`, Codex) needs more, because two files can
 * name different sessions for one call. A Codex fork written before 0.152
 * keys its own calls by the session it was forked from; a subagent of that
 * fork, given some of its turns, keys the same calls by the fork, the only
 * session its file names. Neither file is wrong about anything it can see.
 * So sessions that files tie together (`lineage`: a file's own session and
 * its source; and the owner a file uses) form one family, and a call is the
 * same call when the rest of the key (the running totals) is equal and the
 * two owners are of one family. Families are joined as files are read, so a
 * later file can show that two keys seen earlier under different owners
 * were one family all along; from then on they match.
 *
 * What this cannot see: two calls of one family with the very same running
 * totals that really are two calls (siblings that reached identical totals
 * from the same starting point) are taken for one, as they were when both
 * were keyed by their common parent.
 */
export class CallIndex {
  private plain = new Set<string>();
  /** For keys with an owner: the key with the owner taken out, to the owners seen with it. */
  private owners = new Map<string, Map<string, boolean>>();
  /** Union-find over session ids. */
  private family = new Map<string, string>();

  private find(id: string): string {
    let root = id;
    for (let next = this.family.get(root); next !== undefined && next !== root; next = this.family.get(root)) root = next;
    if (root !== id) this.family.set(id, root);
    return root;
  }

  private split(e: KeyedCall): { rest: string; owner: string; own: boolean } | undefined {
    const owner = e.dedupeOwner;
    const at = owner === undefined || e.dedupeKey === undefined ? -1 : e.dedupeKey.indexOf(`:${owner}:`);
    // `own`: the file says its own session made the call (review st5: two sessions that each claim a call as their own made two calls).
    return at < 0 ? undefined : { rest: e.dedupeKey!.slice(0, at) + '::' + e.dedupeKey!.slice(at + owner!.length + 2), owner: owner!, own: e.lineage?.[0] === owner };
  }

  /** Learn which sessions an event's file ties together. Call for every keyed event, counted or not. */
  link(e: KeyedCall): void {
    const ids = [...(e.lineage ?? []), ...(e.dedupeOwner !== undefined && e.lineage?.length ? [e.dedupeOwner] : [])];
    for (let i = 1; i < ids.length; i++) {
      const a = this.find(ids[0]!);
      const b = this.find(ids[i]!);
      if (a !== b) this.family.set(b, a);
    }
  }

  has(e: KeyedCall): boolean {
    if (e.dedupeKey === undefined) return false;
    const s = this.split(e);
    if (!s) return this.plain.has(e.dedupeKey);
    const family = this.find(s.owner);
    for (const [o, own] of this.owners.get(s.rest) ?? []) {
      if (o === s.owner) return true;
      if (own && s.own) continue;
      if (this.find(o) === family) return true;
    }
    return false;
  }

  add(e: KeyedCall): void {
    if (e.dedupeKey === undefined) return;
    const s = this.split(e);
    if (!s) {
      this.plain.add(e.dedupeKey);
      return;
    }
    const seen = this.owners.get(s.rest);
    if (!seen) this.owners.set(s.rest, new Map([[s.owner, s.own]]));
    else seen.set(s.owner, (seen.get(s.owner) ?? false) || s.own);
  }
}

/**
 * Token and cost totals per day, agent and model. De-duplicates model calls
 * seen in several files (resumed and forked sessions copy earlier records)
 * by the event's `dedupeKey`, first seen wins, so feed events in a stable
 * order (discovery order).
 */
export class UsageAggregator {
  private rows = new Map<string, UsageRow>();
  private seen = new CallIndex();
  duplicates = 0;
  /**
   * Calls with no usable timestamp, or known only to lie between two moments
   * on different days, that were left out because a date window (`since` or
   * `until`) was asked for. A call that cannot be dated cannot
   * be shown to lie inside a window, so it is in neither `--since` nor
   * `--until` results, and it is counted here so that it is not lost
   * silently. With no window such calls are kept, in rows dated "unknown".
   */
  undatedOutsideWindow = 0;

  constructor(private readonly options: UsageOptions = {}) {}

  add(agent: AgentId, e: Pick<UsageEvent, 'timestamp' | 'latestTimestamp' | 'model' | 'usage' | 'dedupeKey' | 'dedupeOwner' | 'lineage' | 'cost' | 'speed'>): void {
    if (e.dedupeKey) {
      this.seen.link(e);
      if (this.seen.has(e)) {
        this.duplicates++;
        return;
      }
      this.seen.add(e);
    }
    let date = e.timestamp ? dayOf(e.timestamp, this.options.utc ?? false) : 'unknown';
    // A call known only between two moments (a copy in a Codex fork, see
    // `UsageEvent.latestTimestamp`) has a day only when both lie on it, in
    // the clock the days are grouped by. Otherwise putting it on the earlier
    // day would be a guess, and a wrong day is worse than none: it is
    // treated like a call with no timestamp.
    if (e.latestTimestamp !== undefined && date !== dayOf(e.latestTimestamp, this.options.utc ?? false)) date = 'unknown';
    // "unknown" is not a day: compared as text it sorts after every date, so
    // it used to pass `since` and fail `until`. Decided here on its own.
    if (date === 'unknown') {
      if (this.options.since || this.options.until) {
        this.undatedOutsideWindow++;
        return;
      }
    } else {
      if (this.options.since && date < this.options.since) return;
      if (this.options.until && date > this.options.until) return;
    }
    const model = e.model ?? 'unknown';
    const speed = e.speed !== undefined && e.speed !== STANDARD_SPEED ? e.speed : undefined;
    const key = `${date}\0${agent}\0${model}\0${speed ?? ''}`;
    let row = this.rows.get(key);
    if (!row) {
      row = {
        date,
        agent,
        model,
        ...(speed !== undefined ? { speed } : {}),
        calls: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cacheWrite1h: 0 },
        cost: 0,
        recordedCost: 0,
        unpricedCalls: 0,
      };
      this.rows.set(key, row);
    }
    row.calls++;
    row.usage.input += e.usage.input;
    row.usage.output += e.usage.output;
    row.usage.cacheRead += e.usage.cacheRead;
    row.usage.cacheWrite += e.usage.cacheWrite;
    row.usage.reasoning += e.usage.reasoning ?? 0;
    row.usage.cacheWrite1h += e.usage.cacheWrite1h ?? 0;
    // A positive recorded cost is what the agent was billed; zero or absent means price the tokens.
    if (e.cost !== undefined && e.cost > 0) {
      row.cost += e.cost;
      row.recordedCost += e.cost;
    } else {
      const c = priceCall(e.model, e.usage, undefined, speed);
      if (c === undefined) row.unpricedCalls++;
      else row.cost += c;
    }
  }

  /**
   * Tell the aggregator which sessions an event's file ties together,
   * without counting the event. `add` does this too; calling it for every
   * event before adding any, when they are all at hand (as `collectUsage`
   * does), makes the result independent of which file shows a tie first.
   */
  link(e: Pick<UsageEvent, 'dedupeKey' | 'dedupeOwner' | 'lineage'>): void {
    if (e.dedupeKey) this.seen.link(e);
  }

  /** Rows sorted by date, then agent, then model, then speed (ordinary rows first). */
  result(): UsageRow[] {
    return [...this.rows.values()].sort((a, b) =>
      a.date !== b.date ? a.date.localeCompare(b.date)
        : a.agent !== b.agent ? a.agent.localeCompare(b.agent)
        : a.model !== b.model ? a.model.localeCompare(b.model)
        : (a.speed ?? '').localeCompare(b.speed ?? ''),
    );
  }
}

/** YYYY-MM-DD of an ISO timestamp, in local time or UTC. "unknown" when unparseable. */
export function dayOf(iso: string, utc: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const y = utc ? d.getUTCFullYear() : d.getFullYear();
  const m = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
  const day = utc ? d.getUTCDate() : d.getDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
