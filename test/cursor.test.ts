import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cursor } from '../src/adapters/cursor.js';
import { cursorHome, cursorUserDirs, cwdFromSlug } from '../src/adapters/cursor-find.js';
import { promptTime } from '../src/adapters/cursor-text.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionEvent, SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { sqliteTest, CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, buildDb, collect, ofKind, native } from './helpers.js';

const C = FIXTURES + 'cursor/';
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const SUB = 'cccccccc-0000-4000-8000-000000000003';
const D = 'dddddddd-0000-4000-8000-000000000004';
const E = 'eeeeeeee-0000-4000-8000-000000000005';
const F = 'ffffffff-0000-4000-8000-000000000006';
const S = '77777777-0000-4000-8000-000000000007';
const W = '99999999-0000-4000-8000-000000000009';
const TASK = 'task-call_x\nfc_y';
/** MD5 of "/work/demo": the chats/ folder name of that workspace. */
const HASH = '11dd9429831578384393182ae89b24ff';
const DRIFT_SQL = FIXTURES + 'drift/cursor-drift.sql';
const DRIFT_JSONL = FIXTURES + 'drift/cursor-drift.jsonl';

/** A Cursor user folder in a temp dir: the global database and three workspaces (local folder, remote, broken). */
async function userDir(globalSql = C + 'global.sql'): Promise<{ user: string; db: string }> {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-trail-cursor-'));
  const user = join(root, 'Cursor');
  await mkdir(join(user, 'User', 'globalStorage'), { recursive: true });
  const db = join(user, 'User', 'globalStorage', 'state.vscdb');
  await buildDb(db, await readFile(globalSql, 'utf8'));
  const ws = join(user, 'User', 'workspaceStorage');
  for (const [name, json] of [['ws1', '{"folder":"file:///work/demo"}'], ['ws2', '{"folder":"vscode-remote://ssh-remote%2Bbox/home/u/x"}'], ['ws3', '{not json']]) {
    await mkdir(join(ws, name!), { recursive: true });
    await writeFile(join(ws, name!, 'workspace.json'), json!);
  }
  await buildDb(join(ws, 'ws1', 'state.vscdb'), await readFile(C + 'workspace.sql', 'utf8'));
  return { user, db };
}

async function store(file: string, meta: object): Promise<void> {
  const sql = (await readFile(C + 'stores.sql', 'utf8')).replaceAll('@META@', JSON.stringify(meta));
  await buildDb(file, sql);
}

/** A `.cursor` folder in a temp dir: the transcript fixtures, a store for D (its metadata) and a store-only session S. */
async function cliHome(): Promise<string> {
  const home = join(await mkdtemp(join(tmpdir(), 'agent-session-trail-cursor-cli-')), '.cursor');
  await cp(C + 'cli-home', home, { recursive: true });
  await mkdir(join(home, 'chats', HASH, D), { recursive: true });
  await mkdir(join(home, 'chats', HASH, S), { recursive: true });
  await store(join(home, 'chats', HASH, D, 'store.db'), { agentId: D, name: 'Health check', createdAt: 1795096000000, lastUsedModel: 'gpt-5.2', blobEncryptionKey: 'fixture-key-123' });
  await store(join(home, 'chats', HASH, S, 'store.db'), {
    agentId: S, latestRootBlobId: 'root1', name: 'Bump version', mode: 'default', isRunEverything: false, createdAt: 1795161900000,
    blobEncryptionKey: 'fixture-key-123', lastUsedModel: 'default',
  });
  return home;
}

async function found(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['cursor'], home: NO_HOME, ...options })) out.push(r);
  return out;
}

const problems = (reports: { status: string; unknownFields: string[] }[]) =>
  reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

const texts = (events: SessionEvent[]) => ofKind(events, 'message').map((m) => [m.role, m.text, m.injected ?? false]);

