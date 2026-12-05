// Codex forks, checked by construction instead of by example.
//
// A fork's file holds copies of its source's records, and three things about
// those copies depend on the release that wrote them and on what the source
// session had been through: whether a turn records its start, whether and
// where settings lines appear, and whether anything marks the end of the
// copies. Tests written from one failing example each kept missing the shape
// next to it. This file generates the shapes from what the Codex source
// writes and checks one property over all of them: every model call that was
// really made is counted once, on the day it was made, in every date window.
//
// What the generator follows (openai/codex, tags as named):
// - Every line is stamped with the time it is written, copied lines included
//   (rollout/src/recorder.rs, now_utc in the line writer, rust-v0.158.0).
// - A fork's file is its own session_meta, then the source's persisted
//   records (the source's session_meta and, for a fork of a fork, everything
//   that one had copied), then the fork's own settings line, all in one
//   append, then the fork's own turns (core/src/session/mod.rs,
//   InitialHistory::Forked with copied persistence). Its running token totals
//   continue the source's (the totals are seeded from the copied records).
// - `task_started.started_at` exists from rust-v0.119.0.
// - `thread_settings_applied` exists from rust-v0.135.0 and names its thread
//   (`thread_id`) from rust-v0.152.0. An ordinary session writes it naming
//   itself on every settings change (core/src/session/thread_settings.rs
//   emit_applied) and on every resume (session/mod.rs, "Checkpoint effective
//   settings even when no turn follows the resume"), and the line is kept in
//   the rollout (rollout/src/policy.rs), so a fork copies those too.
// - Subagents (read at rust-v0.147.0, core/src/agent/control/spawn.rs and
//   core/src/thread_rollout_truncation.rs). A spawned subagent's
//   session_meta names its parent under `source.subagent.thread_spawn` and
//   the file holds no other session_meta. One spawned plain copies nothing.
//   One spawned with its parent's last turns holds those turns from their
//   user message on, so without the line that started them, token counts
//   included. A line's stamp is the time it is written, and a rollout is
//   written when it is flushed: the subagent's first turn can start before
//   that, so what it inherited lies beside its own first records, and a
//   whole file can carry one stamp. Real files of 0.144 to 0.148 have these
//   shapes (checked by structure only), with settings lines, where there
//   are any, that name no thread.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findSessions } from '../src/discover.js';
import { readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { collectUsage } from '../src/usage.js';
import { NO_HOME } from './helpers.js';

interface Release {
  version: string;
  /** `task_started` records `started_at`. */
  turnStart: boolean;
  /** `thread_settings_applied` is written at all. */
  settings: boolean;
  /** and names its thread. */
  threadId: boolean;
}
const R100: Release = { version: '0.100.0', turnStart: false, settings: false, threadId: false };
const R125: Release = { version: '0.125.0', turnStart: true, settings: false, threadId: false };
const R140: Release = { version: '0.140.0', turnStart: true, settings: true, threadId: false };
const R158: Release = { version: '0.158.0', turnStart: true, settings: true, threadId: true };

/** A model call that was really made: by which session, when, and the one bit of input tokens that identifies it in a total. */
interface Call {
  bit: number;
  session: string;
  at: number;
  /** Start and end of the turn it was made in. */
  turnStart: number;
  turnEnd: number;
}
/** One line of a rollout as its session wrote it: the time of writing and the record without its stamp. */
interface Line {
  at: number;
  rec: Record<string, unknown>;
  /** The call a token_count line records. */
  call?: Call;
  /** The stamp the line is written with, when that is not `at` (a rollout flushed in one go). */
  stamp?: number;
  /** A copied call whose turn's start line was cut off. */
  cut?: boolean;
}
interface Session {
  id: string;
  release: Release;
  created: number;
  lines: Line[];
  /** Calls this session made itself. */
  calls: Call[];
  /** Running totals after the last line, which a fork of this session continues. */
  totals: { input: number; output: number };
  /** Time of the last line it wrote itself (its last own activity). */
  lastOwn: number;
}

/** A moment on a day of November 2026. `late` puts it ten seconds before midnight, so that the turns that follow run into the next day. */
const day = (d: number, late = false): number => (late ? Date.UTC(2026, 10, d, 23, 59, 50) : Date.UTC(2026, 10, d, 10, 0, 0));
const iso = (ms: number): string => new Date(ms).toISOString();
const dayOf = (ms: number): string => iso(ms).slice(0, 10);

class Generator {
  private nextBit = 0;
  readonly calls: Call[] = [];

  private meta(s: Session, extra: Record<string, unknown> = {}): Line {
    return { at: s.created, rec: { type: 'session_meta', payload: { id: s.id, timestamp: iso(s.created), cwd: '/work/demo', originator: 'codex_cli_rs', cli_version: s.release.version, source: 'cli', model_provider: 'openai', ...extra } } };
  }

  private settingsLine(s: Session, at: number): Line[] {
    if (!s.release.settings) return [];
    return [{ at, rec: { type: 'event_msg', payload: { type: 'thread_settings_applied', ...(s.release.threadId ? { thread_id: s.id } : {}), thread_settings: { model: 'gpt-5.5' } } } }];
  }

  /**
   * One turn starting at `at` with `calls` model calls ten seconds apart,
   * closed ten seconds after the last. `items` writes each reply's response
   * item ahead of its token count, as Codex does.
   */
  private turn(s: Session, at: number, calls: number, settingsMidTurn = false, items = false): void {
    const turnId = `t${s.lines.length}`;
    const end = at + 10_000 * (calls + 1);
    s.lines.push({ at, rec: { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId, ...(s.release.turnStart ? { started_at: Math.floor(at / 1000) } : {}) } } });
    s.lines.push({ at, rec: { type: 'turn_context', payload: { turn_id: turnId, cwd: '/work/demo', model: 'gpt-5.5' } } });
    s.lines.push({ at: at + 1000, rec: { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Next step.' }] } } });
    for (let i = 0; i < calls; i++) {
      const callAt = at + 10_000 * (i + 1);
      const input = 2 ** this.nextBit;
      const call: Call = { bit: this.nextBit++, session: s.id, at: callAt, turnStart: at, turnEnd: end };
      this.calls.push(call);
      s.calls.push(call);
      s.totals = { input: s.totals.input + input, output: s.totals.output + 1 };
      const usage = (inp: number, out: number) => ({ input_tokens: inp, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: out, reasoning_output_tokens: 0, total_tokens: inp + out });
      // The reply's own item is written when it arrives, two seconds before the token count of its call.
      if (items) s.lines.push({ at: callAt - 2000, rec: { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Working.' }] } } });
      s.lines.push({ at: callAt, call, rec: { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(s.totals.input, s.totals.output), last_token_usage: usage(input, 1), model_context_window: 272000 }, rate_limits: null } } });
      // A setting changed while the turn was running (a steer): the line lands between two calls of one turn.
      if (settingsMidTurn && i === 0) s.lines.push(...this.settingsLine(s, callAt + 2000));
    }
    // The release that records a turn's start records its end too (both from 0.119).
    s.lines.push({ at: end, rec: { type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, last_agent_message: 'Done.', ...(s.release.turnStart ? { completed_at: Math.floor(end / 1000), started_at: Math.floor(at / 1000) } : {}) } } });
    s.lastOwn = end;
  }

  /**
   * The lines a session writes itself. `sittings` are the times it was
   * opened: the first is its creation, each later one a resume, which a
   * release with settings lines marks with one. Each sitting has two turns,
   * the first with two calls. `busy` adds the settings lines an ordinary
   * session can also hold: one right after its metadata and one between and
   * inside its turns. `lead` is how long after being opened the first turn
   * starts: seconds for a person typing, a fraction of one for a fork made
   * with its prompt already given.
   */
  private own(s: Session, sittings: number[], busy: boolean, first: boolean, lead = 5000): void {
    sittings.forEach((at, i) => {
      if (i > 0 || (first && busy)) s.lines.push(...this.settingsLine(s, at));
      this.turn(s, at + (i === 0 ? lead : 5000), 2, busy);
      if (busy) s.lines.push(...this.settingsLine(s, at + 60_000));
      this.turn(s, at + 120_000, 1);
    });
  }

  /**
   * A subagent spawned by `parent` at `created`, which does one turn of its
   * own. `inherit` is how many of the parent's last turns it is given (0: a
   * plain subagent, which copies nothing). The first inherited turn comes
   * from its user message on, so without its start line and with its token
   * counts; later ones whole. After them, the settings line a release that
   * has one appends. Two layouts:
   * - `beside` false, the order the source queues the records in
   *   (session.rs awaits the inherited history before the spawn returns):
   *   everything inherited, then the subagent's own turn.
   * - `beside` true, the order real files of 0.144 to 0.148 show: a turn
   *   start at the subagent's creation, the inherited records, the turn's
   *   start again, then the subagent's own calls.
   * `oneFlush` writes the whole file at the moment the subagent finished,
   * every line with that one stamp. `steer` puts a settings line of the
   * subagent's own thread between the two calls of its turn (a setting
   * changed while the turn ran).
   */
  subagent(id: string, release: Release, parent: Session, created: number, inherit: number, beside: boolean, oneFlush: boolean, steer = false): Session {
    // A subagent given turns counts on from the parent's totals as they stood when it was spawned.
    let totals = { input: 0, output: 0 };
    if (inherit) {
      for (const l of parent.lines) {
        const t = (l.rec.payload as { info?: { total_token_usage?: { input_tokens: number; output_tokens: number } } | null }).info?.total_token_usage;
        if (t && l.at <= created) totals = { input: t.input_tokens, output: t.output_tokens };
      }
    }
    const s: Session = { id, release, created, lines: [], calls: [], totals, lastOwn: created };
    s.lines.push(this.meta(s, { source: { subagent: { thread_spawn: { parent_thread_id: parent.id, depth: 1 } } }, ...(inherit ? { forked_from_id: parent.id } : {}) }));
    // Codex opens a session with a token_count that only carries rate limits: no call.
    s.lines.push({ at: created, rec: { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } } });
    const mark = s.lines.length;
    this.turn(s, created, 2, steer, true);
    if (inherit) {
      const kind = (l: Line): string | undefined => (l.rec.payload as { type?: string }).type;
      const starts = parent.lines.map((l, i) => (kind(l) === 'task_started' && l.at <= created ? i : -1)).filter((i) => i >= 0);
      const first = starts[starts.length - inherit]!;
      const firstUser = parent.lines.findIndex((l, i) => i > first && l.rec.type === 'response_item');
      const inherited: Line[] = parent.lines.slice(firstUser).filter((l) => l.at <= created).map((l, i) => {
        // A call of the turn whose start line was cut off has nothing in the copy that says when it was made.
        const nextStart = parent.lines.slice(firstUser).findIndex((x) => kind(x) === 'task_started');
        return { ...l, at: created, ...(l.call && (nextStart < 0 || i < nextStart) ? { cut: true } : {}) };
      });
      const own = s.lines[mark]!;
      s.lines.splice(beside ? mark + 1 : mark, 0, ...inherited, ...this.settingsLine(s, created), ...(beside ? [{ ...own }] : []));
    }
    if (oneFlush) for (const l of s.lines) l.stamp = s.lastOwn;
    return s;
  }

  root(id: string, release: Release, sittings: number[], busy: boolean): Session {
    const s: Session = { id, release, created: sittings[0]!, lines: [], calls: [], totals: { input: 0, output: 0 }, lastOwn: sittings[0]! };
    s.lines.push(this.meta(s));
    this.own(s, sittings, busy, true);
    return s;
  }

  /**
   * A fork of `source` made at `sittings[0]`: its own metadata, the source's
   * lines so far (`upTo` of them, all when omitted) stamped with that one
   * moment, its own settings line, then its own sittings (none when `used`
   * is false: a fork that was made and never used).
   */
  fork(id: string, release: Release, source: Session, sittings: number[], busy: boolean, upTo?: number, used = true, lead = 5000): Session {
    const created = sittings[0]!;
    const copied = source.lines.filter((l) => l.at <= created).slice(0, upTo);
    // The totals a fork continues are those of the last copied token_count.
    let totals = { input: 0, output: 0 };
    for (const l of copied) {
      const info = (l.rec.payload as { info?: { total_token_usage?: { input_tokens: number; output_tokens: number } } }).info?.total_token_usage;
      if (info) totals = { input: info.input_tokens, output: info.output_tokens };
    }
    const s: Session = { id, release, created, lines: [], calls: [], totals, lastOwn: created };
    s.lines.push(this.meta(s, { forked_from_id: source.id }));
    for (const l of copied) s.lines.push({ ...l, at: created });
    s.lines.push(...this.settingsLine(s, created));
    if (used) this.own(s, sittings, busy, false, lead);
    return s;
  }
}

interface Home {
  name: string;
  dir: string;
  sessions: Session[];
  /** Sessions whose file is on disk. */
  present: Set<string>;
  calls: Call[];
}

const ID = { s: '55555555-5555-4555-8555-555555555555', t: '77777777-7777-4777-8777-777777777777', u: '66666666-6666-4666-8666-666666666666', w: '44444444-4444-4444-8444-444444444444', x: '33333333-3333-4333-8333-333333333333', v: '88888888-8888-4888-8888-888888888888', a: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', f: 'ffffffff-ffff-4fff-8fff-ffffffffffff', g: '99999999-9999-4999-8999-999999999999', h: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', n: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };

type Placement = 'sessions' | 'archived' | 'absent' | 'middle-absent';

/**
 * One home: a session A (opened on the 3rd and resumed on the 6th), a fork F
 * of A made on the 9th and resumed on the 12th, a fork G of F made on the
 * 15th (a fork of a fork, and of a resumed session, started with a prompt), a fork H of A's first
 * turn only, made on the 10th, and a fork N of A made on the 18th and never
 * used. `placement` says where A's file is, or that F's is gone. With `late`
 * A's sittings and F's second begin seconds before midnight: the first turn
 * of each makes one call on each side of it, and the second turn lies wholly
 * on the next day. Four subagents of A are spawned a minute after its last
 * turn (see `subagent`): S plain, T with A's last turn, U and V with its last
 * two in each layout; W and X are subagents of the fork F, one in each
 * layout, given turns that reach back into what F copied from A. With `oneFlush` each is written in one go.
 */
function makeHome(name: string, rootRelease: Release, forkRelease: Release, busy: boolean, placement: Placement, late: boolean, oneFlush: boolean): Home {
  const gen = new Generator();
  const a = gen.root(ID.a, rootRelease, [day(3, late), day(6, late)], busy);
  const f = gen.fork(ID.f, forkRelease, a, [day(9), day(12, late)], busy);
  // G is made with its prompt: its first turn starts a fifth of a second after the copy.
  const g = gen.fork(ID.g, forkRelease, f, [day(15)], busy, undefined, true, 200);
  // The first turn of A only: its metadata, the optional settings line and the turn's lines up to task_complete.
  const firstTurnEnd = a.lines.findIndex((l) => (l.rec.payload as { type?: string }).type === 'task_complete') + 1;
  const h = gen.fork(ID.h, forkRelease, a, [day(10)], false, firstTurnEnd);
  const n = gen.fork(ID.n, forkRelease, a, [day(18)], false, undefined, false);
  // Subagents, which a release has from the time it records turn times.
  // Four of A, spawned when its second sitting was done: S plain, T with A's
  // last turn, U and V with its last two, one in each layout. Two of the
  // fork F, spawned after its first two turns and given its last three, one
  // in each layout: the first of the three is a turn F copied from A.
  const subagents: Session[] = [];
  if (forkRelease.turnStart) {
    const afterA = a.lastOwn + 60_000;
    subagents.push(
      gen.subagent(ID.s, forkRelease, a, afterA, 0, false, oneFlush, busy),
      gen.subagent(ID.t, forkRelease, a, afterA + 1000, 1, true, oneFlush),
      gen.subagent(ID.u, forkRelease, a, afterA + 2000, 2, false, oneFlush),
      gen.subagent(ID.v, forkRelease, a, afterA + 3000, 2, true, oneFlush),
      gen.subagent(ID.w, forkRelease, f, day(9) + 200_000, 3, false, oneFlush, busy),
      gen.subagent(ID.x, forkRelease, f, day(9) + 201_000, 3, true, oneFlush),
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-codex-gen-'));
  const sessions = [a, f, g, h, n, ...subagents];
  const present = new Set<string>();
  for (const s of sessions) {
    if (s === a && placement === 'absent') continue;
    if (s === f && placement === 'middle-absent') continue;
    present.add(s.id);
    const d = new Date(s.created);
    const pad = (x: number) => String(x).padStart(2, '0');
    const folder = s === a && placement === 'archived'
      ? join(dir, 'archived_sessions')
      : join(dir, 'sessions', String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate()));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `rollout-${iso(s.created).slice(0, 19).replace(/:/g, '-')}-${s.id}.jsonl`);
    writeFileSync(file, s.lines.map((l) => JSON.stringify({ timestamp: iso(l.stamp ?? l.at), ...l.rec })).join('\n') + '\n');
    const last = new Date(Math.max(...s.lines.map((l) => l.stamp ?? l.at)));
    utimesSync(file, last, last);
  }
  return { name, dir, sessions, present, calls: gen.calls };
}

/** Which calls a set of rows holds, and on which day: each call's input is its own bit. */
function reported(rows: { date: string; calls: number; usage: { input: number } }[], home: Home): Map<number, string> {
  const out = new Map<number, string>();
  let count = 0;
  for (const r of rows) {
    count += r.calls;
    for (const c of home.calls) {
      if (Math.floor(r.usage.input / 2 ** c.bit) % 2 === 1) {
        assert.ok(!out.has(c.bit), `${home.name}: call ${c.bit} is in two rows`);
        out.set(c.bit, r.date);
      }
    }
  }
  assert.equal(count, out.size, `${home.name}: ${count} calls reported, ${out.size} distinct ones, so one was counted twice`);
  return out;
}

/**
 * A home whose last element is a reason is a known failure, run and reported
 * as `todo` (it does not fail the suite, and is not skipped): the shape is
 * real enough to keep in view and the adapter does not handle it yet.
 */
const HOMES: [string, Release, Release, boolean, boolean, boolean, string?][] = [
  ['0.100 (no turn times, no settings line)', R100, R100, false, false, false],
  ['0.125 (turn times, no settings line)', R125, R125, false, false, false],
  ['0.140 (settings line without thread id)', R140, R140, false, false, false],
  ['0.140, settings lines at start, between and inside turns', R140, R140, true, false, false],
  ['0.158 (settings line names its thread)', R158, R158, false, false, false],
  ['0.158, settings lines at start, between and inside turns', R158, R158, true, false, false],
  ['parent 0.100, forks 0.158', R100, R158, true, false, false],
  ['parent 0.158, forks 0.100', R158, R100, true, false, false],
  ['0.100, turns over midnight', R100, R100, false, true, false],
  ['0.125, turns over midnight', R125, R125, false, true, false],
  ['0.158, settings lines everywhere, turns over midnight', R158, R158, true, true, false],
  ['parent 0.158, forks 0.100, turns over midnight', R158, R100, true, true, false],
  ['0.147, subagent files written in one flush', R140, R140, true, false, true],
  ['0.147 written in one flush, turns over midnight', R140, R140, false, true, true],
  ['0.125, subagent files written in one flush', R125, R125, false, false, true],
  // The subagent's own settings line lies inside its first turn and its file has no pause: the
  // calls before that line are taken for inherited ones and left undated (missing, not misdated).
  ['0.158, subagent files written in one flush, settings lines everywhere', R158, R158, true, false, true, 'a one-flush subagent file with its own settings line inside its first turn: the calls before the line come out undated'],
];
const PLACEMENTS: Placement[] = ['sessions', 'archived', 'absent', 'middle-absent'];

for (const [label, rootRelease, forkRelease, busy, late, oneFlush, knownFailure] of HOMES) {
  for (const placement of PLACEMENTS) {
    const name = `${label}; parent ${placement}`;
    test(`codex forks, generated: every call once and on its day in every window (${name})`, knownFailure ? { todo: knownFailure } : {}, async () => {
      const home = makeHome(name, rootRelease, forkRelease, busy, placement, late, oneFlush);
      const base = { home: NO_HOME, env: {}, agents: ['codex' as const], codexHome: home.dir, utc: true, workers: 0 };
      const byId = new Map(home.sessions.map((s) => [s.id, s]));
      // A call is known to the files on disk when its own session's file is
      // there or a fork that copied it is. The generator's forks all descend
      // from A, so with A gone its later calls live on in F and G, its first
      // turn in H, and all of them in N.
      const known = home.calls.filter((c) => home.sessions.some((s) => home.present.has(s.id) && s.lines.some((l) => l.call === c)));
      // The day a call must be reported on, given the files that are read
      // (`on`: all that are on disk, or those a `--since` window lists).
      // Its own session's file among them: the day its line was written (the
      // day it was made, or the flush a moment later), always.
      // Known only from copies: the first file in name order that holds one
      // decides, since totals count a call the first time it is seen.
      // - A copy of a whole turn keeps the turn's start and end when the
      //   release that made the call recorded them, which settles the day
      //   when both are on one day.
      // - A copy that keeps no turn times: a fork still holds its origin's
      //   start and the fork time, days apart here; a subagent holds nothing
      //   (the turn's start line was cut off). Either way no day is certain
      //   and the call has none ("unknown"), never a wrong one.
      const stampDay = (x: Session, c: Call): string => {
        const line = x.lines.find((l) => l.call === c)!;
        return dayOf(line.stamp ?? line.at);
      };
      const expected = (c: Call, on: Set<string>): string | undefined => {
        const maker = byId.get(c.session)!;
        if (on.has(c.session)) return stampDay(maker, c);
        const holder = home.sessions.filter((x) => on.has(x.id) && x.lines.some((l) => l.call === c)).sort((x, y) => x.created - y.created)[0];
        if (!holder) return undefined;
        const line = holder.lines.find((l) => l.call === c)!;
        return !line.cut && maker.release.turnStart && dayOf(c.turnStart) === dayOf(c.turnEnd) ? dayOf(c.at) : 'unknown';
      };
      const who = (c: Call): string => `call ${c.bit} of ${c.session.slice(0, 1)} made ${iso(c.at)}`;

      // No window: every known call exactly once, each on its day or on none.
      const all = reported((await collectUsage(base)).rows, home);
      assert.deepEqual([...all.keys()].sort((x, y) => x - y), known.map((c) => c.bit).sort((x, y) => x - y), `${name}: the calls counted`);
      for (const c of known) assert.equal(all.get(c.bit), expected(c, home.present), `${name}: ${who(c)}`);
      // The same rows through worker threads, and from the cache on a second run.
      const plain = (await collectUsage(base)).rows;
      assert.deepEqual((await collectUsage({ ...base, workers: 3 })).rows, plain, `${name}: with workers`);
      const cache = join(home.dir, 'cache');
      assert.deepEqual((await collectUsage({ ...base, cache })).rows, plain, `${name}: first cached run`);
      const warm = await collectUsage({ ...base, cache });
      assert.equal(warm.read, 0, `${name}: second cached run reads nothing`);
      assert.deepEqual(warm.rows, plain, `${name}: from the cache`);

      // Every window whose ends are days on which something happened, asked
      // the way `stats --since` asks: files last written before the day
      // before `since` are not listed.
      const lastWrite = (x: Session): number => Math.max(...x.lines.map((l) => l.stamp ?? l.at));
      const days = [...new Set(home.calls.map((c) => dayOf(c.at)))].sort();
      const ends: (string | undefined)[] = [undefined, ...days];
      for (const since of ends) {
        for (const until of ends) {
          if (since && until && since > until) continue;
          if (!since && !until) continue;
          const cutoff = since ? Date.parse(since + 'T00:00:00Z') - 86_400_000 : -Infinity;
          const listed = new Set(home.sessions.filter((x) => home.present.has(x.id) && lastWrite(x) >= cutoff).map((x) => x.id));
          const opts = { ...base, ...(since ? { since, modifiedSince: new Date(cutoff) } : {}), ...(until ? { until } : {}) };
          const report = await collectUsage(opts);
          const got = reported(report.rows, home);
          const inWindow = (d: string | undefined): boolean => d !== undefined && d !== 'unknown' && (!since || d >= since) && (!until || d <= until);
          const w = `${name}, window ${since ?? ''}..${until ?? ''}`;
          for (const c of known) {
            const day = expected(c, listed);
            assert.equal(got.has(c.bit), inWindow(day), `${w}: ${who(c)}, expected on ${day}`);
            // A call that was really made inside the window is never missing from it
            // for want of a file: its own session's file was written after it.
            if (home.present.has(c.session) && inWindow(dayOf(c.at))) assert.ok(got.has(c.bit), `${w}: ${who(c)} is missing`);
            // And none made outside the window is ever counted in it.
            if (got.has(c.bit)) assert.ok(inWindow(dayOf(c.at)) || inWindow(stampDay(byId.get(c.session)!, c)), `${w}: ${who(c)} was counted in a window it was not made in`);
          }
          for (const bit of got.keys()) assert.ok(known.some((c) => c.bit === bit), `${w}: unknown call ${bit}`);
          // Whatever has no certain day is said to be left out, not dropped in silence.
          assert.equal(report.undatedOutsideWindow, known.filter((c) => expected(c, listed) === 'unknown').length, `${w}: calls of no certain day, counted as left out`);
        }
      }

      // Each session's own start and end are its own, whatever it copied.
      const refs: SessionRef[] = [];
      for await (const r of findSessions(base)) refs.push(r);
      assert.equal(refs.length, home.present.size);
      for (const ref of refs) {
        const s = byId.get(ref.id)!;
        const { session, events } = await readSession(ref, { keepEvents: true });
        // A call the session made itself is never marked as a copy of another's.
        for (const e of events ?? []) {
          if (e.kind !== 'usage') continue;
          const call = home.calls.find((c) => 2 ** c.bit === e.usage.input)!;
          if (call.session === s.id) assert.equal(e.copied, undefined, `${name}: ${s.id.slice(0, 1)}'s own call ${call.bit} is marked copied`);
        }
        assert.equal(session.startedAt, iso(s.created), `${name}: start of ${s.id.slice(0, 1)}`);
        assert.equal(session.endedAt, iso(Math.max(s.lastOwn, ...s.lines.map((l) => l.stamp ?? 0))), `${name}: end of ${s.id.slice(0, 1)}`);
      }
    });
  }
}
