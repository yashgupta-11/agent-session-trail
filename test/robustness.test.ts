import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { readLines } from '../src/lines.js';
import { readEvents, readSession } from '../src/read.js';
import type { AgentId } from '../src/schema.js';
import { DoctorAggregator, runDoctor, strictFailure } from '../src/doctor.js';
import { SQLITE_MISSING } from '../src/sqlite.js';
import { collectUsage } from '../src/usage.js';
import { CLAUDE_MAIN, CLAUDE_OLD, CODEX_LEGACY, CODEX_MAIN, CODEX_MID, FIXTURES, HAS_SQLITE, HAS_ZSTD, NO_HOME, buildDb, sqliteTest, tokenRuleSql, settle } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-test-'));

async function lines(file: string, opts = {}) {
  const out = [];
  for await (const l of readLines(file, opts)) out.push(l);
  return out;
}

test('line reader: CRLF, no final newline, UTF-8 split across chunks, blank lines', async () => {
  const f = join(dir, 'lines.jsonl');
  writeFileSync(f, '{"a":"é"}\r\n\n{"b":"日本"}');
  const got = await lines(f, { highWaterMark: 3 });
  assert.deepEqual(got, [
    { line: 1, text: '{"a":"é"}' },
    { line: 2, text: '' },
    { line: 3, text: '{"b":"日本"}' },
  ]);
});

test('line reader: a raw carriage return or U+2028 inside a line does not split it', async () => {
  const f = join(dir, 'separators.jsonl');
  writeFileSync(f, '{"a":"x\ry"}\n{"b":"p q"}\n');
  const got = await lines(f);
  assert.equal(got.length, 2);
});

test('line reader: over-long lines are skipped, not buffered, and reading continues', async () => {
  const f = join(dir, 'long.jsonl');
  writeFileSync(f, `{"a":1}\n${'x'.repeat(5000)}\n{"b":2}\n${'y'.repeat(5000)}`);
  const got = await lines(f, { maxLineBytes: 1000, highWaterMark: 256 });
  assert.deepEqual(got, [
    { line: 1, text: '{"a":1}' },
    { line: 2, tooLong: 5000 },
    { line: 3, text: '{"b":2}' },
    { line: 4, tooLong: 5000 },
  ]);
});

test('a missing file yields one read_error event and no exception', async () => {
  const events = [];
  for await (const e of readEvents(join(dir, 'missing.jsonl'), { agent: 'claude-code' })) events.push(e);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'unknown');
  assert.equal(events[0]!.kind === 'unknown' && events[0]!.reason, 'read_error');
});

