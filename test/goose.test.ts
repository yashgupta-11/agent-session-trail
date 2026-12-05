import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { goose } from '../src/adapters/goose.js';
import { gooseDataDirs } from '../src/adapters/goose-find.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { readEvents } from '../src/read.js';
import { sqliteTest, CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, buildDb, collect, ofKind, native } from './helpers.js';

const G = FIXTURES + 'goose/';
const LEGACY = G + 'legacy/20250301_120000.jsonl';
const DRIFT_JSONL = FIXTURES + 'drift/goose-drift.jsonl';

/** A Goose data folder in a temp dir: `<root>/goose/sessions/sessions.db` built from SQL, plus the legacy JSONL files. */
async function dataDir(extraSql = 'sessions.sql', legacy = true): Promise<{ root: string; data: string; db: string }> {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-trail-goose-'));
  const data = join(root, 'goose');
  await mkdir(join(data, 'sessions'), { recursive: true });
  const db = join(data, 'sessions', 'sessions.db');
  const sql = (await readFile(G + 'schema-18.sql', 'utf8')) + (await readFile(isAbsolute(extraSql) ? extraSql : G + extraSql, 'utf8'));
  await buildDb(db, sql);
  if (legacy) {
    await copyFile(LEGACY, join(data, 'sessions', '20250301_120000.jsonl'));
    await copyFile(G + 'legacy/20250601_1.jsonl', join(data, 'sessions', '20250601_1.jsonl'));
  }
  return { root, data, db };
}

async function found(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['goose'], ...options })) out.push(r);
  return out;
}

const problems = (reports: { status: string; unknownFields: string[] }[]) =>
  reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

test('goose: data folders from options, GOOSE_PATH_ROOT, XDG and the per-OS defaults', () => {
  assert.deepEqual(gooseDataDirs({ gooseDataDirs: ['/a'] }), ['/a']);
  assert.deepEqual(gooseDataDirs({ env: { GOOSE_PATH_ROOT: '/root' }, home: '/h' }), [native('/root/data')]);
  const d = gooseDataDirs({ env: { GOOSE_PATH_ROOT: 'relative', XDG_DATA_HOME: '/xdg', APPDATA: '/win/Roaming' }, home: '/h' });
  assert.deepEqual(d, [
    '/xdg/goose',
    '/h/.local/share/goose',
    '/h/Library/Application Support/goose',
    '/h/Library/Application Support/Block/goose',
    '/h/.local/share/Block/goose',
    '/win/Roaming/Block/goose/data',
  ].map(native));
  assert.equal(gooseDataDirs({ env: {}, home: '/h' }).at(-1), native('/h/AppData/Roaming/Block/goose/data'));
});

