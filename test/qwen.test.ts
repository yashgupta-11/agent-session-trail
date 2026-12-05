import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { qwenCode } from '../src/adapters/qwen-code.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CLAUDE_OLD, CLAUDE_SUB, CODEX_MAIN, FIXTURES, NO_HOME, collect, ofKind, native } from './helpers.js';

const QWEN_HOME = FIXTURES + 'qwen';
const PROJECT = QWEN_HOME + '/projects/-work-demo';
const SID = 'ffffffff-6666-4666-8666-666666666666';
const MAIN = `${PROJECT}/chats/${SID}.jsonl`;
const BRANCH = `${PROJECT}/chats/12121212-7777-4777-8777-777777777777.jsonl`;
const ARCHIVED = `${PROJECT}/chats/archive/34343434-8888-4888-8888-888888888888.jsonl`;
const SUB = `${PROJECT}/subagents/${SID}/agent-explore01.jsonl`;
const OLD = QWEN_HOME + '/tmp/daeb20c477630f4af276df73ee32f4d3ba2ff8c264cda464ecd965458f2a734b/chats/session-2025-08-10T12-00-99999999.json';
const DRIFT = FIXTURES + 'drift/qwen-drift.jsonl';

test('qwen: current JSONL session: messages, tools, usage by auth type, compaction, titles, turns', async () => {
  const { events, reports } = await collect(MAIN, { agent: 'qwen-code' });
  assert.equal(reports.length, 15);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.ok(reports.every((r) => r.agentVersion === '0.40.0'));
  assert.deepEqual(reports.filter((r) => r.status === 'passthrough').map((r) => r.type), ['system:ui_telemetry', 'system:rewind']);

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.sessionId, SID);
  assert.equal(info[0]!.cwd, '/work/demo');
  assert.equal(info[0]!.gitBranch, 'main');
  assert.equal(info[0]!.agentVersion, '0.40.0');
  assert.ok(info.some((i) => i.origin === 'cli'));
  assert.ok(info.some((i) => i.model === 'gemini-2.5-pro'));
  assert.ok(info.some((i) => i.title === 'Health and readiness'));

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, m.text, !!m.injected]), [
    ['user', 'Add a health check endpoint.', false],
    ['assistant', 'I will read server.ts.', false],
    ['assistant', 'Added GET /health.', false],
    ['user', 'Now add a readiness probe.', false],
    ['assistant', 'Added /ready.', false],
    ['user', '<task-notification>Background agent explore01 finished.</task-notification>', true],
    ['user', 'Use port 8080.', false],
  ]);
  assert.equal(msgs[1]!.model, 'qwen3-coder-plus');
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Let me look.']);

  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name]), [['call_1', 'read_file']]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.deepEqual([result.callId, result.name, result.output, result.orphan, result.isError], ['call_1', 'read_file', 'export const app = 1;', undefined, undefined]);

  // openai: thoughts sit inside candidates (total - prompt = 200 = candidates).
  // openai again: total - prompt = 50 lies between candidates 30 and 30 + 20, so 50.
  // gemini, no total: thoughts are added, 40 + 60.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.model, u.usage]), [
    ['qwen3-coder-plus', { input: 4000, output: 200, cacheRead: 8000, cacheWrite: 0, reasoning: 50 }],
    ['qwen3-coder-plus', { input: 1000, output: 50, cacheRead: 12000, cacheWrite: 0, reasoning: 20 }],
    ['gemini-2.5-pro', { input: 14000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 60 }],
  ]);
  assert.equal(usage[0]!.dedupeKey, 'qwen-code:00000000-0000-4000-8000-000000000003');

  const compaction = ofKind(events, 'compaction')[0]!;
  assert.equal(compaction.summary, 'Summary: added /health; readiness in progress.');
  assert.equal(compaction.preTokens, 14100);
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.phase, t.durationMs, t.reason]), [['aborted', 4000, 'user']]);

  const { session } = await readSession(MAIN);
  assert.equal(session.agent, 'qwen-code');
  assert.equal(session.title, 'Health and readiness');
  assert.deepEqual(session.models, ['qwen3-coder-plus', 'gemini-2.5-pro']);
  assert.equal(session.counts.userMessages, 3);
  assert.equal(session.counts.compactions, 1);
});