test('cursor: user folders and CLI home from options and the per-OS defaults', () => {
  assert.deepEqual(cursorUserDirs({ cursorUserDirs: ['/a'] }), ['/a']);
  assert.deepEqual(cursorUserDirs({ home: '/h', env: { XDG_CONFIG_HOME: '/xdg', APPDATA: '/win/Roaming' } }), [
    '/h/Library/Application Support/Cursor',
    '/xdg/Cursor',
    '/win/Roaming/Cursor',
  ].map(native));
  assert.deepEqual(cursorUserDirs({ home: '/h', env: {} }), ['/h/Library/Application Support/Cursor', '/h/.config/Cursor', '/h/AppData/Roaming/Cursor'].map(native));
  assert.equal(cursorHome({ home: '/h' }), native('/h/.cursor'));
  assert.equal(cursorHome({ home: '/h', cursorHome: '/c' }), '/c');
});

sqliteTest('cursor: discovery lists IDE conversations with their workspace, then CLI sessions the IDE does not have', async () => {
  const { user, db } = await userDir();
  const home = await cliHome();
  const refs = await found({ cursorUserDirs: [user], cursorHome: home });
  assert.deepEqual(refs.map((r) => [r.id, r.project ?? null, r.parentSessionId ?? null, r.subagent ?? null]), [
    [A, '/work/demo', null, null],
    [B, null, null, null],
    [SUB, '/work/demo', null, {}],
    [TASK, null, null, {}],
    [W, null, null, null],
    [D, 'work-demo', null, null],
    [E, 'work-demo', D, { agentId: E }],
    [F, 'work-demo', null, null],
    // The transcript of A is skipped (the IDE database has A); D's store is D's metadata, not a session.
    [S, HASH, null, null],
  ]);
  for (const r of refs.slice(0, 4)) assert.equal(r.file, db);
  assert.equal(refs[0]!.modifiedAt, new Date(1795168870000).toISOString(), 'lastUpdatedAt');

  const noSubs = await found({ cursorUserDirs: [user], cursorHome: home, includeSubagents: false });
  assert.deepEqual(noSubs.map((r) => r.id), [A, B, W, D, F, S]);
  // A chat with no lastUpdatedAt falls back to the database's own mtime, so modifiedSince never drops a changed chat.
  const since = await found({ cursorUserDirs: [user], cursorHome: home, modifiedSince: new Date(1795168880000) });
  assert.ok(!since.some((r) => r.id === A));
  assert.ok(since.some((r) => r.id === B));
  // Without the IDE database, A's transcript is a session of its own.
  const cliOnly = await found({ cursorUserDirs: [], cursorHome: home });
  assert.ok(cliOnly.some((r) => r.id === A && r.file.endsWith('.jsonl')));
  // Through the home folder defaults.
  assert.equal((await found({ env: {} })).length, 0);
});

sqliteTest('cursor: an IDE conversation in header order, with cwd, tools, reasoning and no usage from zero counts', async () => {
  const { user } = await userDir();
  const ref = (await found({ cursorUserDirs: [user], cursorHome: NO_HOME })).find((r) => r.id === A)!;
  const { events, reports } = await collect(ref);
  assert.deepEqual(problems(reports), []);
  assert.deepEqual(reports.map((r) => r.type), ['composerData', 'bubble:user', 'bubble:assistant', 'bubble:assistant', 'bubble:user', 'bubble:assistant']);
  assert.ok(reports.every((r) => r.agentVersion === 'composerData-v3'));
  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.cwd, info.title, info.model, info.timestamp], [A, '/work/demo', 'Fix the parser', 'claude-4.6-sonnet', new Date(1795168800000).toISOString()]);
  assert.deepEqual(texts(events), [
    ['user', 'Fix the failing parser test', false],
    ['assistant', 'The parser dropped the last token. Fixed.', false],
    ['user', 'Run the tests', false],
    ['assistant', 'Two tests still fail.', false],
  ]);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Look at the parser first.']);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [
    ['toolu_1', 'read_file', { path: 'src/parser.ts' }],
    ['toolu_2', 'run_terminal_cmd', { command: 'npm test' }],
  ]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name, r.isError ?? false, r.details]), [
    ['toolu_1', 'read_file', false, { contents: 'export const x = 1' }],
    ['toolu_2', 'run_terminal_cmd', true, { output: '2 failing' }],
  ]);
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['composerData', 'bubble:codeBlocks']);
  assert.equal(ofKind(events, 'message')[1]!.model, 'claude-4.6-sonnet');
  // Every tokenCount is {0, 0}: no usage event, and the session says its usage is unknown.
  assert.equal(ofKind(events, 'usage').length, 0);
  assert.equal(ofKind(events, 'session_info').at(-1)!.usageRecorded, false);
  const { session } = await readSession(ref);
  assert.equal(session.usageRecorded, false);
  assert.deepEqual(session.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual([session.counts.userMessages, session.counts.assistantMessages, session.counts.toolCalls, session.counts.toolResults], [2, 2, 2, 2]);
});

