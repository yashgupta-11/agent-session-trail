import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import type { SessionRef } from '../src/schema.js';
import { sqliteTest, FIXTURES, NO_HOME, buildDb, collect, ofKind, tokenRuleSql } from './helpers.js';

const sql = (name: string): Promise<string> => readFile(join(FIXTURES, name), 'utf8');
const KILO = async (): Promise<string> => (await sql('kilo/schema.sql')) + (await sql('kilo/kilo.sql'));

/** A fresh `kilo` data folder holding `files` built into databases. */
async function dataDir(files: Record<string, string>): Promise<string> {
  const dir = join(await mkdtemp(join(tmpdir(), 'agent-session-trail-kilo-')), 'kilo');
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await buildDb(join(dir, name), text);
  return dir;
}

async function refs(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ home: NO_HOME, env: {}, agents: ['kilo', 'opencode'], ...options })) out.push(r);
  return out;
}

sqliteTest('kilo: v1 rows, Kilo fields, rows without time kept, session_message turns, side tables', async () => {
  const dir = await dataDir({ 'kilo.db': await KILO() });
  const { events, reports } = await collect(join(dir, 'kilo.db') + '#ses_kilo1');
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.equal(ofKind(events, 'unknown').length, 0);
  assert.ok(reports.every((r) => r.agentVersion === '7.8.43'));

  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'Add a health check.'],
    ['assistant', 'Added /health.'],
    ['user', 'Now add a test.'],
    ['assistant', 'Test added.'],
  ]);
  // The assistant row has no `time` object: kept, dated by the row.
  assert.equal(ofKind(events, 'message')[1]!.timestamp, new Date(1768000001000).toISOString());

  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.dedupeKey, u.model, u.provider, u.usage, u.cost]), [
    ['kilo:msg_k0000000002BBBBBBBBBBBBBB', 'anthropic/claude-sonnet-4.5', 'kilo', { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, reasoning: 10 }, 0.015], // written before v7.2.6: output holds reasoning
    ['kilo:msg_k0000000011DDDDDDDDDDDDDD', 'anthropic/claude-sonnet-4.5', 'kilo', { input: 400, output: 90, cacheRead: 4000, cacheWrite: 0, reasoning: 0 }, 0.006],
  ]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.name, r.output]), [['write', 'Wrote file']]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.summary), ['Summary: health check and test.']);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['part:step-finish', 'session_input', 'session_context_epoch', 'todo']);

  // An imported legacy-extension task with zero tokens made no billed call.
  const imported = await collect(join(dir, 'kilo.db') + '#ses_migrated_x');
  assert.equal(ofKind(imported.events, 'usage').length, 0);
});

sqliteTest('kilo v1 token rule by message time: output held reasoning before v7.2.6, Google before v7.2.5 excepted, no input-with-cache window', async () => {
  const t = (input: number, output: number, reasoning: number, read = 0, write = 0) => ({ input, output, reasoning, read, write });
  const dir = await dataDir({ 'kilo.db': (await sql('kilo/schema.sql')) + tokenRuleSql([
    ['msg_k01', '2026-04-14T15:19:28Z', 'kilo', 'openai/gpt-5', t(1000, 500, 400)],
    ['msg_k02', '2026-04-14T15:19:29Z', 'kilo', 'openai/gpt-5', t(1000, 100, 400)],
    ['msg_k03', '2026-04-13T22:33:38Z', 'google', 'gemini-2.5-pro', t(1000, 100, 400)],
    ['msg_k04', '2026-04-13T22:33:39Z', 'google', 'gemini-2.5-pro', t(1000, 500, 400)],
    // OpenCode's v1.3.4 to v1.3.5 window: Kilo never shipped that state, so input is read as net.
    ['msg_k05', '2026-03-29T05:00:00Z', 'anthropic', 'claude-sonnet-4-5', t(9500, 200, 0, 8000, 1000)],
  ]) });
  const { events } = await collect(join(dir, 'kilo.db') + '#ses_rule');
  const got = Object.fromEntries(ofKind(events, 'usage').map((u) => [u.recordId, [u.usage.input, u.usage.output, u.usage.reasoning]]));
  assert.deepEqual(got, {
    msg_k01: [1000, 500, 400],
    msg_k02: [1000, 500, 400],
    msg_k03: [1000, 500, 400],
    msg_k04: [1000, 500, 400],
    msg_k05: [9500, 200, 0],
  });
  // Kilo 7.2.5 still in use a week after 7.2.6: the session row shows the build, and its output holds the reasoning.
  const stale = await dataDir({ 'kilo.db': (await sql('kilo/schema.sql')) + tokenRuleSql([['msg_k06', '2026-04-21T00:00:01Z', 'kilo', 'openai/gpt-5', t(1000, 500, 400)]], { version: '7.2.5', created: '2026-04-21T00:00:00Z' }) });
  const staleUsage = ofKind((await collect(join(stale, 'kilo.db') + '#ses_rule')).events, 'usage').map((u) => [u.usage.input, u.usage.output, u.usage.reasoning]);
  assert.deepEqual(staleUsage, [[1000, 500, 400]]);
});