test('qwen: subagent transcript links to its parent through layout and sidecar', async () => {
  const ref = await qwenCode.refFor(SUB);
  assert.equal(ref.id, 'agent-explore01');
  assert.equal(ref.parentSessionId, SID);
  assert.deepEqual(ref.subagent, { agentId: 'explore01', type: 'Explore', description: 'Find routes', parentToolCallId: 'call_agent_1' });
  const { events, reports } = await collect(ref);
  assert.deepEqual(reports.filter((r) => r.status !== 'mapped' || r.unknownFields.length), []);
  assert.ok(events.filter((e) => e.kind !== 'session_info').every((e) => e.sidechain === true));
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.text, m.injected]), [
    ['Find where routes are registered.', true],
    ['Find where routes are registered.', true],
    ['Routes are in server.ts.', undefined],
  ]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name]), [['sub_call_1', 'grep_search']]);
  const { session } = await readSession(ref);
  assert.equal(session.id, 'agent-explore01');
  assert.equal(session.parentSessionId, SID);
  assert.equal(session.subagent?.type, 'Explore');
  // No auth type in a subagent transcript: Qwen Code's own rule adds thoughts (none here).
  assert.deepEqual(session.usage, { input: 3000, output: 25, cacheRead: 0, cacheWrite: 0 });
});

test('qwen: older tmp/<hash>/chats whole-JSON session in the Gemini CLI shape', async () => {
  // Outside a .qwen folder this shape sniffs as Gemini CLI, so the agent is named (discovery sets it).
  const { events, reports } = await collect(OLD, { agent: 'qwen-code' });
  assert.deepEqual(reports.map((r) => r.type), ['conversation', 'user', 'gemini']);
  assert.equal(ofKind(events, 'session_info')[0]!.sessionId, '99999999-9999-4999-8999-999999999999');
  assert.deepEqual(ofKind(events, 'message').map((m) => m.text), ['List the scripts.', 'build, test, lint.']);
  const u = ofKind(events, 'usage')[0]!;
  assert.equal(u.dedupeKey, 'qwen-code:99999999-9999-4999-8999-999999999999:og1');
  assert.deepEqual(u.usage, { input: 1000, output: 12, cacheRead: 500, cacheWrite: 0 });
});

test('qwen: discovery through options and QWEN_HOME, archive and subagent switches', async () => {
  const all: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['qwen-code'], qwenHome: QWEN_HOME, home: NO_HOME })) all.push(r);
  assert.deepEqual(all.map((r) => [r.file.slice(QWEN_HOME.length), r.id, r.project, r.parentSessionId]), [
    [native('/projects/-work-demo/chats/12121212-7777-4777-8777-777777777777.jsonl'), '12121212-7777-4777-8777-777777777777', '-work-demo', undefined],
    [native(`/projects/-work-demo/chats/${SID}.jsonl`), SID, '-work-demo', undefined],
    [native('/projects/-work-demo/chats/archive/34343434-8888-4888-8888-888888888888.jsonl'), '34343434-8888-4888-8888-888888888888', '-work-demo', undefined],
    [native(`/projects/-work-demo/subagents/${SID}/agent-explore01.jsonl`), 'agent-explore01', '-work-demo', SID],
    [native(OLD.slice(QWEN_HOME.length)), '99999999-9999-4999-8999-999999999999', 'daeb20c477630f4af276df73ee32f4d3ba2ff8c264cda464ecd965458f2a734b', undefined],
  ]);
  assert.ok(!all.some((r) => r.file.includes('.ledger.')), 'the prompt ledger sidecar is not a session');
  const viaEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['qwen-code'], home: NO_HOME, env: { QWEN_HOME }, includeArchived: false, includeSubagents: false })) viaEnv.push(r);
  assert.deepEqual(viaEnv.map((r) => r.id), ['12121212-7777-4777-8777-777777777777', SID, '99999999-9999-4999-8999-999999999999']);
  const none: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['qwen-code'], home: NO_HOME, env: {} })) none.push(r);
  assert.equal(none.length, 0);
});

