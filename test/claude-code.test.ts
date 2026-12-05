import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import { CLAUDE_MAIN, CLAUDE_OLD, CLAUDE_SUB, NO_HOME, collect, isolatedEnv, ofKind } from './helpers.js';

test('current format: messages, tools, usage, compaction, titles', async () => {
  const { events, reports } = await collect(CLAUDE_MAIN);

  // Every record recognised, no unknown fields.
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid'), []);
  assert.deepEqual(reports.flatMap((r) => r.unknownFields), []);
  assert.equal(ofKind(events, 'unknown').length, 0);

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(info[0]!.cwd, '/work/demo');
  assert.equal(info[0]!.gitBranch, 'main');
  assert.equal(info[0]!.agentVersion, '2.1.330');
  assert.equal(info[0]!.origin, 'cli');
  assert.equal(info[0]!.parentSessionId, undefined);
  assert.ok(info.some((i) => i.gitBranch === 'feature/health'), 'branch change emitted');
  // custom title wins over a later AI title
  assert.deepEqual(info.filter((i) => i.title).map((i) => i.title), ['Health check endpoint']);

  const msgs = ofKind(events, 'message');
  const typed = msgs.filter((m) => m.role === 'user' && !m.injected).map((m) => m.text);
  assert.deepEqual(typed, ['Add a health check endpoint to the server.', 'Also add a test for it.', 'Commit it on a feature branch.']);
  const injected = msgs.filter((m) => m.injected);
  assert.equal(injected.length, 3); // task notification, isMeta caveat, compact summary
  assert.equal(injected.filter((m) => m.compactSummary).length, 1);
  const assistant = msgs.filter((m) => m.role === 'assistant');
  assert.deepEqual(assistant.map((m) => m.text), ["I'll look at the server entry point.", 'Added GET /health returning 200.', '[Request interrupted by user]']);
  assert.equal(assistant[2]!.model, undefined, 'the synthetic model name is not a model');
  assert.equal(assistant[0]!.model, 'claude-opus-5-5');
  assert.equal(assistant[0]!.messageId, 'msg_01DEMO');

  const reasoning = ofKind(events, 'reasoning');
  assert.equal(reasoning.length, 1);
  assert.match(reasoning[0]!.text, /health route/);

  const calls = ofKind(events, 'tool_call');
  assert.deepEqual(calls.map((c) => [c.name, c.toolType]), [['Read', 'function'], ['Bash', 'function'], ['mcp__docs__search', 'mcp']]);
  assert.deepEqual(calls[0]!.input, { file_path: '/work/demo/server.js' });

  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, r.isError ?? false]), [
    ['toolu_01READ', 'Read', false],
    ['toolu_02BASH', 'Bash', true],
    ['toolu_03MCP', 'mcp__docs__search', false],
  ]);
  assert.equal(results.some((r) => r.orphan), false);
  assert.deepEqual((results[0]!.details as { type: string }).type, 'text');
  assert.equal(results[1]!.output, '1 test failed');
  assert.equal(results[2]!.attachments?.[0]?.mediaType, 'image/png');

  // One usage event per API message, with the final (largest) output count.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => u.usage.output), [55, 120, 25]);
  assert.deepEqual(usage[0]!.usage, { input: 12, output: 55, cacheRead: 15000, cacheWrite: 2000, reasoning: 8, cacheWrite1h: 2000 });
  assert.equal(usage[0]!.dedupeKey, 'claude-code:msg_01DEMO:req_01DEMO');
  assert.equal(usage[0]!.model, 'claude-opus-5-5');
  // Synthetic messages (API error, interruption) made no model call: no usage event.
  assert.equal(usage.length, 3);

  const compaction = ofKind(events, 'compaction');
  assert.deepEqual(compaction.map((c) => [c.trigger, c.preTokens]), [['auto', 150000]]);
  const errors = ofKind(events, 'agent_error');
  assert.deepEqual(errors.map((e) => e.code), ['overloaded', 'cyber']);
  assert.deepEqual(ofKind(events, 'turn').map((t) => t.durationMs), [12000]);

  // The API request copy is bookkeeping, not a second user message.
  const meta = ofKind(events, 'meta').map((m) => m.type);
  assert.ok(meta.includes('api-request-blob'));
  assert.ok(meta.includes('file-history-snapshot'));
  assert.ok(meta.includes('attachment:hook_success'));
});