/** Deterministic pseudo-random numbers, so a failure can be replayed. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

const WEIRD: unknown[] = [null, 0, -1, 1e308, '', 'x', true, [], [null], {}, { type: 5 }, [{ type: 'text' }], [{ type: null, text: 7 }]];

function mutate(v: unknown, r: () => number, depth: number): unknown {
  if (r() < 0.15) return WEIRD[Math.floor(r() * WEIRD.length)];
  if (Array.isArray(v)) return depth > 6 ? v : v.map((x) => mutate(x, r, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (r() > 0.1) out[k] = mutate(x, r, depth + 1);
    return out;
  }
  return v;
}

test('never throws: every fixture record mutated many ways', async () => {
  const sources: [string, AgentId][] = [
    [CLAUDE_MAIN, 'claude-code'],
    [CLAUDE_OLD, 'claude-code'],
    [CODEX_MAIN, 'codex'],
    [CODEX_LEGACY, 'codex'],
    [CODEX_MID, 'codex'],
  ];
  const r = rng(42);
  let records = 0;
  for (const [src, agent] of sources) {
    const recs = readFileSync(src, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    for (let round = 0; round < 40; round++) {
      const out = recs.map((x) => JSON.stringify(mutate(x, r, 0)));
      // also truncate a random line, and add garbage
      const cut = Math.floor(r() * out.length);
      out[cut] = out[cut]!.slice(0, Math.floor(r() * out[cut]!.length));
      out.push('garbage', '42', '"str"', '{}', '[]');
      const f = join(dir, `fuzz-${agent}-${round}.jsonl`);
      writeFileSync(f, out.join('\n'));
      let reports = 0;
      const lineSeen = new Set<number>();
      for await (const e of readEvents(f, { agent, onRecord: () => reports++ })) lineSeen.add(e.line);
      records += out.length;
      // every non-blank line produced a report
      assert.equal(reports, out.filter((l) => l.trim()).length);
    }
  }
  assert.ok(records > 1000);
});

test('without node:sqlite (Node before 22.13) a SQLite store becomes one unknown read_error event, and stats still runs', { skip: HAS_SQLITE && 'this Node has node:sqlite' }, async () => {
  const data = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-nosqlite-')), 'opencode');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'opencode.db'), 'SQLite format 3\0');
  const events = [];
  for await (const e of readEvents(join(data, 'opencode.db'))) events.push(e);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'unknown');
  assert.equal(events[0]!.kind === 'unknown' && events[0]!.reason, 'read_error');
  assert.match(events[0]!.kind === 'unknown' ? events[0]!.detail ?? '' : '', /node:sqlite .*Node 22\.13/);
  const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['opencode'], opencodeDataDir: data, workers: 0 });
  assert.deepEqual(report.rows, []);
  assert.deepEqual([report.unreadable, report.unreadableStores, report.unreadableNeedingSqlite], [1, 1, 1], 'the store left out of the totals is counted, with its cause');
  // doctor: not checked, so a note and no drift; --strict still fails, because the store was not read.
  const doc = await runDoctor({ home: NO_HOME, env: {}, agents: ['opencode'], opencodeDataDir: data });
  const a = doc.agents.find((x) => x.agent === 'opencode')!;
  assert.equal(doc.clean, true);
  assert.equal(a.storesNeedingSqlite, 1);
  assert.equal(a.invalid, 0);
  assert.match(a.notes.join('\n'), /1 SQLite store not checked: node:sqlite needs Node 22\.13 or later/);
  assert.equal(doc.storesNeedingSqlite, 1);
  assert.match(strictFailure(doc) ?? '', /1 SQLite store not checked/, 'doctor --strict fails when a store could not be checked');
});

test('collectUsage counts the sessions and whole stores it could not read (a compressed rollout, a damaged database), with or without the cache and workers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-session-trail-unreadable-'));
  const data = join(root, 'opencode');
  mkdirSync(data, { recursive: true });
  // A SQLite header followed by garbage: listed by discovery, unreadable on every Node.
  writeFileSync(join(data, 'opencode.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4080, 0x5a)]));
  const claude = join(root, 'claude');
  mkdirSync(join(claude, 'projects', '-work-demo'), { recursive: true });
  fs.copyFileSync(CLAUDE_MAIN, join(claude, 'projects', '-work-demo', '11111111-1111-4111-8111-111111111111.jsonl'));
  // A damaged compressed Codex rollout: unreadable with or without zstd.
  const codex = join(root, 'codex');
  const day = join(codex, 'sessions', '2026', '11', '20');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-2026-11-20T09-00-00-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jsonl.zst'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0, 0]));
  const base = { home: NO_HOME, env: { CLAUDE_CONFIG_DIR: claude }, agents: ['opencode', 'claude-code', 'codex'] as AgentId[], opencodeDataDir: data, claudeDirs: [claude], codexHome: codex };
  const cache = join(root, 'cache');
  for (const opts of [{ workers: 0 }, { workers: 2 }, { workers: 0, cache }, { workers: 0, cache }]) {
    const report = await collectUsage({ ...base, ...opts });
    assert.equal(report.sessions, 3, JSON.stringify(opts));
    assert.equal(report.unreadable, 2, JSON.stringify(opts));
    assert.equal(report.unreadableStores, 1, 'the damaged database is one store, not one session');
    assert.equal(report.unreadableNeedingSqlite, HAS_SQLITE ? 0 : 1, JSON.stringify(opts));
    assert.equal(report.unreadableNeedingZstd, HAS_ZSTD ? 0 : 1, JSON.stringify(opts));
    assert.ok(report.rows.length > 0, 'the readable session still counts');
  }
});

/** node:sqlite opens URI file names (`immutable=1`) from Node 22.15 and 23.10; older lines fall back to a plain open. */
const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
const URI_SKIP = !HAS_SQLITE ? 'node:sqlite needs Node 22.13 or later' : (major === 22 && minor < 15) || (major === 23 && minor < 10) ? 'this node:sqlite takes no URI file names' : false;

