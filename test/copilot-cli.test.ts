import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { copilotCli } from '../src/adapters/copilot-cli.js';
import { parseFlatYaml } from '../src/adapters/copilot-cli-find.js';
import { detectAgent, findSessions, refForFile } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, collect, ofKind, native } from './helpers.js';

const HOME = FIXTURES + 'copilot';
const A = HOME + '/session-state/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events.jsonl';
const B = HOME + '/session-state/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/events.jsonl';
const C = HOME + '/session-state/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jsonl';
const D = HOME + '/history-session-state/dddddddd-dddd-4ddd-8ddd-dddddddddddd/events.jsonl';
const DRIFT = FIXTURES + 'drift/copilot-drift.jsonl';

async function all(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['copilot-cli'], home: NO_HOME, env: {}, ...options })) out.push(r);
  return out;
}

const clean = (reports: { status: string; unknownFields: string[] }[]) =>
  reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length);

test('copilot: discovery via option and COPILOT_HOME, both layouts, history-session-state, nothing from home', async () => {
  const refs = await all({ copilotHome: HOME });
  assert.deepEqual(refs.map((r) => [r.id, r.file.slice(HOME.length)]), [
    ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', native('/session-state/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events.jsonl')],
    ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', native('/session-state/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/events.jsonl')],
    ['cccccccc-cccc-4ccc-8ccc-cccccccccccc', native('/session-state/cccccccc-cccc-4ccc-8ccc-cccccccccccc.jsonl')],
    ['dddddddd-dddd-4ddd-8ddd-dddddddddddd', native('/history-session-state/dddddddd-dddd-4ddd-8ddd-dddddddddddd/events.jsonl')],
  ]);
  assert.equal(refs[0]!.project, '/work/demo', 'project from workspace.yaml');
  assert.equal(refs[1]!.project, undefined, 'no workspace.yaml');
  assert.deepEqual((await all({ env: { COPILOT_HOME: HOME } })).length, 4);
  assert.deepEqual((await all({ home: HOME.replace(/copilot$/, 'nowhere') })), []);
  assert.deepEqual(await all({}), [], 'tests never see real history');
  assert.equal((await all({ copilotHome: HOME, modifiedSince: new Date(Date.now() + 3600_000) })).length, 0);
  // `<home>/.copilot` is the default.
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-copilot-'));
  mkdirSync(join(home, '.copilot', 'session-state', 'x1'), { recursive: true });
  writeFileSync(join(home, '.copilot', 'session-state', 'x1', 'events.jsonl'), '');
  assert.deepEqual((await all({ home })).map((r) => r.id), ['x1']);
});

