import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rmdir, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, test } from 'node:test';
import { KILO_CODE, kilo } from '../src/adapters/kilo.js';
import { ROO, rooCode } from '../src/adapters/roo-code.js';
import { parseJsonc, rooClaims } from '../src/adapters/roo-find.js';
import { rooUsage } from '../src/adapters/roo-read.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { FindOptions } from '../src/options.js';
import type { SessionRef } from '../src/schema.js';
import { collectUsage } from '../src/usage.js';
import { sqliteTest, FIXTURES, NO_HOME, buildDb, collect, ofKind, native, slashed } from './helpers.js';

const ROO_USER = FIXTURES + 'roo/vscode/Code';
const ROO_STORAGE = ROO_USER + '/User/globalStorage/rooveterinaryinc.roo-cline';
const P_ID = '0b8c7d3e-1111-4aaa-8bbb-000000000001';
const C_ID = '0b8c7d3e-2222-4aaa-8bbb-000000000002';
const O_ID = '1754006400000';
const PARENT = `${ROO_STORAGE}/tasks/${P_ID}`;
const CHILD = `${ROO_STORAGE}/tasks/${C_ID}`;
const OLD = `${ROO_STORAGE}/tasks/${O_ID}`;
const KILO_USER = FIXTURES + 'kilocode/vscode/Code';
const KILO_STORAGE = KILO_USER + '/User/globalStorage/kilocode.kilo-code';
const K_ID = 'a1b2c3d4-0000-4000-8000-00000000000a';
const K2_ID = 'a1b2c3d4-0000-4000-8000-00000000000b';
const KTASK = `${KILO_STORAGE}/tasks/${K_ID}`;
const KTASK2 = `${KILO_STORAGE}/tasks/${K2_ID}`;
const ROO_DRIFT = FIXTURES + 'drift/roo-drift';
const KILO_DRIFT = FIXTURES + 'drift/kilocode-drift/User/globalStorage/kilocode.kilo-code/tasks/kilo-drift';

// Temporary files this test makes are removed one at a time at the end, and
// their folders once empty. A folder that still holds anything is left in
// the OS temp folder for the OS to clear, like the temp folders of the
// other test files.
const made: string[] = [];
const dirs: string[] = [];
after(async () => {
  for (const f of made.reverse()) await unlink(f).catch(() => {});
  for (const d of dirs.reverse()) await rmdir(d).catch(() => {});
});
async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'agent-session-trail-roo-'));
  dirs.push(d);
  return d;
}
async function mkdirs(base: string, ...parts: string[]): Promise<string> {
  let cur = base;
  for (const p of parts) {
    cur = join(cur, p);
    await mkdir(cur).catch(() => {});
    dirs.push(cur);
  }
  return cur;
}

/**
 * An editor user folder whose globalStorage holds the fixture's extension
 * folder (a link) and a state database built from `<fixture>/state.sql`.
 */
async function userDirWithState(fixture: 'roo' | 'kilocode', extensionId: string): Promise<string> {
  const user = join(await tempDir(), 'Code');
  const gs = await mkdirs(user.slice(0, -5), 'Code', 'User', 'globalStorage');
  const link = join(gs, extensionId);
  await symlink(FIXTURES + `${fixture}/vscode/Code/User/globalStorage/${extensionId}`, link);
  made.push(link);
  const db = join(gs, 'state.vscdb');
  await buildDb(db, await readFile(FIXTURES + `${fixture}/state.sql`, 'utf8'));
  made.push(db, db + '-wal', db + '-shm', db + '-journal');
  return user;
}

const clean = (reports: { status: string; unknownFields: string[] }[]) => reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

async function ids(options: FindOptions): Promise<string[]> {
  const out: string[] = [];
  for await (const r of findSessions({ home: NO_HOME, env: {}, ...options })) {
    out.push(`${r.agent} ${r.id}${r.parentSessionId ? ` <- ${r.parentSessionId}` : ''}${r.project ? ` @ ${r.project}` : ''}${r.subagent ? ` [${r.subagent.type}/${r.subagent.depth}]` : ''}`);
  }
  return out;
}
async function refOf(options: FindOptions, id: string): Promise<SessionRef> {
  for await (const r of findSessions({ home: NO_HOME, env: {}, ...options })) if (r.id === id) return r;
  throw new Error(`no ${id}`);
}

