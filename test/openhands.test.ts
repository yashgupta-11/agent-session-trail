import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openhands } from '../src/adapters/openhands.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, collect, ofKind, slashed } from './helpers.js';

const OPENHANDS = FIXTURES + 'openhands';
const ROOT = OPENHANDS + '/conversations';
const SID = 'aaaaaaaa-0000-4000-8000-000000000001';
const MAIN = `${ROOT}/${SID}`;
const STATE = `${MAIN}/base_state.json`;
const DRIFT = FIXTURES + 'drift/openhands-drift';

test('openhands: state, event kinds, messages, tools and usage', async () => {
  const { events, reports } = await collect(MAIN);
  assert.equal(reports.length, 18);
  assert.deepEqual(reports.map((r) => r.type), [
    'base_state', 'SystemPromptEvent', 'MessageEvent', 'ActionEvent', 'ObservationEvent', 'MessageEvent',
    'Condensation', 'ActionEvent', 'ObservationEvent', 'ActionEvent', 'AgentErrorEvent', 'ActionEvent',
    'UserRejectObservation', 'ConversationStateUpdateEvent', 'ReactionEvent', 'ACPToolCallEvent',
    'ConversationErrorEvent', 'PauseEvent',
  ]);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.deepEqual(reports.filter((r) => r.status === 'passthrough').map((r) => r.type), [
    'ConversationStateUpdateEvent', 'ReactionEvent', 'PauseEvent',
  ]);

  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.line, info.sessionId, info.cwd, info.model, info.usageRecorded], [1, SID, '/work/demo', 'gpt-5.5', true]);

  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text]), [
    ['system', 'You are a coding agent.'],
    ['user', 'Add a health check endpoint.'],
    ['assistant', 'The routes file is small.'],
    ['assistant', 'Added GET /health.'],
  ]);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, r.messageId]), [
    ['I need the routes.', 'resp_a'],
    ['It only has one line.', 'resp_b'],
  ]);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [
    ['call_1', 'read_file', { path: 'server.ts' }],
    ['call_2', 'finish', { message: 'Added GET /health.' }],
    ['call_3', 'read_file', { path: 'missing.ts' }],
    ['call_4', 'read_file', { path: 'secret.ts' }],
    ['acp_1', 'Run tests', { command: 'npm test' }],
  ]);
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, r.output, r.isError, r.orphan]), [
    ['call_1', 'read_file', 'export const app = 1;', false, undefined],
    ['call_2', 'finish', 'done', false, undefined],
    ['call_3', 'read_file', 'File not found.', true, undefined],
    ['call_4', 'read_file', 'User said no.', true, undefined],
    ['acp_1', 'Run tests', 'ok', false, undefined],
  ]);
  assert.deepEqual(results[0]!.attachments, [{ type: 'image', source: 'data:image/png;base64,AAAA' }]);
  assert.equal(ofKind(events, 'compaction')[0]!.summary, 'Summary: read server.ts.');
  assert.equal(ofKind(events, 'agent_error')[0]!.message, 'Out of context');
  assert.deepEqual(ofKind(events, 'meta').map((m) => m.type), ['ConversationStateUpdateEvent', 'ReactionEvent', 'PauseEvent']);

  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.model, u.usage, u.cost, u.timestamp]), [
    ['gpt-5.5', { input: 2500, output: 200, cacheRead: 1000, cacheWrite: 500, reasoning: 50 }, 0.01, '2026-12-01T10:00:00.000Z'],
    ['gpt-5.5', { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }, 0.01, '2026-12-01T10:00:10.000Z'],
    ['gpt-5.5', { input: 800, output: 20, cacheRead: 0, cacheWrite: 0 }, 0.005, '2026-12-01T10:00:20.000Z'],
    ['gpt-5.5', { input: 500, output: 10, cacheRead: 100, cacheWrite: 0 }, 0.005, '2026-12-01T10:00:30.000Z'],
    ['gpt-5-mini', { input: 500, output: 50, cacheRead: 600, cacheWrite: 0 }, 0.002, '2026-12-01T10:00:40.000Z'],
  ]);
  assert.deepEqual(usage.map((u) => u.dedupeKey), [
    'openhands:resp_a', 'openhands:resp_b', 'openhands:resp_c', 'openhands:resp_d', 'openhands:resp_cond',
  ]);
});

