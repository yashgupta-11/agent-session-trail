import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { kimiCode } from '../src/adapters/kimi-code.js';
import { kimiCodeHomes } from '../src/adapters/kimi-find.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor } from '../src/doctor.js';
import { UNPRICED_MODELS, findPrice } from '../src/pricing.js';
import { readEvents, readSession } from '../src/read.js';
import type { SessionRef } from '../src/schema.js';
import { UsageAggregator } from '../src/stats.js';
import { CLAUDE_MAIN, CLAUDE_OLD, CLAUDE_SUB, CODEX_MAIN, FIXTURES, NO_HOME, collect, native, ofKind } from './helpers.js';

const CODE_HOME = FIXTURES + 'kimi/code';
const WS = CODE_HOME + '/sessions/wd_demo_0123456789ab';
const SID = 'session_aaaaaaaa-1111-4111-8111-111111111111';
const MAIN = `${WS}/${SID}/agents/main/wire.jsonl`;
const SUB = `${WS}/${SID}/agents/agent-0/wire.jsonl`;
const FORK = `${WS}/session_bbbbbbbb-2222-4222-8222-222222222222/agents/main/wire.jsonl`;
const IMPORTED = CODE_HOME + '/sessions/wd_legacy_abcdefabcdef/session_cccccccc-3333-4333-8333-333333333333/agents/main/wire.jsonl';

const SHARE = FIXTURES + 'kimi/cli';
const MD5 = 'ea35b472d86692d265e69fef8e167b61'; // md5 of "/work/legacy", the work dir in kimi.json
const LSID = 'dddddddd-4444-4444-8444-444444444444';
const LEGACY = `${SHARE}/sessions/${MD5}/${LSID}/wire.jsonl`;
const LEGACY_SUB = `${SHARE}/sessions/${MD5}/${LSID}/subagents/a1234567/wire.jsonl`;
const CONTEXT_ONLY = `${SHARE}/sessions/${MD5}/eeeeeeee-5555-4555-8555-555555555555/context.jsonl`;
const FLAT = `${SHARE}/sessions/${MD5}/ffffffff-6666-4666-8666-666666666666.jsonl`;
const DRIFT = FIXTURES + 'drift/kimi-drift.jsonl';

const ALL = [MAIN, SUB, FORK, IMPORTED, LEGACY, LEGACY_SUB, CONTEXT_ONLY, FLAT];