test('qwen: a /branch copy of a model call counts once', async () => {
  const agg = new UsageAggregator();
  for (const f of [MAIN, BRANCH, ARCHIVED]) {
    const ref = await qwenCode.refFor(f);
    for await (const e of readEvents(ref)) if (e.kind === 'usage') agg.add('qwen-code', e);
  }
  assert.equal(agg.duplicates, 1);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 4);
});

test('qwen: bare paths detect as qwen-code; Claude Code fixtures stay claude-code', async () => {
  // Fixture paths have no .qwen folder, so these go through the sniff.
  for (const f of [MAIN, BRANCH, ARCHIVED, SUB, DRIFT]) assert.equal(await detectAgent(f), 'qwen-code', f);
  for (const f of [CLAUDE_MAIN, CLAUDE_OLD, CLAUDE_SUB]) assert.equal(await detectAgent(f), 'claude-code', f);
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  assert.equal(qwenCode.claims!('/home/u/.qwen/projects/-x/chats/a.jsonl'), true);
  assert.equal(qwenCode.claims!('/home/u/.claude/projects/-x/a.jsonl'), false);
  // An old whole-JSON Qwen session outside .qwen looks like Gemini CLI (same shape); inside .qwen it is claimed.
  assert.equal(qwenCode.claims!('/home/u/.qwen/tmp/abc/chats/session-1.json'), true);
});

test('qwen: truncated and invalid lines yield unknown events, never a throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-qwen-bad-'));
  const f = join(dir, 'bad.jsonl');
  writeFileSync(f, '{"uuid":"a","sessionId":"s","type":"assistant","provenance":"assistant_output","message":{"role":"model","parts":"oops"},"usageMetadata":[1]}\n{"uuid":"b","type":"assist\nnull\n{"uuid":"c","type":"system","subtype":"chat_compression","systemPayload":{"compressedHistory":[null]}}\n');
  const { events, reports } = await collect(f, { agent: 'qwen-code' });
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'invalid', 'invalid', 'mapped']);
  assert.deepEqual(reports[0]!.unknownFields, ['usageMetadata:type']);
  assert.equal(ofKind(events, 'unknown').length, 2);
});

test('qwen: doctor reports drift and is clean on the fixtures', async () => {
  const drift = await runDoctor({ files: [DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'qwen-code')!.versions.find((x) => x.version === '9.0.0')!;
  assert.deepEqual(Object.keys(v.unknownTypes).sort(), ['system:warp_drive', 'telemetry_blob']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'assistant message.part:hologram',
    'assistant usageMetadata.audioTokenCount',
    'assistant usageMetadata.promptTokenCount:type',
    'user mood',
  ]);
  const clean = await runDoctor({ agents: ['qwen-code'], qwenHome: QWEN_HOME, home: NO_HOME });
  assert.equal(clean.clean, true);
  assert.equal(clean.agents[0]!.files, 5);
  assert.equal(clean.agents[0]!.orphanToolResults, 0);
});

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
const WEIRD: unknown[] = [null, 0, -1, '', 'x', true, [], [null], {}, { parts: 5 }, [{ functionCall: null }], [{ functionResponse: { response: 7 } }]];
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

test('qwen: never throws, every line reported once, when every record is mutated many ways', async () => {
  const { readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-qwen-fuzz-'));
  const r = rng(11);
  for (const src of [MAIN, SUB]) {
    const recs = readFileSync(src, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    for (let round = 0; round < 40; round++) {
      const out = recs.map((x) => JSON.stringify(mutate(x, r, 0)));
      out.push('garbage', '42', '{}', '[]');
      const f = join(dir, `fuzz-${round}.jsonl`);
      writeFileSync(f, out.join('\n'));
      let reports = 0;
      for await (const _e of readEvents(f, { agent: 'qwen-code', onRecord: () => reports++ })) void _e;
      assert.equal(reports, out.filter((l) => l.trim()).length);
    }
  }
});
