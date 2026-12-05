import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { geminiCli } from '../src/adapters/gemini-cli.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CODEX_MAIN, FIXTURES, NO_HOME, collect, ofKind, native } from './helpers.js';

const GEMINI_HOME = FIXTURES + 'gemini';
const CHATS = GEMINI_HOME + '/tmp/demo/chats';
const MAIN = CHATS + '/session-2026-11-20T10-00-aaaaaaaa.jsonl';
const SUB = CHATS + '/aaaaaaaa-1111-4111-8111-111111111111/bbbbbbbb-2222-4222-8222-222222222222.jsonl';
const LEGACY = GEMINI_HOME + '/tmp/7542a27b500a3fbe093358d093a035e71a027fbcede398ac18d18a8174935c2b/chats/session-2025-09-01T09-00-cccccccc.json';
const MIGRATED_JSON = CHATS + '/session-2026-01-05T08-00-dddddddd.json';
const MIGRATED_JSONL = CHATS + '/session-2026-01-05T08-00-dddddddd.jsonl';
const DRIFT = FIXTURES + 'drift/gemini-drift.jsonl';

test('gemini: event log replayed to its final state ($set, $patch, $rewindTo, removeIds, orderIds)', async () => {
  const { events, reports } = await collect(MAIN);
  // Every line reported once, all understood.
  assert.equal(reports.length, 20);
  assert.deepEqual(reports.filter((r) => r.status !== 'mapped' || r.unknownFields.length), []);
  assert.equal(ofKind(events, 'unknown').length, 0);

  const info = ofKind(events, 'session_info')[0]!;
  assert.equal(info.sessionId, 'aaaaaaaa-1111-4111-8111-111111111111');
  assert.equal(info.cwd, '/work/demo');
  assert.equal(info.title, 'Health and readiness endpoints');

  // Final order: u1 g1 u2 g2 then orderIds moved u4 w1 g4 to the end, e1 written after. i1 removed, u3 g3 rewound.
  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.recordId, m.role, m.text, !!m.injected]), [
    ['u1', 'user', 'Add a health check endpoint.', false],
    ['g2', 'assistant', 'Added GET /health returning ok.', false],
    ['u4', 'user', 'Add a readiness probe at /ready.', false],
    ['w1', 'system', 'Context is 80% full.', true],
    ['g4', 'assistant', 'Added /ready.', false],
  ]);
  assert.equal(msgs[1]!.model, 'gemini-3-pro');
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => e.message), ['Quota exceeded.']);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Planning\nRead the server file first.']);

  const calls = ofKind(events, 'tool_call');
  assert.deepEqual(calls.map((c) => [c.callId, c.name, c.messageId]), [['call-read-1', 'read_file', 'g1']]);
  assert.deepEqual(calls[0]!.input, { absolute_path: '/work/demo/server.ts' });
  // The result arrived later by $patch; the user turn repeating it does not add a second one.
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name, r.output, r.orphan]), [['call-read-1', 'read_file', 'export const app = 1;', undefined]]);

  // Usage: every billed call, including g3 that was rewound away; g1 once despite two writes.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.recordId, u.model, u.dedupeKey]), [
    ['g1', 'gemini-3-pro', 'gemini-cli:aaaaaaaa-1111-4111-8111-111111111111:g1'],
    ['g2', 'gemini-3-pro', 'gemini-cli:aaaaaaaa-1111-4111-8111-111111111111:g2'],
    ['g4', 'gemini-3-pro', 'gemini-cli:aaaaaaaa-1111-4111-8111-111111111111:g4'],
    ['g3', 'gemini-3-flash', 'gemini-cli:aaaaaaaa-1111-4111-8111-111111111111:g3'],
  ]);
  assert.deepEqual(usage.map((u) => u.usage), [
    // input 12000 includes 8000 cached; tool-use prompt 20 is input; output 150 + thoughts 90.
    { input: 4020, output: 240, cacheRead: 8000, cacheWrite: 0, reasoning: 90 },
    { input: 1000, output: 40, cacheRead: 12000, cacheWrite: 0 },
    { input: 1000, output: 20, cacheRead: 14000, cacheWrite: 0 },
    { input: 1000, output: 40, cacheRead: 13000, cacheWrite: 0, reasoning: 10 },
  ]);
  assert.equal(usage[0]!.line, 5, 'usage comes from the write that carried the tokens');

  const meta = ofKind(events, 'meta');
  assert.deepEqual(meta.map((m) => [m.type, m.recordId ?? m.line]), [
    ['$patch', 7],
    ['$patch', 9],
    ['message:removed', 'i1'],
    ['message:removed', 'u3'],
    ['message:removed', 'g3'],
    ['$rewindTo', 13],
    ['$patch', 17],
    ['$set', 20],
  ]);

  const { session } = await readSession(MAIN);
  assert.equal(session.agent, 'gemini-cli');
  assert.equal(session.id, 'aaaaaaaa-1111-4111-8111-111111111111');
  assert.equal(session.cwd, '/work/demo');
  assert.deepEqual(session.counts, { events: events.length, userMessages: 2, assistantMessages: 2, toolCalls: 1, toolResults: 1, compactions: 0, unknown: 0 });
  assert.deepEqual(session.usage, { input: 7020, output: 340, cacheRead: 47000, cacheWrite: 0, reasoning: 100 });
});