test('kimi-code: main session: messages, reasoning, tools, usage with resolved model ids, compaction, turns, errors', async () => {
  const ref = await kimiCode.refFor(MAIN);
  const { events, reports } = await collect(ref);
  assert.equal(reports.length, 43);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);

  const info = ofKind(events, 'session_info');
  assert.deepEqual(info[0], { kind: 'session_info', line: 1, sessionId: SID, cwd: '/work/demo', title: 'Health check', origin: 'cli' });

  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text, !!m.injected, m.model]), [
    ['user', 'Add a health check endpoint.', false, undefined],
    ['user', '<system-reminder>Plan mode is off.</system-reminder>', true, undefined],
    // The alias is not resolved yet when turn 0 streams.
    ['assistant', 'I will read server.ts.', false, undefined],
    ['assistant', 'Added GET /health.', false, undefined],
    ['user', 'Now add a readiness probe.', false, undefined],
    ['user', 'Stop there.', false, undefined],
  ]);
  assert.deepEqual(ofKind(events, 'message')[4]!.attachments, [{ type: 'image', mediaType: 'image/png' }]);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => [r.text, r.messageId]), [['Let me look.', 'step-1']]);

  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [
    ['call_1', 'Read', { path: 'server.ts' }],
    ['call_2', 'Agent', { prompt: 'Find where routes are registered.', description: 'Find routes' }],
  ]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name, r.output, r.orphan]), [
    ['call_1', 'Read', 'export const app = 1;', undefined],
    ['call_2', 'Agent', 'agent_id: agent-0\nRoutes are in server.ts.', undefined],
  ]);

  // Turn 0's usage waits for turn.ended, whose steps name the model id; the
  // alias then resolves for the compaction call and later turns. step.end
  // repeats each call's usage and subagent.completed the subagent's total:
  // neither is counted.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.line, u.model, u.usage]), [
    [12, 'kimi-for-coding', { input: 1000, output: 50, cacheRead: 9000, cacheWrite: 0 }],
    [18, 'kimi-for-coding', { input: 1200, output: 30, cacheRead: 9100, cacheWrite: 0 }],
    [23, 'kimi-for-coding', { input: 15000, output: 400, cacheRead: 0, cacheWrite: 0 }],
    [30, 'kimi-for-coding', { input: 1300, output: 20, cacheRead: 600, cacheWrite: 0 }],
    [40, 'kimi-for-coding', { input: 1400, output: 5, cacheRead: 700, cacheWrite: 0 }],
  ]);
  assert.equal(usage[0]!.dedupeKey, 'kimi-code:main:1796000000024:kimi-code/kimi-for-coding:1000:50:9000:0');
  assert.equal(usage[0]!.timestamp, new Date(1796000000024).toISOString());

  assert.deepEqual(ofKind(events, 'compaction').map((c) => [c.summary, c.trigger, c.preTokens]), [['Summary: added /health.', 'manual', 15400]]);
  assert.deepEqual(ofKind(events, 'turn').map((t) => [t.phase, t.turnId, t.reason]), [
    ['start', '0', undefined],
    ['end', '0', 'completed'],
    ['start', '1', undefined],
    ['end', '1', 'failed'],
    ['start', '2', undefined],
    ['aborted', '2', 'cancelled'],
  ]);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => [e.message, e.code]), [
    ['rate limited', '429'],
    ['rate limited', 'provider.rate_limit'],
  ]);

  const { session } = await readSession(ref);
  assert.equal(session.agent, 'kimi-code');
  assert.equal(session.id, SID);
  assert.equal(session.project, 'wd_demo_0123456789ab');
  assert.deepEqual(session.models, ['kimi-for-coding']);
  assert.deepEqual(session.usage, { input: 19900, output: 505, cacheRead: 19400, cacheWrite: 0 });
  assert.equal(session.counts.userMessages, 3, "typed prompts only");
  assert.equal(session.counts.compactions, 1);
});

test('kimi-code: subagent file: parent from the layout, type from state.json, model id from llm.request', async () => {
  const ref = await kimiCode.refFor(SUB);
  assert.equal(ref.id, `${SID}:agent-0`);
  assert.equal(ref.parentSessionId, SID);
  assert.deepEqual(ref.subagent, { agentId: 'agent-0', type: 'coder' });
  const { events, reports } = await collect(ref);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.unknownFields.length), []);
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text, m.injected, m.model]), [
    ['user', 'Find where routes are registered.', true, undefined],
    ['assistant', 'Routes are in server.ts.', undefined, 'k3'],
  ]);
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => [u.model, u.usage]), [['k3', { input: 3000, output: 25, cacheRead: 0, cacheWrite: 0 }]]);
  const { session } = await readSession(ref);
  assert.equal(session.parentSessionId, SID);
  assert.equal(session.subagent?.type, 'coder');
  assert.equal(session.title, undefined);
});

test('kimi-code: a fork copies its source records; each model call counts once', async () => {
  const fork = await readSession(await kimiCode.refFor(FORK));
  assert.equal(fork.session.parentSessionId, SID, 'state.json forkedFrom');
  assert.equal(fork.session.title, 'Fork: Health check');
  const agg = new UsageAggregator();
  for (const f of [MAIN, FORK]) for await (const e of readEvents(await kimiCode.refFor(f))) if (e.kind === 'usage') agg.add('kimi-code', e);
  // The fork holds turn 0's two calls (copied) and one of its own.
  assert.equal(agg.duplicates, 2);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 6);
});

test('kimi-code: a session imported from Kimi CLI (protocol 1.0) has messages and no usage', async () => {
  const { events, reports } = await collect(await kimiCode.refFor(IMPORTED));
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.unknownFields.length), []);
  assert.deepEqual(ofKind(events, 'tool_call').map((c) => [c.callId, c.name, c.input]), [['call_x', 'Shell', { command: 'ls' }]]);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name, r.output]), [['call_x', 'Shell', 'a.txt']]);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Use the shell.']);
  assert.equal(ofKind(events, 'usage').length, 0);
  const { session } = await readSession(await kimiCode.refFor(IMPORTED));
  assert.equal(session.usageRecorded, false);
  assert.equal(ofKind(events, 'session_info')[0]!.origin, 'kimi-cli import');
});

