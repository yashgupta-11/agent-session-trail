import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { legacyUsage } from '../src/adapters/cline-legacy.js';
import { sdkUsage } from '../src/adapters/cline-sdk.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cline } from '../src/adapters/cline.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { sqliteTest, CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, buildDb, collect, ofKind, native } from './helpers.js';

const ROOT = FIXTURES + 'cline';
const VSCODE_USER = ROOT + '/vscode/Code';
const CLINE_DIR = ROOT + '/dotcline';
const SESSIONS = CLINE_DIR + '/data/sessions';
const TASK = VSCODE_USER + '/User/globalStorage/saoudrizwan.claude-dev/tasks/1733000000000';
const OLD_TASK = CLINE_DIR + '/data/tasks/1700000000000';
const SDK_ID = '1784000000000_demo1';
const SDK_MAIN = `${SESSIONS}/${SDK_ID}/${SDK_ID}.messages.json`;
const SDK_SUB = `${SESSIONS}/${SDK_ID}/scout.messages.json`;
const SDK_MIGRATED = `${SESSIONS}/1733000000000/1733000000000.messages.json`;
const SDK_ROLLUP = `${SESSIONS}/1784000000001_old/1784000000001_old.messages.json`;
const LEGACY_DRIFT = FIXTURES + 'drift/cline-legacy-drift';
const SDK_DRIFT = FIXTURES + 'drift/cline-sdk-drift/cline-sdk-drift.messages.json';

// Temporary files this test makes are removed one at a time at the end, and
// their folders once empty. A folder that still holds anything is left in
// the OS temp folder for the OS to clear, like the temp folders of the
// other test files.
const made: string[] = [];
const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'agent-session-trail-cline-'));
  dirs.push(d);
  return d;
}
after(async () => {
  for (const f of made) await unlink(f).catch(() => {});
  for (const d of dirs.reverse()) await rmdir(d).catch(() => {});
});

/** Build the SDK index from the .sql fixture into a temp folder. */
async function sdkDb(): Promise<string> {
  const dir = await tempDir();
  const sql = (await readFile(ROOT + '/sessions.sql', 'utf8')).replaceAll('@SESSIONS@', SESSIONS);
  await buildDb(join(dir, 'sessions.db'), sql);
  made.push(join(dir, 'sessions.db'), join(dir, 'sessions.db-wal'), join(dir, 'sessions.db-shm'));
  return dir;
}

const clean = (reports: { status: string; unknownFields: string[] }[]) => reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