/** An OpenCode data folder whose database is in WAL mode, closed, so SQLite has removed its side files. */
async function walStore(): Promise<{ data: string; db: string }> {
  const data = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-wal-')), 'opencode');
  mkdirSync(data, { recursive: true });
  const db = join(data, 'opencode.db');
  const t = { input: 1000, output: 100, reasoning: 0, read: 0, write: 0 };
  await buildDb(db, 'PRAGMA journal_mode=WAL;\n' + readFileSync(join(FIXTURES, 'opencode/schema-v1.sql'), 'utf8') + tokenRuleSql([['msg_w1', '2026-11-01T00:00:00Z', 'openai', 'gpt-5', t]]));
  // A store the agent closed some time ago, not one written this instant
  // (which the usage cache would rightly not keep yet).
  await settle(data);
  return { data, db };
}

test('reading a WAL database the agent has closed leaves no -wal or -shm beside it, and a second cached run reads nothing', { skip: URI_SKIP }, async () => {
  const { data, db } = await walStore();
  assert.deepEqual(fs.readdirSync(data), ['opencode.db'], 'the fixture starts with no side files');
  const cache = join(dirname(data), 'cache');
  const opts = { home: NO_HOME, env: {}, agents: ['opencode'] as AgentId[], opencodeDataDir: data, workers: 0, cache };
  const first = await collectUsage(opts);
  assert.equal(first.rows.reduce((a, r) => a + r.calls, 0), 1);
  assert.deepEqual(fs.readdirSync(data), ['opencode.db'], 'no side files after a read');
  const second = await collectUsage(opts);
  assert.equal(second.read, 0, 'the fingerprint (database plus -wal) did not change, so nothing is read again');
  assert.deepEqual(second.rows, first.rows);
  for await (const e of readEvents(db + '#ses_rule')) assert.notEqual(e.kind, 'unknown');
  assert.deepEqual(fs.readdirSync(data), ['opencode.db']);
});

const READ_ONLY_SKIP = URI_SKIP || process.platform === 'win32' ? 'folder permissions differ on Windows' : process.getuid?.() === 0 ? 'root ignores folder permissions' : false;
test('a WAL database in a folder this process cannot write is still read', { skip: READ_ONLY_SKIP }, async () => {
  const { data, db } = await walStore();
  fs.chmodSync(data, 0o555);
  try {
    const events = [];
    for await (const e of readEvents(db + '#ses_rule')) events.push(e);
    assert.deepEqual(events.filter((e) => e.kind === 'unknown'), [], 'a plain read-only open fails here: it cannot create -shm');
    assert.equal(events.filter((e) => e.kind === 'usage').length, 1);
  } finally {
    fs.chmodSync(data, 0o755);
  }
});

sqliteTest('a WAL database the agent has open is read through its -wal, so the latest writes count', async () => {
  const { db } = await walStore();
  const { DatabaseSync } = (await import('node:sqlite' as string)) as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
  const agent = new DatabaseSync(db);
  try {
    // The agent keeps its connection open and its newest message sits in the -wal, not yet in the main file.
    agent.exec('PRAGMA wal_autocheckpoint=0;');
    const t = { input: 2000, output: 200, reasoning: 0, read: 0, write: 0 };
    agent.exec(tokenRuleSql([['msg_w2', '2026-11-02T00:00:00Z', 'openai', 'gpt-5', t]]).split('\n')[1]!);
    assert.ok(fs.existsSync(db + '-wal') && fs.existsSync(db + '-shm'));
    const events = [];
    for await (const e of readEvents(db + '#ses_rule')) events.push(e);
    assert.deepEqual(events.filter((e) => e.kind === 'usage').map((e) => e.kind === 'usage' && e.usage.input), [1000, 2000]);
  } finally {
    agent.close();
  }
});