test('kimi-code: Kimi CLI wire log: prompts, output, tools, usage by message id, cwd from kimi.json', async () => {
  const ref = await kimiCode.refFor(LEGACY);
  assert.equal(ref.id, LSID);
  const { events, reports } = await collect(ref);
  assert.equal(reports.length, 27);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  const info = ofKind(events, 'session_info')[0]!;
  assert.deepEqual([info.sessionId, info.cwd, info.title], [LSID, '/work/legacy', 'Legacy run']);
  assert.deepEqual(ofKind(events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'List the scripts.'],
    ['assistant', 'Reading package.json.'],
    ['assistant', 'build, test, lint.'],
    ['user', 'Thanks.'],
  ]);
  assert.deepEqual(ofKind(events, 'reasoning').map((r) => r.text), ['Check package.json.']);
  assert.deepEqual(ofKind(events, 'tool_result').map((r) => [r.callId, r.name, r.isError]), [
    ['call_a', 'ReadFile', undefined],
    ['call_b', 'Agent', true],
  ]);
  // The wrapped step of a1234567 is left to its own file; b7654321 has no file, so its wrapped step counts here.
  assert.deepEqual(ofKind(events, 'usage').map((u) => [u.dedupeKey, u.usage, u.sidechain]), [
    ['kimi-code:chatcmpl-1', { input: 2000, output: 40, cacheRead: 500, cacheWrite: 0 }, undefined],
    ['kimi-code:chatcmpl-2', { input: 2100, output: 30, cacheRead: 2400, cacheWrite: 0 }, undefined],
    [undefined, { input: 800, output: 10, cacheRead: 0, cacheWrite: 0 }, true],
    ['kimi-code:chatcmpl-3', { input: 900, output: 12, cacheRead: 0, cacheWrite: 300 }, undefined],
  ]);
  assert.deepEqual(ofKind(events, 'turn').map((t) => t.phase), ['start', 'end', 'start', 'aborted']);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => e.message), ['APIConnectionError']);
  assert.equal(ofKind(events, 'compaction').length, 1);
});

test('kimi-code: Kimi CLI subagent: meta.json gives type and model; context-only and flat sessions read without usage', async () => {
  const ref = await kimiCode.refFor(LEGACY_SUB);
  assert.equal(ref.id, `${LSID}:a1234567`);
  assert.equal(ref.parentSessionId, LSID);
  assert.deepEqual(ref.subagent, { agentId: 'a1234567', type: 'coder', description: 'Find scripts' });
  const usage = ofKind((await collect(ref)).events, 'usage');
  assert.deepEqual(usage.map((u) => [u.model, u.dedupeKey]), [['kimi-k2.5', 'kimi-code:chatcmpl-sub-1']]);

  const ctx = await collect(await kimiCode.refFor(CONTEXT_ONLY));
  assert.deepEqual(ctx.reports.map((r) => r.type), ['context:_system_prompt', 'context:_checkpoint', 'context:user', 'context:assistant', 'context:tool', 'context:_usage', 'context:assistant']);
  assert.deepEqual(ofKind(ctx.events, 'message').map((m) => [m.role, m.text]), [
    ['user', 'Explain tsconfig.'],
    ['assistant', 'Reading it.'],
    ['assistant', 'Strict mode is on.'],
  ]);
  assert.deepEqual(ofKind(ctx.events, 'tool_result').map((r) => [r.name, r.output]), [['ReadFile', '{"strict": true}']]);
  assert.equal((await readSession(await kimiCode.refFor(CONTEXT_ONLY))).session.usageRecorded, false);

  const flat = await readSession(await kimiCode.refFor(FLAT));
  assert.equal(flat.session.id, 'ffffffff-6666-4666-8666-666666666666');
  assert.equal(flat.session.cwd, '/work/legacy');
  assert.equal(flat.session.counts.assistantMessages, 1);
});