test('legacy task: messages, tools, usage per request, errors, compaction', async () => {
  const { events, reports } = await collect(TASK);
  assert.deepEqual(clean(reports), []);
  assert.equal(ofKind(events, 'unknown').length, 0);
  assert.ok(reports.filter((r) => r.type !== 'history_item').every((r) => r.agentVersion === '3.38.0'));
  // history item, task metadata, 7 API messages, 12 ui rows, context history: each reported once.
  assert.equal(reports.length, 1 + 1 + 7 + 12 + 1);

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.sessionId, '1733000000000');
  assert.equal(info[0]!.cwd, '/work/demo');
  assert.equal(info[0]!.title, 'Add a health check endpoint');
  assert.equal(info[1]!.agentVersion, '3.38.0');

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected]), [
    ['user', false], // <task> plus environment details: typed
    ['assistant', false],
    ['user', true], // environment details only
    ['assistant', false],
    ['user', false], // <feedback>
    ['assistant', false],
  ]);
  assert.equal(msgs[1]!.model, 'claude-sonnet-4-5');
  assert.equal(msgs[1]!.messageId, 'resp_demo_1');
  assert.equal(msgs[3]!.model, 'gpt-demo');
  assert.equal(msgs[5]!.text, 'Added a test for /health.');
  assert.equal(msgs[5]!.model, 'gpt-demo', 'model in force from task_metadata when the message has none');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Read the server routes first.']);

  const calls = ofKind(events, 'tool_call');
  assert.deepEqual(calls.map((c) => [c.name, c.toolType]), [['read_file', 'function'], ['use_mcp_tool', 'mcp']]);
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, !!r.isError, !!r.orphan]), [
    ['toolu_demo_1', 'read_file', false, false],
    ['toolu_demo_2', 'use_mcp_tool', true, false],
    ['toolu_missing', undefined, false, true],
  ]);
  assert.equal(results[0]!.output, 'export const app = express()');

  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.usage, u.cost, u.provider, u.model]), [
    // anthropic reports input without cache: kept as is
    [{ input: 1000, output: 80, cacheRead: 0, cacheWrite: 200 }, 0.0048, 'anthropic', 'claude-sonnet-4-5'],
    // openai (OpenAI Compatible) reports prompt_tokens with cached tokens included
    [{ input: 1000, output: 150, cacheRead: 4000, cacheWrite: 0 }, 0.0021, 'openai', 'gpt-demo'],
    // a failed stream still billed what it used
    [{ input: 300, output: 20, cacheRead: 0, cacheWrite: 0 }, 0.001, 'openai', 'gpt-demo'],
    // subagent batch: provider of the task, no model
    [{ input: 600, output: 60, cacheRead: 100, cacheWrite: 0 }, 0.002, 'openai', undefined],
    // the roll-up of deleted request rows
    [{ input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }, 0.0001, 'openai', 'gpt-demo'],
  ]);
  assert.deepEqual(usage.map((u) => u.dedupeKey), [
    'cline:1733000000000:1733000000600',
    'cline:1733000000000:1733000007500',
    'cline:1733000000000:1733000021000',
    'cline:1733000000000:1733000025000',
    'cline:1733000000000:1733000026000',
  ]);
  // The per-message metrics in the API history and the task index totals are not counted again.
  const { session } = await readSession(TASK);
  assert.equal(session.usage.input, 2950);
  assert.equal(Math.round(session.recordedCost! * 1e6), 10000);

  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [
    ['api_req_failed', '429 rate limited'],
    ['streaming_failed', 'connection reset'],
    [undefined, 'Cline tried to use write_to_file without a path.'],
  ]);
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.phase, t.reason]), [['aborted', 'user_cancelled']]);
  // Two truncation ranges in the ui rows: [2,3] then [2,5].
  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.trigger), ['truncation', 'truncation']);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'context_history'));
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'say:completion_result'));
});

test('legacy task, old format: usage on api_req_finished, no timestamps on messages, no index', async () => {
  const { events, reports } = await collect(OLD_TASK);
  assert.deepEqual(clean(reports), []);
  assert.equal(ofKind(events, 'session_info')[0]!.sessionId, '1700000000000');
  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected]), [['user', false], ['assistant', false], ['user', false]]);
  // The command output part is not Cline's own wrapper, so the message stays typed; the result header alone is injected.
  assert.match(msgs[2]!.text, /^\[execute_command for/);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage, u.cost, u.provider]), [
    [{ input: 400, output: 30, cacheRead: 0, cacheWrite: 0 }, 0.0009, undefined],
  ]);
});

