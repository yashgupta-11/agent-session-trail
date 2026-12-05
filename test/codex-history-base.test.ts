// Codex rollouts that hold their history by reference (`history_base`), read
// at openai/codex rust-v0.174.0 (src/adapters/codex-history.ts names the
// files). A fork or a reverted thread is written as a new rollout whose
// session_meta points into an earlier rollout (`thread_id`, the rollout id at
// the end of its file name; `end_ordinal_exclusive`; `end_byte_offset`), and
// whose own lines are numbered on from that point. The fixture home
// `codex-history-base` is synthetic: a root session P, a fork F1 of P, a fork
// F2 of F1, a fork whose source is not on disk, a fork whose reference lies
// past the end of P, and a thread rewound by a revert (the later rollout's
// name carries the thread id and its own rollout id).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strictFailure, runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionEvent } from '../src/schema.js';
import { collectUsage } from '../src/usage.js';
import { FIXTURES, NO_HOME, collect, native, ofKind } from './helpers.js';

const HOME = FIXTURES + 'codex-history-base';
const DAY = HOME + '/sessions/2026/12/01/';
const id = (n: number): string => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = DAY + `rollout-2026-12-01T10-00-00-${id(1)}.jsonl`;
const F1 = DAY + `rollout-2026-12-01T10-10-00-${id(2)}.jsonl`;
const F2 = DAY + `rollout-2026-12-01T10-20-00-${id(3)}.jsonl`;
const MISSING = DAY + `rollout-2026-12-01T10-30-00-${id(4)}.jsonl`;
const SHORT = DAY + `rollout-2026-12-01T10-40-00-${id(5)}.jsonl`;
const ORIGINAL = DAY + `rollout-2026-12-01T11-00-00-${id(6)}.jsonl`;
const REVERTED = DAY + `rollout-2026-12-01T11-10-00-${id(6)}_${id(7)}.jsonl`;

/** Each message as [text, the session it was inherited from or "own"]. */
const messages = (events: SessionEvent[]): [string, string][] =>
  ofKind(events, 'message').map((m) => [m.text, m.inheritedFrom?.sessionId ?? 'own']);

const historyProblems = (events: SessionEvent[]): string[] =>
  ofKind(events, 'unknown').filter((e) => e.reason === 'read_error' && e.detail?.startsWith('referenced history not read')).map((e) => e.detail!);

test('a fork by reference reads its source up to the reference point first, marked as inherited, then its own lines', async () => {
  const { events, reports } = await collect(F1);
  assert.deepEqual(messages(events), [
    ['Root asks first', id(1)],
    ['Root answers first', id(1)],
    ['Fork one asks first', 'own'],
    ['Fork one answers first', 'own'],
    ['Fork one asks second', 'own'],
    ['Fork one answers second', 'own'],
  ]);
  assert.deepEqual(historyProblems(events), []);
  // The fork's own metadata comes first, so the session is the fork's.
  assert.equal(events[0]!.kind, 'session_info');
  assert.equal(events[0]!.inheritedFrom, undefined);
  const inherited = events.filter((e) => e.inheritedFrom);
  assert.ok(inherited.every((e) => e.inheritedFrom!.file === native(P)), 'inherited events name the file they came from');
  // Line numbers of inherited events count lines of that file: P's records 1 to 6 are its lines 2 to 7.
  assert.deepEqual([Math.min(...inherited.map((e) => e.line)), Math.max(...inherited.map((e) => e.line))], [2, 7]);
  // Usage stays with the file that holds the call: only the fork's two calls.
  const usage = ofKind(events, 'usage');
  assert.equal(usage.length, 2);
  assert.ok(usage.every((u) => !u.inheritedFrom && u.dedupeKey!.startsWith(`codex:${id(2)}:`) && !u.copied));
  // Only the fork's own lines are reported for drift; P's are reported when P is read.
  assert.equal(reports.length, 12);

  const { session } = await readSession(F1);
  assert.equal(session.id, id(2));
  assert.equal(session.startedAt, '2026-12-01T10:10:00.000Z', 'inherited records do not move the start back to the source\'s');
  assert.equal(session.counts.userMessages, 3);
  assert.deepEqual(session.usage, { input: 600, output: 140, cacheRead: 1900, cacheWrite: 0, reasoning: 10 });
});

test('a fork of a fork resolves the chain, each source up to its own reference point', async () => {
  const { events } = await collect(F2);
  assert.deepEqual(messages(events), [
    ['Root asks first', id(1)],
    ['Root answers first', id(1)],
    ['Fork one asks first', id(2)],
    ['Fork one answers first', id(2)],
    ['Fork two asks', 'own'],
    ['Fork two answers', 'own'],
  ]);
  assert.deepEqual(historyProblems(events), []);
  assert.equal(ofKind(events, 'usage').length, 1);
});