sqliteTest('kilo discovery: data folder, KILO_DB, channel databases and the opencode-named fallback', async () => {
  const dir = await dataDir({ 'kilo.db': await KILO(), 'opencode-dev.db': await KILO() });
  const listed = await refs({ kiloDataDir: dir });
  assert.deepEqual(listed.map((r) => [r.agent, r.id, r.file.slice(dir.length + 1)]), [
    ['kilo', 'ses_kilo1', 'kilo.db'],
    ['kilo', 'ses_migrated_x', 'kilo.db'],
  ], 'a session in two databases is listed once');

  const viaEnv = await refs({ env: { XDG_DATA_HOME: join(dir, '..'), KILO_DB: join(dir, 'opencode-dev.db') } });
  assert.equal(viaEnv[0]!.file, join(dir, 'opencode-dev.db'));
  assert.ok(viaEnv.every((r) => r.agent === 'kilo'), 'nothing in the kilo folder is read as OpenCode');

  assert.equal(await detectAgent(join(dir, 'kilo.db')), 'kilo');
  assert.equal(await detectAgent(join(dir, 'opencode-dev.db')), 'kilo');
  assert.equal((await refForFile(join(dir, 'kilo.db') + '#ses_kilo1')).agent, 'kilo');
  assert.deepEqual(await refs({ kiloDataDir: join(dir, 'missing') }), []);
});

sqliteTest('kilo drift: a new role, a new step-finish field, a retyped cache count and a new side-table column', async () => {
  const dir = await dataDir({ 'kilo.db': (await sql('kilo/schema.sql')) + (await sql('drift/kilo-drift.sql')) });
  const report = await runDoctor({ files: [join(dir, 'kilo.db')] });
  assert.equal(report.clean, false);
  const a = report.agents.find((x) => x.agent === 'kilo')!;
  const v = a.versions.find((x) => x.version === '7.99.0')!;
  assert.deepEqual(Object.keys(v.unknownTypes).sort(), ['message:tool']);
  for (const f of ['message:assistant data.tokens.cache.read:type', 'part:step-finish data.latencyMs', 'todo column:todo.owner']) {
    assert.ok(f in v.unknownFields, `missing drift ${f}; got ${Object.keys(v.unknownFields).join(', ')}`);
  }

  const ok = await dataDir({ 'kilo.db': await KILO() });
  const good = await runDoctor({ kiloDataDir: ok, home: NO_HOME, env: {}, agents: ['kilo'] });
  assert.equal(good.clean, true, JSON.stringify(good.agents[0]?.versions));
});

sqliteTest('kilo: a shell command dual-written to v1 and session_message is read once', async () => {
  const dir = await dataDir({ 'kilo.db': (await sql('kilo/schema.sql')) + `
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_sh', 'p', 's', '/work/demo', 't', '7.8.43', 1, 2);
    INSERT INTO message VALUES ('msg_sh1', 'ses_sh', 1, 1, '{"role":"assistant","time":{"created":1},"parentID":"msg_x","modelID":"m","providerID":"kilo","mode":"code","agent":"code","path":{"cwd":"/work/demo","root":"/work/demo"},"cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}');
    INSERT INTO part VALUES ('prt_sh1', 'msg_sh1', 'ses_sh', 1, 1, '{"type":"tool","callID":"01JCALLSHELL","tool":"bash","state":{"status":"completed","input":{"command":"ls"},"output":"a","title":"ls","metadata":{},"time":{"start":1,"end":2}}}');
    INSERT INTO session_message VALUES ('msg_sh2', 'ses_sh', 'shell', 1, 1, 2, '{"callID":"01JCALLSHELL","command":"ls","output":"a","time":{"created":1,"completed":2}}');
  ` });
  const { events, reports } = await collect(join(dir, 'kilo.db') + '#ses_sh');
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => c.name), ['bash']);
  assert.deepEqual(ofKind(events, 'tool_result').map((c) => c.name), ['bash']);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'v1-copy:shell'));
  assert.ok(reports.every((r) => r.status !== 'unknown' && r.status !== 'invalid'));
});