sqliteTest('cursor: nonzero token counts become usage, ordered by createdAt, prompt and reply of one request as one call', async () => {
  const { db } = await userDir();
  const { events, reports } = await collect(`${db}#${B}`);
  assert.deepEqual(problems(reports), []);
  assert.deepEqual(texts(events), [['user', 'Explain this function', false], ['assistant', 'It sorts the list in place.', false]]);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage, u.model, u.recordId, u.dedupeKey, u.timestamp]), [
    [{ input: 6000, output: 900, cacheRead: 0, cacheWrite: 0 }, 'gpt-5', 'b2', `cursor:${B}:b2`, '2025-06-15T09:00:04.000Z'],
  ]);
  const { session } = await readSession(`${db}#${B}`);
  assert.equal(session.usageRecorded, undefined);
  assert.deepEqual(session.usage, { input: 6000, output: 900, cacheRead: 0, cacheWrite: 0 });
  assert.equal(session.cwd, undefined, 'in no workspace');
});

sqliteTest('cursor: prompt counts of another request, or with no reply, stand alone', async () => {
  const { db } = await userDir();
  const X = 'xxxxxxxx-0000-4000-8000-000000000010';
  await buildDb(db, `
    INSERT INTO cursorDiskKV VALUES ('composerData:${X}', '{"createdAt":1795168800000}');
    INSERT INTO cursorDiskKV VALUES ('bubbleId:${X}:1', '{"type":1,"text":"p1","createdAt":"2026-11-20T10:00:00.000Z","requestId":"r1","tokenCount":{"inputTokens":100,"outputTokens":0}}');
    INSERT INTO cursorDiskKV VALUES ('bubbleId:${X}:2', '{"type":2,"text":"a2","createdAt":"2026-11-20T10:00:01.000Z","requestId":"r2","modelInfo":{"modelName":"m"},"tokenCount":{"inputTokens":0,"outputTokens":50}}');
    INSERT INTO cursorDiskKV VALUES ('bubbleId:${X}:3', '{"type":1,"text":"p3","createdAt":"2026-11-20T10:00:02.000Z","requestId":"r3","tokenCount":{"inputTokens":7,"outputTokens":0}}');
  `);
  const { events } = await collect(`${db}#${X}`);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.recordId, u.usage.input, u.usage.output, u.model]), [
    ['1', 100, 0, 'm'],
    ['2', 0, 50, 'm'],
    ['3', 7, 0, 'm'],
  ]);
  assert.equal(ofKind(events, 'session_info').some((i) => i.usageRecorded === false), false);
});

sqliteTest('cursor: inline bubbles of older builds keep one dedupe key in single and whole-database reads', async () => {
  const { db } = await userDir();
  const Y = 'yyyyyyyy-0000-4000-8000-000000000011';
  await buildDb(db, `INSERT INTO cursorDiskKV VALUES ('composerData:${Y}', '{"createdAt":1700000000000,"conversation":[{"type":1,"text":"q","tokenCount":{"inputTokens":10,"outputTokens":0}},{"type":2,"text":"a","modelInfo":{"modelName":"m"},"tokenCount":{"inputTokens":0,"outputTokens":5}}]}');`);
  const one = ofKind((await collect(`${db}#${Y}`)).events, 'usage').map((u) => u.dedupeKey);
  const all = ofKind((await collect(db)).events, 'usage').map((u) => u.dedupeKey).filter((k) => k?.startsWith(`cursor:${Y}:`));
  assert.deepEqual(one, [`cursor:${Y}:#2`]);
  assert.deepEqual(all, one);
});