sqliteTest('goose: discovery lists one ref per session, subagent links, legacy files the database lacks', async () => {
  const { root, data, db } = await dataDir();
  const refs = await found({ gooseDataDirs: [data], home: NO_HOME });
  assert.deepEqual(refs.map((r) => [r.id, r.file === db]), [
    ['20250601_1', true],
    ['20261120_1', true],
    ['20261120_2', true],
    ['20250301_120000', false], // the legacy copy of 20250601_1 is skipped: the database already has it
  ]);
  const child = refs.find((r) => r.id === '20261120_2')!;
  assert.equal(child.parentSessionId, '20261120_1');
  assert.deepEqual(child.subagent, {});
  assert.equal(child.modifiedAt, '2026-11-20T10:00:09.000Z');
  assert.equal(refs.find((r) => r.id === '20261120_1')!.project, 'proj-demo');

  assert.deepEqual((await found({ gooseDataDirs: [data], home: NO_HOME, includeSubagents: false })).map((r) => r.id), ['20250601_1', '20261120_1', '20250301_120000']);
  const recent = await found({ gooseDataDirs: [data], home: NO_HOME, modifiedSince: new Date('2026-01-01') });
  assert.deepEqual(recent.map((r) => r.id).filter((id) => id.startsWith('2026')), ['20261120_1', '20261120_2']);
  assert.ok(!recent.some((r) => r.id === '20250601_1'));

  // Through the environment and the home folder defaults.
  assert.equal((await found({ env: { GOOSE_PATH_ROOT: root }, home: NO_HOME })).length, 0, 'GOOSE_PATH_ROOT/data holds nothing here');
  const pathRoot = await mkdtemp(join(tmpdir(), 'agent-session-trail-goose-root-'));
  await mkdir(join(pathRoot, 'data', 'sessions'), { recursive: true });
  await copyFile(db, join(pathRoot, 'data', 'sessions', 'sessions.db'));
  assert.equal((await found({ env: { GOOSE_PATH_ROOT: pathRoot }, home: NO_HOME })).length, 3);
  const home = await mkdtemp(join(tmpdir(), 'agent-session-trail-goose-home-'));
  await mkdir(join(home, '.local', 'share', 'goose', 'sessions'), { recursive: true });
  await copyFile(db, join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db'));
  assert.equal((await found({ env: {}, home })).length, 3);
  assert.deepEqual(await found({ env: {}, home: NO_HOME }), []);
});

sqliteTest('goose: messages, tools, thinking, compaction and per-call usage from the ledger', async () => {
  const { data } = await dataDir();
  const ref = (await found({ gooseDataDirs: [data], home: NO_HOME })).find((r) => r.id === '20261120_1')!;
  const { events, reports } = await collect(ref);
  assert.deepEqual(problems(reports), []);
  assert.ok(reports.every((r) => r.agentVersion === 'schema-18'));
  assert.deepEqual(reports.map((r) => r.type), [
    'session', 'session_tag', 'message:user', 'usage_ledger', 'message:assistant', 'usage_ledger', 'message:user', 'message:assistant',
    'usage_ledger', 'message:user', 'message:user', 'usage_ledger:compaction', 'message:assistant', 'message:user',
  ]);

  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.cwd, info.title, info.model, info.origin, info.timestamp], ['20261120_1', '/work/demo', 'Add a health check', 'claude-sonnet-4-5', 'user', '2026-11-20T10:00:00.000Z']);

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.line, m.role, m.text, !!m.injected, !!m.compactSummary]), [
    [3, 'user', 'Add a health check route.', false, false],
    [5, 'assistant', 'Running the tests.', false, false],
    [8, 'assistant', 'Added GET /health.', false, false],
    [11, 'user', 'Summary: added a health route; tests pass.', true, true],
    [14, 'user', '<turn-context>cwd: /work/demo</turn-context>', true, false],
  ]);
  assert.deepEqual(msgs[0]!.attachments, [{ type: 'image', mediaType: 'image/png' }]);
  assert.equal(msgs[1]!.model, 'claude-sonnet-4-5-20250929', 'model from inference metadata');
  assert.equal(msgs[2]!.model, 'claude-sonnet-4-5', 'else the session model');
  assert.equal(msgs[0]!.timestamp, new Date(1795000000 * 1000).toISOString());
  assert.equal(msgs[0]!.messageId, 'msg_a1');

  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Check the tests first.']);
  const calls = ofKind(events, 'tool_call');
  assert.deepEqual(calls.map((c) => [c.callId, c.name, c.namespace]), [['toolu_01', 'developer__shell', 'developer'], ['toolu_02', '', undefined]]);
  assert.deepEqual(calls[0]!.input, { command: 'npm test' });
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, r.output, !!r.isError, !!r.orphan]), [
    ['toolu_01', 'developer__shell', '12 passing', false, false],
    ['toolu_02', '', '-32602: Invalid params', true, false],
  ]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.line, c.summary]), [[11, 'Summary: added a health route; tests pass.']]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [['creditsExhausted', 'Out of credits']]);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['session', 'session_tag', 'content:systemNotification', 'content:actionRequired']);

  // input_tokens includes cache reads and writes in Goose; the compaction call counts; metadata.usage is not added.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.line, u.usage, u.cost, u.model, u.dedupeKey]), [
    [4, { input: 500, output: 50, cacheRead: 0, cacheWrite: 0 }, undefined, 'claude-sonnet-4-5', 'goose:20261120_1:ledger:1'],
    [6, { input: 2000, output: 300, cacheRead: 8000, cacheWrite: 2000 }, 0.021, 'claude-sonnet-4-5-20250929', 'goose:20261120_1:ledger:2'],
    [9, { input: 1000, output: 100, cacheRead: 12000, cacheWrite: 0 }, 0.006, 'claude-sonnet-4-5-20250929', 'goose:20261120_1:ledger:3'],
    [12, { input: 15000, output: 800, cacheRead: 0, cacheWrite: 0 }, 0.057, 'claude-sonnet-4-5-20250929', 'goose:20261120_1:ledger:4'],
  ]);
  assert.ok(usage.every((u) => u.provider === 'anthropic'));
  assert.equal(usage[1]!.timestamp, new Date(1795000005 * 1000).toISOString());

  const { session } = await readSession(ref);
  assert.deepEqual(session.usage, { input: 18500, output: 1250, cacheRead: 20000, cacheWrite: 2000 });
  assert.ok(Math.abs(session.recordedCost! - 0.084) < 1e-9, 'matches the session row accumulated_cost');
  assert.equal(session.counts.userMessages, 1, 'injected summary and turn context are not typed prompts');
  assert.deepEqual(session.agentVersions, ['schema-18']);
});

