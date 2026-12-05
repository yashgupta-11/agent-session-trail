import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { opencode } from '../src/adapters/opencode.js';
import { platformDirectory } from '../src/adapters/opencode-read.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { sqliteTest, CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, buildDb, collect, ofKind, tokenRuleSql, native } from './helpers.js';

const OC = FIXTURES + 'opencode/';
const sql = (name: string): Promise<string> => readFile(join(FIXTURES, name), 'utf8');
const V1 = async (): Promise<string> => (await sql('opencode/schema-v1.sql')) + (await sql('opencode/v1.sql'));
const V2 = async (): Promise<string> => (await sql('opencode/schema-v2.sql')) + (await sql('opencode/v2.sql'));
const MIGRATED = async (): Promise<string> => (await sql('opencode/schema-v1.sql')) + (await sql('opencode/schema-v2.sql')) + (await sql('opencode/migrated.sql'));

/** A fresh data folder holding `files` (name to SQL) built into databases. */
async function dataDir(files: Record<string, string>, legacy = false): Promise<string> {
  const dir = join(await mkdtemp(join(tmpdir(), 'agent-session-trail-oc-')), 'opencode');
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await buildDb(join(dir, name), text);
  if (legacy) await cp(OC + 'data/storage', join(dir, 'storage'), { recursive: true });
  return dir;
}

const clean = (reports: { status: string; unknownFields: string[] }[]) =>
  reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

async function refs(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ home: NO_HOME, env: {}, agents: ['opencode'], ...options })) out.push(r);
  return out;
}

sqliteTest('opencode v1 SQLite: messages, tools, reasoning, compaction, errors, usage from the message level', async () => {
  const dir = await dataDir({ 'opencode.db': await V1() });
  const { events, reports } = await collect(join(dir, 'opencode.db') + '#ses_v1main');
  assert.deepEqual(clean(reports), []);
  assert.equal(ofKind(events, 'unknown').length, 0);
  assert.ok(reports.every((r) => r.agentVersion === '1.4.2'));
  assert.equal(reports.length, 1 + 6 + 15 + 1, 'session row, 6 messages, 15 parts, 1 todo row');

  const info = ofKind(events, 'session_info')[0]!;
  assert.equal(info.line, 1);
  assert.equal(info.sessionId, 'ses_v1main');
  assert.equal(info.cwd, '/work/demo');
  assert.equal(info.title, 'Add a health check');
  assert.equal(info.agentVersion, '1.4.2');
  assert.equal(info.model, 'claude-sonnet-4-5');

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected, m.text.slice(0, 20)]), [
    ['user', true, 'Called the Read tool'],
    ['user', false, 'Add a health check e'],
    ['assistant', false, 'I will check the rou'],
    ['assistant', false, 'Summary: the health '],
    ['user', false, 'Now add a test.'],
  ]);
  assert.equal(msgs[1]!.attachments?.[0]?.mediaType, 'image/png');
  assert.equal(msgs[1]!.attachments?.[0]?.source, undefined, 'inline data URLs are not copied');
  assert.equal(msgs[2]!.model, 'claude-sonnet-4-5');
  assert.equal(msgs[3]!.compactSummary, true);

  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Looking for the router.']);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => c.name), ['bash', 'read', 'task']);
  assert.deepEqual(ofKind(events, 'tool_call')[0]!.input, { command: 'ls src', description: 'List source files' });
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name, r.isError, r.output]), [
    ['toolu_01', 'bash', false, 'app.ts\nroutes.ts\n'],
    ['toolu_02', 'read', true, 'File not found'],
    ['toolu_03', 'task', false, 'src/routes.ts'],
  ]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.trigger), ['auto']);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [['retry', 'Overloaded'], ['APIError', 'Overloaded']]);

  // step-finish repeats the message tokens: counted once, from the message. The failed turn (all zero) has none.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => u.usage), [
    { input: 1200, output: 300, cacheRead: 8000, cacheWrite: 400, reasoning: 50 }, // 2025: output holds reasoning
    { input: 15000, output: 800, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  ]);
  assert.deepEqual(usage.map((u) => [u.cost, u.provider, u.model]), [
    [0.0123, 'anthropic', 'claude-sonnet-4-5'],
    [0.0218, 'anthropic', 'claude-sonnet-4-5'],
  ]);
  // v1 messages are keyed by content (forks copy them under new ids).
  for (const u of usage) assert.match(u.dedupeKey!, /^opencode:call:[0-9a-f]{32}$/);
  assert.notEqual(usage[0]!.dedupeKey, usage[1]!.dedupeKey);
  assert.equal(usage[0]!.timestamp, new Date(1764000009000).toISOString(), 'usage dated at completion');
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'part:step-finish'));
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'todo'));

  const { session } = await readSession(join(dir, 'opencode.db') + '#ses_v1main');
  assert.equal(session.recordedCost, 0.0123 + 0.0218);
  assert.equal(session.counts.userMessages, 2);
});