test('roo: messages, tools, reasoning forms, condensing, truncation, usage per request', async () => {
  const { events, reports } = await collect(PARENT);
  assert.deepEqual(clean(reports), []);
  assert.equal(ofKind(events, 'unknown').length, 0);
  // history item (from _index.json), task metadata, 9 API messages, 10 ui rows: each reported once.
  assert.equal(reports.length, 1 + 1 + 9 + 10);
  assert.ok(reports.every((r) => r.agentVersion === undefined), 'Roo records no version');

  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.cwd, info.title, info.parentSessionId], [P_ID, '/work/demo', 'Add a health check endpoint', undefined]);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'history_item:index'));

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected, !!m.compactSummary]), [
    ['user', false, false], // <task> plus environment details: typed
    ['assistant', false, false],
    ['user', true, false], // tool result plus environment details only
    ['assistant', false, false],
    ['user', true, true], // the condense summary
    ['user', true, false],
    ['assistant', false, false],
    ['user', true, false], // the truncation marker
    ['user', false, false], // <feedback>
  ]);
  assert.deepEqual(msgs.filter((m) => m.role === 'assistant').map((m) => [m.model, m.messageId]), [
    ['claude-sonnet-4-5', 'msg_roo_1'],
    ['gpt-5', 'resp_roo_2'],
    ['gpt-5', 'resp_roo_3'],
  ]);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, !!r.encrypted]), [
    ['Read the routes first.', false], // Anthropic thinking block
    ['Tests belong in a subtask.', false], // reasoning block: summary over encrypted content
    ['Check the subtask result.', false], // reasoning_details
  ]);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => c.name), ['read_file', 'new_task']);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.name, r.output, !!r.orphan]), [
    ['read_file', 'export const app = express()', false],
    ['new_task', 'Tests added', false],
  ]);

  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.usage, u.cost, u.model, u.dedupeKey]), [
    // After the cut-over tokensIn includes cache for both protocols.
    [{ input: 1000, output: 300, cacheRead: 9000, cacheWrite: 2000 }, 0.02, 'claude-sonnet-4-5', `roo-code:${P_ID}:1772323200100`],
    // The request's own user message switched to gpt-5.
    [{ input: 3000, output: 200, cacheRead: 12000, cacheWrite: 0 }, 0.01, 'gpt-5', `roo-code:${P_ID}:1772323200500`],
    // The condense call: only its cost is recorded.
    [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0.003, 'gpt-5', `roo-code:${P_ID}:1772323200900:condense`],
    // A failed stream still billed what it used.
    [{ input: 4000, output: 50, cacheRead: 0, cacheWrite: 0 }, 0.001, 'gpt-5', `roo-code:${P_ID}:1772323201000`],
  ]);
  assert.ok(usage.every((u) => u.provider === undefined), 'Roo records no provider');

  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.trigger, c.preTokens, c.summary]), [
    ['condense', 50000, 'Built /health; tests delegated.'],
    ['truncation', 9000, undefined],
  ]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [
    ['streaming_failed', 'connection reset'],
    [undefined, 'Roo tried to use write_to_file without a path.'],
  ]);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'say:subtask_result'));
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'task_metadata'));
});

test('roo: condensed messages stay once and usage is not counted twice', async () => {
  const { session } = await readSession(PARENT);
  // Each stored message once, the condensed ones included (2 typed, 3 assistant); usage from the ui rows only.
  assert.deepEqual([session.counts.userMessages, session.counts.assistantMessages, session.counts.compactions], [2, 3, 2]);
  assert.deepEqual(session.usage, { input: 8000, output: 550, cacheRead: 21000, cacheWrite: 2000 });
  assert.equal(Math.round(session.recordedCost! * 1e6), 34000);
  // The HistoryItem roll-up in the index (tokensIn 31000) is not usage.
  assert.ok(session.usage.input < 31000);
});

test('roo: a subtask links to its parent from history_item.json; a row below its cache is net', async () => {
  const { events, reports } = await collect(CHILD);
  assert.deepEqual(clean(reports), []);
  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.parentSessionId, info.subagent?.type, info.cwd], [P_ID, 'code', '/work/demo']);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'history_item:history_item'));
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage.input, u.model]), [
    [500, 'claude-haiku-4-5'],
    [30, 'claude-haiku-4-5'], // tokensIn 30 with 5000 cache reads cannot include them
  ]);
});

