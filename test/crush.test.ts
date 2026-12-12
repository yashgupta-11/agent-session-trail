import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { crush } from '../src/adapters/crush.js';
import { crushGlobalData, crushProjects } from '../src/adapters/crush-find.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { sqliteTest, CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, buildDb, collect, ofKind, native } from './helpers.js';

const C = FIXTURES + 'crush/';
const MAIN = '11111111-1111-4111-8111-111111111111';
const SUB = '22222222-2222-4222-8222-222222222222';
const QWEN_MAIN = FIXTURES + 'qwen/projects/-work-demo/chats/ffffffff-6666-4666-8666-666666666666.jsonl';
const DRIFT_SQL = C + 'drift.sql';

/** A Crush data folder and its registry in a temp dir, built from hand-written SQL. */
async function dataDir(extraSql = 'sessions.sql'): Promise<{ root: string; data: string; db: string; global: string }> {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-trail-crush-'));
  const data = join(root, 'demo', '.crush');
  await mkdir(data, { recursive: true });
  const db = join(data, 'crush.db');
  const sql = (await readFile(C + 'schema.sql', 'utf8')) + (await readFile(isAbsolute(extraSql) ? extraSql : C + extraSql, 'utf8'));
  await buildDb(db, sql);
  const global = join(root, 'global');
  await mkdir(global, { recursive: true });
  await writeFile(join(global, 'projects.json'), JSON.stringify({ projects: [{ path: '/work/demo', data_dir: data, last_accessed: '2026-11-20T10:00:00Z' }] }));
  return { root, data, db, global };
}

async function found(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['crush'], ...options })) out.push(r);
  return out;
}

const problems = (reports: { status: string; unknownFields: string[] }[]) =>
  reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

test('crush: global data folder and project data dirs from the registry, options and env', async () => {
  assert.equal(crushGlobalData({ crushGlobalData: '/g', home: '/h', env: {} }), '/g');
  assert.equal(crushGlobalData({ env: { CRUSH_GLOBAL_DATA: '/gd' }, home: NO_HOME }), native('/gd'));
  assert.equal(crushGlobalData({ env: { XDG_DATA_HOME: '/xdg' }, home: NO_HOME }), native('/xdg/crush'));
  assert.equal(crushGlobalData({ env: {}, home: '/h' }), native('/h/.local/share/crush'));

  const registry = await crushProjects({ crushGlobalData: C, env: {}, home: NO_HOME });
  assert.deepEqual(registry.map((p) => [p.project, p.dataDir]), [
    ['/work/demo', native('/work/demo/.crush')],
    ['/work/other', native('/work/other/custom-crush')],
  ]);
  const viaEnv = await crushProjects({ crushGlobalData: C, env: { CRUSH_DATA_DIR: '/extra' }, home: NO_HOME });
  assert.equal(viaEnv[0]!.dataDir, native('/extra'));
  assert.equal((await crushProjects({ crushDataDirs: ['/a'], env: {}, home: NO_HOME })).length, 1);
});

sqliteTest('crush: discovery lists one ref per session with the registry project and subagent links', async () => {
  const { data, db, global } = await dataDir();
  const refs = await found({ crushGlobalData: global, home: NO_HOME, env: {} });
  assert.deepEqual(refs.map((r) => [r.id, r.file === db, r.project, r.parentSessionId]), [
    [MAIN, true, '/work/demo', undefined],
    [SUB, true, '/work/demo', MAIN],
  ]);
  assert.deepEqual(refs[1]!.subagent, {});
  assert.equal(refs[0]!.modifiedAt, iso(1795000100));
  assert.equal(refs[1]!.modifiedAt, iso(1795000200));

  assert.deepEqual((await found({ crushGlobalData: global, home: NO_HOME, env: {}, includeSubagents: false })).map((r) => r.id), [MAIN]);
  assert.deepEqual((await found({ crushGlobalData: global, home: NO_HOME, env: {}, modifiedSince: new Date(1795000200 * 1000 + 1) })), []);
  assert.deepEqual((await found({ crushDataDirs: [data], home: NO_HOME, env: {} })).map((r) => r.id), [MAIN, SUB]);
  assert.deepEqual(await found({ home: NO_HOME, env: {} }), []);
});