sqliteTest('opencode discovery: data folder, channel databases, legacy JSON listed once, subagents, modifiedSince', async () => {
  const dir = await dataDir({ 'opencode.db': await V1(), 'opencode-beta.db': await V2() }, true);
  const all = await refs({ opencodeDataDir: dir });
  assert.deepEqual(all.map((r) => [r.id, r.file.slice(dir.length + 1)]), [
    ['ses_both', 'opencode.db'],
    ['ses_v1child', 'opencode.db'],
    ['ses_v1main', 'opencode.db'],
    ['ses_v2child', 'opencode-beta.db'],
    ['ses_v2main', 'opencode-beta.db'],
    ['ses_json1', native('storage/session/prj_demo/ses_json1.json')],
  ]);
  const child = all.find((r) => r.id === 'ses_v1child')!;
  assert.equal(child.parentSessionId, 'ses_v1main');
  assert.equal(child.subagent?.type, 'explore');
  assert.equal(child.project, 'prj_demo');
  assert.equal(child.modifiedAt, new Date(1764000150000).toISOString());

  assert.ok(!(await refs({ opencodeDataDir: dir, includeSubagents: false })).some((r) => r.parentSessionId));
  const recent = await refs({ opencodeDataDir: dir, modifiedSince: new Date(1764500000000) });
  assert.deepEqual(recent.map((r) => r.id), ['ses_v2child', 'ses_v2main']);

  // XDG_DATA_HOME and a relative OPENCODE_DB (resolved against the data folder).
  const xdg = join(dir, '..');
  await buildDb(join(dir, 'custom.db'), await V2());
  const viaEnv = await refs({ env: { XDG_DATA_HOME: xdg, OPENCODE_DB: 'custom.db' } });
  assert.equal(viaEnv[0]!.file, join(dir, 'custom.db'), 'the OPENCODE_DB database comes first');
  assert.ok(viaEnv.some((r) => r.id === 'ses_v1main'), 'the stable database is still read');
  // A home folder with no data finds nothing.
  assert.deepEqual(await refs({}), []);
});

sqliteTest('opencode legacy JSON: session, message and part files; same call in JSON and SQLite counts once', async () => {
  const dir = await dataDir({ 'opencode.db': await V1() }, true);
  const file = join(dir, 'storage/session/prj_demo/ses_json1.json');
  assert.equal(await detectAgent(file), 'opencode');
  const { events, reports } = await collect(file);
  assert.deepEqual(clean(reports), []);
  assert.equal(reports.length, 1 + 2 + 5);
  assert.equal(ofKind(events, 'session_info')[0]!.sessionId, 'ses_json1');
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'Explain the build script.'],
    ['assistant', 'The build script runs tsc.'],
  ]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => r.name), ['read']);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage, u.cost]), [[{ input: 700, output: 90, cacheRead: 1500, cacheWrite: 300, reasoning: 0 }, 0.0042]]);

  const agg = new UsageAggregator({ utc: true });
  for (const input of [join(dir, 'storage/session/prj_demo/ses_both.json'), join(dir, 'opencode.db') + '#ses_both']) {
    for (const u of ofKind((await collect(input)).events, 'usage')) agg.add('opencode', u);
  }
  assert.equal(agg.duplicates, 1);
  const rows = agg.result();
  assert.equal(rows.length, 1);
  // A 2025 message: its stored output already holds the reasoning.
  assert.deepEqual(rows[0]!.usage, { input: 900, output: 120, cacheRead: 2048, cacheWrite: 0, reasoning: 64, cacheWrite1h: 0 });

  const fp = await opencode.fingerprint!(await refForFile(file));
  assert.match(fp?.key ?? '', /\|/, 'legacy fingerprint covers the message and part files');
});