sqliteTest('cursor: a bare database reads every conversation; JSONB values, subagents and bubbles without a composer', async () => {
  const { db } = await userDir();
  assert.equal(await detectAgent(db), 'cursor');
  const ref = await refForFile(db);
  assert.equal(ref.id, '*');
  const { events, reports } = await collect(db);
  assert.deepEqual(problems(reports), []);
  const infos = ofKind(events, 'session_info').filter((i) => i.sessionId);
  assert.deepEqual(infos.map((i) => [i.sessionId, i.cwd ?? null, i.subagent ?? null]), [
    [A, '/work/demo', null],
    [B, null, null],
    [SUB, '/work/demo', {}],
    [TASK, null, {}],
  ]);
  assert.ok(texts(events).some(([, t]) => t === 'routes/health.ts'), 'a JSONB bubble');
  assert.ok(texts(events).some(([, t]) => t === 'Subtask done.'), 'bubbles with no composerData row');
  // Record ordinals run on across conversations.
  assert.deepEqual(infos.map((i) => i.line), [1, 7, 10, 13]);

  // The same database seen twice counts each call once.
  const agg = new UsageAggregator({ utc: true });
  for (let i = 0; i < 2; i++) for await (const e of readEvents(db)) if (e.kind === 'usage') agg.add('cursor', e);
  assert.equal(agg.duplicates, 1);

  // Read as one session, the database has recorded usage (B), so it is not marked unrecorded.
  const whole = (await readSession(db)).session;
  assert.equal(whole.usageRecorded, undefined);
  assert.deepEqual([whole.usage.input, whole.usage.output], [6000, 900]);

  // `<db>#<id>` names one conversation, its workspace looked up as discovery does.
  const one = await refForFile(`${db}#${A}`);
  assert.deepEqual([one.id, one.file, one.project], [A, db, '/work/demo']);
});

sqliteTest('cursor: the fingerprint covers the database and its WAL, and moves when any chat is written', async () => {
  const { db } = await userDir();
  const ref: SessionRef = { agent: 'cursor', id: A, file: db, size: 0, modifiedAt: '' };
  const before = await cursor.fingerprint!(ref);
  assert.match(before!.key, /^\d+:[\d.]+\|(-|\d+:[\d.]+)$/);
  await new Promise((r) => setTimeout(r, 20));
  await buildDb(db, `INSERT INTO cursorDiskKV VALUES ('bubbleId:${B}:b3', '{"type":1,"text":"more"}');`);
  assert.notEqual((await cursor.fingerprint!(ref))!.key, before!.key);
});

sqliteTest('cursor: CLI transcripts with cwd from the slug, store metadata, injected context and turn ends', async () => {
  const home = await cliHome();
  const refs = await found({ cursorUserDirs: [], cursorHome: home });
  const ref = refs.find((r) => r.id === D)!;
  const { events, reports } = await collect(ref);
  assert.deepEqual(problems(reports), []);
  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.cwd, info.title, info.model, info.timestamp, info.usageRecorded], [
    D, '/work/demo', 'Health check', 'gpt-5.2', new Date(1795096000000).toISOString(), false,
  ]);
  assert.deepEqual(texts(events), [
    ['user', 'Add a health check endpoint', false],
    ['user', '<attached_files>src/server.ts</attached_files>', true],
    ['user', '<user_info>\nOS Version: darwin\n</user_info>', true],
    ['assistant', 'Adding the endpoint.', false],
    ['assistant', 'Done: GET /health returns 200.', false],
    ['user', 'also log it', false],
  ]);
  assert.equal(ofKind(events, 'message')[0]!.timestamp, '2026-11-19T13:52:00.000Z');
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [['3:1', 'Shell', { command: 'npm test' }]]);
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.phase, t.reason]), [['end', 'success'], ['aborted', 'error']]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => e.message), ['Request aborted']);
  assert.equal(ofKind(events, 'usage').length, 0, 'the CLI writes no token counts');
  const { session } = await readSession(ref);
  assert.equal(session.usageRecorded, false);
  assert.equal(session.counts.userMessages, 2);

  // A subagent transcript: parent from the folder, cwd confirmed against every chats/ hash (it has no store of its own).
  const sub = await collect(refs.find((r) => r.id === E)!);
  const subInfo = ofKind(sub.events, 'session_info')[0]!;
  assert.deepEqual([subInfo.parentSessionId, subInfo.subagent, subInfo.cwd], [D, { agentId: E }, '/work/demo']);
  assert.deepEqual(texts(sub.events), [['user', 'List the route files', false], ['assistant', 'routes/health.ts', false]]);

  // No folder open: no slug, no cwd.
  const w = await collect(refs.find((r) => r.id === W)!);
  assert.equal(ofKind(w.events, 'session_info')[0]!.cwd, undefined);
  assert.deepEqual(texts(w.events), [['user', 'What does this repo do?', false], ['assistant', 'It serves a demo API.', false]]);
});