sqliteTest('crush: messages, parts, tools, compaction and one usage event per session', async () => {
  const { global } = await dataDir();
  const ref = (await found({ crushGlobalData: global, home: NO_HOME, env: {} }))[0]!;
  const { events, reports } = await collect(ref);
  assert.deepEqual(problems(reports), []);
  assert.ok(reports.every((r) => r.agentVersion === 'schema-20261130000000'));
  assert.deepEqual(reports.map((r) => r.type), [
    'session', 'message:user', 'message:assistant', 'message:tool', 'message:assistant', 'message:user',
    'message:user', 'message:assistant', 'message:assistant', 'message:user',
  ]);

  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.title, info.timestamp], [MAIN, 'Add a health check', iso(1795000000)]);
  assert.equal(info.parentSessionId, undefined);

  assert.deepEqual(ofKind(events, 'message').map((m) => [m.line, m.role, m.text, !!m.injected, !!m.compactSummary]), [
    [2, 'user', 'Add a health check route.', false, false],
    [3, 'assistant', 'Running the tests.', false, false],
    [5, 'assistant', 'Added GET /health.', false, false],
    [6, 'user', 'Now add readiness.', true, false],
    [7, 'user', '$ ls\ntotal 0\n(exit code 0)', true, false],
    [8, 'assistant', '', false, false],
    [9, 'assistant', 'Summary: added a health route.', true, true],
    [10, 'user', 'explore: Found the route table.', true, false],
  ]);
  assert.deepEqual(ofKind(events, 'message')[0]!.attachments, [{ type: 'image', source: 'https://example.test/diagram.png' }]);
  assert.deepEqual(ofKind(events, 'message')[3]!.attachments, [{ type: 'file', mediaType: 'text/plain', source: '/work/demo/spec.txt' }]);
  assert.equal(ofKind(events, 'message')[1]!.model, 'claude-sonnet-4-5');
  assert.equal(ofKind(events, 'message')[2]!.model, 'claude-sonnet-4-5-20250929');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, !!r.encrypted]), [['Check the tests first.', false]]);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [['call_1', 'bash', { cmd: 'npm test' }]]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.deepEqual([result.callId, result.name, result.output, !!result.isError, !!result.orphan], ['call_1', 'bash', '12 passing', false, false]);
  assert.deepEqual(result.details, { name: 'bash', metadata: { ok: true } });
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.phase, t.durationMs, t.reason]), [['end', 1000, undefined], ['end', 1000, 'error']]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [['error', 'Out of credits']]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.line, c.summary]), [[9, 'Summary: added a health route.']]);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['session']);

  // prompt_tokens folds cache reads into input; no cache split is stored. One usage event per session.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.line, u.usage, u.cost, u.model, u.provider, u.dedupeKey]), [
    [1, { input: 12000, output: 1500, cacheRead: 0, cacheWrite: 0 }, 0.084, 'claude-sonnet-4-5', 'anthropic', `crush:${MAIN}`],
  ]);
  assert.equal(usage[0]!.timestamp, iso(1795000100));

  const { session } = await readSession(ref);
  assert.equal(session.agent, 'crush');
  assert.deepEqual(session.models, ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']);
  assert.deepEqual(session.usage, { input: 12000, output: 1500, cacheRead: 0, cacheWrite: 0 });
  assert.ok(Math.abs(session.recordedCost! - 0.084) < 1e-9);
  assert.equal(session.counts.userMessages, 1);
  assert.equal(session.counts.assistantMessages, 4);
  assert.equal(session.counts.compactions, 1);
});