sqliteTest('opencode v2 SQLite: inline and split content, shell, model switch, compaction usage, idle', async () => {
  const dir = await dataDir({ 'opencode.db': await V2() });
  const { events, reports } = await collect(join(dir, 'opencode.db') + '#ses_v2main');
  assert.deepEqual(clean(reports), []);
  assert.equal(ofKind(events, 'unknown').length, 0);
  assert.ok(reports.every((r) => r.agentVersion === '2.4.4'));

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.model, 'gpt-5.5');
  assert.deepEqual(info.slice(1).map((i) => i.model), ['gpt-5.5-mini']);

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected, m.text]), [
    ['user', false, 'Fix the failing date test.'],
    ['assistant', false, 'Reading the helper.'],
    ['assistant', false, 'Fixing the helper.'],
    ['system', true, 'The working directory changed.'],
  ]);
  assert.equal(msgs[0]!.attachments?.[0]?.source?.startsWith('media:'), true);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Check the date helper first.']);

  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.toolType]), [
    ['call_A1', 'read', 'function'],
    ['call_B1', 'screenshot', 'function'],
    ['call_B2', 'bash', 'function'],
    ['sh_1', 'shell', 'user_shell'],
  ]);
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.isError, r.output]), [
    ['call_A1', false, 'export const day = (d) => d.getDay()'],
    ['call_B1', false, 'Saved'],
    ['sh_1', true, '1 failing'],
  ]);
  assert.equal(results[1]!.attachments?.[0]?.type, 'image');

  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.model, u.usage, u.cost, u.dedupeKey]), [
    ['gpt-5.5', { input: 3000, output: 300, cacheRead: 10000, cacheWrite: 0, reasoning: 100 }, 0.02, 'opencode:msg_v2_0002'],
    ['gpt-5.5', { input: 500, output: 150, cacheRead: 13000, cacheWrite: 0, reasoning: 0 }, 0.01, 'opencode:msg_v2_0003'],
    ['gpt-5.5-mini', { input: 20000, output: 600, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, 0.004, 'opencode:msg_v2_0006'],
  ]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.trigger, c.summary]), [['auto', 'Summary: the test used getDay instead of getDate.']]);
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.phase, t.reason]), [['end', 'succeeded']]);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['model-switched', 'agent-switched', 'session_inbox']);

  // Split content (session_part rows) comes before the usage of its message, which carries the message's line.
  const split = events.findIndex((e) => e.kind === 'message' && e.text === 'Fixing the helper.');
  const used = events.findIndex((e) => e.kind === 'usage' && e.dedupeKey === 'opencode:msg_v2_0003');
  assert.ok(split >= 0 && split < used);
  assert.equal(events[used]!.line, 4);
  assert.equal(events[split]!.line, 5);

  const child = await readSession(join(dir, 'opencode.db') + '#ses_v2child');
  assert.equal(child.session.parentSessionId, 'ses_v2main');
});

sqliteTest('opencode after the v2 upgrade: v1 read first, copies skipped, compaction usage kept, each call counted once', async () => {
  const dir = await dataDir({ 'opencode.db': await MIGRATED() });
  const { events, reports } = await collect(join(dir, 'opencode.db') + '#ses_mig');
  assert.deepEqual(clean(reports), []);
  const call = /^opencode:call:[0-9a-f]{32}$/;
  assert.deepEqual(ofKind(events, 'usage').map((u) => [call.test(u.dedupeKey!) ? 'v1 content key' : u.dedupeKey, u.usage.input, u.cost]), [
    ['v1 content key', 100, 0.001],
    ['v1 content key', 5000, 0.01], // compaction summary: only v1 has it
    ['v1 content key', 200, 0.002], // the migration stopped before it
    ['opencode:msg_new00000008HHHHHHHHHHHHHH', 300, 0.002],
    ['opencode:msg_new00000009IIIIIIIIIIIIII', 7000, 0.003], // v2 compaction with its own call
  ]);
  const copies = ofKind(events, 'meta').filter((m) => m.type.startsWith('v1-copy:'));
  assert.deepEqual(copies.map((m) => m.recordId), [
    'msg_mig00000001AAAAAAAAAAAAAA',
    'msg_mig00000002BBBBBBBBBBBBBB',
    'msg_mig00000003CCCCCCCCCCCCCC',
    'msg_mig00000005EEEEEEEEEEEEEE',
    'msg_mig00000005EZq3h7Kp2Lx9Wm',
  ]);
  assert.deepEqual(ofKind(events, 'message').filter((m) => m.role === 'user' && !m.injected).map((m) => m.text), [
    'Tidy the logger.',
    'Also add levels.',
    'Now write the docs.',
  ]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.trigger), ['manual', 'auto']);
  assert.deepEqual(ofKind(events, 'session_info').map((i) => i.sessionId).filter(Boolean), ['ses_mig']);

  const listed = await refs({ opencodeDataDir: dir });
  assert.deepEqual(listed.map((r) => [r.id, r.modifiedAt]), [
    ['ses_mig', new Date(1767000500000).toISOString()],
    ['ses_oldonly', new Date(1760000100000).toISOString()],
  ]);
});