test('session summary folds the stream', async () => {
  const { session } = await readSession(CLAUDE_MAIN);
  assert.equal(session.schemaVersion, 1);
  assert.equal(session.agent, 'claude-code');
  assert.equal(session.id, '11111111-1111-4111-8111-111111111111');
  assert.equal(session.title, 'Health check endpoint');
  assert.equal(session.gitBranch, 'feature/health');
  assert.deepEqual(session.agentVersions, ['2.1.330', '2.1.331']);
  assert.deepEqual(session.models, ['claude-opus-5-5']);
  assert.equal(session.startedAt, '2026-11-20T10:00:00.000Z');
  assert.equal(session.endedAt, '2026-11-20T10:40:05.000Z');
  assert.equal(session.counts.userMessages, 3);
  assert.equal(session.counts.toolCalls, 3);
  assert.equal(session.counts.compactions, 1);
  assert.deepEqual(session.usage, { input: 17, output: 200, cacheRead: 50000, cacheWrite: 2400, reasoning: 8, cacheWrite1h: 2400 });
});

test('older format: summary title, redacted thinking, server tools, progress, api_error', async () => {
  const { events, reports } = await collect(CLAUDE_OLD);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.equal(ofKind(events, 'session_info').find((i) => i.title)?.title, 'Login redirect fix');
  assert.equal(ofKind(events, 'session_info')[0]!.gitBranch, undefined, 'empty branch is not a branch');
  const user = ofKind(events, 'message').find((m) => m.role === 'user')!;
  assert.equal(user.attachments?.length, 1);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.encrypted), [true]);
  const call = ofKind(events, 'tool_call')[0]!;
  assert.equal(call.toolType, 'server');
  const result = ofKind(events, 'tool_result')[0]!;
  assert.equal(result.callId, 'srvtoolu_01');
  assert.equal(result.name, 'web_search');
  // string content on an assistant message
  assert.ok(ofKind(events, 'message').some((m) => m.role === 'assistant' && m.text.startsWith('The session cookie')));
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.message, e.code]), [['Overloaded', '529']]);
  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.trigger, c.preTokens]), [['auto', 90000]]);
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'progress'));
  assert.deepEqual(ofKind(events, 'usage').map((u) => u.usage.output), [55, 60, 20]);
});