sqliteTest('roo: discovery through editor folders, the index, per-task files and VS Code globalState', async () => {
  // Fixture folder alone: no state database, so the old task has no working folder.
  assert.deepEqual(await ids({ agents: ['roo-code'], vscodeUserDirs: [ROO_USER] }), [
    `roo-code ${P_ID} @ /work/demo`,
    `roo-code ${C_ID} <- ${P_ID} @ /work/demo [code/1]`,
    `roo-code ${O_ID}`,
  ]);
  assert.deepEqual(await ids({ agents: ['roo-code'], vscodeUserDirs: [ROO_USER], includeSubagents: false }), [
    `roo-code ${P_ID} @ /work/demo`,
    `roo-code ${O_ID}`,
  ]);
  assert.deepEqual(await ids({ agents: ['roo-code'], vscodeUserDirs: [ROO_USER], modifiedSince: new Date(Date.now() + 86_400_000) }), []);
  assert.deepEqual(await ids({ agents: ['roo-code'] }), [], 'nothing under a home that does not exist');

  // With the editor's state database: the old task's item comes from globalState; the index wins over a stale copy there.
  const user = await userDirWithState('roo', 'rooveterinaryinc.roo-cline');
  assert.deepEqual(await ids({ agents: ['roo-code'], vscodeUserDirs: [user] }), [
    `roo-code ${P_ID} @ /work/demo`,
    `roo-code ${C_ID} <- ${P_ID} @ /work/demo [code/1]`,
    `roo-code ${O_ID} @ /work/old`,
  ]);
  const old = await collect(await refOf({ agents: ['roo-code'], vscodeUserDirs: [user] }, O_ID));
  assert.deepEqual(clean(old.reports), []);
  const info = ofKind(old.events, 'session_info')[0]!;
  assert.deepEqual([info.cwd, info.title], ['/work/old', 'Rename the config loader']);
  assert.ok(ofKind(old.events, 'meta').some((m) => m.type === 'history_item:global_state'));
});

test('roo: rows before the cut-over follow apiProtocol; old api_req_finished rows; oldest file name', async () => {
  const { events, reports } = await collect(OLD);
  assert.deepEqual(clean(reports), []);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage, u.model]), [
    // anthropic protocol: tokensIn excluded cache
    [{ input: 5000, output: 100, cacheRead: 2000, cacheWrite: 1000 }, 'claude-sonnet-4'],
    // openai protocol, but a bare OpenAI id before openai-native's fix (2025-08-11): it sent the uncached count
    [{ input: 9000, output: 80, cacheRead: 6000, cacheWrite: 0 }, 'gpt-4.1'],
    // no protocol recorded, bare OpenAI id: without cache
    [{ input: 700, output: 10, cacheRead: 200, cacheWrite: 0 }, 'gpt-4.1'],
    // the numbers on api_req_finished when the started row has none
    [{ input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }, 'gpt-4.1'],
  ]);
  // The separate encrypted reasoning element of older releases, and DeepSeek's reasoning_content.
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, !!r.encrypted]), [['', true], ['The rename is done; check imports.', false]]);
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, !!m.injected]), [['user', false], ['assistant', false], ['user', true], ['assistant', false]]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => e.code), ['api_req_failed']);
});