test('kimi-code: discovery through options and both variables, subagent and archive switches', async () => {
  const opts = { agents: ['kimi-code'] as const, kimiCodeHomes: [CODE_HOME], kimiShareDir: SHARE, home: NO_HOME, env: {} };
  const all: SessionRef[] = [];
  for await (const r of findSessions(opts)) all.push(r);
  assert.deepEqual(all.map((r) => [r.id, r.project, r.parentSessionId]), [
    [SID, 'wd_demo_0123456789ab', undefined],
    [`${SID}:agent-0`, 'wd_demo_0123456789ab', SID],
    ['session_bbbbbbbb-2222-4222-8222-222222222222', 'wd_demo_0123456789ab', undefined],
    ['session_cccccccc-3333-4333-8333-333333333333', 'wd_legacy_abcdefabcdef', undefined],
    [LSID, MD5, undefined],
    [`${LSID}:a1234567`, MD5, LSID],
    ['eeeeeeee-5555-4555-8555-555555555555', MD5, undefined],
    ['ffffffff-6666-4666-8666-666666666666', MD5, undefined],
  ]);
  assert.deepEqual(all.map((r) => r.file), [MAIN, SUB, FORK, IMPORTED, LEGACY, LEGACY_SUB, CONTEXT_ONLY, FLAT].map(native));

  const viaEnv: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['kimi-code'], home: NO_HOME, env: { KIMI_CODE_HOME: CODE_HOME, KIMI_SHARE_DIR: SHARE }, includeSubagents: false, includeArchived: false })) viaEnv.push(r);
  assert.deepEqual(viaEnv.map((r) => r.id), [SID, 'session_bbbbbbbb-2222-4222-8222-222222222222', LSID, 'eeeeeeee-5555-4555-8555-555555555555', 'ffffffff-6666-4666-8666-666666666666']);

  const none: SessionRef[] = [];
  for await (const r of findSessions({ agents: ['kimi-code'], home: NO_HOME, env: {} })) none.push(r);
  assert.equal(none.length, 0);
  // The desktop app's runtime homes are probed besides the CLI's.
  assert.deepEqual(kimiCodeHomes({ home: '/h', env: {} }).map((p) => p.replaceAll('\\', '/')), [
    '/h/.kimi-code',
    '/h/Library/Application Support/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home',
    '/h/.config/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home',
    '/h/.local/share/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home',
    '/h/AppData/Roaming/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home',
  ].map(native));
});

test('kimi-code: stats over the whole fixture home count every call once', async () => {
  const agg = new UsageAggregator();
  for await (const ref of findSessions({ agents: ['kimi-code'], kimiCodeHomes: [CODE_HOME], kimiShareDir: SHARE, home: NO_HOME, env: {} })) {
    for await (const e of readEvents(ref)) if (e.kind === 'usage') agg.add('kimi-code', e);
  }
  // Kimi Code: 5 main + 1 subagent + 1 fork's own (2 fork copies dropped). Kimi CLI: 4 main + 1 subagent.
  assert.equal(agg.duplicates, 2);
  assert.equal(agg.result().reduce((n, r) => n + r.calls, 0), 12);
});

test('kimi-code: bare paths detect as kimi-code; other fixtures keep their agent', async () => {
  // Fixture paths have no .kimi-code or .kimi folder, so these go through the sniff (context files only by their first line).
  for (const f of [MAIN, SUB, FORK, IMPORTED, LEGACY, LEGACY_SUB, CONTEXT_ONLY, DRIFT]) assert.equal(await detectAgent(f), 'kimi-code', f);
  for (const f of [CLAUDE_MAIN, CLAUDE_OLD, CLAUDE_SUB]) assert.equal(await detectAgent(f), 'claude-code', f);
  assert.equal(await detectAgent(CODEX_MAIN), 'codex');
  assert.equal(await detectAgent(FIXTURES + 'qwen/projects/-work-demo/chats/ffffffff-6666-4666-8666-666666666666.jsonl'), 'qwen-code');
  assert.equal(kimiCode.claims!('/home/u/.kimi-code/sessions/wd_x/session_1/agents/main/wire.jsonl'), true);
  assert.equal(kimiCode.claims!('/home/u/.kimi/sessions/abc/s1/context.jsonl'), true);
  assert.equal(kimiCode.claims!('/home/u/.claude/projects/-x/a.jsonl'), false);
});