sqliteTest('goose: subagent child session and a session from before the ledger', async () => {
  const { data } = await dataDir();
  const refs = await found({ gooseDataDirs: [data], home: NO_HOME });
  const { session: child, events } = await readSession(refs.find((r) => r.id === '20261120_2')!, { keepEvents: true });
  assert.equal(child.id, '20261120_2');
  assert.equal(child.parentSessionId, '20261120_1');
  assert.deepEqual(child.models, ['gpt-5.5-mini']);
  assert.deepEqual(ofKind(events!, 'usage').map((u) => [u.usage, u.provider]), [[{ input: 2000, output: 200, cacheRead: 1000, cacheWrite: 0 }, 'openai']]);

  const old = refs.find((r) => r.id === '20250601_1')!;
  const r = await collect(old);
  assert.deepEqual(problems(r.reports), []);
  const info = ofKind(r.events, 'session_info')[0]!;
  assert.deepEqual([info.title, info.timestamp], ['Fix the date test', '2025-06-01T09:00:00.000Z']);
  assert.deepEqual(ofKind(r.events, 'reasoning').map((e) => e.text), ['The helper uses getDay.']);
  assert.deepEqual(ofKind(r.events, 'tool_call').map((c) => [c.name, c.toolType]), [['edit_file', 'frontend']]);
  assert.deepEqual(ofKind(r.events, 'tool_result').map((c) => [c.name, c.output]), [['edit_file', 'edited']]);
  assert.deepEqual(ofKind(r.events, 'compaction').map((c) => c.trigger), ['conversationCompacted']);
  assert.deepEqual(ofKind(r.events, 'agent_error').map((c) => c.code), ['contextLengthExceeded']);
  assert.equal(ofKind(r.events, 'compaction')[0]!.timestamp, new Date(1748768430000).toISOString(), 'a millisecond created_timestamp');
  assert.equal(ofKind(r.events, 'tool_result')[0]!.timestamp, new Date(1748768420 * 1000).toISOString());
  // No ledger rows: one usage event from the accumulated totals, keyed to the session.
  const usage = ofKind(r.events, 'usage');
  assert.deepEqual(usage.map((u) => [u.usage, u.model, u.timestamp, u.dedupeKey, u.line]), [
    [{ input: 4000, output: 500, cacheRead: 0, cacheWrite: 0 }, 'gpt-4.1', '2025-06-01T09:05:00.000Z', 'goose:20250601_1:session-total', 1],
  ]);
});

test('goose: legacy JSONL session', async () => {
  const { events, reports } = await collect(LEGACY);
  assert.deepEqual(problems(reports), []);
  assert.deepEqual(reports.map((r) => r.type), ['session', 'message:user', 'message:assistant', 'message:user']);
  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.title, info.cwd], ['20250301_120000', 'Add a README', '/work/demo']);
  assert.deepEqual(ofKind(events, 'message').map((m) => m.text), ['Add a README.', 'Writing it.']);
  assert.deepEqual(ofKind(events, 'tool_result').map((m) => [m.name, m.output]), [['developer__text_editor', 'written']]);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage, u.timestamp, u.dedupeKey]), [
    [{ input: 2400, output: 200, cacheRead: 0, cacheWrite: 0 }, new Date(1740830420 * 1000).toISOString(), 'goose:20250301_120000:session-total'],
  ]);
});