sqliteTest('cursor: legacy text transcripts', async () => {
  const home = await cliHome();
  const ref = (await found({ cursorUserDirs: [], cursorHome: home })).find((r) => r.id === F)!;
  const { events, reports } = await collect(ref);
  assert.deepEqual(problems(reports), []);
  assert.deepEqual(reports.map((r) => r.type), ['text:user', 'text:assistant', 'text:assistant']);
  assert.deepEqual(texts(events), [['user', 'Rename the config loader', false], ['assistant', 'Renamed it to loadConfig.', false]]);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['The loader lives in config.ts.']);
  const call = ofKind(events, 'tool_call')[0]!;
  assert.deepEqual([call.name, call.input], ['read_file', { text: 'path: config.ts' }]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.deepEqual([result.callId, result.name, result.output, result.orphan], [call.callId, 'read_file', 'export function load() {}', undefined]);
});

sqliteTest('cursor: a store-only session reads its JSON messages, keeps protobuf blobs as meta and never copies the key', async () => {
  const home = await cliHome();
  const ref = (await found({ cursorUserDirs: [], cursorHome: home })).find((r) => r.id === S)!;
  const { events, reports } = await collect(ref);
  assert.deepEqual(problems(reports), []);
  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.title, info.model, info.cwd, info.usageRecorded], [S, 'Bump version', undefined, '/work/demo', false]);
  assert.deepEqual(texts(events), [
    ['system', 'You are a coding agent.', false],
    ['user', '<user_info>\nOS Version: darwin\n</user_info>', true],
    ['user', 'bump the version', false],
    ['assistant', 'Bumped to 1.0.1.', false],
  ]);
  assert.equal(ofKind(events, 'message')[2]!.timestamp, '2026-11-20T10:05:00.000Z');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Check package.json.']);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [['call_1', 'Shell', { command: 'npm version patch' }]]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name, r.output, r.orphan ?? false]), [['call_1', 'Shell', 'v1.0.1', false]]);
  assert.deepEqual(ofKind(events, 'meta').map((m) => [m.type, m.type === 'blob:binary' ? m.raw : undefined]), [
    ['meta:0', undefined],
    ['blob:binary', { id: 'root1', bytes: 12 }],
  ]);
  assert.equal((ofKind(events, 'meta')[0]!.raw as Record<string, unknown>).blobEncryptionKey, '<redacted>');
  assert.ok(!JSON.stringify(events).includes('fixture-key-123'), 'the encryption key never reaches an event');
  assert.equal(ofKind(events, 'usage').length, 0);
});