test('doctor --strict fails when a SQLite store could not be checked, though nothing drifted', () => {
  const agg = new DoctorAggregator();
  agg.startFile({ agent: 'goose', id: '*', file: '/work/goose/sessions.db', size: 1, modifiedAt: '2026-01-01T00:00:00.000Z' });
  agg.onEvent({ kind: 'unknown', line: 1, reason: 'read_error', detail: `${SQLITE_MISSING} in Node 20.0.0` });
  agg.endFile();
  const doc = agg.result();
  assert.equal(doc.clean, true);
  assert.equal(doc.storesNeedingSqlite, 1);
  assert.match(strictFailure(doc) ?? '', /^1 SQLite store not checked/);
  assert.equal(strictFailure(new DoctorAggregator().result()), undefined, 'an empty report passes');
});

test('doctor shows the detail of a read error that is not a missing node:sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-readerr-'));
  const file = join(dir, '11111111-1111-4111-8111-111111111111.jsonl');
  mkdirSync(file); // a folder where a file is expected: reading it fails with EISDIR
  const doc = await runDoctor({ files: [file], agents: ['claude-code'] });
  const line = doc.agents.find((x) => x.agent === 'claude-code')!.invalidLines[0]!;
  assert.equal(line.reason, 'read_error');
  assert.match(line.detail ?? '', /EISDIR/);
  assert.equal(doc.clean, false);
});

test('the package entry exports the price tables and override sources', async () => {
  const lib = await import('../src/index.js');
  assert.ok(lib.UNPRICED_MODELS['codex-auto-review']);
  assert.ok(lib.PRICE_OVERRIDES.length > 0);
  assert.ok(lib.PRICES['claude-haiku-5-5']?.tier);
});

