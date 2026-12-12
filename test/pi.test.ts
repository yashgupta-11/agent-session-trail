import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pi } from '../src/adapters/pi.js';
import { piDir } from '../src/adapters/pi-find.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, collect, native, ofKind } from './helpers.js';

const ROOT = FIXTURES + 'pi';
const AGENT_DIR = ROOT + '/agent';
const SESSIONS = AGENT_DIR + '/sessions';
const CUSTOM = ROOT + '/custom-sessions';
const MAIN = `${SESSIONS}/--work-demo--/2026-11-20T10-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl`;
const FORK = `${SESSIONS}/--work-demo--/2026-11-21T09-00-00-000Z_22222222-2222-4222-8222-222222222222.jsonl`;
const V2 = `${SESSIONS}/--legacy--/2025-01-02T03-04-05-000Z_44444444-4444-4444-8444-444444444444.jsonl`;
const V1 = `${SESSIONS}/--v1--/2024-01-02T03-04-05-000Z_v1session.jsonl`;
const CUSTOM_SESSION = `${CUSTOM}/2026-12-01T08-00-00-000Z_33333333-3333-4333-8333-333333333333.jsonl`;
const DRIFT = FIXTURES + 'drift/pi-drift.jsonl';

test('pi: every record type, message roles and content blocks map without drift', async () => {
  const { events, reports } = await collect(MAIN, { agent: 'pi' });
  assert.equal(reports.length, 18);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.ok(reports.every((r) => r.agentVersion === '3'));
  assert.deepEqual(reports.filter((r) => r.status === 'passthrough').map((r) => r.type), [
    'thinking_level_change', 'context_edit', 'custom', 'label', 'message',
  ]);

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(info[0]!.cwd, '/work/demo');
  assert.equal(info[0]!.agentVersion, '3');
  assert.ok(info.some((i) => i.model === 'gpt-4o'));
  assert.ok(info.some((i) => i.title === 'Health check'));

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, m.text, m.injected]), [
    ['system', 'You are a coding assistant.', true],
    ['user', 'Add a health check', undefined],
    ['assistant', 'I will read server.ts.', undefined],
    ['user', 'Injected context for the next turn.', true],
    ['assistant', 'Retrying.', undefined],
    ['user', 'Hook context.', true],
  ]);
  assert.equal(msgs[1]!.attachments?.[0]?.mediaType, 'image/png');
  assert.equal(msgs[2]!.model, 'claude-sonnet-4-5');
  assert.equal(msgs[2]!.messageId, 'resp_1');
  assert.equal(msgs[4]!.model, 'gpt-4o');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, r.encrypted]), [['Check the server.', undefined]]);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [['call_1', 'read', { path: 'server.ts' }]]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.deepEqual([result.callId, result.name, result.output, result.orphan, result.isError], ['call_1', 'read', 'export const app = 1;', undefined, undefined]);
  assert.deepEqual(result.details, { lines: 1 });
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.message, e.code]), [['Provider timed out.', 'error']]);

  const compaction = ofKind(events, 'compaction')[0]!;
  assert.equal(compaction.summary, 'User discussed the health check.');
  assert.equal(compaction.preTokens, 50000);
  // Meta keeps the Pi-only fields of the records that also normalise into events.
  const metas = ofKind(events, 'meta');
  assert.deepEqual(metas.map((m) => m.type).sort(), [
    'branch_summary', 'compaction', 'context_edit', 'custom', 'label', 'message',
    'model_change', 'session_info', 'thinking_level_change', 'usage',
  ]);
  assert.equal((metas.find((m) => m.type === 'model_change')!.raw as { modelId: string }).modelId, 'gpt-4o');
});