test('SDK session: per-call metrics normalised, blocks, compaction state, manifest', async () => {
  const { events, reports } = await collect(SDK_MAIN);
  assert.deepEqual(clean(reports), []);
  assert.ok(reports.every((r) => r.agentVersion === '2.5.0'));
  // manifest, messages header, 5 messages, compaction state
  assert.deepEqual(reports.map((r) => r.type), ['manifest', 'messages_file', 'message:user', 'message:assistant', 'message:user', 'message:user', 'message:assistant', 'compaction_state']);

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.sessionId, SDK_ID);
  assert.equal(info[0]!.cwd, '/work/demo');
  assert.equal(info[0]!.model, 'claude-sonnet-4-5');
  assert.equal(info[0]!.title, 'Add a health check endpoint');
  assert.equal(info[0]!.origin, 'cli');

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected]), [['user', false], ['assistant', false], ['user', true], ['assistant', false]]);
  assert.deepEqual(msgs[0]!.attachments, [{ type: 'file', source: '/work/demo/src/server.ts' }]);
  assert.equal(msgs[0]!.messageId, 'msg_u1');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, !!r.encrypted]), [['Check the routes, then add one.', false], ['', true]]);

  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, !!r.orphan]), [['toolu_s1', 'read_files', false], ['toolu_s2', 'spawn_agent', false]]);
  assert.deepEqual(results[0]!.attachments, [{ type: 'image', mediaType: 'image/png' }]);

  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.usage, u.cost, u.provider, u.model, u.dedupeKey]), [
    // inputTokens is the full prompt: 12000 - 9000 read - 2000 written
    [{ input: 1000, output: 300, cacheRead: 9000, cacheWrite: 2000 }, 0.0123, 'anthropic', 'claude-sonnet-4-5', 'cline:msg_a1'],
    [{ input: 1000, output: 120, cacheRead: 14000, cacheWrite: 0 }, 0.006, 'anthropic', 'claude-sonnet-4-5', 'cline:msg_a2'],
  ]);
  // The manifest roll-up is not counted next to per-call metrics.
  assert.ok(!usage.some((u) => u.dedupeKey?.endsWith(':rollup')));

  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.summary), ['Added a /health route.']);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'compaction_state'));
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'messages_file' && (m.raw as { system_prompt?: string }).system_prompt === 'You are a coding agent.'));
});

test('SDK subagent transcript links to its root and reads the root manifest for cwd', async () => {
  const { session } = await readSession(SDK_SUB);
  assert.equal(session.id, `${SDK_ID}__scout`);
  assert.equal(session.parentSessionId, SDK_ID);
  assert.equal(session.subagent?.agentId, 'scout');
  assert.equal(session.subagent?.type, 'subagent');
  assert.equal(session.cwd, '/work/demo');
  assert.deepEqual(session.usage, { input: 3000, output: 50, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(session.models, ['claude-haiku-4-5']);
  const { reports } = await collect(SDK_SUB);
  assert.deepEqual(clean(reports), []);
  assert.equal(reports[0]!.type, 'manifest');
});

test('SDK session resumed from a classic task: the copied roll-up is not usage', async () => {
  const { events, reports } = await collect(SDK_MIGRATED);
  assert.deepEqual(clean(reports), []);
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.usage, u.provider, u.dedupeKey]), [
    [{ input: 1000, output: 90, cacheRead: 0, cacheWrite: 7000 }, 'cline', 'cline:msg_m2'],
  ]);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'legacy_rollup_metrics'));
  const msgs = ofKind(events, 'message');
  assert.equal(msgs[2]!.injected, true, 'the resume warning is written by Cline');
  assert.equal(msgs[3]!.injected, undefined);

  // Read beside the classic task (same id), each model call counts once:
  // the classic requests from the task folder, the new ones from the SDK file.
  const keys: string[] = [];
  for (const f of [TASK, SDK_MIGRATED]) for (const u of ofKind((await collect(f)).events, 'usage')) keys.push(u.dedupeKey!);
  assert.equal(new Set(keys).size, 6);
});

test('SDK session with no per-message metrics falls back to the manifest roll-up', async () => {
  const { events, reports } = await collect(SDK_ROLLUP);
  assert.deepEqual(clean(reports), []);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage, u.cost, u.model, u.provider, u.dedupeKey]), [
    [{ input: 800, output: 40, cacheRead: 100, cacheWrite: 0 }, 0.0005, 'demo/model-a', 'openrouter', 'cline:1784000000001_old:rollup'],
  ]);
  assert.equal(ofKind(events, 'usage')[0]!.timestamp, '2026-06-01T09:00:00.000Z');
});

async function ids(refs: AsyncIterable<SessionRef>): Promise<string[]> {
  const out: string[] = [];
  for await (const r of refs) out.push(`${r.id}${r.parentSessionId ? ` <- ${r.parentSessionId}` : ''}${r.project ? ` @ ${r.project}` : ''}`);
  return out;
}