test('roo: input normalisation by time, protocol, model and the cache check', () => {
  const at = (iso: string) => Date.parse(iso);
  const c = { tokensIn: 10000, tokensOut: 10, cacheWrites: 1000, cacheReads: 8000 };
  const input = (protocol: string | undefined, iso: string, model: string | undefined, counts = c, flavor = ROO) =>
    rooUsage(counts, { protocol, ts: at(iso), model }, flavor).input;
  // After the cut-over: tokensIn includes cache for every protocol and model.
  for (const p of ['anthropic', 'openai', undefined]) assert.equal(input(p, '2026-01-01T00:00:00Z', 'claude-sonnet-4-5'), 1000, String(p));
  // Before it: Anthropic protocol excludes cache; OpenAI protocol includes it.
  assert.equal(input('anthropic', '2025-10-01T00:00:00Z', 'claude-sonnet-4-5'), 10000);
  assert.equal(input('openai', '2025-10-01T00:00:00Z', 'google/gemini-2.5-pro'), 1000);
  assert.equal(input('openai', '2025-10-01T00:00:00Z', 'gpt-4.1'), 1000, 'openai-native after its fix');
  // openai-native sent the uncached count until Roo v3.25.11 (Kilo Code v4.82.0).
  assert.equal(input('openai', '2025-08-03T00:00:00Z', 'gpt-4.1'), 10000);
  assert.equal(input('openai', '2025-08-03T00:00:00Z', 'o3-mini'), 10000);
  assert.equal(input('openai', '2025-08-03T00:00:00Z', 'openai/gpt-4.1'), 1000, 'a router id is the full prompt');
  assert.equal(input('openai', '2025-08-15T00:00:00Z', 'gpt-4.1'), 1000);
  assert.equal(input('openai', '2025-08-15T00:00:00Z', 'gpt-4.1', c, KILO_CODE), 10000, 'Kilo Code fixed it a week later');
  // No protocol (before 2025-07-11): by model.
  assert.equal(input(undefined, '2025-06-01T00:00:00Z', 'claude-sonnet-4-20250514'), 10000);
  assert.equal(input(undefined, '2025-06-01T00:00:00Z', 'us.anthropic.claude-sonnet-4-20250514-v1:0'), 10000);
  assert.equal(input(undefined, '2025-06-01T00:00:00Z', 'claude-sonnet-4@20250514'), 10000);
  assert.equal(input(undefined, '2025-06-01T00:00:00Z', 'gpt-4.1'), 10000);
  assert.equal(input(undefined, '2025-06-01T00:00:00Z', 'gemini-2.5-pro', { tokensIn: 100000, tokensOut: 1, cacheWrites: 0, cacheReads: 75000 }), 25000);
  assert.equal(input(undefined, '2025-06-01T00:00:00Z', 'deepseek-chat', { tokensIn: 10000, tokensOut: 1, cacheWrites: 2000, cacheReads: 8000 }), 0);
  assert.equal(input(undefined, '2025-06-01T00:00:00Z', undefined), 10000, 'no model known: kept as is');
  // Below its own cache counts: cannot include them, whatever the date, protocol or model.
  const low = { tokensIn: 50, tokensOut: 1, cacheWrites: 0, cacheReads: 4000 };
  assert.equal(input('anthropic', '2026-01-01T00:00:00Z', 'claude-sonnet-4-5', low), 50);
  assert.equal(input('openai', '2025-10-01T00:00:00Z', 'google/gemini-2.5-pro', low), 50);
  // DeepSeek reports misses as cache writes: prompt = reads + writes, nothing left.
  assert.equal(input('openai', '2026-01-01T00:00:00Z', 'deepseek-chat', { tokensIn: 900, tokensOut: 1, cacheWrites: 300, cacheReads: 600 }), 0);
  // The cut-over is the release itself, not the day after.
  const row = { tokensIn: 8010, tokensOut: 30, cacheWrites: 5000, cacheReads: 3000 };
  assert.equal(input('anthropic', '2025-11-01T20:00:00Z', 'claude-sonnet-4-5', row), 10);
  assert.equal(input('anthropic', '2025-11-01T19:00:00Z', 'claude-sonnet-4-5', row), 8010);
  // Between the two forks' cut-overs (Roo 2025-11-01, Kilo Code 2025-11-12) the same row reads differently.
  const between = { tokensIn: 1500, tokensOut: 30, cacheWrites: 0, cacheReads: 1000 };
  assert.equal(input('anthropic', '2025-11-05T00:00:00Z', 'claude-sonnet-4-5', between), 500);
  assert.equal(input('anthropic', '2025-11-05T00:00:00Z', 'claude-sonnet-4-5', between, KILO_CODE), 1500);
});