test('subagent transcript links to its parent', async () => {
  const { session } = await readSession(CLAUDE_SUB);
  assert.equal(session.id, 'agent-a0001');
  assert.equal(session.parentSessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(session.subagent?.type, 'Explore');
  assert.equal(session.subagent?.agentId, 'a0001');
  assert.equal(session.subagent?.parentToolCallId, 'toolu_02BASH');
  assert.deepEqual(session.models, ['claude-haiku-5']);
  const { events } = await collect(CLAUDE_SUB);
  assert.equal(ofKind(events, 'message')[0]!.sidechain, true);
});

test('usage.speed: standard and absent are ordinary, fast is carried and priced at the fast rate, any other value is drift and never priced as standard', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-speed-')), 'claude');
  const project = join(dir, 'projects', '-work-demo');
  mkdirSync(project, { recursive: true });
  const id = '99999999-9999-4999-8999-999999999999';
  const base = { isSidechain: false, userType: 'external', cwd: '/work/demo', sessionId: id, version: '2.1.300', gitBranch: '' };
  const call = (n: number, usage: object) => ({
    ...base, parentUuid: null, type: 'assistant', uuid: `99990000-0000-4000-8000-00000000000${n}`, requestId: `req_speed${n}`, timestamp: `2026-11-20T10:00:0${n}.000Z`,
    message: { model: 'claude-opus-5-5', id: `msg_speed${n}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100_000, ...usage } },
  });
  const file = join(project, `${id}.jsonl`);
  writeFileSync(file, [call(1, {}), call(2, { speed: 'standard' }), call(3, { speed: 'fast' }), call(4, { speed: 'turbo' }), call(5, { speed: 7 }), call(6, { speed: null })].map((l) => JSON.stringify(l)).join('\n') + '\n');

  const { events, reports } = await collect(file);
  assert.deepEqual(ofKind(events, 'usage').map((u) => u.speed), [undefined, undefined, 'fast', 'turbo', '7', undefined]);
  // "fast" is a known value: no drift. "turbo" and a number are reported the way a new field is.
  assert.deepEqual(reports.map((r) => r.unknownFields), [[], [], [], ['message.usage.speed:turbo'], ['message.usage.speed:type'], []]);
  const doc = await runDoctor({ files: [file], agents: ['claude-code'] });
  assert.equal(doc.clean, false);
  assert.deepEqual(Object.keys(Object.assign({}, ...doc.agents[0]!.versions.map((v) => v.unknownFields)) as object).sort(), ['assistant message.usage.speed:turbo', 'assistant message.usage.speed:type']);

  // stats: 100,000 in and out on Opus 5.5 is $2.40 standard and $4.80 fast; the unknown speed has no price.
  const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const r = spawnSync(process.execPath, [CLI, 'stats', '--no-cache', '--utc'], { env: isolatedEnv({ CLAUDE_CONFIG_DIR: dir, CODEX_HOME: join(NO_HOME, 'codex'), TZ: 'UTC' }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /claude-opus-5-5\s+3\s.*\$7\.20$/m, 'three calls at the standard rate: no speed, "standard" and null');
  assert.match(r.stdout, /claude-opus-5-5 \(fast\)\s+1\s.*\$4\.80$/m);
  assert.match(r.stdout, /claude-opus-5-5 \(turbo\)\s+1\s[\d,\s]*$/m, 'no cost printed for the unpriced row');
  assert.match(r.stdout, /claude-code claude-opus-5-5 \(turbo\) \(1 call\): served at speed "turbo", for which the price table has no rate for this model/);
  assert.match(r.stdout, /claude-opus-5-5 \(7\)\s+1\s[\d,\s]*$/m, 'a speed that is not text is not priced as standard either');
  assert.match(r.stdout, /^Total.*\$12\.00$/m);
});

/** One session file in which Task subagents wrote into the session's own file: records marked isSidechain, no agent id. */
function inlineSubagents(lines: (uuid: () => string, ts: () => string) => object[]): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'agent-session-trail-interleave-')), 'claude', 'projects', '-work-demo');
  mkdirSync(dir, { recursive: true });
  let n = 0;
  const t0 = Date.UTC(2025, 6, 10, 9, 0, 0);
  const file = join(dir, '12121212-1212-4212-8212-121212121212.jsonl');
  writeFileSync(file, lines(() => `dddd${String(++n).padStart(4, '0')}-0000-4000-8000-000000000000`, () => new Date(t0 + n * 1000).toISOString()).map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}
const SID = '12121212-1212-4212-8212-121212121212';
const inlineCommon = (side: boolean) => ({ isSidechain: side, userType: 'external', cwd: '/work/demo', sessionId: SID, version: '1.0.60', gitBranch: 'main' });
/** One record of an assistant message: one content block, with the message's usage as it stood when the block was written. */
const block = (uuid: () => string, ts: () => string, id: string, content: object, usage: [input: number, cacheWrite: number, cacheRead: number, output: number], side: boolean) => ({
  parentUuid: null, ...inlineCommon(side), type: 'assistant', requestId: 'req_' + id.slice(4), uuid: uuid(), timestamp: ts(),
  message: { model: 'claude-sonnet-4-20250514', id, type: 'message', role: 'assistant', content: [content], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage[0], cache_creation_input_tokens: usage[1], cache_read_input_tokens: usage[2], output_tokens: usage[3], service_tier: 'standard' } },
});

test('two subagents answering at once in the session file: each call is counted once, with the counts of its last record', async () => {
  // A main message with two Task calls, then the two subagents' messages,
  // whose records arrive A1, B1, A2, B2. Each record repeats its message's
  // usage and output_tokens grows: 5 then 250 for A, 4 then 300 for B.
  const file = inlineSubagents((uuid, ts) => [
    { parentUuid: null, ...inlineCommon(false), type: 'user', message: { role: 'user', content: 'Compare the two parsers.' }, uuid: uuid(), timestamp: ts() },
    block(uuid, ts, 'msg_MAIN1', { type: 'text', text: 'I will look at both in parallel.' }, [20, 3000, 10000, 8], false),
    block(uuid, ts, 'msg_MAIN1', { type: 'tool_use', id: 'toolu_T1', name: 'Task', input: { description: 'Parser A', prompt: 'Read parser A.' } }, [20, 3000, 10000, 180], false),
    block(uuid, ts, 'msg_MAIN1', { type: 'tool_use', id: 'toolu_T2', name: 'Task', input: { description: 'Parser B', prompt: 'Read parser B.' } }, [20, 3000, 10000, 180], false),
    { parentUuid: null, ...inlineCommon(true), type: 'user', message: { role: 'user', content: 'Read parser A.' }, uuid: uuid(), timestamp: ts() },
    { parentUuid: null, ...inlineCommon(true), type: 'user', message: { role: 'user', content: 'Read parser B.' }, uuid: uuid(), timestamp: ts() },
    block(uuid, ts, 'msg_SUBA1', { type: 'text', text: 'Opening parser A.' }, [1000, 0, 5000, 5], true),
    block(uuid, ts, 'msg_SUBB1', { type: 'text', text: 'Opening parser B.' }, [1200, 0, 5000, 4], true),
    block(uuid, ts, 'msg_SUBA1', { type: 'tool_use', id: 'toolu_A1', name: 'Read', input: { file_path: '/work/demo/a.js' } }, [1000, 0, 5000, 250], true),
    block(uuid, ts, 'msg_SUBB1', { type: 'tool_use', id: 'toolu_B1', name: 'Read', input: { file_path: '/work/demo/b.js' } }, [1200, 0, 5000, 300], true),
    // The main agent goes on once both are back.
    block(uuid, ts, 'msg_MAIN2', { type: 'text', text: 'Both read.' }, [30, 0, 13000, 20], false),
  ]);
  const { events } = await collect(file);
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.dedupeKey, u.usage.input, u.usage.output, u.line]), [
    ['claude-code:msg_MAIN1:req_MAIN1', 20, 180, 4],
    ['claude-code:msg_SUBA1:req_SUBA1', 1000, 250, 9],
    ['claude-code:msg_SUBB1:req_SUBB1', 1200, 300, 10],
    ['claude-code:msg_MAIN2:req_MAIN2', 30, 20, 11],
  ]);
  // The main message is handed over as soon as a subagent speaks, the two
  // subagent messages when the main chain speaks again.
  const order = events.filter((e) => e.kind === 'usage' || (e.kind === 'message' && e.role === 'assistant')).map((e) => (e.kind === 'usage' ? `usage ${e.dedupeKey!.split(':')[1]}` : `text line ${e.line}`));
  assert.deepEqual(order, ['text line 2', 'usage msg_MAIN1', 'text line 7', 'text line 8', 'usage msg_SUBA1', 'usage msg_SUBB1', 'text line 11', 'usage msg_MAIN2']);
  const { session } = await readSession(file);
  assert.deepEqual(session.usage, { input: 2250, output: 750, cacheRead: 33000, cacheWrite: 3000 });
  const doc = await runDoctor({ files: [file], agents: ['claude-code'] });
  assert.equal(doc.clean, true);
  assert.deepEqual(doc.agents[0]!.notes, [], 'nothing is repeated, so nothing is said to be');
  assert.equal(doc.agents[0]!.copiedCalls, 0);
});

test('a held message is handed over after 256 records without one of its own, and doctor says when a call was then recorded twice', async () => {
  // Subagent A writes one block, then another subagent writes 300 one-block
  // messages before A's second block arrives: more than is held back.
  const file = inlineSubagents((uuid, ts) => [
    block(uuid, ts, 'msg_SUBA1', { type: 'text', text: 'Opening parser A.' }, [1000, 0, 5000, 5], true),
    ...Array.from({ length: 300 }, (_, i) => block(uuid, ts, `msg_B${String(i).padStart(4, '0')}`, { type: 'text', text: 'Step.' }, [10, 0, 0, 1], true)),
    block(uuid, ts, 'msg_SUBA1', { type: 'tool_use', id: 'toolu_A1', name: 'Read', input: { file_path: '/work/demo/a.js' } }, [1000, 0, 5000, 250], true),
  ]);
  const { events } = await collect(file);
  const a = ofKind(events, 'usage').filter((u) => u.dedupeKey === 'claude-code:msg_SUBA1:req_SUBA1');
  assert.deepEqual(a.map((u) => u.usage.output), [5, 250], 'handed over once at the limit and again at the end');
  // No held message waits longer than the limit: A's first event comes with record 258 at the latest.
  const firstA = events.findIndex((e) => e.kind === 'usage' && e.dedupeKey === 'claude-code:msg_SUBA1:req_SUBA1');
  assert.ok(events.slice(0, firstA).filter((e) => e.kind === 'message').length <= 258);
  assert.equal(ofKind(events, 'usage').length, 302);
  const doc = await runDoctor({ files: [file], agents: ['claude-code'] });
  assert.equal(doc.agents[0]!.repeatedInFile, 1);
  assert.match(doc.agents[0]!.notes.join('\n'), /1 model call recorded more than once inside one session file; stats counts the first record of each/);
  assert.equal(doc.agents[0]!.copiedCalls, 0, 'not a copy from an earlier session');
});