test('pi: usage rule, dollar cost only when recorded, and a stable dedupe key', async () => {
  const { events } = await collect(MAIN, { agent: 'pi' });
  const usage = ofKind(events, 'usage');
  assert.equal(usage.length, 6);
  assert.deepEqual(usage[0]!.usage, { input: 4000, output: 200, cacheRead: 8000, cacheWrite: 100, reasoning: 50, cacheWrite1h: 50 });
  assert.equal(usage[0]!.model, 'claude-sonnet-4-5');
  assert.equal(usage[0]!.provider, 'anthropic');
  assert.equal(usage[0]!.cost, 0.046);
  assert.equal(usage[0]!.dedupeKey, 'pi:a0000003');
  assert.equal(usage[1]!.dedupeKey, 'pi:a0000004:tool');
  assert.deepEqual(usage[2]!.usage, { input: 0, output: 0, cacheRead: 50000, cacheWrite: 0 });
  assert.equal(usage[2]!.cost, 0.015);
  // Pi writes a zero cost object for an unpriced or failed call; it is not a recorded dollar amount.
  assert.equal(usage[5]!.cost, undefined);
  assert.ok(Math.abs(usage.reduce((n, u) => n + (u.cost ?? 0), 0) - 0.0626) < 1e-9);

  const { session } = await readSession(MAIN);
  assert.equal(session.id, '11111111-1111-4111-8111-111111111111');
  assert.equal(session.title, 'Health check');
  assert.deepEqual(session.models, ['claude-sonnet-4-5', 'gpt-4o']);
  assert.equal(session.counts.userMessages, 1);
  assert.equal(session.counts.assistantMessages, 2);
  assert.equal(session.counts.toolCalls, 1);
  assert.equal(session.counts.toolResults, 1);
  assert.equal(session.counts.compactions, 1);
  assert.deepEqual(session.usage, { input: 4180, output: 220, cacheRead: 58000, cacheWrite: 100, reasoning: 50, cacheWrite1h: 50 });
  assert.ok(Math.abs((session.recordedCost ?? 0) - 0.0626) < 1e-9);

  // A copy of an entry keeps its Pi id, so both files' calls fold into one.
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-pi-copy-'));
  const copy = join(dir, 'copy.jsonl');
  const lines = (await import('node:fs')).readFileSync(MAIN, 'utf8').split('\n').filter(Boolean);
  writeFileSync(copy, lines.slice(0, 4).join('\n') + '\n');
  const agg = new UsageAggregator();
  for (const f of [MAIN, copy]) {
    const ref = await pi.refFor(f);
    for await (const e of readEvents(ref)) if (e.kind === 'usage') agg.add('pi', e);
  }
  assert.equal(agg.duplicates, 1);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 6);
});

test('pi: v1 and v2 files, and a fork header naming its parent session', async () => {
  const v2 = await collect(V2, { agent: 'pi' });
  assert.deepEqual(v2.reports.map((r) => [r.type, r.status, r.agentVersion]), [
    ['session', 'mapped', '2'], ['message', 'mapped', '2'], ['message', 'mapped', '2'],
  ]);
  assert.deepEqual(ofKind(v2.events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'List the scripts.'], ['user', 'build, test, lint.'],
  ]);
  assert.ok(ofKind(v2.events, 'message')[1]!.injected);

  const v1 = await collect(V1, { agent: 'pi' });
  assert.deepEqual(v1.reports.map((r) => r.agentVersion), ['1', '1', '1']);
  assert.deepEqual(ofKind(v1.events, 'message').map((m) => m.text), ['Hello.', 'Hi!']);
  assert.ok(ofKind(v1.events, 'usage')[0]!.dedupeKey === undefined, 'migrated v1 entries have no id to key on');

  const fork = await collect(FORK, { agent: 'pi' });
  assert.equal(ofKind(fork.events, 'session_info')[0]!.parentSessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(ofKind(fork.events, 'session_info')[0]!.cwd, '/work/demo');
});