test('kimi-code: doctor reports drift and is clean on the fixtures', async () => {
  const drift = await runDoctor({ files: [DRIFT] });
  assert.equal(drift.clean, false);
  const v = drift.agents.find((a) => a.agent === 'kimi-code')!.versions[0]!;
  assert.deepEqual(Object.keys(v.unknownTypes).sort(), ['TeleportBegin', 'context.append_loop_event:step.teleport', 'usage.record', 'warp.drive']);
  assert.deepEqual(Object.keys(v.unknownFields).sort(), [
    'StatusUpdate message.payload.battery',
    'context.append_loop_event:content.part event.part:hologram',
    'turn.prompt mood',
    'turn.prompt origin.kind:telepathy',
    'usage.record usage.inputAudio',
  ]);
  const clean = await runDoctor({ agents: ['kimi-code'], kimiCodeHomes: [CODE_HOME], kimiShareDir: SHARE, home: NO_HOME, env: {} });
  assert.equal(clean.clean, true);
  assert.equal(clean.agents[0]!.files, 8);
  assert.equal(clean.agents[0]!.orphanToolResults, 0);
});

test('kimi-code: membership plan model ids are listed as unpriced, API model ids are priced', () => {
  assert.ok(findPrice('kimi-k2.5'), 'known positive: a Moonshot API model has a price');
  for (const m of ['kimi-for-coding', 'kimi-for-coding-highspeed', 'k3', 'kimi-code/kimi-for-coding', 'kimi-code/k3']) {
    assert.equal(findPrice(m), undefined, m);
    assert.ok(UNPRICED_MODELS[m]?.reason, m);
  }
});

test('kimi-code: truncated and invalid lines yield unknown events, never a throw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-kimi-bad-'));
  const f = join(dir, 'wire.jsonl');
  writeFileSync(
    f,
    [
      '{"type":"metadata","protocol_version":"1.5","created_at":1}',
      '{"type":"usage.record","agentId":"main","model":"m","usage":{"inputOther":-5,"output":1},"time":2}',
      '{"type":"context.append_message","message":{"role":"user","content":"oops"}}',
      '{"type":"turn.ended","modelSteps":[null,7],"time":3}',
      '{"type":"context.append_message","message":{"role":"assistant","content":5,"toolCalls":"x"}}',
      '{"type":"turn.ended","modelSteps":{"a":1},"time":4}',
      '{"type":"context.app',
      'null',
      '{"timestamp": 1.5, "message": {"type": "StatusUpdate", "payload": {"token_usage": {"input_other": "x"}}}}',
    ].join('\n') + '\n',
  );
  const { events, reports } = await collect(f, { agent: 'kimi-code' });
  assert.deepEqual(reports.map((r) => [r.type, r.status]), [
    ['metadata', 'passthrough'],
    ['usage.record', 'unknown'],
    ['context.append_message', 'mapped'],
    ['turn.ended', 'mapped'],
    ['context.append_message', 'mapped'],
    ['turn.ended', 'mapped'],
    ['<invalid-json>', 'invalid'],
    ['<not-an-object>', 'invalid'],
    ['StatusUpdate', 'mapped'],
  ]);
  // Content or lists of another type are drift, not silently empty.
  assert.deepEqual(reports[4]!.unknownFields, ['message.content:type', 'message.toolCalls:type']);
  assert.deepEqual(reports[5]!.unknownFields, ['modelSteps:type']);
  assert.deepEqual(reports[8]!.unknownFields, ['message.payload.token_usage:type']);
  assert.equal(ofKind(events, 'usage').length, 0);
  assert.deepEqual(ofKind(events, 'message').map((m) => m.text), ['oops', '']);
});

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
const WEIRD: unknown[] = [null, 0, -1, '', 'x', true, [], [null], {}, { type: 5 }, [{ type: 'text', text: 7 }], { kind: null }];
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

test('kimi-code: never throws, every line reported once, when every record is mutated many ways', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-kimi-fuzz-'));
  const r = rng(17);
  for (const src of ALL) {
    const recs = readFileSync(src, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    for (let round = 0; round < 25; round++) {
      const out = recs.map((x) => JSON.stringify(mutate(x, r, 0)));
      out.push('garbage', '42', '{}', '[]');
      const f = join(dir, `fuzz-${round}.jsonl`);
      writeFileSync(f, out.join('\n'));
      let reports = 0;
      for await (const _e of readEvents(f, { agent: 'kimi-code', onRecord: () => reports++ })) void _e;
      assert.equal(reports, out.filter((l) => l.trim()).length);
    }
  }
});