sqliteTest('opencode bare paths: databases and session files detect as OpenCode; other agents unchanged', async () => {
  const dir = await dataDir({ 'opencode.db': await V1(), 'opencode-dev.db': await V2() });
  assert.equal(await detectAgent(join(dir, 'opencode.db')), 'opencode');
  assert.equal(await detectAgent(join(dir, 'opencode-dev.db') + '#ses_v2main'), 'opencode');
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');

  const whole = await refForFile(join(dir, 'opencode.db'));
  assert.equal(whole.id, '*', 'a database with several sessions reads as a whole');
  const { events, reports } = await collect(whole);
  assert.deepEqual(clean(reports), []);
  assert.deepEqual(ofKind(events, 'session_info').map((i) => i.sessionId).filter(Boolean), ['ses_both', 'ses_v1child', 'ses_v1main']);
  assert.equal(Math.max(...events.map((e) => e.line)), reports.length, 'lines keep counting across sessions');

  const single = await dataDir({ 'opencode.db': (await sql('opencode/schema-v2.sql')) + `
    INSERT INTO session_v2 (id, project_id, slug, directory, version, time_created, time_updated) VALUES ('ses_one', 'p', 's', '/work/demo', '2.4.4', 1, 2);` });
  assert.equal((await refForFile(join(single, 'opencode.db'))).id, 'ses_one');
});

sqliteTest('opencode robustness: bad JSON, a non-database, a truncated file and a missing session never throw', async () => {
  const dir = await dataDir({ 'opencode.db': (await sql('opencode/schema-v1.sql')) + `
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_bad', 'p', 's', '/work/demo', 't', '1.4.2', 1, 2);
    INSERT INTO message VALUES ('msg_bad1', 'ses_bad', 1, 1, '{"role":"assistant",');
    INSERT INTO part VALUES ('prt_bad1', 'msg_bad1', 'ses_bad', 1, 1, '[1,2]');
    INSERT INTO message VALUES ('msg_ok', 'ses_bad', 2, 2, '{"role":"user","time":{"created":2}}');
    INSERT INTO part VALUES ('prt_ok', 'msg_ok', 'ses_bad', 2, 2, '{"type":"text","text":"still read"}');
  ` });
  const { events, reports } = await collect(join(dir, 'opencode.db') + '#ses_bad');
  assert.deepEqual(ofKind(events, 'unknown').map((u) => u.reason), ['invalid_json', 'not_an_object']);
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'invalid', 'invalid', 'mapped', 'mapped']);
  assert.equal(ofKind(events, 'message')[0]!.text, 'still read');

  const notDb = join(dir, 'opencode-x.db');
  await writeFile(notDb, 'not a database at all');
  const r1 = await collect(notDb);
  assert.deepEqual(r1.events.map((e) => e.kind === 'unknown' && e.reason), ['read_error']);

  const missing = await collect(join(dir, 'opencode.db') + '#ses_none');
  assert.equal(missing.events.length, 0);

  const legacy = join(dir, 'storage/session/prj/ses_trunc.json');
  await mkdir(join(dir, 'storage/session/prj'), { recursive: true });
  await writeFile(legacy, '{"id":"ses_trunc","projectID":"prj","version":"1.1');
  const r2 = await collect(legacy);
  assert.deepEqual(r2.events.map((e) => e.kind === 'unknown' && e.reason), ['invalid_json']);
});

sqliteTest('opencode drift: new columns, tables, types, fields and retyped token counts are reported per era', async () => {
  const dir = await dataDir({
    'opencode.db': (await sql('opencode/schema-v1.sql')) + (await sql('drift/opencode-v1-drift.sql')),
    'opencode-next.db': (await sql('opencode/schema-v2.sql')) + (await sql('drift/opencode-v2-drift.sql')),
  });
  const legacy = FIXTURES + 'drift/opencode-legacy/storage/session/prj_demo/ses_ldrift.json';
  const report = await runDoctor({ files: [join(dir, 'opencode.db'), join(dir, 'opencode-next.db'), legacy] });
  assert.equal(report.clean, false);
  const a = report.agents.find((x) => x.agent === 'opencode')!;
  const types = Object.assign({}, ...a.versions.map((v) => v.unknownTypes)) as Record<string, number>;
  const fields = Object.assign({}, ...a.versions.map((v) => v.unknownFields)) as Record<string, number>;
  assert.deepEqual(Object.keys(types).sort(), ['part:canvas', 'part:hologram', 'session_message:handoff', 'session_part:image']);
  for (const f of [
    'session table:session_event',
    'message:user column:message.weight',
    'message:user data.mood',
    'message:assistant data.tokens.input:type',
    'session_message:assistant column:session_message.lane',
    'session_message:assistant data.priority',
    'session_message:assistant data.tokens.output:type',
    'session_part:image data:image',
    'session pinned',
    'message:assistant data.tokens.output:type',
  ]) assert.ok(f in fields, `missing drift ${f}; got ${Object.keys(fields).join(', ')}`);
  assert.deepEqual(a.versions.map((v) => v.version), ['1.0.99', '1.99.0', '2.99.0']);

  // The clean fixtures pass.
  const ok = await dataDir({ 'opencode.db': await V1(), 'opencode-beta.db': await V2(), 'opencode-old.db': await MIGRATED() }, true);
  const good = await runDoctor({ opencodeDataDir: ok, home: NO_HOME, env: {}, agents: ['opencode'] });
  assert.equal(good.clean, true, JSON.stringify(good.agents[0]?.versions));
  assert.equal(good.agents[0]!.orphanToolResults, 0);
});