test('discovery through options: editor folders and the Cline folder, files only (no index)', async () => {
  const found = await ids(findSessions({ agents: ['cline'], home: NO_HOME, vscodeUserDirs: [VSCODE_USER], clineDir: CLINE_DIR }));
  assert.deepEqual(found, [
    '1733000000000 @ /work/demo', // classic task in VS Code, cwd from the task index
    '1700000000000', // classic task in the Cline data folder
    '1733000000000', // the same task resumed in the SDK
    SDK_ID,
    `${SDK_ID}__scout <- ${SDK_ID}`,
    '1784000000001_old',
  ]);
  const noSubs = await ids(findSessions({ agents: ['cline'], home: NO_HOME, vscodeUserDirs: [VSCODE_USER], clineDir: CLINE_DIR, includeSubagents: false }));
  assert.ok(!noSubs.some((s) => s.includes('scout')));
  const none = await ids(findSessions({ agents: ['cline'], home: NO_HOME, vscodeUserDirs: [VSCODE_USER], clineDir: CLINE_DIR, modifiedSince: new Date(Date.now() + 86_400_000) }));
  assert.deepEqual(none, []);
  // Nothing under a home that does not exist.
  assert.deepEqual(await ids(findSessions({ agents: ['cline'], home: NO_HOME, env: {} })), []);
});

sqliteTest('discovery through environment variables, with the SQLite index', async () => {
  const db = await sdkDb();
  const env = { CLINE_DIR: CLINE_DIR, CLINE_DB_DATA_DIR: db };
  const found = await ids(findSessions({ agents: ['cline'], home: NO_HOME, env, vscodeUserDirs: [] }));
  assert.deepEqual(found, [
    '1700000000000',
    '1733000000000',
    `${SDK_ID} @ /work/demo`, // cwd from the index row
    `${SDK_ID}__scout <- ${SDK_ID} @ /work/demo`,
    '1784000000001_old',
  ]);
  // CLINE_SESSION_DATA_DIR alone moves the session folders.
  const sessionsOnly = await ids(findSessions({ agents: ['cline'], home: NO_HOME, env: { CLINE_SESSION_DATA_DIR: SESSIONS }, vscodeUserDirs: [] }));
  assert.equal(sessionsOnly.length, 4);
  // CLINE_DATA_DIR moves both the legacy tree and the sessions.
  const dataDir = await ids(findSessions({ agents: ['cline'], home: NO_HOME, env: { CLINE_DATA_DIR: CLINE_DIR + '/data' }, vscodeUserDirs: [] }));
  assert.equal(dataDir.length, 5);
});

test('a damaged index does not stop discovery', async () => {
  const dir = await tempDir();
  await writeFile(join(dir, 'sessions.db'), 'not a database');
  made.push(join(dir, 'sessions.db'));
  const found = await ids(findSessions({ agents: ['cline'], home: NO_HOME, env: { CLINE_DIR: CLINE_DIR, CLINE_DB_DATA_DIR: dir }, vscodeUserDirs: [] }));
  assert.equal(found.length, 5);
});

test('bare paths: folders and files are detected as Cline; other agents unchanged', async () => {
  for (const p of [TASK, TASK + '/ui_messages.json', TASK + '/api_conversation_history.json', OLD_TASK, SDK_MAIN, SDK_SUB, `${SESSIONS}/${SDK_ID}`, `${SESSIONS}/${SDK_ID}/${SDK_ID}.json`, SDK_DRIFT, LEGACY_DRIFT]) {
    assert.equal(await detectAgent(p), 'cline', p);
  }
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  // Paths are compared in the system's own form (`native`): the adapter
  // builds them with node:path, the constants above with forward slashes.
  const ref = await cline.refFor(TASK + '/ui_messages.json');
  assert.equal(native(ref.file), native(TASK));
  assert.equal(ref.id, '1733000000000');
  const sub = await cline.refFor(SDK_SUB);
  assert.equal(sub.parentSessionId, SDK_ID);
  const fromManifest = await cline.refFor(`${SESSIONS}/${SDK_ID}/${SDK_ID}.json`);
  assert.equal(native(fromManifest.file), native(SDK_MAIN));
});

