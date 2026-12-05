import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { continueDir, workspacePath } from '../src/adapters/continue.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, collect, ofKind, native } from './helpers.js';

const DIR = FIXTURES + 'continue';
const CLI = DIR + '/sessions/88888888-8888-4888-8888-888888888881.json';
const GUI = DIR + '/sessions/88888888-8888-4888-8888-888888888882.json';
const COMPACTED = DIR + '/sessions/88888888-8888-4888-8888-888888888883.json';
const DRIFT = FIXTURES + 'drift/continue-drift.json';

async function found(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['continue'], ...options })) out.push(r);
  return out;
}

const clean = (reports: { status: string; unknownFields: string[] }[]) =>
  reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

test('continue: discovery by option, env (relative too) and home; index gives the project', async () => {
  const byOption = await found({ continueDir: DIR, home: NO_HOME });
  assert.deepEqual(byOption.map((r) => r.id), ['88888888-8888-4888-8888-888888888881', '88888888-8888-4888-8888-888888888882', '88888888-8888-4888-8888-888888888883']);
  assert.deepEqual(byOption.map((r) => r.project), ['/work/demo', '/work/demo', '/work/demo'], 'a file:// workspace URI becomes a path');
  assert.ok(byOption.every((r) => r.agent === 'continue' && r.size > 0));

  assert.equal((await found({ env: { CONTINUE_GLOBAL_DIR: DIR }, home: NO_HOME })).length, 3);
  const rel = join('..', '..', 'test', 'fixtures', 'continue');
  assert.equal(continueDir({ env: { CONTINUE_GLOBAL_DIR: rel } }), join(process.cwd(), rel));
  assert.equal(continueDir({ env: {}, home: '/h' }), native('/h/.continue'));
  assert.deepEqual(await found({ env: {}, home: NO_HOME }), []);
  assert.deepEqual(await found({ continueDir: DIR, home: NO_HOME, modifiedSince: new Date(Date.now() + 3600_000) }), []);

  // A home whose .continue holds the fixtures.
  const home = await mkdtemp(join(tmpdir(), 'agent-session-trail-continue-'));
  await mkdir(join(home, '.continue', 'sessions'), { recursive: true });
  await writeFile(join(home, '.continue', 'sessions', 'abc.json'), '{"sessionId":"abc","title":"t","workspaceDirectory":"/work/demo","history":[]}');
  assert.deepEqual((await found({ env: {}, home })).map((r) => [r.id, r.project]), [['abc', undefined]]);
});