test('gemini: subagent file under the parent session folder', async () => {
  const ref = await geminiCli.refFor(SUB);
  assert.equal(ref.id, 'bbbbbbbb-2222-4222-8222-222222222222');
  assert.equal(ref.parentSessionId, 'aaaaaaaa-1111-4111-8111-111111111111');
  assert.equal(ref.project, 'demo');
  const { session } = await readSession(ref);
  assert.equal(session.parentSessionId, 'aaaaaaaa-1111-4111-8111-111111111111');
  assert.equal(session.subagent?.agentId, 'bbbbbbbb-2222-4222-8222-222222222222');
  assert.equal(session.cwd, '/work/demo');
  assert.deepEqual(session.usage, { input: 3000, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 5 });
});

test('gemini: legacy whole-JSON session in an old hash folder', async () => {
  const { events, reports } = await collect(LEGACY);
  // The document, then each message.
  assert.deepEqual(reports.map((r) => [r.type, r.status, r.unknownFields]), [
    ['conversation', 'mapped', []],
    ['user', 'mapped', []],
    ['gemini', 'mapped', []],
  ]);
  const info = ofKind(events, 'session_info')[0]!;
  assert.equal(info.sessionId, 'cccccccc-3333-4333-8333-333333333333');
  assert.equal(info.cwd, '/work/legacy', 'hash folder mapped back through projects.json');
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.line, m.role, m.text]), [
    [2, 'user', 'Rename the config loader.'],
    [3, 'assistant', 'Renamed it to loadConfig.'],
  ]);
  const result = ofKind(events, 'tool_result')[0]!;
  assert.equal(result.name, 'replace');
  assert.equal(result.output, 'File not found.');
  assert.equal(result.isError, true);
  assert.deepEqual(ofKind(events, 'usage')[0]!.usage, { input: 4000, output: 60, cacheRead: 1000, cacheWrite: 0 });
});

test('gemini: discovery through options and GEMINI_CLI_HOME, subagent links, migrated .json skipped', async () => {
  const refs: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['gemini-cli'], geminiHome: GEMINI_HOME, home: NO_HOME })) refs.push(r);
  assert.deepEqual(refs.map((r) => [r.file.slice(GEMINI_HOME.length), r.id, r.parentSessionId]), [
    [native('/tmp/7542a27b500a3fbe093358d093a035e71a027fbcede398ac18d18a8174935c2b/chats/session-2025-09-01T09-00-cccccccc.json'), 'cccccccc-3333-4333-8333-333333333333', undefined],
    [native('/tmp/demo/chats/aaaaaaaa-1111-4111-8111-111111111111/bbbbbbbb-2222-4222-8222-222222222222.jsonl'), 'bbbbbbbb-2222-4222-8222-222222222222', 'aaaaaaaa-1111-4111-8111-111111111111'],
    [native('/tmp/demo/chats/session-2026-01-05T08-00-dddddddd.jsonl'), 'dddddddd-4444-4444-8444-444444444444', undefined],
    [native('/tmp/demo/chats/session-2026-11-20T10-00-aaaaaaaa.jsonl'), 'aaaaaaaa-1111-4111-8111-111111111111', undefined],
  ]);

  const noSubs: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['gemini-cli'], geminiHome: GEMINI_HOME, includeSubagents: false, home: NO_HOME })) noSubs.push(r);
  assert.equal(noSubs.length, 3);

  // GEMINI_CLI_HOME names the folder that holds .gemini; a home with no .gemini finds nothing.
  const fake = mkdtempSync(join(tmpdir(), 'agent-session-trail-gemini-'));
  const viaEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['gemini-cli'], home: NO_HOME, env: { GEMINI_CLI_HOME: fake } })) viaEnv.push(r);
  assert.equal(viaEnv.length, 0);
  const none: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['gemini-cli'], home: NO_HOME, env: {} })) none.push(r);
  assert.equal(none.length, 0);

  const recent: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['gemini-cli'], geminiHome: GEMINI_HOME, home: NO_HOME, modifiedSince: new Date(Date.now() + 3_600_000) })) recent.push(r);
  assert.equal(recent.length, 0);
});

test('gemini: a call copied from a legacy .json into its .jsonl counts once', async () => {
  const agg = new UsageAggregator();
  for (const f of [MIGRATED_JSON, MIGRATED_JSONL]) {
    const ref = await geminiCli.refFor(f);
    for await (const e of readEvents(ref)) if (e.kind === 'usage') agg.add('gemini-cli', e);
  }
  assert.equal(agg.duplicates, 1, 'mg1 is in both files');
  const rows = agg.result();
  assert.equal(rows.reduce((n, r) => n + r.calls, 0), 1);
  assert.equal(rows.reduce((n, r) => n + r.usage.input, 0), 2000);
});