test('pi: discovery in cwd folders, a custom session folder, env vars and settings', async () => {
  const refs: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: AGENT_DIR, home: NO_HOME })) refs.push(r);
  assert.deepEqual(refs.map((r) => r.id).sort(), [
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
    '44444444-4444-4444-8444-444444444444',
    'v1session',
  ]);
  assert.deepEqual(refs.map((r) => r.project).filter(Boolean).sort(), ['--legacy--', '--v1--', '--work-demo--', '--work-demo--']);
  const main = refs.find((r) => r.id === '11111111-1111-4111-8111-111111111111')!;
  assert.equal(main.file, native(MAIN));
  assert.deepEqual(await pi.refFor(main.file), main);

  const viaEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], home: NO_HOME, env: { PI_CODING_AGENT_DIR: AGENT_DIR } })) viaEnv.push(r);
  assert.deepEqual(viaEnv.map((r) => r.id).sort(), refs.map((r) => r.id).sort());
  assert.equal(piDir({ home: NO_HOME }), native(NO_HOME + '/.pi/agent'));
  assert.equal(piDir({ home: NO_HOME, env: { PI_CODING_AGENT_DIR: AGENT_DIR } }), AGENT_DIR);

  const customOpts: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piSessionDir: CUSTOM, home: NO_HOME })) customOpts.push(r);
  assert.deepEqual(customOpts.map((r) => [r.id, r.file]), [['33333333-3333-4333-8333-333333333333', native(CUSTOM_SESSION)]]);
  assert.equal(customOpts[0]!.project, undefined);
  const customEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], env: { PI_CODING_AGENT_SESSION_DIR: CUSTOM }, home: NO_HOME })) customEnv.push(r);
  assert.deepEqual(customEnv.map((r) => r.id), ['33333333-3333-4333-8333-333333333333']);

  const temp = mkdtempSync(join(tmpdir(), 'agent-session-trail-pi-settings-'));
  writeFileSync(join(temp, 'settings.json'), JSON.stringify({ sessionDir: CUSTOM }));
  const fromSettings: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: temp, home: NO_HOME })) fromSettings.push(r);
  assert.deepEqual(fromSettings.map((r) => r.id), ['33333333-3333-4333-8333-333333333333']);
  const envWins: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], piDir: temp, home: NO_HOME, env: { PI_CODING_AGENT_SESSION_DIR: CUSTOM } })) envWins.push(r);
  assert.deepEqual(envWins.map((r) => r.id), ['33333333-3333-4333-8333-333333333333']);

  const none: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['pi'], home: NO_HOME, env: {} })) none.push(r);
  assert.equal(none.length, 0);
});

test('pi: bare paths detect as pi; other agents\' fixtures stay with their adapters', async () => {
  for (const f of [MAIN, FORK, V2, V1, CUSTOM_SESSION, DRIFT]) assert.equal(await detectAgent(f), 'pi', f);
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  assert.equal(await detectAgent(FIXTURES + 'qwen/projects/-work-demo/chats/ffffffff-6666-4666-8666-666666666666.jsonl'), 'qwen-code');
  assert.equal(await detectAgent(FIXTURES + 'copilot/session-state/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events.jsonl'), 'copilot-cli');
  assert.equal(await detectAgent(FIXTURES + 'gemini/tmp/demo/chats/session-2026-11-20T10-00-aaaaaaaa.jsonl'), 'gemini-cli');
  assert.equal(pi.claims!('/home/u/.pi/agent/sessions/--work--/a.jsonl'), true);
  assert.equal(pi.claims!('/home/u/.claude/projects/-x/a.jsonl'), false);
  assert.equal(pi.sniff!('{"type":"session_meta","id":"a","timestamp":"t","cwd":"c","version":3}', ''), false);
});

test('pi: doctor reports drift and is clean on the fixtures', async () => {
  const drift = await runDoctor({ files: [DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'pi')!.versions.find((x) => x.version === '9')!;
  assert.deepEqual(Object.keys(v.unknownTypes), ['warp_drive']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'message message.content:hologram',
    'message message.usage.audioTokenCount',
    'message message.usage.input:type',
    'message mood',
    'session futureField',
  ]);
  const clean = await runDoctor({ agents: ['pi'], piDir: AGENT_DIR, home: NO_HOME });
  assert.equal(clean.clean, true);
  assert.equal(clean.agents[0]!.files, 4);
  assert.equal(clean.agents[0]!.orphanToolResults, 0);
});

test('pi: invalid lines and malformed records become unknown events, never a throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-pi-bad-'));
  const f = join(dir, 'bad.jsonl');
  writeFileSync(f, '{"type":"session","version":3,"id":"s","timestamp":"2026-11-20T10:00:00.000Z","cwd":"/work/demo"}\n{"type":"message","timestamp":"t","message":5}\n{"type":"message","timestamp":"t","message":{"role":"alien","content":"x"}}\nnull\n{broken\n');
  const { events, reports } = await collect(f, { agent: 'pi' });
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'unknown', 'unknown', 'invalid', 'invalid']);
  assert.deepEqual(ofKind(events, 'unknown').map((e) => e.reason), ['malformed_record', 'unknown_content_type', 'not_an_object', 'invalid_json']);
});