sqliteTest('goose: a bare database path reads every session; stats count each call once', async () => {
  const { db } = await dataDir();
  assert.equal(await detectAgent(db), 'goose');
  assert.equal(await detectAgent(LEGACY), 'goose', 'legacy JSONL by content');
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  const { events } = await collect(db);
  assert.deepEqual(ofKind(events, 'session_info').map((i) => i.sessionId), ['20250601_1', '20261120_1', '20261120_2']);
  assert.equal(ofKind(events, 'usage').length, 6);
  // Record ordinals run on across sessions (a fallback usage event carries its session row's ordinal).
  const starts = ofKind(events, 'session_info').map((i) => i.line);
  assert.deepEqual(starts, [1, 6, 20]);
  assert.equal(Math.max(...events.map((e) => e.line)), 23);

  // The same database seen twice (a copied data folder) counts each call once.
  const agg = new UsageAggregator({ utc: true });
  for (let i = 0; i < 2; i++) for await (const e of readEvents(db)) if (e.kind === 'usage') agg.add('goose', e);
  assert.equal(agg.duplicates, 6);
  const fp = await goose.fingerprint!({ agent: 'goose', id: '*', file: db, size: 0, modifiedAt: '' });
  assert.match(fp!.key, /^\d+:[\d.]+\|(-|\d+:[\d.]+)$/);
});

sqliteTest('goose: broken files and databases become unknown events, never throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-goose-bad-'));
  const notDb = join(dir, 'goose', 'sessions');
  await mkdir(notDb, { recursive: true });
  await writeFile(join(notDb, 'sessions.db'), 'this is not a database');
  const bad = await collect(join(notDb, 'sessions.db'));
  assert.deepEqual(bad.events.map((e) => e.kind), ['unknown']);
  assert.equal(ofKind(bad.events, 'unknown')[0]!.reason, 'read_error');
  assert.deepEqual(bad.reports.map((r) => r.status), ['invalid']);

  const other = join(dir, 'other.db');
  await buildDb(other, 'CREATE TABLE notes (id INTEGER);');
  const o = await collect(other, { agent: 'goose' });
  assert.equal(ofKind(o.events, 'unknown')[0]!.detail, 'no sessions table: not a Goose session database');

  const gone = await collect({ agent: 'goose', id: 'missing', file: (await dataDir()).db, size: 0, modifiedAt: '' });
  assert.equal(ofKind(gone.events, 'unknown')[0]!.detail, 'session missing not found');

  const truncated = join(dir, 'goose', 'sessions', '20250101_000000.jsonl');
  await writeFile(truncated, '{"description":"x","working_dir":"/work/demo","extension_data":{}}\n{"id":"m1","role":"user","content":[{"type":"te');
  const t = await collect(truncated);
  assert.deepEqual(t.events.map((e) => e.kind), ['session_info', 'meta', 'unknown']);
});

sqliteTest('goose: doctor is clean on the fixtures and reports drift', async () => {
  const { data } = await dataDir();
  const ok = await runDoctor({ gooseDataDirs: [data], home: NO_HOME, env: {}, agents: ['goose'] });
  assert.equal(ok.clean, true);
  const a = ok.agents[0]!;
  assert.equal(a.files, 4);
  assert.equal(a.orphanToolResults, 0);
  assert.equal(a.unansweredToolCalls, 0);
  assert.deepEqual(a.versions.map((v) => v.version), ['unknown', 'schema-18']);

  const drift = await dataDir(FIXTURES + 'drift/goose-drift.sql', false);
  const report = await runDoctor({ files: [drift.db, DRIFT_JSONL] });
  assert.equal(report.clean, false);
  const g = report.agents.find((x) => x.agent === 'goose')!;
  const v19 = g.versions.find((v) => v.version === 'schema-19')!;
  assert.deepEqual(v19.unknownTypes, { 'message:narrator': 1 });
  assert.equal(v19.invalid, 1);
  assert.deepEqual(Object.keys(v19.unknownFields).sort(), [
    'message:user content:hologram',
    'message:user metadata.mood',
    'session column:messages.sentiment',
    'session schema_version:19',
    'session table:telemetry',
    'usage_ledger cost_source:telepathic',
    'usage_ledger input_tokens:type',
  ]);
  const legacy = g.versions.find((v) => v.version === 'unknown')!;
  assert.deepEqual(legacy.unknownTypes, { 'message:narrator': 1 });
  assert.deepEqual(Object.keys(legacy.unknownFields).sort(), ['message:user content:hologram', 'message:user mood', 'session warp_factor']);
  const { events } = await collect(drift.db);
  assert.ok(ofKind(events, 'unknown').every((e) => e.raw !== undefined), 'nothing dropped');
  assert.equal(ofKind(events, 'unknown').length, 3);
});