test('roo: custom storage folder from user and profile settings (JSON with comments), or named directly', async () => {
  const base = await tempDir();
  const storage = await mkdirs(base, 'roo-storage');
  const tasksLink = join(storage, 'tasks');
  await symlink(ROO_STORAGE + '/tasks', tasksLink);
  made.push(tasksLink);
  const userDir = await mkdirs(base, 'Editor');
  const userSub = await mkdirs(userDir, 'User');
  const settings = join(userSub, 'settings.json');
  await writeFile(settings, `// user settings\n{\n  "editor.fontSize": 13, /* "roo-cline.customStoragePath": "/nope" */\n  "a": "x // not a comment, }",\n  "roo-cline.customStoragePath": ${JSON.stringify(storage)},\n}\n`);
  made.push(settings);
  assert.deepEqual(await ids({ agents: ['roo-code'], vscodeUserDirs: [userDir] }), [
    `roo-code ${P_ID} @ /work/demo`,
    `roo-code ${C_ID} <- ${P_ID} @ /work/demo [code/1]`,
    `roo-code ${O_ID}`,
  ]);
  // A profile's settings count too; the same folder is listed once.
  const profile = await mkdirs(userSub, 'profiles', 'p1');
  const profileSettings = join(profile, 'settings.json');
  await writeFile(profileSettings, JSON.stringify({ 'roo-cline.customStoragePath': storage }));
  made.push(profileSettings);
  assert.equal((await ids({ agents: ['roo-code'], vscodeUserDirs: [userDir] })).length, 3);
  // Named directly: replaces the settings.
  assert.equal((await ids({ agents: ['roo-code'], vscodeUserDirs: [userDir], rooStorageDirs: [join(base, 'nothing')] })).length, 0);
  assert.equal((await ids({ agents: ['roo-code'], vscodeUserDirs: [], rooStorageDirs: [storage] })).length, 3);

  assert.deepEqual(parseJsonc('{"a": "b // c", /* x */ "d": [1, 2,], // y\n}'), { a: 'b // c', d: [1, 2] });
  assert.deepEqual(parseJsonc('\uFEFF{"s": "a,}\\"/*"}'), { s: 'a,}"/*' });
  assert.equal(parseJsonc('{"a": '), undefined);
});

sqliteTest('kilo legacy: task folders under the kilo agent, globalState links, Kilo fields, its own cut-over', async () => {
  const user = await userDirWithState('kilocode', 'kilocode.kilo-code');
  assert.deepEqual(await ids({ agents: ['kilo'], vscodeUserDirs: [user] }), [
    `kilo ${K_ID} @ /work/kilo`,
    `kilo ${K2_ID} <- ${K_ID} @ /work/kilo [debug/1]`,
  ]);
  // Roo does not pick up Kilo's folders, nor Kilo Roo's.
  assert.deepEqual(await ids({ agents: ['roo-code'], vscodeUserDirs: [user] }), []);
  assert.deepEqual(await ids({ agents: ['kilo'], vscodeUserDirs: [ROO_USER] }), []);

  const k = await collect(await refOf({ agents: ['kilo'], vscodeUserDirs: [user] }, K_ID));
  assert.deepEqual(clean(k.reports), []);
  assert.equal(ofKind(k.events, 'session_info')[0]!.title, 'Refactor the router');
  assert.deepEqual(ofKind(k.events, 'usage').map((u) => [u.usage, u.cost, u.model, u.provider, u.dedupeKey]), [
    [{ input: 5000, output: 400, cacheRead: 15000, cacheWrite: 0 }, 0.03, 'anthropic/claude-sonnet-4.5', 'Anthropic', `kilo:${K_ID}:1764547200100`],
  ]);
  assert.deepEqual(ofKind(k.events, 'agent_error').map((e) => e.code), ['payment_required_prompt']);
  assert.ok(ofKind(k.events, 'meta').some((m) => m.type === 'ask:report_bug'));

  const k2 = await collect(KTASK2);
  assert.deepEqual(clean(k2.reports), []);
  // 2025-11-05: Kilo Code had not taken Roo's change yet, so an Anthropic-protocol tokensIn still excluded cache.
  assert.deepEqual(ofKind(k2.events, 'usage').map((u) => [u.usage.input, u.model]), [[1500, 'claude-sonnet-4-5']]);
});

sqliteTest('kilo legacy: a custom storage folder reads its task list from the editor that named it', async () => {
  const base = await tempDir();
  const storage = await mkdirs(base, 'kilo-storage');
  const tasksLink = join(storage, 'tasks');
  await symlink(KILO_STORAGE + '/tasks', tasksLink);
  made.push(tasksLink);
  const userDir = await mkdirs(base, 'Editor');
  const gs = await mkdirs(userDir, 'User', 'globalStorage');
  const settings = join(userDir, 'User', 'settings.json');
  await writeFile(settings, JSON.stringify({ 'kilo-code.customStoragePath': storage }));
  const db = join(gs, 'state.vscdb');
  await buildDb(db, await readFile(FIXTURES + 'kilocode/state.sql', 'utf8'));
  made.push(settings, db, db + '-wal', db + '-shm', db + '-journal');
  const options = { agents: ['kilo' as const], vscodeUserDirs: [userDir] };
  assert.deepEqual(await ids(options), [`kilo ${K_ID} @ /work/kilo`, `kilo ${K2_ID} <- ${K_ID} @ /work/kilo [debug/1]`]);
  const { session } = await readSession(await refOf(options, K_ID));
  assert.deepEqual([session.cwd, session.title], ['/work/kilo', 'Refactor the router']);
});