test('copilot: bare paths pick the Copilot adapter; Claude and Codex files still detect as before', async () => {
  assert.equal(await detectAgent(A), 'copilot-cli');
  assert.equal(await detectAgent(C), 'copilot-cli');
  assert.equal(await detectAgent(DRIFT), 'copilot-cli', 'by content, outside a state folder');
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  const folder = await refForFile(HOME + '/session-state/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'copilot-cli');
  assert.equal(native(folder.file), native(A));
  assert.equal(folder.id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal((await refForFile(C)).id, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  assert.equal(copilotCli.sniff!('{"type":"user","message":{}}', '/x.jsonl'), false);
  assert.equal(copilotCli.sniff!('{"type":"session_meta","payload":{}}', '/x.jsonl'), false);
});

test('copilot: current session folder maps messages, tools, reasoning, sub-agent, compaction and receipts', async () => {
  const { events, reports } = await collect(A);
  assert.deepEqual(clean(reports), []);
  assert.equal(ofKind(events, 'unknown').length, 0);
  assert.equal(reports[0]!.type, 'workspace.yaml');
  assert.ok(reports.slice(1).every((r) => r.agentVersion === '1.0.80'));

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.title, 'Health check\nendpoint work', 'workspace.yaml name, a block scalar');
  assert.equal(info[1]!.sessionId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(info[1]!.cwd, '/work/demo');
  assert.equal(info[1]!.gitBranch, 'main');
  assert.equal(info[1]!.gitCommit, '1111111111111111111111111111111111111111');
  assert.equal(info[1]!.agentVersion, '1.0.80');
  assert.equal(info[1]!.origin, 'copilot-agent');
  assert.equal(info[1]!.model, 'claude-sonnet-4.6');
  assert.equal(info[2]!.title, 'Health check endpoint', 'ephemeral title event read like any other');

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected, !!m.sidechain]), [
    ['system', true, false],
    ['user', false, false],
    ['assistant', false, false],
    ['assistant', false, true],
    ['assistant', false, false],
  ]);
  assert.equal(msgs[1]!.text, 'Add a health check');
  assert.deepEqual(msgs[1]!.attachments, [{ type: 'file', source: '/work/demo/server.ts' }]);
  assert.equal(msgs[2]!.model, 'claude-sonnet-4.6');
  assert.equal(msgs[2]!.messageId, 'm-1');
  assert.equal(msgs[4]!.model, 'gpt-5.4');

  // assistant.reasoning and the message's reasoningText are the same thinking: once.
  const reasoning = ofKind(events, 'reasoning');
  assert.deepEqual(reasoning.map((r) => r.text), ['The server needs a GET /health route.']);

  const calls = ofKind(events, 'tool_call');
  assert.deepEqual(calls.map((c) => [c.callId, c.name, c.toolType]), [['call-1', 'edit', 'function'], ['call-2', 'task', 'function']]);
  assert.deepEqual(calls[1]!.input, { agent: 'explore', prompt: 'Find the tests' }, 'string arguments are JSON-decoded');
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, r.isError, !!r.orphan]), [['call-1', 'edit', false, false], ['call-2', 'task', false, false]]);
  assert.deepEqual(results[0]!.details, { detailedContent: '+app.get("/health")' });

  // Sub-agent: linked by the launching tool call, its own events on the side branch.
  const subMeta = ofKind(events, 'meta').filter((m) => m.type.startsWith('subagent.'));
  assert.deepEqual(subMeta.map((m) => m.type), ['subagent.started', 'subagent.completed']);
  assert.equal((subMeta[0]!.raw as { data: { toolCallId: string } }).data.toolCallId, 'call-2');

  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.trigger, c.preTokens, c.summary]), [
    ['threshold', 90000, 'Added a health check route; tests are in test/.'],
    ['truncation', 95000, undefined],
  ]);
  assert.deepEqual(ofKind(events, 'turn').map((t) => t.phase), ['start', 'end', 'aborted']);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => e.code), ['query']);

  // Usage: one event per receipt; the ephemeral duplicate and the shutdown roll-up are not counted.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.model, u.usage, u.dedupeKey, !!u.sidechain]), [
    ['claude-sonnet-4.6', { input: 100, output: 80, cacheRead: 1000, cacheWrite: 100, reasoning: 20 }, 'copilot-cli:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:1', false],
    ['claude-haiku-4.5', { input: 50, output: 60, cacheRead: 400, cacheWrite: 50 }, 'copilot-cli:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:2', true],
    ['gpt-5.4', { input: 100, output: 40, cacheRead: 200, cacheWrite: 0 }, 'copilot-cli:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:3', false],
  ]);
  assert.equal(usage[1]!.timestamp, '2026-11-20T10:00:12.000Z', 'forwarded sub-agent record uses occurredAt');
  assert.ok(usage.every((u) => u.cost === undefined), 'premium-request multipliers are not dollars');
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'assistant.usage'), 'duplicate receipt kept as meta');
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'session.shutdown'));

  const { session } = await readSession(A);
  assert.equal(session.id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(session.title, 'Health check endpoint');
  assert.deepEqual(session.usage, { input: 250, output: 180, cacheRead: 1600, cacheWrite: 150, reasoning: 20 });
  assert.equal(session.counts.userMessages, 1);
  assert.equal(session.recordedCost, undefined);
});

test('copilot: shutdown-only session takes each leg as the growth of the cumulative roll-up', async () => {
  const { events, reports } = await collect(B);
  assert.deepEqual(clean(reports), []);
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.model, u.usage, u.timestamp, u.dedupeKey]), [
    ['gpt-5.4', { input: 1500, output: 300, cacheRead: 3000, cacheWrite: 500, reasoning: 50 }, '2026-11-21T09:00:06.000Z', 'copilot-cli:shutdown:e-7:gpt-5.4'],
    ['claude-sonnet-4.6', { input: 500, output: 100, cacheRead: 1500, cacheWrite: 0 }, '2026-11-21T09:00:06.000Z', 'copilot-cli:shutdown:e-7:claude-sonnet-4.6'],
    ['gpt-5.4', { input: 900, output: 200, cacheRead: 2000, cacheWrite: 100, reasoning: 30 }, '2026-11-21T09:30:03.000Z', 'copilot-cli:shutdown:e-11:gpt-5.4'],
  ]);
  // Model "auto" is a placeholder, never reported; resume changes the branch.
  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.model, undefined);
  assert.ok(info.some((i) => i.gitBranch === 'main'));
  // A tool-only reply is not a message; its reasoning is readable and flagged opaque.
  assert.deepEqual(ofKind(events, 'message').map((m) => m.text), ['Run the tests', 'One test fails.', 'Fix it', 'Fixed.']);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, r.encrypted]), [['Read the failure output.', true]]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.equal(result.isError, true);
  assert.equal(result.output, '1 failing');
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.code, e.message]), [['shutdown_error', 'terminal closed']]);
});