sqliteTest('crush: subagent session and a canceled turn', async () => {
  const { global } = await dataDir();
  const { session, events } = await readSession((await found({ crushGlobalData: global, home: NO_HOME, env: {} }))[1]!, { keepEvents: true });
  assert.equal(session.id, SUB);
  assert.equal(session.parentSessionId, MAIN);
  assert.deepEqual(session.subagent, {});
  assert.deepEqual(session.models, ['gpt-5.1']);
  assert.deepEqual(session.usage, { input: 3000, output: 400, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(ofKind(events!, 'usage').map((u) => [u.model, u.provider, u.cost]), [['gpt-5.1', 'openai', 0.012]]);
  assert.deepEqual(ofKind(events!, 'tool_result').map((r) => [r.callId, r.name, r.output]), [['s2_call', 'grep_search', 'server.ts:12']]);
  assert.deepEqual(ofKind(events!, 'turn').map((t) => [t.phase, t.reason]), [['aborted', 'canceled']]);
});

sqliteTest('crush: a bare database path reads every session and counts each call once', async () => {
  const { db } = await dataDir();
  assert.equal(await detectAgent(db), 'crush');
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  assert.equal(await detectAgent(QWEN_MAIN), 'qwen-code');
  assert.equal(crush.claims!('/h/demo/.crush/crush.db'), true);
  assert.equal(crush.claims!('/h/goose/sessions/sessions.db'), false);

  const { events } = await collect(db);
  assert.deepEqual(ofKind(events, 'session_info').map((i) => i.sessionId), [MAIN, SUB]);
  assert.equal(ofKind(events, 'usage').length, 2);
  assert.deepEqual(ofKind(events, 'session_info').map((i) => i.line), [1, 11]);

  const agg = new UsageAggregator({ utc: true });
  for (let i = 0; i < 2; i++) for await (const e of readEvents(db)) if (e.kind === 'usage') agg.add('crush', e);
  assert.equal(agg.duplicates, 2);
  const fp = await crush.fingerprint!({ agent: 'crush', id: '*', file: db, size: 0, modifiedAt: '' });
  assert.match(fp!.key, /^\d+:[\d.]+\|(-|\d+:[\d.]+)$/);
});

sqliteTest('crush: broken files, other schemas and missing sessions become unknown events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-crush-bad-'));
  const data = join(dir, '.crush');
  await mkdir(data, { recursive: true });
  const notDb = join(data, 'crush.db');
  await writeFile(notDb, 'this is not a database');
  const bad = await collect(notDb);
  assert.deepEqual(bad.events.map((e) => e.kind), ['unknown']);
  assert.equal(ofKind(bad.events, 'unknown')[0]!.reason, 'read_error');
  assert.deepEqual(bad.reports.map((r) => r.status), ['invalid']);

  const other = join(dir, 'other.db');
  await buildDb(other, 'CREATE TABLE notes (id INTEGER);');
  const o = await collect(other, { agent: 'crush' });
  assert.equal(ofKind(o.events, 'unknown')[0]!.detail, 'no sessions table: not a Crush session database');

  const { db } = await dataDir();
  const gone = await collect({ agent: 'crush', id: 'missing', file: db, size: 0, modifiedAt: '' });
  assert.equal(ofKind(gone.events, 'unknown')[0]!.detail, 'session missing not found');
});

sqliteTest('crush: doctor is clean on the fixtures and reports drift', async () => {
  const { global } = await dataDir();
  const ok = await runDoctor({ crushGlobalData: global, home: NO_HOME, env: {}, agents: ['crush'] });
  assert.equal(ok.clean, true);
  const a = ok.agents[0]!;
  assert.equal(a.files, 2);
  assert.equal(a.orphanToolResults, 0);
  assert.equal(a.unansweredToolCalls, 0);
  assert.deepEqual(a.versions.map((v) => v.version), ['schema-20261130000000']);

  const drift = await dataDir(DRIFT_SQL);
  const report = await runDoctor({ files: [drift.db] });
  assert.equal(report.clean, false);
  const c = report.agents.find((x) => x.agent === 'crush')!;
  const v = c.versions.find((x) => x.version === 'schema-20261130000000')!;
  assert.deepEqual(v.unknownTypes, { 'message:narrator': 1 });
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'message:user part:finish.reason:teleport',
    'message:user part:hologram',
    'message:user part:text.emotion',
    'session column:messages.mood',
    'session column:sessions.warp_factor',
    'session table:telemetry',
  ]);
  const { events } = await collect(drift.db);
  assert.ok(ofKind(events, 'unknown').every((e) => e.raw !== undefined), 'nothing dropped');
  assert.equal(ofKind(events, 'unknown').length, 2);
});