test('continue: CLI session with per-message API usage, results from tool call states', async () => {
  const { events, reports } = await collect(CLI);
  assert.deepEqual(clean(reports), []);
  assert.deepEqual(reports.map((r) => r.type), ['session', 'history:user', 'history:assistant', 'history:assistant']);
  assert.deepEqual(events.filter((e) => e.kind !== 'meta').map((e) => [e.kind, e.line]), [
    ['session_info', 1],
    ['message', 2],
    ['message', 3],
    ['tool_call', 3],
    ['tool_result', 3],
    ['usage', 3],
    ['message', 4],
    ['usage', 4],
  ]);
  const info = ofKind(events, 'session_info')[0]!;
  assert.equal(info.sessionId, '88888888-8888-4888-8888-888888888881');
  assert.equal(info.title, 'Fix the date test');
  assert.equal(info.cwd, '/work/demo');
  assert.equal(info.timestamp, new Date(1794900000000).toISOString(), 'start time from the index');

  const call = ofKind(events, 'tool_call')[0]!;
  assert.deepEqual([call.callId, call.name, call.input], ['toolu_01DEMO', 'Bash', { command: 'npm test' }]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.deepEqual([result.callId, result.name, result.output, result.orphan], ['toolu_01DEMO', 'Bash', '1 failing: formats the day of the month', undefined]);

  // Anthropic through Continue's adapter: prompt excludes cache. Plain OpenAI: prompt includes cached_tokens.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => u.usage), [
    { input: 900, output: 120, cacheRead: 3000, cacheWrite: 400 },
    { input: 1000, output: 200, cacheRead: 4000, cacheWrite: 0, reasoning: 50 },
  ]);
  assert.deepEqual(usage.map((u) => [u.model, u.cost]), [['claude-sonnet-4-5', 0.02], ['gpt-5.5', 0.03]], 'model id and cost_cents from the CLI usage');
  assert.deepEqual(usage.map((u) => u.dedupeKey), ['continue:88888888-8888-4888-8888-888888888881:item1', 'continue:88888888-8888-4888-8888-888888888881:item2']);
  assert.ok(usage.every((u) => u.timestamp), 'usage without its own time takes the last known time');
  const meta = ofKind(events, 'meta').find((m) => m.type === 'session')!;
  assert.equal((meta.raw as { usage: { totalCost: number } }).usage.totalCost, 0.05, 'the roll-up is kept as meta');

  const { session } = await readSession(CLI);
  assert.deepEqual(session.usage, { input: 1900, output: 320, cacheRead: 7000, cacheWrite: 400, reasoning: 50 });
  assert.equal(session.recordedCost, 0.05);
  assert.deepEqual(session.models, ['claude-sonnet-4-5', 'gpt-5.5']);
  assert.equal(session.counts.userMessages, 1);
  assert.equal(usage.length, 2, 'the roll-up equals the per-message sum: no remainder event');
});

test('continue: GUI session with only the roll-up, tool messages, thinking, compaction, prompt logs', async () => {
  const { events, reports } = await collect(GUI);
  assert.deepEqual(clean(reports), []);
  assert.equal(reports.length, 8);

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, m.line, !!m.injected]), [
    ['system', 2, true],
    ['user', 3, false],
    ['assistant', 5, false],
    ['assistant', 7, false],
    ['user', 8, false],
  ]);
  assert.deepEqual(msgs[1]!.attachments, [
    { type: 'image', mediaType: 'image/png' },
    { type: 'file', source: 'file:///work/demo/src/server.ts' },
  ]);
  assert.deepEqual(msgs.filter((m) => m.role === 'assistant').map((m) => m.model), ['Claude Sonnet', 'Claude Sonnet']);
  assert.equal(msgs[3]!.timestamp, new Date(1795000002000).toISOString());

  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['The route belongs in server.ts.', 'A plain route is enough.']);
  const results = ofKind(events, 'tool_result');
  assert.equal(results.length, 1, 'the tool message answers the call; the state does not add a second result');
  assert.deepEqual([results[0]!.name, results[0]!.line, results[0]!.output], ['read_file', 6, 'export const app = express();']);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.line, c.summary]), [[7, 'Summary: added a health route to server.ts.']]);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'promptLogs'));

  const usage = ofKind(events, 'usage');
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0]!.usage, { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 800, reasoning: 40 });
  assert.equal(usage[0]!.cost, 0.0123);
  assert.equal(usage[0]!.model, 'Claude Sonnet');
  assert.equal(usage[0]!.dedupeKey, 'continue:88888888-8888-4888-8888-888888888882:session-usage');

  const { session } = await readSession(GUI);
  assert.equal(session.title, 'Add a health check');
  assert.equal(session.recordedCost, 0.0123);
  assert.deepEqual(session.models, ['Claude Sonnet']);
  assert.equal(session.counts.compactions, 1);
});