test('fingerprints cover the files that feed the events', async () => {
  const task = await cline.fingerprint!(await cline.refFor(TASK));
  const sdk = await cline.fingerprint!(await cline.refFor(SDK_MAIN));
  // Four task files plus this task's model and provider from the shared index.
  assert.ok(task && task.key.split('|').length === 5);
  assert.ok(sdk && sdk.key.split('|').length === 3 && !sdk.key.includes('-'));
  assert.ok(Number.isFinite(task.newestMs) && Number.isFinite(sdk.newestMs), 'the newest mtime comes with the key');
});

test('robustness: truncated, non-array and missing files become unknown events, never a throw', async () => {
  const dir = await tempDir();
  const task = join(dir, 'tasks', '1');
  await mkdir(task, { recursive: true });
  dirs.push(join(dir, 'tasks'), task);
  await writeFile(join(task, 'ui_messages.json'), '[{"ts":1,"type":"say","say":"text","text":"hel');
  await writeFile(join(task, 'api_conversation_history.json'), '{"role":"user"}');
  made.push(join(task, 'ui_messages.json'), join(task, 'api_conversation_history.json'));
  const { events, reports } = await collect(task);
  assert.deepEqual(ofKind(events, 'unknown').map((u) => u.reason).sort(), ['invalid_json', 'malformed_record']);
  assert.ok(reports.every((r) => r.status === 'invalid'));

  const sess = join(dir, 'sessions', 's1');
  await mkdir(sess, { recursive: true });
  dirs.push(join(dir, 'sessions'), sess);
  await writeFile(join(sess, 's1.messages.json'), '{\n  "version": 1,\n  "updated_at": "x",\n  "agent": "lead",\n  "messages": [ {"role": "us');
  await copyFile(SDK_MAIN.replace('.messages.json', '.json'), join(sess, 's1.json'));
  made.push(join(sess, 's1.messages.json'), join(sess, 's1.json'));
  const sdk = await collect(join(sess, 's1.messages.json'));
  assert.deepEqual(ofKind(sdk.events, 'unknown').map((u) => u.reason), ['invalid_json']);
  assert.equal(ofKind(sdk.events, 'session_info')[0]!.cwd, '/work/demo', 'the manifest is still read');

  const missing = await collect(await cline.refFor(join(dir, 'nothing-here')));
  assert.equal(ofKind(missing.events, 'unknown')[0]!.reason, 'read_error');
});

test('drift: new record types, new fields and changed token types are reported', async () => {
  const report = await runDoctor({ files: [LEGACY_DRIFT, SDK_DRIFT] });
  assert.equal(report.clean, false);
  const a = report.agents.find((x) => x.agent === 'cline')!;
  const types = Object.assign({}, ...a.versions.map((v) => v.unknownTypes)) as Record<string, number>;
  const fields = Object.assign({}, ...a.versions.map((v) => v.unknownFields)) as Record<string, number>;
  assert.ok(types['say:quantum_leap'], JSON.stringify(types));
  assert.ok(types['message:tool'], JSON.stringify(types));
  for (const f of [
    'say:api_req_started text.tokensIn:type',
    'say:api_req_started text.latencyMs',
    'say:text sentiment',
    'assistant priority',
    'assistant block:hologram',
    'assistant block:text.tone',
    'message:user priority',
    'message:assistant metrics.inputTokens:type',
    'message:assistant metrics.latencyMs',
    'message:assistant block:hologram',
    'messages_file origin.region',
  ]) assert.ok(fields[f], `${f} in ${JSON.stringify(fields)}`);
  assert.ok(a.versions.some((v) => v.version === '9.9.9'));
});

test('doctor over the clean fixtures is clean', async () => {
  const files = await runDoctor({ files: [TASK, OLD_TASK, SDK_MAIN, SDK_SUB, SDK_MIGRATED, SDK_ROLLUP] });
  assert.equal(files.clean, true, JSON.stringify(files.agents, null, 1));
  const found = await runDoctor({ agents: ['cline'], home: NO_HOME, vscodeUserDirs: [VSCODE_USER], clineDir: CLINE_DIR });
  assert.equal(found.clean, true);
  assert.equal(found.agents[0]!.files, 6);
  assert.equal(found.agents[0]!.orphanToolResults, 1);
});