sqliteTest('opencode v1 token rule by message time: output held reasoning before v1.3.16 (Google under AI SDK v5 excepted, below-reasoning rows excepted), Anthropic input held cache in v1.3.4 and v1.3.5, other providers\' input held cache before v1.0.62', async () => {
  const t = (input: number, output: number, reasoning: number, read = 0, write = 0) => ({ input, output, reasoning, read, write });
  const dir = await dataDir({ 'opencode.db': (await sql('opencode/schema-v1.sql')) + tokenRuleSql([
    ['msg_r01', '2026-02-01T00:00:00Z', 'openai', 'gpt-5', t(1000, 500, 400)],
    ['msg_r02', '2026-04-06T03:45:08Z', 'openai', 'gpt-5', t(1000, 500, 400)],
    ['msg_r03', '2026-04-06T03:45:09Z', 'openai', 'gpt-5', t(1000, 100, 400)],
    ['msg_r04', '2026-02-01T00:00:00Z', 'google', 'gemini-2.5-pro', t(1000, 100, 400)],
    ['msg_r05', '2026-03-29T01:01:06Z', 'google-vertex', 'gemini-2.5-pro', t(1000, 100, 400)],
    ['msg_r06', '2026-04-01T00:00:00Z', 'google', 'gemini-2.5-pro', t(1000, 500, 400)],
    ['msg_r07', '2026-02-01T00:00:00Z', 'openai', 'gpt-5', t(1000, 100, 400)],
    ['msg_r08', '2026-03-29T05:00:00Z', 'anthropic', 'claude-sonnet-4-5', t(9500, 200, 0, 8000, 1000)],
    ['msg_r09', '2026-03-29T06:00:00Z', 'amazon-bedrock', 'claude-sonnet-4-5', t(300, 200, 0, 8000, 1000)],
    ['msg_r10', '2026-03-29T18:02:43Z', 'anthropic', 'claude-sonnet-4-5', t(9500, 200, 0, 8000, 1000)],
    ['msg_r11', '2026-03-29T05:00:00Z', 'openai', 'gpt-5', t(9500, 200, 0, 8000, 0)],
    ['msg_r12', '2025-11-13T00:13:30Z', 'openai', 'gpt-5', t(10000, 200, 0, 8000, 0)],
    ['msg_r13', '2025-10-01T00:00:00Z', 'anthropic', 'claude-sonnet-4-5', t(10000, 200, 0, 8000, 0)],
    ['msg_r14', '2025-11-13T00:13:31Z', 'openai', 'gpt-5', t(10000, 200, 0, 8000, 0)],
    ['msg_r15', '2025-10-01T00:00:00Z', 'google', 'gemini-2.5-pro', t(300, 200, 0, 8000, 0)],
  ]) });
  const { events } = await collect(join(dir, 'opencode.db') + '#ses_rule');
  const got = Object.fromEntries(ofKind(events, 'usage').map((u) => [u.recordId, [u.usage.input, u.usage.output, u.usage.reasoning]]));
  assert.deepEqual(got, {
    msg_r01: [1000, 500, 400], // OpenAI before the fix: stored output already holds the reasoning
    msg_r02: [1000, 500, 400], // one second before v1.3.16
    msg_r03: [1000, 500, 400], // from v1.3.16: output excludes reasoning, so it is added
    msg_r04: [1000, 500, 400], // Google under AI SDK v5: output never held the thoughts
    msg_r05: [1000, 500, 400], // google-vertex, one second before AI SDK v6
    msg_r06: [1000, 500, 400], // Google under AI SDK v6, before the fix: held
    msg_r07: [1000, 500, 400], // stored output below its own reasoning cannot hold it
    msg_r08: [500, 200, 0], // Anthropic in v1.3.4 and v1.3.5: input held cache reads and writes
    msg_r09: [300, 200, 0], // Bedrock in that window but input already below the cache: kept
    msg_r10: [9500, 200, 0], // v1.3.6 on: input is net
    msg_r11: [9500, 200, 0], // other providers in that window were already net
    msg_r12: [2000, 200, 0], // before v1.0.62: input as the AI SDK reported it, cache reads included
    msg_r13: [10000, 200, 0], // Anthropic's SDK reported input without cache then
    msg_r14: [10000, 200, 0], // v1.0.62 on: input is net
    msg_r15: [300, 200, 0], // input already below the cache: kept
  });
});

