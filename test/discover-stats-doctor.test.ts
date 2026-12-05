import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeDirs, codexHome, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { readEvents } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator, dayOf } from '../src/stats.js';
import { CLAUDE_DIR, CLAUDE_DRIFT, CLAUDE_TYPE_DRIFT, CODEX_DRIFT, CODEX_HOME, CODEX_TYPE_DRIFT, CLAUDE_MAIN, CODEX_MAIN, NO_HOME } from './helpers.js';

const env = { CLAUDE_CONFIG_DIR: CLAUDE_DIR, CODEX_HOME };
// Default locations of every other agent resolve under this missing folder.
const home = NO_HOME;

async function all(options: Parameters<typeof findSessions>[0]): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for await (const r of findSessions(options)) out.push(r);
  return out;
}

test('environment variables choose the folders', () => {
  assert.deepEqual(claudeDirs({ env: { CLAUDE_CONFIG_DIR: '/a, /b' } }), ['/a', '/b']);
  assert.equal(claudeDirs({ env: {} }).length, 2);
  assert.equal(codexHome({ env: { CODEX_HOME: '/c' } }), '/c');
  assert.ok(codexHome({ env: {} }).endsWith('.codex'));
});

test('discovery finds sessions, subagents and archived rollouts', async () => {
  const refs = await all({ env, home });
  const ids = refs.map((r) => `${r.agent} ${r.id}`).sort();
  assert.deepEqual(ids, [
    'claude-code 11111111-1111-4111-8111-111111111111',
    'claude-code 22222222-2222-4222-8222-222222222222',
    'claude-code agent-a0001',
    'codex 33333333-3333-4333-8333-333333333333',
    'codex 44444444-4444-4444-8444-444444444444',
    'codex 55555555-5555-4555-8555-555555555555',
    'codex 66666666-6666-4666-8666-666666666666',
    'codex 77777777-7777-4777-8777-777777777777',
  ]);
  const sub = refs.find((r) => r.id === 'agent-a0001')!;
  assert.equal(sub.parentSessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(sub.project, '-work-demo');
  assert.deepEqual(sub.subagent, { agentId: 'a0001', type: 'Explore', description: 'Find the route files', parentToolCallId: 'toolu_02BASH', depth: 1 });
  assert.equal((await all({ env, home, includeSubagents: false, includeArchived: false })).length, 6);
  assert.equal((await all({ env, home, agents: ['codex'] })).length, 5);
  assert.equal((await all({ env, home, modifiedSince: new Date(Date.now() + 3600_000) })).length, 0);
  assert.deepEqual(await all({ home, env: { CLAUDE_CONFIG_DIR: '/nonexistent', CODEX_HOME: '/nonexistent' } }), []);
});

test('token stats per day and model count a repeated model call once', async () => {
  const agg = new UsageAggregator({ utc: true });
  for (const ref of await all({ env, home })) for await (const e of readEvents(ref)) if (e.kind === 'usage') agg.add(ref.agent, e);
  assert.equal(agg.duplicates, 1, 'msg_01DEMO appears in two Claude files');
  const rows = agg.result();
  const row = (date: string, model: string) => rows.find((r) => r.date === date && r.model === model);
  assert.equal(row('2026-11-20', 'claude-opus-5-5')?.calls, 3);
  assert.equal(row('2026-11-20', 'claude-haiku-5')?.usage.output, 12);
  assert.equal(row('2025-10-01', 'claude-sonnet-4-5-20250929')?.calls, 1);
  assert.equal(row('2025-10-02', 'claude-sonnet-4-5-20250929')?.calls, 1);
  assert.deepEqual(row('2026-11-20', 'gpt-5.5-codex')?.usage, { input: 5000, output: 500, cacheRead: 20000, cacheWrite: 0, reasoning: 150, cacheWrite1h: 0 });
  assert.equal(row('2025-08-15', 'gpt-5')?.calls, 2);
  // sorted by date
  assert.deepEqual(rows.map((r) => r.date), [...rows.map((r) => r.date)].sort());
  const since = new UsageAggregator({ utc: true, since: '2026-01-01' });
  for await (const e of readEvents(CODEX_MAIN)) if (e.kind === 'usage') since.add('codex', e);
  assert.equal(since.result().length, 1);
  assert.equal(dayOf('2026-11-20T23:30:00.000Z', true), '2026-11-20');
  assert.equal(dayOf('not a date', true), 'unknown');
});

test('doctor is clean on known formats', async () => {
  const report = await runDoctor({ env, home });
  assert.equal(report.clean, true);
  for (const a of report.agents) {
    assert.equal(a.coverage, 1);
    assert.equal(a.unknown, 0);
    assert.equal(a.invalid, 0);
    assert.equal(a.orphanToolResults, 0);
  }
  const claude = report.agents.find((a) => a.agent === 'claude-code')!;
  assert.deepEqual(claude.versions.map((v) => v.version), ['2.0.14', '2.1.330', '2.1.331']);
  const codex = report.agents.find((a) => a.agent === 'codex')!;
  assert.deepEqual(codex.versions.map((v) => v.version), ['unknown', '0.10.0', '0.20.0', '0.150.0']);
});

test('doctor reports unknown types, fields and invalid lines (it can fail)', async () => {
  const report = await runDoctor({ files: [CLAUDE_DRIFT, CODEX_DRIFT, CLAUDE_MAIN] });
  assert.equal(report.clean, false);
  const claude = report.agents.find((a) => a.agent === 'claude-code')!;
  const v9 = claude.versions.find((v) => v.version === '9.0.0')!;
  assert.deepEqual(Object.keys(v9.unknownTypes).sort(), ['assistant', 'attachment:brand_new_attachment', 'brand-new-record', 'system:warp_core_breach', 'user']);
  assert.deepEqual(Object.keys(v9.unknownFields).sort(), [
    'assistant block:hologram',
    'assistant message.futureMessageField',
    'assistant message.usage.teleport_tokens',
    'assistant newTopField',
  ]);
  assert.equal(v9.invalid, 2);
  assert.deepEqual(claude.invalidLines.map((l) => l.reason), ['invalid_json', 'not_an_object']);
  assert.equal(claude.orphanToolResults, 1);
  // The clean file in the same run still counts as clean records.
  assert.ok(claude.versions.find((v) => v.version === '2.1.330')!.mapped > 0);

  const codex = report.agents.find((a) => a.agent === 'codex')!;
  const c9 = codex.versions.find((v) => v.version === '9.0.0')!;
  assert.deepEqual(Object.keys(c9.unknownTypes).sort(), ['brand_new_item', 'event_msg:telepathy_started', 'response_item:hologram_call']);
  assert.deepEqual(Object.keys(c9.unknownFields).sort(), [
    'response_item:message content:input_smell',
    'response_item:message extra_top',
    'response_item:message payload.brand_new_payload_field',
    'session_meta payload.quantum_mode',
  ]);
  assert.equal(codex.orphanToolResults, 1);
});

test('nothing is dropped: unknown records keep their raw data', async () => {
  const kinds: string[] = [];
  let raw = 0;
  for await (const e of readEvents(CLAUDE_DRIFT)) {
    kinds.push(e.kind);
    if (e.kind === 'unknown' && e.raw !== undefined) raw++;
  }
  // 10 lines: 7 unknown events (2 invalid lines, 3 unknown types, malformed user and assistant) plus a hologram block
  assert.equal(kinds.filter((k) => k === 'unknown').length, 8);
  assert.equal(raw, 8);
});

test('doctor reports a known field whose value changed type, and Codex usage that moved', async () => {
  const report = await runDoctor({ files: [CLAUDE_TYPE_DRIFT, CODEX_TYPE_DRIFT] });
  assert.equal(report.clean, false);
  const claude = report.agents.find((a) => a.agent === 'claude-code')!.versions.find((v) => v.version === '9.1.0')!;
  assert.deepEqual(Object.keys(claude.unknownFields).sort(), [
    'assistant message.usage.cache_read_input_tokens:type',
    'assistant message.usage.input_tokens:type',
    'assistant message.usage.output_tokens:type',
    'custom-title customTitle:type',
  ]);
  const codex = report.agents.find((a) => a.agent === 'codex')!.versions.find((v) => v.version === '9.1.0')!;
  assert.deepEqual(codex.unknownTypes, { 'event_msg:token_count': 1 });
  assert.deepEqual(Object.keys(codex.unknownFields).sort(), [
    'event_msg:token_count payload.info.last',
    'event_msg:token_count payload.info.last_token_usage.spare_tokens',
    'event_msg:token_count payload.info.total_token_usage.input_tokens:type',
    'event_msg:token_count payload.info.totals',
  ]);
  const kept = [];
  for await (const e of readEvents(CODEX_TYPE_DRIFT)) if (e.kind === 'unknown') kept.push(e);
  assert.equal(kept.length, 1, 'the moved usage record is kept raw, not dropped');
});