test('input normalisation by classic provider', () => {
  const c = { tokensIn: 10000, tokensOut: 10, cacheWrites: 0, cacheReads: 8000 };
  for (const p of ['openai', 'openai-codex', 'xai', 'litellm']) assert.equal(legacyUsage(c, p).input, 2000, p);
  for (const p of ['anthropic', 'openrouter', 'gemini', 'bedrock', undefined]) assert.equal(legacyUsage(c, p).input, 10000, String(p));
});

test('SDK input: a row below its own cache was written uncached (@clinebot/llms before 0.0.25) and is not clamped to zero', () => {
  assert.equal(sdkUsage({ inputTokens: 12000, outputTokens: 10, cacheReadTokens: 9000, cacheWriteTokens: 2000 }).input, 1000);
  assert.equal(sdkUsage({ inputTokens: 300, outputTokens: 10, cacheReadTokens: 9000, cacheWriteTokens: 2000 }).input, 300);
  assert.equal(sdkUsage({ inputTokens: 300, outputTokens: 10 }).input, 300);
});

test('legacy task: AskSage records AskSage tokens as cost, so that cost is dropped; other providers keep theirs', async () => {
  const task = join(await tempDir(), '1765000000000');
  await mkdir(task);
  dirs.push(task);
  const row = (ts: number, providerId: string, cost: number) => ({
    ts, type: 'say', say: 'api_req_started', modelInfo: { providerId, modelId: 'gpt-4o', mode: 'act' },
    text: JSON.stringify({ request: 'r', tokensIn: 1000, tokensOut: 100, cacheWrites: 0, cacheReads: 0, cost }),
  });
  const file = join(task, 'ui_messages.json');
  await writeFile(file, JSON.stringify([row(1765000001000, 'asksage', 250), row(1765000002000, 'openai', 0.02)]));
  made.push(file);
  const { events } = await collect(await refForFile(task, 'cline'));
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage.input, u.cost]), [[1000, undefined], [1000, 0.02]]);
});

test('a block type named like an object member is unknown, and reading goes on', async () => {
  const dir = await tempDir();
  const sess = join(dir, 'sessions', 's2');
  await mkdir(sess, { recursive: true });
  dirs.push(join(dir, 'sessions'), sess);
  const file = join(sess, 's2.messages.json');
  await writeFile(file, JSON.stringify({ version: 1, updated_at: 'x', agent: 'lead', sessionId: 's2', messages: [
    { id: 'a', role: 'assistant', content: [{ type: 'constructor' }, { type: 'toString' }] },
    { id: 'b', role: 'assistant', metrics: { inputTokens: 500, outputTokens: 1, cost: 0.05 }, content: 'ok' },
  ] }, null, 2));
  made.push(file);
  const { events } = await collect(file);
  assert.deepEqual(ofKind(events, 'unknown').map((u) => u.type), ['assistant/constructor', 'assistant/toString']);
  assert.equal(ofKind(events, 'usage')[0]!.usage.input, 500);
});

test('a resumed classic task never falls back to its manifest roll-up', async () => {
  const dir = await tempDir();
  const sess = join(dir, 'sessions', '1733000000000');
  await mkdir(sess, { recursive: true });
  dirs.push(join(dir, 'sessions'), sess);
  const msgs = JSON.parse(await readFile(SDK_MIGRATED, 'utf8')) as { metrics?: unknown }[];
  delete msgs[4]!.metrics;
  await writeFile(join(sess, '1733000000000.messages.json'), JSON.stringify(msgs));
  await writeFile(join(sess, '1733000000000.json'), JSON.stringify({ version: 1, session_id: '1733000000000', source: 'vscode', cwd: '/work/demo',
    metadata: { usage: { inputTokens: 11350, outputTokens: 315, cacheReadTokens: 4100, cacheWriteTokens: 200, totalCost: 0.01 } } }));
  made.push(join(sess, '1733000000000.messages.json'), join(sess, '1733000000000.json'));
  const { events, reports } = await collect(join(sess, '1733000000000.messages.json'));
  assert.equal(ofKind(events, 'usage').length, 0);
  assert.ok(reports.some((r) => r.type === 'manifest'));
});