sqliteTest('opencode v1 token rule by build: a session created after a release by an older build is read by the old rule; messages a fork copied in keep their dates', async () => {
  const t = (input: number, output: number, reasoning: number, read = 0, write = 0) => ({ input, output, reasoning, read, write });
  const read = async (rows: Parameters<typeof tokenRuleSql>[0], session: Parameters<typeof tokenRuleSql>[1]) => {
    const dir = await dataDir({ 'opencode.db': (await sql('opencode/schema-v1.sql')) + tokenRuleSql(rows, session) });
    const { events } = await collect(join(dir, 'opencode.db') + '#ses_rule');
    return Object.fromEntries(ofKind(events, 'usage').map((u) => [u.recordId, [u.usage.input, u.usage.output, u.usage.reasoning]]));
  };
  // Build 1.3.10 still in use on 2026-04-20, two weeks after 1.3.16 came out: it stores output with the
  // reasoning in it, so nothing is added. msg_s2 was copied in by a fork from a session of March and keeps
  // its date; msg_s3 has output below its reasoning, which no build's gross output can be.
  assert.deepEqual(await read([
    ['msg_s1', '2026-04-20T10:00:01Z', 'openai', 'gpt-5', t(1000, 500, 400)],
    ['msg_s2', '2026-03-01T00:00:00Z', 'google', 'gemini-2.5-pro', t(1000, 100, 400)],
    ['msg_s3', '2026-04-20T10:05:00Z', 'openai', 'gpt-5', t(1000, 100, 400)],
  ], { version: '1.3.10', created: '2026-04-20T10:00:00Z' }), {
    msg_s1: [1000, 500, 400],
    msg_s2: [1000, 500, 400],
    msg_s3: [1000, 500, 400],
  });
  // The same message in a session a current build created: output excludes reasoning, so it is added.
  assert.deepEqual(await read([['msg_s1', '2026-04-20T10:00:01Z', 'openai', 'gpt-5', t(1000, 500, 400)]], { version: '1.3.16', created: '2026-04-20T10:00:00Z' }), { msg_s1: [1000, 900, 400] });
  // A version that is not a release number says nothing: the date decides.
  assert.deepEqual(await read([['msg_s1', '2026-04-20T10:00:01Z', 'openai', 'gpt-5', t(1000, 500, 400)]], { version: 'local', created: '2026-04-20T10:00:00Z' }), { msg_s1: [1000, 900, 400] });
  // An old session continued after the release: nothing shows which build wrote the later message, so its date decides.
  assert.deepEqual(await read([['msg_s1', '2026-04-20T10:00:01Z', 'openai', 'gpt-5', t(1000, 500, 400)]], { version: '1.3.10', created: '2026-04-01T00:00:00Z' }), { msg_s1: [1000, 900, 400] });
  // The input rules follow the build too. 1.0.61 in use after 1.0.62: input as the AI SDK reported it, cache in it.
  assert.deepEqual(await read([['msg_s1', '2025-12-01T00:00:01Z', 'openai', 'gpt-5', t(10000, 200, 0, 8000, 0)]], { version: '1.0.61', created: '2025-12-01T00:00:00Z' }), { msg_s1: [2000, 200, 0] });
  // 1.3.5 in use after 1.3.6: Anthropic input still held cache reads and writes.
  assert.deepEqual(await read([['msg_s1', '2026-04-02T00:00:01Z', 'anthropic', 'claude-sonnet-4-5', t(9500, 200, 0, 8000, 1000)]], { version: '1.3.5', created: '2026-04-02T00:00:00Z' }), { msg_s1: [500, 200, 0] });
  // 1.3.3 (AI SDK v5) in use inside the 1.3.4 to 1.3.6 window: its Anthropic input was already net.
  assert.deepEqual(await read([['msg_s1', '2026-03-29T05:00:01Z', 'anthropic', 'claude-sonnet-4-5', t(9500, 200, 0, 8000, 1000)]], { version: '1.3.3', created: '2026-03-29T05:00:00Z' }), { msg_s1: [9500, 200, 0] });
});