test('a reverted thread reads the original rollout up to the point it was rewound to', async () => {
  const { events } = await collect(REVERTED);
  assert.deepEqual(messages(events), [
    ['Kept question', id(6)],
    ['Kept answer', id(6)],
    ['Question after revert', 'own'],
    ['Answer after revert', 'own'],
  ]);
  assert.ok(events.filter((e) => e.inheritedFrom).every((e) => e.inheritedFrom!.file === native(ORIGINAL)));
});

test('a source that is not on disk: the fork reads its own lines and says why the rest is missing', async () => {
  const { events } = await collect(MISSING);
  assert.deepEqual(messages(events), [['Orphan fork asks', 'own'], ['Orphan fork answers', 'own']]);
  assert.deepEqual(historyProblems(events), [`referenced history not read: rollout ${id(99)} was not found`]);
  assert.equal(ofKind(events, 'unknown').find((e) => e.reason === 'read_error')!.line, 1, 'on the line of the reference');
});

test('a source shorter than the reference point: own lines only, never a partial history', async () => {
  const { events } = await collect(SHORT);
  assert.deepEqual(messages(events), [['Short fork asks', 'own'], ['Short fork answers', 'own']]);
  assert.deepEqual(historyProblems(events), [`referenced history not read: rollout ${id(1)} ends at record 11, before the reference point 40`]);
});

test('usage totals: inherited history adds no call, and a source that cannot be read does not make a fork unreadable', async () => {
  const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: HOME, utc: true, workers: 0 });
  const sum = (k: 'input' | 'cacheRead' | 'output'): number => report.rows.reduce((n, r) => n + r.usage[k], 0);
  // Every call once, from the file that made it: P 2, F1 2, F2 1, the two broken forks 1 each, the original 2, the revert 1.
  assert.equal(report.rows.reduce((n, r) => n + r.calls, 0), 10);
  assert.equal(sum('input'), 1700 + 600 + 100 + 500 + 600 + 1000 + 200);
  assert.equal(sum('cacheRead'), 800 + 1900 + 800 + 0 + 100 + 700 + 750);
  assert.equal(sum('output'), 250 + 140 + 40 + 50 + 70 + 170 + 85);
  assert.equal(report.duplicates, 0);
  assert.equal(report.unreadable, 0);
  // The same through worker threads.
  const viaWorkers = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: HOME, utc: true, workers: 2 });
  assert.deepEqual(viaWorkers.rows, report.rows);
});

test('doctor: a history that cannot be read is a note, not drift', async () => {
  const doc = await runDoctor({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: HOME });
  const a = doc.agents.find((x) => x.agent === 'codex')!;
  assert.equal(doc.clean, true, JSON.stringify(a.versions));
  assert.equal(strictFailure(doc), undefined);
  assert.equal(a.historyNotRead, 2);
  assert.deepEqual(a.invalidLines, []);
  const note = a.notes.find((n) => n.includes('earlier history'));
  assert.ok(note?.includes(`rollout ${id(99)} was not found`), note);
});

/** A Codex home in a temp folder, with lines written as given. */
function home(): string {
  return mkdtempSync(join(tmpdir(), 'ast-history-base-'));
}
function write(dir: string, name: string, lines: object[]): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + '\n').join(''));
  return file;
}
const meta = (sid: string, ordinal: number | undefined, base?: object): object => ({
  timestamp: '2026-12-02T09:00:00.000Z',
  ...(ordinal === undefined ? {} : { ordinal }),
  type: 'session_meta',
  payload: { id: sid, timestamp: '2026-12-02T09:00:00.000Z', cwd: '/work/demo', originator: 'codex_cli_rs', cli_version: '0.174.0', source: 'cli', history_mode: ordinal === undefined ? 'legacy' : 'paginated', ...(base ? { history_base: base } : {}) },
});
const said = (text: string, ordinal: number | undefined, role = 'user'): object => ({
  timestamp: '2026-12-02T09:00:01.000Z',
  ...(ordinal === undefined ? {} : { ordinal }),
  type: 'response_item',
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});