sqliteTest('cursor: bare paths; no existing fixture is taken for a Cursor file', async () => {
  const home = await cliHome();
  for (const f of [
    join(home, 'projects', 'work-demo', 'agent-transcripts', D, `${D}.jsonl`),
    join(home, 'projects', 'work-demo', 'agent-transcripts', D, 'subagents', `${E}.jsonl`),
    join(home, 'projects', 'work-demo', 'agent-transcripts', `${F}.txt`),
    join(home, 'chats', HASH, S, 'store.db'),
  ]) {
    assert.equal(await detectAgent(f), 'cursor', f);
  }
  assert.equal(await detectAgent(DRIFT_JSONL), 'cursor', 'a transcript outside its folder, by content');
  const sub = await refForFile(join(home, 'projects', 'work-demo', 'agent-transcripts', D, 'subagents', `${E}.jsonl`));
  assert.deepEqual([sub.id, sub.parentSessionId, sub.project], [E, D, 'work-demo']);
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');

  // A path relative to a folder inside .cursor still finds the store and the cwd.
  const before = process.cwd();
  process.chdir(home);
  try {
    const rel = await collect(join('projects', 'work-demo', 'agent-transcripts', D, `${D}.jsonl`));
    const relInfo = ofKind(rel.events, 'session_info')[0]!;
    assert.deepEqual([relInfo.cwd, relInfo.title], ['/work/demo', 'Health check']);
  } finally {
    process.chdir(before);
  }

  // Every other agent's fixture keeps its agent.
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (p !== join(FIXTURES, 'cursor')) await walk(p);
      } else if (!e.name.startsWith('cursor-') && !e.name.endsWith('.sql')) files.push(p);
    }
  };
  await walk(FIXTURES);
  assert.ok(files.length > 30);
  for (const f of files) assert.notEqual(await detectAgent(f), 'cursor', f);
});

sqliteTest('cursor: doctor is clean on the fixtures, counts sessions without token counts, and reports drift', async () => {
  const { user } = await userDir();
  const home = await cliHome();
  const clean = await runDoctor({ agents: ['cursor'], cursorUserDirs: [user], cursorHome: home, home: NO_HOME });
  assert.equal(clean.clean, true, JSON.stringify(clean.agents[0]?.versions));
  // Everything but B, the one chat with real counts: A, the subagent, the task bubbles, D, E, F, W and S.
  assert.equal(clean.agents[0]!.sessionsWithoutUsage, 8);

  const drift = await userDir(DRIFT_SQL);
  const report = await runDoctor({ files: [drift.db, DRIFT_JSONL] });
  assert.equal(report.clean, false);
  const a = report.agents.find((x) => x.agent === 'cursor')!;
  const fields = Object.assign({}, ...a.versions.map((v) => v.unknownFields)) as Record<string, number>;
  const types = Object.assign({}, ...a.versions.map((v) => v.unknownTypes)) as Record<string, number>;
  for (const f of [
    'composerData table:newTable',
    'composerData column:cursorDiskKV.newColumn',
    'composerData key:checkpointId:',
    'composerData newComposerField',
    'composerData subagentInfo.newSubagentField',
    'bubble:user newBubbleField',
    'bubble:user tokenCount.cachedTokens',
    'bubble:user tokenCount.inputTokens:type',
    'bubble:assistant toolFormerData.newToolField',
    'message:user metadata',
    'message:assistant content:custom_block',
    'message:assistant content:tool_use.callKind',
    'turn_ended status:cancelled',
  ]) {
    assert.ok(fields[f], `drift not reported: ${f} (got ${Object.keys(fields).join(', ')})`);
  }
  assert.ok(types['bubble:3'], 'unknown bubble type');
  assert.ok(types['new_marker'], 'unknown transcript line');
  assert.equal(a.invalid, 1, 'the bubble that is not JSON');

  const { events } = await collect(drift.db);
  const bad = ofKind(events, 'unknown').find((u) => u.reason === 'invalid_json')!;
  assert.equal(bad.raw, '{"type":2,', 'raw text kept');
});