sqliteTest('opencode v2 fork: copies of the parent\'s calls share the parent\'s dedupeKey, forks of forks too', async () => {
  const dir = await dataDir({ 'opencode.db': (await sql('opencode/schema-v2.sql')) + `
    INSERT INTO session_v2 (id, project_id, fork_session_id, slug, directory, version, time_created, time_updated) VALUES
      ('ses_p', 'p', NULL, 'a', '/work/demo', '2.4.4', 1, 9), ('ses_f', 'p', 'ses_p', 'b', '/work/demo', '2.4.4', 5, 9), ('ses_ff', 'p', 'ses_f', 'c', '/work/demo', '2.4.4', 7, 9);
    INSERT INTO session_message VALUES
      ('msg_p1', 'ses_p', 'user', 1, 1, 1, '{"text":"Start.","time":{"created":1}}'),
      ('msg_p2', 'ses_p', 'assistant', 2, 2, 2, '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai"},"content":[],"cost":0.02,"tokens":{"input":1000,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":2}}'),
      ('msg_evtF_1', 'ses_f', 'user', 1, 1, 1, '{"text":"Start.","time":{"created":1}}'),
      ('msg_evtF_2', 'ses_f', 'assistant', 2, 2, 2, '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai"},"content":[],"cost":0.02,"tokens":{"input":1000,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":2}}'),
      ('msg_f3', 'ses_f', 'assistant', 3, 6, 6, '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai"},"content":[],"cost":0.03,"tokens":{"input":2000,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":6}}'),
      ('msg_evtG_2', 'ses_ff', 'assistant', 2, 2, 2, '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai"},"content":[],"cost":0.02,"tokens":{"input":1000,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":2}}'),
      ('msg_evtG_3', 'ses_ff', 'assistant', 3, 6, 6, '{"agent":"build","model":{"id":"gpt-5.5","providerID":"openai"},"content":[],"cost":0.03,"tokens":{"input":2000,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":6}}');
  ` });
  const agg = new UsageAggregator({ utc: true });
  const keys: string[] = [];
  for (const r of await refs({ opencodeDataDir: dir })) {
    for (const u of ofKind((await collect(r)).events, 'usage')) {
      keys.push(u.dedupeKey!);
      agg.add('opencode', u);
    }
  }
  // Refs sort by id: ses_f, ses_ff, ses_p.
  assert.deepEqual(keys, ['opencode:msg_p2', 'opencode:msg_f3', 'opencode:msg_p2', 'opencode:msg_f3', 'opencode:msg_p2']);
  const rows = agg.result();
  assert.equal(rows.reduce((a, r) => a + r.calls, 0), 2);
  assert.equal(rows.reduce((a, r) => a + r.usage.input, 0), 3000);
});

sqliteTest('opencode discovery keeps a database it cannot open, so the error is reported', async () => {
  const dir = await dataDir({});
  await writeFile(join(dir, 'opencode.db'), 'not a database at all');
  const found = await refs({ opencodeDataDir: dir });
  assert.deepEqual(found.map((r) => r.id), ['*']);
  const report = await runDoctor({ opencodeDataDir: dir, home: NO_HOME, env: {}, agents: ['opencode'] });
  assert.equal(report.clean, false);
  assert.equal(report.agents[0]!.invalid, 1);
});

test('opencode directory column: a Windows path stored with forward slashes reads back with backslashes on Windows only', () => {
  assert.equal(platformDirectory('C:/work/demo', 'win32'), 'C:\\work\\demo');
  assert.equal(platformDirectory('//server/share/demo', 'win32'), '\\\\server\\share\\demo');
  assert.equal(platformDirectory('C:\\work\\demo', 'win32'), 'C:\\work\\demo', 'stored before the column normalised paths');
  assert.equal(platformDirectory('/work/demo', 'win32'), '/work/demo', 'a POSIX path migrated from another machine');
  assert.equal(platformDirectory('C:/work/demo', 'darwin'), 'C:/work/demo');
  assert.equal(platformDirectory('', 'win32'), '');
});