test('lines without record numbers are cut at the byte offset, which must end a line', async () => {
  const h = home();
  const parentLines = [meta(id(11), undefined), said('kept', undefined), said('also kept', undefined), said('after the cut', undefined)];
  const parent = write(join(h, 'archived_sessions'), `rollout-2026-12-02T09-00-00-${id(11)}.jsonl`, parentLines);
  const cut = parentLines.slice(0, 3).reduce((n, l) => n + Buffer.byteLength(JSON.stringify(l)) + 1, 0);
  // The fork lies in another folder than its source (archived), so the whole home is searched.
  const fork = write(join(h, 'sessions/2026/12/03'), `rollout-2026-12-03T09-00-00-${id(12)}.jsonl`, [meta(id(12), undefined, { thread_id: id(11), end_ordinal_exclusive: 3, end_byte_offset: cut }), said('fork', undefined)]);
  const { events } = await collect(fork);
  assert.deepEqual(messages(events), [['kept', id(11)], ['also kept', id(11)], ['fork', 'own']]);
  assert.equal(events.find((e) => e.inheritedFrom)!.inheritedFrom!.file, parent);

  const midLine = write(join(h, 'sessions/2026/12/03'), `rollout-2026-12-03T09-10-00-${id(13)}.jsonl`, [meta(id(13), undefined, { thread_id: id(11), end_ordinal_exclusive: 3, end_byte_offset: cut - 5 }), said('fork', undefined)]);
  const broken = await collect(midLine);
  assert.deepEqual(messages(broken.events), [['fork', 'own']]);
  assert.deepEqual(historyProblems(broken.events), [`referenced history not read: the reference point ${cut - 5} is not the end of a line in rollout ${id(11)}`]);
});

test('lines with record numbers are cut by number: a stale byte offset does not matter, a missing record does', async () => {
  const h = home();
  const day = join(h, 'sessions/2026/12/02');
  write(day, `rollout-2026-12-02T09-00-00-${id(21)}.jsonl`, [meta(id(21), 0), said('one', 1), said('two', 2), said('three', 3)]);
  // A rewrite of the source can change its byte lengths and keep its numbers.
  const stale = write(day, `rollout-2026-12-02T09-10-00-${id(22)}.jsonl`, [meta(id(22), 3, { thread_id: id(21), end_ordinal_exclusive: 3, end_byte_offset: 7 }), said('fork', 4)]);
  assert.deepEqual(messages((await collect(stale)).events), [['one', id(21)], ['two', id(21)], ['fork', 'own']]);

  write(day, `rollout-2026-12-02T09-20-00-${id(23)}.jsonl`, [meta(id(23), 0), said('one', 1), said('three', 3)]);
  const gap = write(day, `rollout-2026-12-02T09-30-00-${id(24)}.jsonl`, [meta(id(24), 4, { thread_id: id(23), end_ordinal_exclusive: 4, end_byte_offset: 100 }), said('fork', 5)]);
  const { events } = await collect(gap);
  assert.deepEqual(messages(events), [['fork', 'own']]);
  assert.deepEqual(historyProblems(events), [`referenced history not read: rollout ${id(23)} is missing record 2, before the reference point 4`]);
});

test('a line the parser never sees (invalid JSON) still comes after the inherited history', async () => {
  const h = home();
  const day = join(h, 'sessions/2026/12/02');
  write(day, `rollout-2026-12-02T09-00-00-${id(41)}.jsonl`, [meta(id(41), 0), said('one', 1)]);
  const fork = write(day, `rollout-2026-12-02T09-10-00-${id(42)}.jsonl`, [meta(id(42), 2, { thread_id: id(41), end_ordinal_exclusive: 2, end_byte_offset: 10 })]);
  writeFileSync(fork, '{not json\n' + JSON.stringify(said('fork', 3)) + '\n', { flag: 'a' });
  const { events } = await collect(fork);
  assert.deepEqual(events.map((e) => [e.kind, e.inheritedFrom ? 'inherited' : 'own']), [
    ['session_info', 'own'],
    ['message', 'inherited'],
    ['unknown', 'own'],
    ['message', 'own'],
  ]);
});

test('a chain that loops back is reported once, not followed for ever', async () => {
  const h = home();
  const day = join(h, 'sessions/2026/12/02');
  write(day, `rollout-2026-12-02T09-00-00-${id(31)}.jsonl`, [meta(id(31), 2, { thread_id: id(32), end_ordinal_exclusive: 2, end_byte_offset: 10 }), said('a', 3)]);
  const b = write(day, `rollout-2026-12-02T09-10-00-${id(32)}.jsonl`, [meta(id(32), 2, { thread_id: id(31), end_ordinal_exclusive: 2, end_byte_offset: 10 }), said('b', 3)]);
  const { events } = await collect(b);
  assert.deepEqual(messages(events), [['b', 'own']]);
  assert.deepEqual(historyProblems(events), [`referenced history not read: rollout ${id(32)} is referenced twice in one chain (a cycle)`]);
  // A rollout that names itself.
  const self = write(day, `rollout-2026-12-02T09-20-00-${id(33)}.jsonl`, [meta(id(33), 2, { thread_id: id(33), end_ordinal_exclusive: 2, end_byte_offset: 10 }), said('c', 3)]);
  assert.deepEqual(historyProblems((await collect(self)).events), [`referenced history not read: rollout ${id(33)} is referenced twice in one chain (a cycle)`]);
});