sqliteTest('cursor: broken files and missing conversations become unknown events, never throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-cursor-bad-'));
  const notDb = join(dir, 'state.vscdb');
  await writeFile(notDb, 'this is not a database');
  const bad = await collect(notDb);
  assert.deepEqual(bad.events.map((e) => e.kind), ['unknown']);
  assert.equal(ofKind(bad.events, 'unknown')[0]!.reason, 'read_error');

  const other = join(dir, 'other', 'state.vscdb');
  await mkdir(join(dir, 'other'));
  await buildDb(other, 'CREATE TABLE ItemTable (key TEXT, value BLOB);');
  const o = await collect(other);
  assert.equal(ofKind(o.events, 'unknown')[0]!.detail, 'no cursorDiskKV table: not a Cursor state database');

  const { db } = await userDir();
  const gone = await collect({ agent: 'cursor', id: 'missing', file: db, size: 0, modifiedAt: '' });
  assert.equal(ofKind(gone.events, 'unknown')[0]!.detail, 'conversation missing not found');

  const storeDir = join(dir, 'chats', 'h', 'x');
  await mkdir(storeDir, { recursive: true });
  await buildDb(join(storeDir, 'store.db'), "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); INSERT INTO meta VALUES ('0', 'zz-not-hex'); INSERT INTO blobs VALUES ('j', CAST('{\"no\":\"role\"}' AS BLOB));");
  const s = await collect(join(storeDir, 'store.db'));
  assert.deepEqual(ofKind(s.events, 'unknown').map((u) => u.reason), ['invalid_json', 'unknown_record_type']);
  assert.equal(ofKind(s.events, 'session_info')[0]!.sessionId, 'x');
  assert.ok((await stat(join(storeDir, 'store.db'))).size > 0);
});

test('cursor: prompt times and slug folders', () => {
  assert.equal(promptTime('<timestamp>Thursday, Sep 3, 2026, 6:52 AM (UTC-7)</timestamp>'), '2026-09-03T13:52:00.000Z');
  assert.equal(promptTime('<timestamp>Friday, Nov 20, 2026, 12:05 PM (UTC+5:30)</timestamp>'), '2026-11-20T06:35:00.000Z');
  assert.equal(promptTime('<timestamp>Friday, Nov 20, 2026, 12:05 AM (UTC)</timestamp>'), '2026-11-20T00:05:00.000Z');
  assert.equal(promptTime('<timestamp>Friday, Nov 20, 2026, 9:05 PM</timestamp>'), new Date(2026, 10, 20, 21, 5).toISOString(), 'no offset: local time');
  assert.equal(promptTime('<timestamp>Monday, Feb 30, 2026, 9:05 PM (UTC)</timestamp>'), undefined);
  assert.equal(promptTime('no tag'), undefined);
  assert.equal(cwdFromSlug('work-demo', new Set([HASH])), '/work/demo');
  assert.equal(cwdFromSlug('-work-demo', new Set([HASH])), '/work/demo');
  assert.equal(cwdFromSlug('work-demo', new Set(['0'.repeat(32)])), undefined);
  assert.equal(cwdFromSlug('work-demo', new Set()), undefined);
});

sqliteTest('cursor store.db: a reader paused between events holds no lock, so the Cursor CLI can still write (rollback journal)', async () => {
  const dir = join(await mkdtemp(join(tmpdir(), 'agent-session-trail-cursor-lock-')), 'chats', HASH, S);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'store.db');
  await store(file, { agentId: S, name: 'Bump version', createdAt: 1795161900000, lastUsedModel: 'gpt-5.2' });
  const { DatabaseSync } = (await import('node:sqlite' as string)) as {
    DatabaseSync: new (p: string, o?: { timeout?: number }) => { exec(s: string): void; prepare(s: string): { get(): unknown }; close(): void };
  };
  const writer = new DatabaseSync(file, { timeout: 0 });
  try {
    assert.equal((writer.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'delete', 'a rollback journal, where a reader blocks writers');
    const it = readEvents(file)[Symbol.asyncIterator]();
    // Pull events until the reader is inside the blob table, then pause it there, as a slow consumer would.
    let e = await it.next();
    while (!e.done && e.value.recordId !== 'm2') e = await it.next();
    assert.equal(e.done, false);
    writer.exec(`INSERT INTO blobs VALUES ('m9', CAST('{"role":"user","content":"later"}' AS BLOB))`);
    let rest = 0;
    while (!(await it.next()).done) rest++;
    assert.ok(rest > 0);
  } finally {
    writer.close();
  }
});