test('continue: CLI session after compaction: calls whose messages are gone come from the roll-up, once', async () => {
  const { events, reports } = await collect(COMPACTED);
  assert.deepEqual(clean(reports), []);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.line), [2]);
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.line, u.usage, u.cost, u.model, u.dedupeKey]), [
    [4, { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }, 0.01, 'claude-sonnet-4-5', 'continue:88888888-8888-4888-8888-888888888883:item2'],
    [1, { input: 25000, output: 4500, cacheRead: 6000, cacheWrite: 1000 }, 0.49, 'claude-sonnet-4-5', 'continue:88888888-8888-4888-8888-888888888883:session-usage'],
  ]);
  assert.equal(usage[1]!.timestamp, new Date(1794950000000).toISOString(), 'calls before the compaction are dated to the session start');
  const { session } = await readSession(COMPACTED);
  assert.deepEqual(session.usage, { input: 25100, output: 4520, cacheRead: 6000, cacheWrite: 1000 });
  assert.ok(Math.abs(session.recordedCost! - 0.5) < 1e-9, 'matches the roll-up totalCost');
});

test('continue: CLI rows with cache_read_tokens: the AI SDK path\'s prompt (provider/model) holds the cache, the Anthropic adapter\'s does not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-continue-aisdk-'));
  const reply = (text: string, prompt: number, read: number, write: number, model: string) => ({
    message: { role: 'assistant', content: text, usage: { prompt_tokens: prompt, completion_tokens: 200, total_tokens: prompt + 200, prompt_tokens_details: { cached_tokens: read, cache_read_tokens: read, cache_write_tokens: write }, model, cost_cents: 3 } },
    contextItems: [],
  });
  const ask = { message: { role: 'user', content: 'Go on.' }, contextItems: [] };
  const session = (id: string, history: unknown[], usage: object) => ({ sessionId: id, title: 'T', workspaceDirectory: '/work/demo', history, usage });
  // AI SDK path: prompt_tokens is AI SDK v6 inputTokens, cache reads and writes included. The roll-up also holds a
  // call the CLI's compaction removed (30,000 prompt with 20,000 read and 1,000 written).
  const aiSdk = join(dir, '99999999-9999-4999-8999-999999999991.json');
  await writeFile(aiSdk, JSON.stringify(session('99999999-9999-4999-8999-999999999991', [ask, reply('A', 10000, 9000, 0, 'anthropic/claude-sonnet-4-5')], {
    promptTokens: 40000, completionTokens: 400, promptTokensDetails: { cachedTokens: 29000, cacheWriteTokens: 1000 },
  })));
  // Anthropic adapter: prompt_tokens is input_tokens, cache excluded; the newest message is cached, so a few tokens are left.
  const anthropic = join(dir, '99999999-9999-4999-8999-999999999992.json');
  await writeFile(anthropic, JSON.stringify(session('99999999-9999-4999-8999-999999999992', [ask, reply('B', 12, 9000, 500, 'claude-sonnet-4-5'), ask, reply('C', 800, 0, 0, 'claude-sonnet-4-5')], {
    promptTokens: 812, completionTokens: 400, promptTokensDetails: { cachedTokens: 9000, cacheWriteTokens: 500 },
  })));
  const usage = async (file: string) => ofKind((await collect(file)).events, 'usage').map((u) => [u.usage.input, u.usage.cacheRead, u.usage.cacheWrite]);
  assert.deepEqual(await usage(aiSdk), [[1000, 9000, 0], [9000, 20000, 1000]]);
  assert.deepEqual(await usage(anthropic), [[12, 9000, 500], [800, 0, 0]]);
  // After two tool rounds the Anthropic adapter caches only the system prompt and tools, so the uncached
  // conversation outgrows the cache: still the Anthropic adapter's (bare model id), cache excluded.
  const toolRounds = join(dir, '99999999-9999-4999-8999-999999999993.json');
  await writeFile(toolRounds, JSON.stringify(session('99999999-9999-4999-8999-999999999993', [ask, reply('D', 30000, 12000, 0, 'claude-sonnet-4-5')], {
    promptTokens: 30000, completionTokens: 200, promptTokensDetails: { cachedTokens: 12000, cacheWriteTokens: 0 },
  })));
  assert.deepEqual(await usage(toolRounds), [[30000, 12000, 0]]);
});

