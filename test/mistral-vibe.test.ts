import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { readEvents } from '../src/read.js';
import type { RecordReport, SessionEvent, SessionRef } from '../src/schema.js';
import { FIXTURES, NO_HOME } from './helpers.js';

const HOME = join(FIXTURES, 'mistral-vibe');
const VIBE = join(HOME, '.vibe');
const ROOT = join(VIBE, 'logs', 'session');
const MAIN = join(ROOT, 'session_20261120_090000_11111111');
const FILE = join(MAIN, 'messages.jsonl');
const DRIFT = join(FIXTURES, 'drift', 'mistral-vibe', 'session_20261120_090500_22222222');

async function refs(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const found = [];
  for await (const ref of findSessions(options)) found.push(ref);
  return found;
}
async function events(path: string, options?: Parameters<typeof readEvents>[1]): Promise<SessionEvent[]> {
  const output = [];
  for await (const event of readEvents(path, options)) output.push(event);
  return output;
}

test('Vibe discovers only the paired 2.x layout; home, environment and custom roots are equivalent', async () => {
  const base = { agents: ['mistral-vibe'] as const, env: {} };
  const defaults = await refs({ ...base, home: HOME });
  assert.deepEqual(defaults.map(({ file, id }) => [file, id]), [[FILE, '11111111']]);
  assert.deepEqual(await refs({ ...base, home: NO_HOME, env: { VIBE_HOME: VIBE } }), defaults);
  assert.deepEqual(await refs({ ...base, home: NO_HOME, vibeHome: VIBE }), defaults);
  assert.deepEqual(await refs({ ...base, home: NO_HOME, vibeSessionDir: ROOT }), defaults);
  assert.deepEqual(await refs({ ...base, home: NO_HOME }), []);
  assert.deepEqual(await refs({ ...base, home: HOME, modifiedSince: new Date(Date.now() + 86_400_000) }), []);
});

test('bare Vibe folder and either file resolve to one transcript, without claiming other agents', async () => {
  for (const path of [MAIN, FILE, join(MAIN, 'meta.json')]) {
    assert.equal(await detectAgent(path), 'mistral-vibe');
    assert.equal((await refForFile(path)).file, FILE);
  }
  for (const dir of ['claude', 'codex', 'qwen', 'kimi', 'goose', 'cursor', 'gemini', 'cline', 'continue']) {
    assert.notEqual(await detectAgent(join(FIXTURES, dir)), 'mistral-vibe');
  }
});

test('Vibe normalizes metadata, message roles, reasoning, tool calls and one cumulative usage event', async () => {
  const reports: RecordReport[] = [];
  const output = await events(FILE, { onRecord: (report) => reports.push(report) });
  assert.deepEqual(reports.map(({ type, unknownFields }) => [type, unknownFields]), [
    ['metadata', []], ['user', []], ['assistant', []], ['tool', []], ['assistant', []],
  ]);
  const [info, usage, prompt, reasoning, call, result, response] = output;
  assert.deepEqual(info, {
    kind: 'session_info', line: 1, timestamp: '2026-11-20T09:00:00Z', sessionId: '11111111-1111-4111-8111-111111111111',
    cwd: '/work/demo', title: 'Add a health check', gitBranch: 'demo', gitCommit: 'abcdef0123456789', usageRecorded: true,
  });
  assert.deepEqual(usage, { kind: 'usage', line: 1, timestamp: '2026-11-20T09:01:00Z',
    usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, dedupeKey: 'mistral-vibe:11111111-1111-4111-8111-111111111111' });
  assert.deepEqual(prompt, { kind: 'message', line: 1, role: 'user', messageId: 'user-1', text: 'Add a health check' });
  assert.deepEqual(reasoning, { kind: 'reasoning', line: 2, messageId: 'assistant-1', text: 'Check the example configuration.' });
  assert.deepEqual(call, { kind: 'tool_call', line: 2, callId: 'call-1', messageId: 'assistant-1', name: 'read_file', input: { path: 'demo.txt' } });
  assert.deepEqual(result, { kind: 'tool_result', line: 3, callId: 'call-1', name: 'read_file', output: 'Example content' });
  assert.deepEqual(response, { kind: 'message', line: 4, role: 'assistant', messageId: 'assistant-2', text: 'The health check is ready.' });
});

test('Vibe reports field and role drift, skips malformed usage, and reads after malformed JSONL', async () => {
  const reports: RecordReport[] = [];
  const output = await events(DRIFT, { onRecord: (report) => reports.push(report) });
  assert.deepEqual(reports[0]?.unknownFields.sort(), ['future_metadata', 'stats.future_token_metric', 'stats.session_prompt_tokens:type']);
  assert.deepEqual(reports[1]?.unknownFields, ['future_flag']);
  assert.equal(reports[2]?.status, 'unknown');
  assert.equal(reports[3]?.status, 'invalid');
  assert.equal(output.some(({ kind }) => kind === 'usage'), false);
  assert.equal(output.some((event) => event.kind === 'session_info' && event.usageRecorded === false), true);
  assert.equal(output.some((event) => event.kind === 'message' && event.role === 'system'), true);
  assert.equal(output.some((event) => event.kind === 'message' && event.injected && event.text === 'Resume testing.'), true);
});