test('openhands: session totals and recorded cost', async () => {
  const { session } = await readSession(MAIN);
  assert.equal(session.agent, 'openhands');
  assert.equal(session.id, SID);
  assert.equal(session.cwd, '/work/demo');
  assert.deepEqual(session.models, ['gpt-5.5', 'gpt-5-mini']);
  assert.deepEqual(session.usage, { input: 5300, output: 380, cacheRead: 1700, cacheWrite: 500, reasoning: 50 });
  assert.equal(session.recordedCost, 0.032);
  assert.deepEqual(session.counts, {
    events: 27, userMessages: 1, assistantMessages: 2, toolCalls: 5, toolResults: 5, compactions: 1, unknown: 0,
  });
  assert.equal(session.startedAt, '2026-12-01T10:00:00.000Z');
  assert.equal(session.endedAt, '2026-12-01T10:00:40.000Z');
});

test('openhands: discovery through conversations and persistence folders', async () => {
  const viaOption: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['openhands'], openhandsConversationsDir: ROOT, home: NO_HOME, env: {} })) viaOption.push(r);
  assert.deepEqual(viaOption.map((r) => [slashed(r.file.slice(OPENHANDS.length)), r.id, r.project]), [
    [`/conversations/${SID}`, SID, 'conversations'],
  ]);
  const viaConversationsEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['openhands'], home: NO_HOME, env: { OPENHANDS_CONVERSATIONS_DIR: ROOT } })) viaConversationsEnv.push(r);
  assert.deepEqual(viaConversationsEnv.map((r) => r.id), [SID]);
  const viaPersistenceEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['openhands'], home: NO_HOME, env: { OPENHANDS_PERSISTENCE_DIR: OPENHANDS } })) viaPersistenceEnv.push(r);
  assert.deepEqual(viaPersistenceEnv.map((r) => r.id), [SID]);
  const none: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['openhands'], home: NO_HOME, env: {} })) none.push(r);
  assert.equal(none.length, 0);
});

test('openhands: bare paths detect the conversation, state file and event file', async () => {
  for (const p of [MAIN, STATE, `${MAIN}/events/event-00000-20000000-0000-4000-8000-000000000001.json`]) {
    assert.equal(await detectAgent(p), 'openhands', p);
    assert.equal((await refForFile(p)).id, SID);
  }
  assert.equal(await detectAgent(DRIFT), 'openhands');
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  assert.equal(openhands.claims!('/home/u/.openhands/conversations/x/base_state.json'), true);
  assert.equal(openhands.claims!('/home/u/.claude/projects/-x/a.jsonl'), false);
});

test('openhands: doctor reports drift and is clean on the fixture', async () => {
  const drift = await runDoctor({ files: [DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'openhands')!.versions[0]!;
  assert.deepEqual(Object.keys(v.unknownTypes).sort(), ['MysteryEvent']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'MessageEvent llm_message.content:hologram',
    'MessageEvent llm_message.future_message',
    'MessageEvent new_field',
    'base_state future_state',
    'base_state stats.usage_to_metrics.main.future_metric',
    'base_state stats.usage_to_metrics.main.token_usages[0].future_tokens',
  ]);
  const clean = await runDoctor({ agents: ['openhands'], openhandsConversationsDir: ROOT, home: NO_HOME, env: {} });
  assert.equal(clean.clean, true);
  assert.equal(clean.agents[0]!.files, 1);
  assert.equal(clean.agents[0]!.orphanToolResults, 0);
});

test('openhands: an event file over the size cap is an unknown record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-openhands-'));
  const conv = join(dir, 'conversations', SID);
  mkdirSync(join(conv, 'events'), { recursive: true });
  writeFileSync(join(conv, 'base_state.json'), JSON.stringify({ id: SID, agent: { llm: { model: 'gpt-5.5' } }, workspace: { working_dir: '/work/demo' }, stats: { usage_to_metrics: {} } }));
  writeFileSync(join(conv, 'events', 'event-00000-20000000-0000-4000-8000-000000000001.json'), '{"kind":"PauseEvent","pad":"' + 'x'.repeat(1000) + '"}');
  const { events, reports } = await collect(conv, { maxLineBytes: 300 });
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'invalid']);
  assert.equal(ofKind(events, 'unknown')[0]!.reason, 'line_too_long');
});

test('openhands: a repeated response id counts once', async () => {
  const agg = new UsageAggregator();
  for (const ref of [await openhands.refFor(MAIN), await openhands.refFor(MAIN)]) {
    const { events } = await collect(ref);
    for (const x of events) if (x.kind === 'usage') agg.add('openhands', x);
  }
  assert.equal(agg.duplicates, 5);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 5);
});