test('continue: bare paths detect as Continue; other agents keep theirs', async () => {
  assert.equal(await detectAgent(CLI), 'continue');
  assert.equal(await detectAgent(DRIFT), 'continue', 'by content outside a .continue folder');
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-continue-'));
  const gemini = join(dir, 'session-demo.json');
  await writeFile(gemini, '{\n  "sessionId": "x",\n  "projectHash": "abc",\n  "startTime": "2026-01-01T00:00:00Z",\n  "messages": []\n}');
  assert.notEqual(await detectAgent(gemini), 'continue');
});

test('continue: truncated and invalid files become unknown events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-continue-'));
  const truncated = join(dir, 'truncated.json');
  await writeFile(truncated, '{"sessionId":"t","title":"x","workspaceDirectory":"/work/demo","history":[{"message":{"role":"user","content":"hi"');
  const { events, reports } = await collect(truncated, { agent: 'continue' });
  assert.deepEqual(events.map((e) => e.kind), ['unknown']);
  assert.equal(ofKind(events, 'unknown')[0]!.reason, 'invalid_json');
  assert.deepEqual(reports.map((r) => r.status), ['invalid']);

  const arrayDoc = join(dir, 'array.json');
  await writeFile(arrayDoc, '[1,2]');
  assert.equal(ofKind((await collect(arrayDoc, { agent: 'continue' })).events, 'unknown')[0]!.reason, 'not_an_object');
  const missing = await collect(join(dir, 'missing.json'), { agent: 'continue' });
  assert.equal(ofKind(missing.events, 'unknown')[0]!.reason, 'read_error');

  const odd = join(dir, 'odd.json');
  await writeFile(odd, '{"sessionId":"o","history":{"not":"an array"},"usage":{"promptTokens":1}}');
  const r = await collect(odd, { agent: 'continue' });
  assert.deepEqual(r.reports[0]!.unknownFields, ['history:type']);
});

test('continue: doctor is clean on the fixtures and reports drift', async () => {
  const ok = await runDoctor({ continueDir: DIR, home: NO_HOME, env: {}, agents: ['continue'] });
  assert.equal(ok.clean, true);
  assert.equal(ok.agents[0]!.records, 16);
  assert.equal(ok.agents[0]!.orphanToolResults, 0);
  assert.equal(ok.agents[0]!.unansweredToolCalls, 0);

  const report = await runDoctor({ files: [DRIFT, CLI] });
  assert.equal(report.clean, false);
  const c = report.agents.find((a) => a.agent === 'continue')!;
  const v = c.versions.find((x) => x.version === 'unknown')!;
  assert.deepEqual(v.unknownTypes, { 'history:narrator': 1 });
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'history:assistant message.futureField',
    'history:assistant message.usage.promptTokens:type',
    'history:assistant message.usage.teleportTokens',
    'history:assistant newItemField',
    'history:user content:hologram',
    'session quantumMode',
  ]);
  assert.equal(v.invalid, 1);
  const { events } = await collect(DRIFT);
  assert.equal(ofKind(events, 'unknown').length, 3, 'unknown part, unknown role and the non-object item keep their raw data');
  assert.ok(ofKind(events, 'unknown').every((e) => e.raw !== undefined));
});

test('continue: a file:// workspaceDirectory becomes a folder path in cwd', async () => {
  const { events } = await collect(GUI);
  assert.equal(ofKind(events, 'session_info')[0]!.cwd, '/work/demo');
  // Encoded characters are decoded; a plain path or a non-file value is kept as written.
  assert.equal(workspacePath('file:///work/my%20app'), '/work/my app');
  assert.equal(workspacePath('/work/demo'), '/work/demo');
  assert.equal(workspacePath('vscode-remote://ssh-remote+box/work'), 'vscode-remote://ssh-remote+box/work');
  assert.equal(workspacePath(''), undefined);
});