test('roo: a checkpoint restore\'s api_req_deleted row keeps the spend of the requests it removed', async () => {
  const base = await tempDir();
  const task = await mkdirs(base, 'tasks', 't-restore');
  const env = (model: string) => `<environment_details>\n# Current Mode\n<model>${model}</model>\n</environment_details>`;
  const say = (ts: number, sayType: string, info: object) => ({ ts, type: 'say', say: sayType, text: JSON.stringify(info) });
  const before = Date.parse('2025-10-01T00:00:00Z');
  const after = Date.parse('2025-11-20T00:00:00Z');
  const files: Record<string, unknown> = {
    'api_conversation_history.json': [
      { role: 'user', ts: before - 1000, content: [{ type: 'text', text: '<task>Fix it</task>' }, { type: 'text', text: env('claude-sonnet-4-5') }] },
    ],
    'ui_messages.json': [
      // Before Roo 3.29.5, with no protocol on the sum: a Claude model's tokensIn excluded cache, kept as written.
      say(before, 'api_req_deleted', { tokensIn: 30000, tokensOut: 2000, cacheWrites: 1000, cacheReads: 20000, cost: 0.12 }),
      say(after, 'api_req_started', { apiProtocol: 'anthropic', tokensIn: 5000, tokensOut: 100, cacheWrites: 0, cacheReads: 4000, cost: 0.02 }),
      // From Roo 3.29.5 tokensIn includes cache: 30000 - 21000.
      say(after + 60_000, 'api_req_deleted', { tokensIn: 30000, tokensOut: 2000, cacheWrites: 1000, cacheReads: 20000, cost: 0.31 }),
      // A restore that removed no request records zeros: no usage.
      say(after + 120_000, 'api_req_deleted', { tokensIn: 0, tokensOut: 0, cacheWrites: 0, cacheReads: 0, cost: 0 }),
    ],
  };
  for (const [name, value] of Object.entries(files)) {
    await writeFile(join(task, name), JSON.stringify(value));
    made.push(join(task, name));
  }
  const ref = await refForFile(task, 'roo-code');
  const { events, reports } = await collect(ref);
  assert.deepEqual(clean(reports), []);
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage.input, u.usage.output, u.usage.cacheRead, u.usage.cacheWrite, u.cost, u.model, u.dedupeKey]), [
    [30000, 2000, 20000, 1000, 0.12, 'claude-sonnet-4-5', `roo-code:t-restore:${before}:deleted`],
    [1000, 100, 4000, 0, 0.02, 'claude-sonnet-4-5', `roo-code:t-restore:${after}`],
    [9000, 2000, 20000, 1000, 0.31, 'claude-sonnet-4-5', `roo-code:t-restore:${after + 60_000}:deleted`],
  ]);
  assert.equal(ofKind(events, 'meta').filter((m) => m.type === 'say:api_req_deleted').length, 1);
});

test('kilo legacy: a task folder anywhere is read as Kilo Code when the caller names the agent', async () => {
  const base = await tempDir();
  const task = await mkdirs(base, 'copied-task');
  for (const f of ['ui_messages.json', 'api_conversation_history.json']) {
    await copyFile(join(KTASK, f), join(task, f));
    made.push(join(task, f));
  }
  assert.equal(await detectAgent(task), 'cline', 'nothing in the folder names the writer');
  for (const p of [task, join(task, 'ui_messages.json'), join(task, 'api_conversation_history.json')]) {
    const ref = await refForFile(p, 'kilo');
    assert.deepEqual([ref.agent, ref.id, ref.file], ['kilo', 'copied-task', task], p);
    const { events } = await collect(ref);
    assert.equal(ofKind(events, 'unknown').length, 0, p);
    assert.deepEqual(ofKind(events, 'usage').map((u) => [u.usage.input, u.dedupeKey]), [[5000, 'kilo:copied-task:1764547200100']], p);
  }
});