test('copilot: flat legacy log, start-before-request order, session-wide shutdown counts', async () => {
  const { events, reports } = await collect(C);
  assert.deepEqual(clean(reports), []);
  assert.ok(reports.every((r) => r.agentVersion === '0.0.330'));
  const calls = ofKind(events, 'tool_call');
  assert.equal(calls.length, 1, 'execution_start and the later toolRequest are one call');
  assert.equal(ofKind(events, 'tool_result')[0]!.name, 'bash');
  assert.equal(ofKind(events, 'message').at(-1)!.sidechain, true, 'older sub-agent marker data.parentToolCallId');
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.model, u.usage]), [['gpt-4.1', { input: 400, output: 50, cacheRead: 100, cacheWrite: 0 }]]);
});

test('copilot: a receipt copied into two files counts once in token stats', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-copilot-'));
  const copy = join(dir, 'session-state', 'aaaaaaaa-0000-4000-8000-000000000000');
  mkdirSync(copy, { recursive: true });
  const { readFileSync } = await import('node:fs');
  writeFileSync(join(copy, 'events.jsonl'), readFileSync(A, 'utf8').split('\n').filter((l) => l.includes('"sequence":1')).join('\n') + '\n');
  const agg = new UsageAggregator({ utc: true });
  for (const f of [A, join(copy, 'events.jsonl')]) {
    for await (const e of readEvents(await refForFile(f, 'copilot-cli'))) if (e.kind === 'usage') agg.add('copilot-cli', e);
  }
  assert.equal(agg.duplicates, 1);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 3);
});

test('copilot: checkpoint copies are kept, not counted; truncated and invalid lines never throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-copilot-'));
  const f = join(dir, 'replay.jsonl');
  writeFileSync(f, [
    JSON.stringify({ type: 'session.start', data: { sessionId: 's', version: 1, producer: 'copilot-agent', copilotVersion: '1.0.80', startTime: 'x' }, id: 'e1', timestamp: '2026-11-20T10:00:00.000Z', parentId: null }),
    JSON.stringify({ type: 'user.message', data: { content: 'replayed' }, id: 'e2', timestamp: '2026-11-20T10:00:01.000Z', parentId: 'e1', checkpoint: true }),
    JSON.stringify({ type: 'session.usage_record', data: { usage: { model: 'm', inputTokens: 5 } }, id: 'e3', timestamp: '2026-11-20T10:00:02.000Z', parentId: 'e2', checkpoint: true }),
    JSON.stringify({ type: 'session.usage_record', data: { notUsage: 1 }, id: 'e4', timestamp: '2026-11-20T10:00:03.000Z', parentId: 'e3' }),
    '{"type":"user.message","data":{"content":"cut off',
    '[1,2]',
  ].join('\n'));
  const { events, reports } = await collect(f, { agent: 'copilot-cli' });
  assert.equal(ofKind(events, 'message').length, 0);
  assert.equal(ofKind(events, 'usage').length, 0);
  assert.equal(ofKind(events, 'meta').length, 2);
  assert.deepEqual(ofKind(events, 'unknown').map((u) => u.reason), ['malformed_record', 'invalid_json', 'not_an_object']);
  assert.equal(reports.length, 6, 'every line reported once');
});

test('copilot: doctor is clean on the fixtures and reports drift', async () => {
  const ok = await runDoctor({ agents: ['copilot-cli'], copilotHome: HOME, home: NO_HOME, env: {} });
  assert.equal(ok.clean, true);
  const a = ok.agents.find((x) => x.agent === 'copilot-cli')!;
  assert.equal(a.files, 4);
  assert.equal(a.coverage, 1);
  assert.equal(a.orphanToolResults, 0);
  assert.equal(a.unansweredToolCalls, 0);
  assert.deepEqual(a.versions.map((v) => v.version), ['0.0.330', '1.0.20', '1.0.78', '1.0.80']);

  const report = await runDoctor({ files: [DRIFT] });
  assert.equal(report.clean, false);
  const v = report.agents.find((x) => x.agent === 'copilot-cli')!.versions.find((x) => x.version === '9.9.9')!;
  assert.deepEqual(v.unknownTypes, { 'session.brand_new_event': 1 });
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'session.shutdown data.modelMetrics.*.usage.outputTokens:type',
    'session.usage_record data.usage.inputTokens:type',
    'session.usage_record data.usage.newCounter',
    'user.message data.moodRing',
    'user.message priority',
  ]);
});

test('copilot: workspace.yaml reader is strict', () => {
  const y = parseFlatYaml([
    '---', '# comment', 'cwd: /work/demo # trailing', 'name: "Fix \\"quotes\\""', "summary: 'it''s'", 'branch: ~',
    'note: >-', '  folded', '  text', 'list:', '  - a', '- b', 'map: {a: 1}', 'bad line',
  ].join('\n'));
  assert.deepEqual(y.values, { cwd: '/work/demo', name: 'Fix "quotes"', summary: "it's", note: 'folded text' });
  assert.deepEqual(y.keys, ['cwd', 'name', 'summary', 'branch', 'note', 'list', 'map']);
  // `list:` opens a block it cannot read: its item and the stray lines are reported, not guessed.
  assert.deepEqual(y.badLines, [11, 12, 13, 14]);
});