test('gemini: bare paths detect as gemini-cli; Claude Code and Codex fixtures do not', async () => {
  for (const f of [MAIN, SUB, LEGACY, DRIFT]) assert.equal(await detectAgent(f), 'gemini-cli', f);
  assert.equal(await detectAgent(CLAUDE_MAIN), 'claude-code');
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  assert.equal(geminiCli.claims!('/home/u/.gemini/tmp/demo/chats/session-x.jsonl'), true);
  assert.equal(geminiCli.claims!('/home/u/.gemini/antigravity/brain/x.jsonl'), false);
});

test('gemini: truncated and invalid files yield unknown events, never a throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-gemini-bad-'));
  const bad = join(dir, 'session-bad.jsonl');
  writeFileSync(bad, '{"sessionId":"s","projectHash":"h"}\n{"id":"g","type":"gemini","content":"x","tokens":{"input":1\nnot json\n42\n{"$patch":{"removeIds":[1,null],"orderIds":"x","updates":[null,{"id":5}]}}\n');
  const { events, reports } = await collect(bad, { agent: 'gemini-cli' });
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'invalid', 'invalid', 'invalid', 'mapped']);
  assert.equal(ofKind(events, 'unknown').length, 3);
  const badJson = join(dir, 'session-bad.json');
  writeFileSync(badJson, '{\n  "sessionId": "s",\n  "messages": [');
  const r2 = await collect(badJson, { agent: 'gemini-cli' });
  assert.deepEqual(r2.events.map((e) => e.kind === 'unknown' && e.reason), ['invalid_json']);
});

test('gemini: doctor reports drift and is clean on the fixtures', async () => {
  const drift = await runDoctor({ files: [DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'gemini-cli')!.versions[0]!;
  assert.equal(v.version, 'unknown');
  assert.deepEqual(Object.keys(v.unknownTypes).sort(), ['<untyped>', 'telepathy']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    '$patch $patch.shimmer',
    'gemini content.part:hologram',
    'gemini sentiment',
    'gemini tokens.input:type',
    'metadata flavor',
  ]);

  const clean = await runDoctor({ agents: ['gemini-cli'], geminiHome: GEMINI_HOME, home: NO_HOME });
  assert.equal(clean.clean, true);
  assert.equal(clean.agents[0]!.files, 4);
  assert.equal(clean.agents[0]!.orphanToolResults, 0);
});

/** Deterministic pseudo-random numbers, so a failure can be replayed. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
const WEIRD: unknown[] = [null, 0, -1, '', 'x', true, [], [null], {}, { text: 5 }, [{ functionCall: null }], [{ functionResponse: { response: 7 } }]];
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

test('gemini: never throws, every line reported once, when every record is mutated many ways', async () => {
  const { readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-gemini-fuzz-'));
  const r = rng(7);
  for (const src of [MAIN, SUB, MIGRATED_JSONL]) {
    const recs = readFileSync(src, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    for (let round = 0; round < 40; round++) {
      const out = recs.map((x) => JSON.stringify(mutate(x, r, 0)));
      out.push('garbage', '42', '{}', '{"$rewindTo":"nope"}', '{"$patch":{"orderIds":[1,"u1",null]}}');
      const f = join(dir, `fuzz-${round}.jsonl`);
      writeFileSync(f, out.join('\n'));
      let reports = 0;
      const events = [];
      for await (const e of readEvents(f, { agent: 'gemini-cli', onRecord: () => reports++ })) events.push(e);
      assert.equal(reports, out.filter((l) => l.trim()).length);
      assert.ok(!events.some((e) => e.kind === 'unknown' && e.reason === 'read_error'), 'no adapter exception');
    }
  }
  // And the whole-JSON reader.
  const doc = JSON.parse(readFileSync(LEGACY, 'utf8')) as unknown;
  for (let round = 0; round < 60; round++) {
    const f = join(dir, `fuzz-${round}.json`);
    writeFileSync(f, JSON.stringify(mutate(doc, r, 0)));
    const events = [];
    for await (const e of readEvents(f, { agent: 'gemini-cli' })) events.push(e);
    assert.ok(!events.some((e) => e.kind === 'unknown' && e.reason === 'read_error'), 'no adapter exception');
  }
});

test('gemini: a log with very many removed model calls still yields every event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-gemini-big-'));
  const f = join(dir, 'session-big.jsonl');
  const n = 140_000;
  const lines = ['{"sessionId":"big","projectHash":"h"}'];
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    ids.push(`g${i}`);
    lines.push(JSON.stringify({ id: `g${i}`, type: 'gemini', content: 'x', tokens: { input: 2, output: 1, cached: 0, total: 3 } }));
  }
  lines.push(JSON.stringify({ $patch: { removeIds: ids } }), '{"id":"u","type":"user","content":"still here"}');
  writeFileSync(f, lines.join('\n'));
  let usage = 0;
  let messages = 0;
  for await (const e of readEvents(f, { agent: 'gemini-cli' })) {
    if (e.kind === 'usage') usage++;
    if (e.kind === 'message') messages++;
  }
  assert.equal(usage, n);
  assert.equal(messages, 1);
});