test('bare paths: Roo and Kilo Code task folders by extension id; every other fixture unchanged', async () => {
  for (const p of [PARENT, CHILD, OLD, PARENT + '/ui_messages.json', CHILD + '/history_item.json', OLD + '/claude_messages.json', ROO_DRIFT]) {
    assert.equal(await detectAgent(p), 'roo-code', p);
  }
  for (const p of [KTASK, KTASK2 + '/api_conversation_history.json', KILO_DRIFT]) assert.equal(await detectAgent(p), 'kilo', p);
  const ref = await kilo.refFor(KTASK + '/ui_messages.json');
  assert.deepEqual([ref.agent, ref.id, ref.file], ['kilo', K_ID, KTASK]);
  const sub = await rooCode.refFor(CHILD + '/ui_messages.json');
  assert.deepEqual([sub.id, sub.parentSessionId, sub.project, sub.subagent?.type], [C_ID, P_ID, '/work/demo', 'code']);

  // Outside any editor storage: history_item.json marks Roo; without it the folder stays Cline's.
  const base = await tempDir();
  const withItem = await mkdirs(base, 'tasks', 'with-item');
  const without = await mkdirs(base, 'tasks', 'without');
  for (const [dir, files] of [[withItem, ['history_item.json', 'ui_messages.json']], [without, ['ui_messages.json']]] as const) {
    for (const f of files) {
      await copyFile(join(CHILD, f), join(dir, f));
      made.push(join(dir, f));
    }
  }
  assert.equal(await detectAgent(withItem), 'roo-code');
  assert.equal(await detectAgent(join(withItem, 'ui_messages.json')), 'roo-code');
  assert.equal(await detectAgent(without), 'cline');

  // Every fixture written before these adapters: neither fork's claims fire, so detection is as before.
  // The walk builds paths with node:path, so the folders to leave out are
  // put in the same form and matched up to the system's own separator.
  const own = [FIXTURES + 'roo', FIXTURES + 'kilocode', ROO_DRIFT, FIXTURES + 'drift/kilocode-drift'].map(native);
  const paths: string[] = [];
  let left = 0;
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (own.some((o) => p === o || p.startsWith(o + sep))) {
        left++;
        continue;
      }
      paths.push(p);
      if (e.isDirectory()) await walk(p);
    }
  };
  await walk(native(FIXTURES));
  assert.ok(paths.length > 50, `walked ${paths.length}`);
  assert.equal(left, own.length, 'each of the four Roo and Kilo Code fixture folders was met and left out');
  for (const p of paths) {
    assert.equal(rooClaims(ROO, p), false, p);
    assert.equal(rooClaims(KILO_CODE, p), false, p);
    assert.notEqual(await detectAgent(p), 'roo-code', p);
  }
  // Picked by a pattern written with forward slashes, so the walked paths are
  // matched in that form; the count proves the pattern still picks something.
  const clineTasks = paths.filter((x) => slashed(x).includes('/fixtures/cline/') && /(tasks\/\d+|ui_messages\.json|api_conversation_history\.json)$/.test(slashed(x)));
  assert.ok(clineTasks.length >= 4, `picked ${clineTasks.length}`);
  for (const p of clineTasks) {
    assert.equal(await detectAgent(p), 'cline', p);
  }
});

test('fingerprints: every task file, and nothing from the shared task list', async () => {
  const base = await tempDir();
  const task = await mkdirs(base, 'tasks', 't1');
  for (const f of ['ui_messages.json', 'api_conversation_history.json', 'history_item.json']) {
    await copyFile(join(CHILD, f), join(task, f));
    made.push(join(task, f));
  }
  const ref = await rooCode.refFor(task);
  const a = await rooCode.fingerprint!(ref);
  assert.ok(a && a.key.split('|').length === 5, a?.key);
  assert.deepEqual(await rooCode.fingerprint!(ref), a);
  await utimes(join(task, 'ui_messages.json'), new Date(), new Date(Date.now() + 5000));
  assert.notEqual((await rooCode.fingerprint!(ref))!.key, a.key);
  // The Kilo adapter fingerprints its task folders the same way and its databases as before.
  const k = await kilo.fingerprint!(await kilo.refFor(KTASK));
  assert.ok(k && k.key.split('|').length === 5);
});