test('an I/O error partway through a JSONL file keeps every event from the lines read before it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-eio-'));
  const pad = 'x'.repeat(3000);
  // Gemini CLI emits every event when its replay ends; Claude Code holds a
  // message's usage until the next message or the end of the file.
  const gemini = join(dir, 'gemini', 'tmp', 'proj', 'chats');
  mkdirSync(gemini, { recursive: true });
  const gFile = join(gemini, 'session-2026-11-01T10-00-11111111.jsonl');
  writeFileSync(gFile, [
    { sessionId: '11111111-2222-4333-8444-555555555555', projectHash: 'abc', startTime: '2026-11-01T10:00:00.000Z', lastUpdated: '2026-11-01T10:00:00.000Z' },
    { id: 'm1', timestamp: '2026-11-01T10:00:01.000Z', type: 'user', content: [{ text: 'Add a health check. ' + pad }] },
    { id: 'm2', timestamp: '2026-11-01T10:00:02.000Z', type: 'gemini', content: [{ text: 'Done. ' + pad }], model: 'gemini-3-pro', tokens: { input: 5000, output: 200, cached: 0, thoughts: 0, tool: 0, total: 5200 } },
    { id: 'm3', timestamp: '2026-11-01T10:00:03.000Z', type: 'user', content: [{ text: 'Thanks. ' + pad }] },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const claude = join(dir, 'claude', 'projects', '-work-demo');
  mkdirSync(claude, { recursive: true });
  const id = '99999999-8888-4777-8666-555555555555';
  const base = { sessionId: id, cwd: '/work/demo', version: '2.1.300', gitBranch: 'main', isSidechain: false, userType: 'external' };
  const cFile = join(claude, `${id}.jsonl`);
  writeFileSync(cFile, [
    { ...base, type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-11-01T10:00:00.000Z', message: { role: 'user', content: 'Add a health check. ' + pad } },
    { ...base, type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-11-01T10:00:01.000Z', requestId: 'req_1',
      message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Done. ' + pad }], usage: { input_tokens: 5000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    { ...base, type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-11-01T10:00:02.000Z', message: { role: 'user', content: 'Thanks. ' + pad } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');

  // The third 4 KiB read fails, as a failing disk or network mount would.
  const realRead = fs.read;
  let calls = 0;
  fs.read = function (this: unknown, ...args: unknown[]) {
    if (++calls === 3) {
      const cb = args[args.length - 1] as (err: Error) => void;
      return process.nextTick(cb, Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }));
    }
    return (realRead as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof fs.read;
  try {
    for (const [agent, file] of [['gemini-cli', gFile], ['claude-code', cFile]] as const) {
      calls = 0;
      const { session, events } = await readSession(file, { agent, keepEvents: true, highWaterMark: 4096 });
      assert.ok(events!.some((e) => e.kind === 'unknown' && e.reason === 'read_error'), `${agent}: the error is reported`);
      assert.equal(session.usage.input, 5000, `${agent}: the usage read before the error is kept`);
    }
  } finally {
    fs.read = realRead;
  }
});

test('discovery follows links to session folders and files, skips broken links and stops at link loops', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-session-trail-links-'));
  // Directory links are junctions on Windows (no privilege needed); file
  // links need privilege there, so that part is checked where it can be made.
  const linkDir = (target: string, path: string) => fs.symlinkSync(target, path, 'junction');
  const claude = join(root, 'claude');
  const elsewhere = join(root, 'elsewhere', '-work-demo');
  mkdirSync(elsewhere, { recursive: true });
  fs.copyFileSync(CLAUDE_MAIN, join(elsewhere, '11111111-1111-4111-8111-111111111111.jsonl'));
  mkdirSync(join(claude, 'projects'), { recursive: true });
  linkDir(elsewhere, join(claude, 'projects', '-work-demo'));
  // The same folder under a second name, and a real project folder with a
  // link to it beside it: each session is still listed once.
  linkDir(elsewhere, join(claude, 'projects', '-work-demo-again'));
  mkdirSync(join(claude, 'projects', '-work-other'));
  linkDir(join(claude, 'projects', '-work-other'), join(claude, 'projects', '-work-other-link'));
  let fileLinked = true;
  try {
    fs.symlinkSync(CLAUDE_OLD, join(claude, 'projects', '-work-other', '22222222-2222-4222-8222-222222222222.jsonl'));
  } catch {
    fileLinked = false;
  }
  fs.symlinkSync(join(root, 'missing.jsonl'), join(claude, 'projects', '-work-other', '33333333-3333-4333-8333-333333333333.jsonl'));
  // Codex: a date folder reached through a link, and a link back to the sessions folder.
  const codex = join(root, 'codex');
  const day = join(root, 'codex-days', '20');
  mkdirSync(day, { recursive: true });
  fs.copyFileSync(CODEX_MAIN, join(day, 'rollout-2026-11-20T11-00-00-33333333-3333-4333-8333-333333333333.jsonl'));
  mkdirSync(join(codex, 'sessions', '2026', '11'), { recursive: true });
  linkDir(day, join(codex, 'sessions', '2026', '11', '20'));
  linkDir(join(codex, 'sessions'), join(codex, 'sessions', '2026', 'loop'));

  const ids: string[] = [];
  const { findSessions } = await import('../src/discover.js');
  for await (const r of findSessions({ home: NO_HOME, env: {}, claudeDirs: [claude], codexHome: codex, agents: ['claude-code', 'codex'] })) ids.push(`${r.agent} ${r.id}`);
  const expected = ['claude-code 11111111-1111-4111-8111-111111111111', 'codex 33333333-3333-4333-8333-333333333333'];
  if (fileLinked) expected.push('claude-code 22222222-2222-4222-8222-222222222222');
  assert.deepEqual(ids.sort(), expected.sort(), 'each linked session once; the broken link and the loop add nothing');
});