/** Deterministic pseudo-random numbers, so a failure can be replayed. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
const WEIRD: unknown[] = [null, 0, -1, '', 'x', true, [], [null], {}, { type: 5 }, [{ type: 'file', path: 3 }]];
function mutate(v: unknown, r: () => number, depth: number): unknown {
  if (r() < 0.15) return WEIRD[Math.floor(r() * WEIRD.length)];
  if (Array.isArray(v)) return depth > 6 ? v : v.map((x) => mutate(x, r, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (r() > 0.1) out[k] = mutate(x, r, depth + 1);
    return out;
  }
  return v;
}

test('copilot: mutated records never make the parser throw, and every line is reported', async () => {
  const { readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-copilot-fuzz-'));
  const r = rng(7);
  for (const src of [A, B, C, DRIFT]) {
    const recs = readFileSync(src, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    for (let round = 0; round < 40; round++) {
      const out = recs.map((x) => JSON.stringify(mutate(x, r, 0)));
      const f = join(dir, `fuzz-${round}.jsonl`);
      writeFileSync(f, out.join('\n'));
      let reports = 0;
      for await (const e of readEvents(f, { agent: 'copilot-cli', onRecord: () => reports++ })) {
        // A parser exception becomes malformed_record with the exception text; the parser's own has this detail.
        if (e.kind === 'unknown' && e.reason === 'malformed_record') assert.equal(e.detail, 'usage_record without a usage object');
      }
      assert.equal(reports, out.length);
    }
  }
});

function writeLog(name: string, rows: Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-copilot-'));
  const f = join(dir, name);
  let n = 0;
  writeFileSync(f, rows.map((r) => JSON.stringify({ id: `x${++n}`, timestamp: `2026-11-20T10:00:${String(n).padStart(2, '0')}.000Z`, parentId: null, ...r })).join('\n') + '\n');
  return f;
}
const start = { type: 'session.start', data: { sessionId: 's', version: 1, producer: 'copilot-agent', copilotVersion: '1.0.80', startTime: 'x' } };

test('copilot: reasoning is matched per agent and per turn, never dropped or doubled', async () => {
  // A background sub-agent's events interleave with the main agent's.
  const f = writeLog('interleave.jsonl', [
    start,
    { type: 'assistant.reasoning', data: { reasoningId: 'r1', content: 'sub thinks' }, agentId: 'agent-1' },
    { type: 'assistant.message', data: { messageId: 'm1', content: 'main reply', reasoningText: 'main thinks' } },
    { type: 'assistant.message', data: { messageId: 'm2', content: 'sub reply', reasoningText: 'sub thinks' }, agentId: 'agent-1' },
    // A turn aborted after its reasoning: the next turn's thinking is new.
    { type: 'assistant.reasoning', data: { reasoningId: 'r2', content: 'first thought' } },
    { type: 'abort', data: { reason: 'user_initiated' } },
    { type: 'assistant.turn_start', data: { turnId: 't2' } },
    { type: 'assistant.message', data: { messageId: 'm3', content: 'again', reasoningText: 'second thought' } },
  ]);
  const { events } = await collect(f, { agent: 'copilot-cli' });
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['sub thinks', 'main thinks', 'first thought', 'second thought']);
});

test('copilot: session-wide shutdown totals keep one baseline when the model changes', async () => {
  const shutdown = (input: number, model: string) => ({
    type: 'session.shutdown',
    data: { shutdownType: 'routine', sessionStartTime: 1, totalApiDurationMs: 1, codeChanges: { linesAdded: 0, linesRemoved: 0, filesModified: [] }, currentModel: model, modelMetrics: { [model]: { requests: 2 } }, tokenDetails: { input: { tokenCount: input }, output: { tokenCount: 10 }, cache_read: { tokenCount: 0 }, cache_write: { tokenCount: 0 } } },
  });
  const f = writeLog('legacy-switch.jsonl', [start, shutdown(400, 'gpt-4.1'), shutdown(600, 'claude-sonnet-4')]);
  const { events, reports } = await collect(f, { agent: 'copilot-cli' });
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.model, u.usage.input, u.dedupeKey]), [
    ['gpt-4.1', 400, 'copilot-cli:shutdown:x2:*session'],
    ['claude-sonnet-4', 200, 'copilot-cli:shutdown:x3:*session'],
  ]);
  // `requests` as a bare number is an older shape, not drift.
  assert.deepEqual(clean(reports), []);
});