test('opencode claims look only at the data folder\'s own name, not any kilo segment higher up', async () => {
  assert.equal(await detectAgent('/home/kilo/.local/share/opencode/opencode.db'), 'opencode');
  assert.equal(await detectAgent('/home/kilo/.local/share/opencode/opencode-beta.db'), 'opencode');
  assert.equal(await detectAgent('/home/kilo/.local/share/opencode/storage/session/prj/ses_abc.json'), 'opencode');
  assert.equal(await detectAgent('/home/me/.local/share/kilo/opencode-beta.db'), 'kilo');
  assert.equal(await detectAgent('/home/me/.local/share/kilo/storage/session/prj/ses_abc.json'), 'kilo');
});

sqliteTest('opencode 1.x fork: copied messages under new ids count once (content key), a same-sized other call still counts, doctor notes the copies', async () => {
  const FORK = (await sql('opencode/schema-v1.sql')) + (await sql('opencode/fork-v1.sql'));
  const dir = await dataDir({ 'opencode.db': FORK });
  const listed = await refs({ opencodeDataDir: dir });
  assert.deepEqual(listed.map((r) => r.id), ['ses_1fork', 'ses_2orig', 'ses_3other']);

  const keysBySession = new Map<string, string[]>();
  const agg = new UsageAggregator({ utc: true });
  for (const r of listed) {
    const { events, reports } = await collect(r);
    assert.deepEqual(clean(reports), []);
    const usage = ofKind(events, 'usage');
    keysBySession.set(r.id, usage.map((u) => u.dedupeKey!));
    for (const u of usage) agg.add('opencode', u);
  }
  const fork = keysBySession.get('ses_1fork')!;
  const orig = keysBySession.get('ses_2orig')!;
  const other = keysBySession.get('ses_3other')!;
  assert.equal(fork.length, 2);
  assert.equal(orig.length, 2);
  assert.equal(fork[0], orig[0], 'the copy of a1 has the original\'s key');
  assert.notEqual(fork[1], orig[1], 'the fork\'s own call is new');
  assert.notEqual(other[0], orig[0], 'same model and tokens at another time is another call');
  assert.equal(agg.duplicates, 1);
  const rows = agg.result();
  assert.equal(rows.reduce((a, r) => a + r.calls, 0), 4);
  assert.equal(rows.reduce((a, r) => a + r.usage.input, 0), 400 + 600 + 500 + 400);
  assert.equal(rows.reduce((a, r) => a + r.recordedCost, 0).toFixed(3), (0.004 + 0.006 + 0.005 + 0.004).toFixed(3));

  // Doctor: per session, and over the database read whole (one ref holding every session).
  for (const files of [undefined, [join(dir, 'opencode.db')]]) {
    const report = await runDoctor({ home: NO_HOME, env: {}, agents: ['opencode'], opencodeDataDir: dir, ...(files ? { files } : {}) });
    const a = report.agents.find((x) => x.agent === 'opencode')!;
    assert.equal(a.copiedCalls, 1);
    assert.equal(a.sessionsWithCopies, 1);
    assert.equal(a.notes.length, 1);
    assert.match(a.notes[0]!, /^1 model call in 1 session repeats a call from earlier sessions \(forked sessions copy messages under new ids/);
    assert.equal(report.clean, true, 'a note is not drift');
  }
});

sqliteTest('opencode v2 fork of a session migrated from v1: the copy takes the v1 content key, so the call counts once', async () => {
  const dir = await dataDir({ 'opencode.db': (await MIGRATED()) + `
    INSERT INTO session_v2 (id, project_id, fork_session_id, slug, directory, title, version, time_created, time_updated) VALUES
      ('ses_mf', 'prj_demo', 'ses_mig', 'fork-moth', '/work/demo', 'Tidy the logger (fork)', '2.4.4', 1768000000000, 1768000000000);
    INSERT INTO session_message VALUES
      ('msg_evtM_0', 'ses_mf', 'user', 0, 1766000000000, 1766000000000, '{"text":"Tidy the logger.","time":{"created":1766000000000}}'),
      ('msg_evtM_1', 'ses_mf', 'assistant', 1, 1766000001000, 1766000002000, '{"agent":"build","model":{"providerID":"anthropic","id":"claude-sonnet-4-5","variant":"default"},"content":[{"type":"text","text":"Done."}],"cost":0.001,"tokens":{"input":100,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1766000001000,"completed":1766000002000}}');
  ` });
  const parent = ofKind((await collect(join(dir, 'opencode.db') + '#ses_mig')).events, 'usage');
  const forked = ofKind((await collect(join(dir, 'opencode.db') + '#ses_mf')).events, 'usage');
  assert.equal(forked.length, 1);
  assert.equal(forked[0]!.dedupeKey, parent[0]!.dedupeKey);
  assert.match(forked[0]!.dedupeKey!, /^opencode:call:/);
});