// Reads the fixtures where they lie in the repository: they were written at
// checkout, long before any test runs, so the cache treats them as settled
// history (see `settle` in helpers.ts for tests that make their own files).
test('usage cache: a second run reads nothing and totals stay the same', async () => {
  const cacheDir = join(await tempDir(), 'cache');
  const base = { agents: ['roo-code', 'kilo'] as const, home: NO_HOME, env: {}, vscodeUserDirs: [ROO_USER, KILO_USER], workers: 0 };
  const first = await collectUsage({ ...base, agents: [...base.agents], cache: cacheDir });
  const second = await collectUsage({ ...base, agents: [...base.agents], cache: cacheDir });
  assert.equal(first.sessions, 5);
  assert.equal(first.read, 5);
  assert.equal(second.read, 0);
  assert.deepEqual(second.rows, first.rows);
  const roo = first.rows.filter((r) => r.agent === 'roo-code');
  assert.equal(roo.reduce((s, r) => s + r.calls, 0), 10);
  for (const f of await readdir(cacheDir)) made.push(join(cacheDir, f));
  dirs.push(cacheDir);
});

test('drift: new record types, new fields and changed token types are reported', async () => {
  const report = await runDoctor({ files: [ROO_DRIFT, KILO_DRIFT] });
  assert.equal(report.clean, false);
  const merged = (agent: string) => {
    const a = report.agents.find((x) => x.agent === agent)!;
    return {
      types: Object.assign({}, ...a.versions.map((v) => v.unknownTypes)) as Record<string, number>,
      fields: Object.assign({}, ...a.versions.map((v) => v.unknownFields)) as Record<string, number>,
    };
  };
  const roo = merged('roo-code');
  for (const t of ['say:quantum_leap', 'tool']) assert.ok(roo.types[t], `${t} in ${JSON.stringify(roo.types)}`);
  for (const f of [
    'say:api_req_started text.tokensIn:type',
    'say:api_req_started text.latencyMs',
    'say:text sentiment',
    'say:condense_context contextCondense.ratio',
    'assistant priority',
    'assistant block:hologram',
    'assistant block:reasoning.tone',
    'history_item colour',
  ]) assert.ok(roo.fields[f], `${f} in ${JSON.stringify(roo.fields)}`);
  const k = merged('kilo');
  assert.ok(k.types['ask:time_travel_prompt'], JSON.stringify(k.types));
  for (const f of ['say:api_req_started text.creditsUsed', 'user kiloTag']) assert.ok(k.fields[f], `${f} in ${JSON.stringify(k.fields)}`);
});

sqliteTest('doctor over the clean fixtures is clean, by file and by discovery', async () => {
  const files = await runDoctor({ files: [PARENT, CHILD, OLD, KTASK, KTASK2] });
  assert.equal(files.clean, true, JSON.stringify(files.agents, null, 1));
  const user = await userDirWithState('kilocode', 'kilocode.kilo-code');
  const found = await runDoctor({ agents: ['roo-code', 'kilo'], home: NO_HOME, env: {}, vscodeUserDirs: [ROO_USER, user] });
  assert.equal(found.clean, true, JSON.stringify(found.agents, null, 1));
  assert.deepEqual(found.agents.map((a) => [a.agent, a.files]).sort(), [['kilo', 2], ['roo-code', 3]]);
});

test('robustness: a damaged history_item.json, a non-array file, a damaged state database', async () => {
  const base = await tempDir();
  const task = await mkdirs(base, 'tasks', 't2');
  await writeFile(join(task, 'history_item.json'), '{"id": "t2", "task": "cut');
  await writeFile(join(task, 'ui_messages.json'), '{"not": "an array"}');
  await copyFile(join(CHILD, 'api_conversation_history.json'), join(task, 'api_conversation_history.json'));
  made.push(join(task, 'history_item.json'), join(task, 'ui_messages.json'), join(task, 'api_conversation_history.json'));
  const { events } = await collect(await rooCode.refFor(task));
  assert.deepEqual(ofKind(events, 'unknown').map((u) => [u.reason, u.type]), [['invalid_json', 'history_item'], ['malformed_record', 'ui_messages']]);
  assert.equal(ofKind(events, 'message').length, 4, 'the API history is still read');

  const user = join(await tempDir(), 'Code');
  const gs = await mkdirs(user.slice(0, -5), 'Code', 'User', 'globalStorage');
  const link = join(gs, 'rooveterinaryinc.roo-cline');
  await symlink(ROO_STORAGE, link);
  await writeFile(join(gs, 'state.vscdb'), 'not a database');
  made.push(link, join(gs, 'state.vscdb'));
  assert.equal((await ids({ agents: ['roo-code'], vscodeUserDirs: [user] })).length, 3);
  assert.ok((await stat(join(gs, 'state.vscdb'))).size > 0);
});
