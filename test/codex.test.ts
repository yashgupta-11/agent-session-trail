import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSession } from '../src/read.js';
import { runDoctor } from '../src/doctor.js';
import { collectUsage } from '../src/usage.js';
import { CODEX_LEGACY, CODEX_MAIN, CODEX_MAIN_ZST, CODEX_MID, CODEX_SUB, FIXTURES, HAS_ZSTD, NO_HOME, collect, ofKind } from './helpers.js';

test('current format: messages, tools, usage, compaction, turns', async () => {
  const { events, reports } = await collect(CODEX_MAIN);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.equal(ofKind(events, 'unknown').length, 0);
  assert.ok(reports.every((r) => r.agentVersion === '0.150.0'));

  const info = ofKind(events, 'session_info');
  assert.equal(info[0]!.sessionId, '33333333-3333-4333-8333-333333333333');
  assert.equal(info[0]!.gitBranch, 'main');
  assert.equal(info[0]!.gitCommit, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(info[0]!.origin, 'codex_exec');
  assert.equal(info[1]!.model, 'gpt-5.5-codex');

  const msgs = ofKind(events, 'message');
  assert.deepEqual(msgs.map((m) => [m.role, !!m.injected]), [
    ['developer', true],
    ['user', true],
    ['user', false],
    ['assistant', false],
    ['user', true], // message from another agent
  ]);
  assert.equal(msgs[2]!.text, 'Fix the failing date test.');
  assert.equal(msgs[2]!.attachments?.[0]?.mediaType, 'image/png');
  assert.equal(msgs[2]!.attachments?.[0]?.source, undefined, 'inline image data is not copied into source');
  assert.equal(msgs[3]!.model, 'gpt-5.5-codex');

  const reasoning = ofKind(events, 'reasoning')[0]!;
  assert.equal(reasoning.text, 'Looking at the date helpers.');
  assert.equal(reasoning.encrypted, true);

  const calls = ofKind(events, 'tool_call');
  assert.deepEqual(calls.map((c) => [c.name, c.toolType]), [
    ['exec_command', 'function'],
    ['apply_patch', 'custom'],
    ['search', 'mcp'],
    ['web_search', 'web_search'],
    ['tool_search', 'tool_search'],
  ]);
  assert.deepEqual(calls[0]!.input, { cmd: 'npm test', workdir: '/work/demo' });
  assert.equal(calls[2]!.namespace, 'mcp__docs');
  assert.match(String(calls[1]!.input), /Begin Patch/);

  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.callId, r.name]), [
    ['call_EXEC1', 'exec_command'],
    ['call_PATCH1', 'apply_patch'],
    ['call_MCP1', 'search'],
    ['call_TS1', 'tool_search'],
  ]);
  assert.match(results[1]!.output, /Success/);
  assert.equal(results[2]!.attachments?.[0]?.source, 'https://example.com/diagram.png');
  assert.equal(results[3]!.output, 'calendar');

  // Repeated totals and info-less updates are not counted twice.
  const usage = ofKind(events, 'usage');
  assert.deepEqual(usage.map((u) => u.usage), [
    { input: 4000, output: 300, cacheRead: 8000, cacheWrite: 0, reasoning: 120 },
    { input: 1000, output: 200, cacheRead: 12000, cacheWrite: 0, reasoning: 30 },
  ]);
  assert.ok(usage.every((u) => u.model === 'gpt-5.5-codex'));
  assert.ok(ofKind(events, 'meta').some((m) => m.type === 'token_usage_record'));

  assert.deepEqual(ofKind(events, 'compaction').map((c) => c.summary ?? c.trigger), ['Summary: fixed the date test by using getDate.', 'remote']);
  assert.deepEqual(ofKind(events, 'turn').map((t) => t.phase), ['start', 'end', 'aborted', 'end']);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => e.code), ['response_stream_disconnected']);
});

test('subagent rollout names its parent and role', async () => {
  const { session } = await readSession(CODEX_SUB);
  assert.equal(session.id, '55555555-5555-4555-8555-555555555555');
  assert.equal(session.parentSessionId, '33333333-3333-4333-8333-333333333333');
  assert.equal(session.subagent?.type, 'Scout');
  assert.equal(session.subagent?.depth, 1);
  assert.deepEqual(session.models, ['gpt-5.5-codex-mini'], 'model from thread settings, no turn_context');
  const { events } = await collect(CODEX_SUB);
  assert.deepEqual(ofKind(events, 'usage').map((u) => u.model), ['gpt-5.5-codex-mini']);
  assert.equal(session.counts.userMessages, 1, 'a brief from the parent counts as the task prompt');
});

test('2025 layout: bare metadata and bare response items', async () => {
  const { events, reports } = await collect(CODEX_LEGACY);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'passthrough', 'mapped', 'mapped', 'mapped', 'passthrough', 'mapped', 'mapped', 'mapped', 'mapped']);
  const info = ofKind(events, 'session_info')[0]!;
  assert.equal(info.sessionId, '44444444-4444-4444-8444-444444444444');
  assert.equal(info.gitBranch, 'main');
  assert.deepEqual(ofKind(events, 'message').map((m) => m.role), ['user', 'assistant']);
  const results = ofKind(events, 'tool_result');
  assert.deepEqual(results.map((r) => [r.name, r.output, r.isError]), [
    ['shell', 'README.md\nsrc\n', false],
    ['local_shell', 'no such file', true],
  ]);
  assert.deepEqual((results[0]!.details as { exit_code: number }).exit_code, 0);
});

test('mid-2025 token counts without last_token_usage use the running delta', async () => {
  const { events, reports } = await collect(CODEX_MID);
  assert.deepEqual(reports.filter((r) => r.status === 'unknown' || r.status === 'invalid' || r.unknownFields.length), []);
  assert.deepEqual(ofKind(events, 'usage').map((u) => u.usage), [
    { input: 3000, output: 100, cacheRead: 2000, cacheWrite: 0, reasoning: 40 },
    { input: 2000, output: 60, cacheRead: 4000, cacheWrite: 0, reasoning: 10 },
  ]);
  // The UI echo of the user's prompt is meta, so the prompt is counted once.
  assert.equal(ofKind(events, 'message').filter((m) => m.role === 'user').length, 1);
  assert.deepEqual(ofKind(events, 'agent_error').map((e) => e.message), ['Rate limit reached']);
  const { session } = await readSession(CODEX_MID);
  assert.deepEqual(session.agentVersions, ['0.20.0']);
  assert.deepEqual(session.models, ['gpt-5']);
});

test('forks: the parent\'s copied calls count once, for a fork and a fork of a fork', async () => {
  // A has 2 calls; B forks A and adds 1; C forks B and adds 1. Each fork
  // file holds the copied records of its source, re-stamped with the fork time.
  const codexHome = FIXTURES + 'codex-fork';
  const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome, utc: true, workers: 0 });
  const calls = report.rows.reduce((n, r) => n + r.calls, 0);
  const input = report.rows.reduce((n, r) => n + r.usage.input, 0);
  const cacheRead = report.rows.reduce((n, r) => n + r.usage.cacheRead, 0);
  assert.equal(calls, 4);
  assert.equal(input, 10000 + 12000 + 3000 + 5000);
  assert.equal(cacheRead, 8000 + 12000 + 10000);
  assert.equal(report.duplicates, 2 + 3, 'B repeats 2 calls, C repeats 3');
  const doc = await runDoctor({ home: NO_HOME, env: {}, agents: ['codex'], codexHome });
  const a = doc.agents.find((x) => x.agent === 'codex')!;
  assert.equal(doc.clean, true);
  assert.equal(a.copiedCalls, 5);
  assert.equal(a.sessionsWithCopies, 2);
  assert.match(a.notes.join('\n'), /forked sessions copy the parent session's records/);
});

/**
 * A synthetic Codex home with a parent session of 2026-11-10 (two model
 * calls, the second in a turn that started on 2026-11-12) and a fork made on
 * 2026-11-20 that copies the parent's records, every line re-stamped with
 * the fork time as Codex writes them, and adds one call of its own. The
 * parent lies in `sessions` or in `archived_sessions`, last written on
 * 2026-11-12. `turnStarts` false gives the shape before Codex 0.119 (no
 * `started_at`), `settingsLine` false the shape before 0.152 (nothing marks
 * where the fork's own lines begin).
 */
async function forkHome(parentIn: 'sessions' | 'archived_sessions', turnStarts = true, settingsLine = true): Promise<string> {
  const { mkdirSync, mkdtempSync, utimesSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-codex-forkdate-'));
  const P = 'a1a1a1a1-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const F = 'b2b2b2b2-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const meta = (id: string, ts: string, extra: object = {}) => ({ type: 'session_meta', payload: { id, timestamp: ts, cwd: '/work/demo', originator: 'codex_cli_rs', cli_version: settingsLine ? '0.155.0' : '0.100.0', source: 'cli', model_provider: 'openai', ...extra } });
  const u = (i: number, c: number, o: number) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
  const tc = (total: object, last: object) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 272000 }, rate_limits: null } });
  const user = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const started = (turn: string, at: string) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn, ...(turnStarts ? { started_at: Date.parse(at) / 1000 } : {}) } });
  // A release that records a turn's start records its end too (both from Codex 0.119).
  const ended = (turn: string, at: string) => ({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turn, last_agent_message: 'Done.', ...(turnStarts ? { completed_at: Date.parse(at) / 1000 } : {}) } });
  // [the time the parent wrote the line, the line]
  const parentItems: [string, object][] = [
    ['2026-11-10T10:00:00.000Z', meta(P, '2026-11-10T10:00:00.000Z')],
    ['2026-11-10T10:00:01.000Z', started('t1', '2026-11-10T10:00:01.000Z')],
    ['2026-11-10T10:00:01.000Z', { type: 'turn_context', payload: { turn_id: 't1', cwd: '/work/demo', model: 'gpt-5.5' } }],
    ['2026-11-10T10:00:02.000Z', user('Add a health check endpoint.')],
    ['2026-11-10T10:00:09.000Z', tc(u(10000, 0, 1000), u(10000, 0, 1000))],
    ['2026-11-10T10:00:10.000Z', ended('t1', '2026-11-10T10:00:10.000Z')],
    ['2026-11-12T09:00:00.000Z', started('t2', '2026-11-12T09:00:00.000Z')],
    ['2026-11-12T09:00:01.000Z', user('Add a test for it.')],
    ['2026-11-12T09:00:30.000Z', tc(u(30000, 8000, 3000), u(20000, 8000, 2000))],
    ['2026-11-12T09:00:31.000Z', ended('t2', '2026-11-12T09:00:31.000Z')],
  ];
  const write = (dir: string, name: string, lines: object[], mtime: string): void => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    utimesSync(join(dir, name), new Date(mtime), new Date(mtime));
  };
  const parentDir = parentIn === 'sessions' ? join(home, 'sessions', '2026', '11', '10') : join(home, 'archived_sessions');
  write(parentDir, `rollout-2026-11-10T10-00-00-${P}.jsonl`, parentItems.map(([timestamp, l]) => ({ timestamp, ...l })), '2026-11-12T09:00:31Z');
  const forkTime = '2026-11-20T12:00:00.000Z';
  write(join(home, 'sessions', '2026', '11', '20'), `rollout-2026-11-20T12-00-00-${F}.jsonl`, [
    { timestamp: forkTime, ...meta(F, forkTime, { forked_from_id: P }) },
    ...parentItems.map(([, l]) => ({ timestamp: forkTime, ...l })),
    ...(settingsLine ? [{ timestamp: forkTime, type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: F, thread_settings: { model: 'gpt-5.5' } } }] : []),
    { timestamp: '2026-11-20T12:00:01.000Z', ...user('Now add a readiness probe.') },
    { timestamp: '2026-11-20T12:00:20.000Z', ...tc(u(45000, 20000, 3500), u(15000, 12000, 500)) },
  ], '2026-11-20T12:00:20Z');
  return home;
}

const byDay = (rows: { date: string; calls: number; usage: { input: number } }[]): [string, number, number][] => rows.map((r) => [r.date, r.calls, r.usage.input]);

test('forks: copied calls are not dated on the fork day when the parent is outside the --since window', async () => {
  const codexHome = await forkHome('sessions');
  const base = { home: NO_HOME, env: {}, agents: ['codex' as const], codexHome, utc: true, workers: 0 };
  // The whole history: each call on its own day, from the parent's own lines.
  assert.deepEqual(byDay((await collectUsage(base)).rows), [['2026-11-10', 1, 10000], ['2026-11-12', 1, 12000], ['2026-11-20', 1, 3000]]);
  // What `stats --since 2026-11-15` asks for: files last written before the
  // day before are not listed at all, so the fork's copies are the only
  // record of the parent's two calls. They belong to 10 and 12 November and
  // must stay out of the window.
  const windowed = await collectUsage({ ...base, since: '2026-11-15', modifiedSince: new Date('2026-11-14T00:00:00Z') });
  assert.equal(windowed.sessions, 1, 'only the fork is listed');
  assert.deepEqual(byDay(windowed.rows), [['2026-11-20', 1, 3000]]);
  // With the parent's file gone but no window, the copies are dated by what
  // they keep of the original time: the start and end of the turn each belongs to.
  const forkOnly = await collectUsage({ ...base, modifiedSince: new Date('2026-11-14T00:00:00Z') });
  assert.deepEqual(byDay(forkOnly.rows), [['2026-11-10', 1, 10000], ['2026-11-12', 1, 12000], ['2026-11-20', 1, 3000]]);
  // A release that records no turn times: a copy keeps only its origin
  // session's start, and the call was made some time between that and the
  // fork, ten days later. It is counted, on no day, rather than on a guessed one.
  const noTurns = await collectUsage({ ...base, codexHome: await forkHome('sessions', false), modifiedSince: new Date('2026-11-14T00:00:00Z') });
  assert.deepEqual(byDay(noTurns.rows), [['2026-11-20', 1, 3000], ['unknown', 2, 22000]]);
});

test('forks from releases that mark nothing: the fork\'s own calls keep their own day, only the copied burst is re-dated', async () => {
  // Before Codex 0.119 a turn records no start, and before 0.152 no line says
  // where the fork's own records begin, so every later line still has the
  // parent as its origin. The fork's own call was made on 2026-11-20 and its
  // line says so; only the lines written in the burst at 12:00:00 are copies.
  const codexHome = await forkHome('sessions', false, false);
  const base = { home: NO_HOME, env: {}, agents: ['codex' as const], codexHome, utc: true, workers: 0 };
  assert.deepEqual(byDay((await collectUsage(base)).rows), [['2026-11-10', 1, 10000], ['2026-11-12', 1, 12000], ['2026-11-20', 1, 3000]]);
  const windowed = await collectUsage({ ...base, since: '2026-11-15', modifiedSince: new Date('2026-11-14T00:00:00Z') });
  assert.deepEqual(byDay(windowed.rows), [['2026-11-20', 1, 3000]], 'the own call is in the window, the copies are not');
  const forkOnly = await collectUsage({ ...base, modifiedSince: new Date('2026-11-14T00:00:00Z') });
  assert.deepEqual(byDay(forkOnly.rows), [['2026-11-20', 1, 3000], ['unknown', 2, 22000]]);
  assert.equal(windowed.undatedOutsideWindow, 2, 'and the window says two calls could not be placed');
});

test('forks: an archived parent is folded before its fork, so its calls keep their own days', async () => {
  const codexHome = await forkHome('archived_sessions', false);
  const { findSessions } = await import('../src/discover.js');
  const order: string[] = [];
  for await (const r of findSessions({ home: NO_HOME, env: {}, agents: ['codex'], codexHome })) order.push(r.id.slice(0, 2));
  assert.deepEqual(order, ['a1', 'b2'], 'one list by file name: the parent first although it lies in archived_sessions');
  const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome, utc: true, workers: 0 });
  // Without turn starts a copy could only be dated 2026-11-10; the second
  // call on the 12th shows that the parent's own lines were the ones counted.
  assert.deepEqual(byDay(report.rows), [['2026-11-10', 1, 10000], ['2026-11-12', 1, 12000], ['2026-11-20', 1, 3000]]);
  assert.equal(report.duplicates, 2);
});

test('rollback and goal events written by every covered release are known, not drift', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-codex-events-'));
  const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const file = join(dir, `rollout-2026-11-20T10-00-00-${id}.jsonl`);
  const t = '2026-11-20T10:00:00.000Z';
  writeFileSync(file, [
    { timestamp: t, type: 'session_meta', payload: { id, timestamp: t, cwd: '/work/demo', originator: 'codex_cli_rs', cli_version: '0.174.0', source: 'cli', model_provider: 'openai' } },
    { timestamp: t, type: 'event_msg', payload: { type: 'thread_rolled_back', num_turns: 1 } },
    { timestamp: t, type: 'event_msg', payload: { type: 'thread_goal_updated', thread_id: id, turn_id: 't1', goal: { thread_id: id, objective: 'Ship the health check', status: 'active', tokens_used: 0, time_used_seconds: 0, created_at: 1, updated_at: 1 } } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const doc = await runDoctor({ files: [file], agents: ['codex'] });
  assert.equal(doc.clean, true, JSON.stringify(doc.agents[0]?.versions));
});

test('rollout names: a reverted thread keeps its session id; a compressed rollout is listed, and read where this Node has zstd', async () => {
  const { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { findSessions } = await import('../src/discover.js');
  const { strictFailure } = await import('../src/doctor.js');
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-codex-names-'));
  const day = join(home, 'sessions', '2026', '11', '20');
  mkdirSync(day, { recursive: true });
  const thread = '33333333-3333-4333-8333-333333333333';
  const rollout = '77777777-7777-4777-8777-777777777777';
  // codex-rs/rollout/src/rollout_file_name.rs: rollout-<time>-<thread id>_<rollout id>.jsonl
  copyFileSync(CODEX_MAIN, join(day, `rollout-2026-11-20T11-00-00-${thread}_${rollout}.jsonl`));
  copyFileSync(CODEX_MAIN_ZST, join(day, 'rollout-2026-11-20T09-00-00-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jsonl.zst'));
  const ids: string[] = [];
  for await (const r of findSessions({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home })) ids.push(r.id);
  assert.deepEqual(ids.sort(), ['33333333-3333-4333-8333-333333333333', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee']);
  const doc = await runDoctor({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home });
  const a = doc.agents.find((x) => x.agent === 'codex')!;
  assert.equal(doc.clean, true, 'not read is not drift');
  if (HAS_ZSTD) {
    assert.equal(a.compressedNotRead, undefined);
    assert.equal(strictFailure(doc), undefined);
  } else {
    assert.equal(a.compressedNotRead, 1);
    assert.match(a.notes.join('\n'), /1 compressed rollout \(\.jsonl\.zst\) not read/);
    assert.match(strictFailure(doc) ?? '', /1 compressed file not read/);
  }
});

test('a subagent started with its parent\'s last turn counts the copied call once', async () => {
  // Codex 0.150 to 0.158 (`fork_turns: "<n>"`): the child file holds its own
  // session_meta naming the parent, then the parent's last turn copied from a
  // user message on (no parent session_meta, no turn_context), then
  // thread_settings_applied for the child, then the child's own call.
  const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'agent-session-trail-codex-spawn-'));
  const day = join(home, 'sessions', '2026', '11', '22');
  mkdirSync(day, { recursive: true });
  const P = '91919191-9191-4919-8919-919191919191';
  const C = '92929292-9292-4929-8929-929292929292';
  const u = (i: number, c: number, o: number) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
  const tc = (ts: string, total: object, last: object) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } } });
  const msg = (ts: string, text: string) => ({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const meta = (ts: string, id: string, extra: object = {}) => ({ timestamp: ts, type: 'session_meta', payload: { id, timestamp: ts, cwd: '/work/demo', originator: 'codex_cli_rs', cli_version: '0.150.0', source: 'cli', model_provider: 'openai', ...extra } });
  const t = (m: number) => `2026-11-22T10:0${m}:00.000Z`;
  const third = tc(t(5), u(60000, 26000, 6000), u(30000, 18000, 3000));
  const parent = [
    meta(t(0), P), { timestamp: t(0), type: 'turn_context', payload: { turn_id: 't1', cwd: '/work/demo', model: 'gpt-5.5' } },
    msg(t(1), 'One.'), tc(t(1), u(10000, 0, 1000), u(10000, 0, 1000)),
    msg(t(3), 'Two.'), tc(t(3), u(30000, 8000, 3000), u(20000, 8000, 2000)),
    msg(t(5), 'Three.'), third,
  ];
  const at = '2026-11-22T11:00:00.000Z';
  const child = [
    meta(at, C, { source: { subagent: { thread_spawn: { parent_thread_id: P, depth: 1 } } } }),
    { ...msg(t(5), 'Three.'), timestamp: at }, { ...third, timestamp: at },
    { timestamp: at, type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: C, thread_settings: { model: 'gpt-5.5' } } },
    msg('2026-11-22T11:00:01.000Z', 'Child task.'), tc('2026-11-22T11:00:02.000Z', u(75000, 36000, 6500), u(15000, 10000, 500)),
  ];
  const j = (rs: object[]) => rs.map((r) => JSON.stringify(r)).join('\n') + '\n';
  writeFileSync(join(day, `rollout-2026-11-22T10-00-00-${P}.jsonl`), j(parent));
  writeFileSync(join(day, `rollout-2026-11-22T11-00-00-${C}.jsonl`), j(child));
  const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home, utc: true, workers: 0 });
  assert.equal(report.rows.reduce((n, r) => n + r.calls, 0), 4);
  assert.equal(report.duplicates, 1);
});

test('a context overflow reset is not a model call, and a negative count makes the line unknown', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-codex-reset-'));
  const id = 'abababab-abab-4bab-8bab-abababababab';
  const file = join(dir, `rollout-2026-11-20T10-00-00-${id}.jsonl`);
  const u = (i: number, c: number, o: number, total = i + o) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: total });
  const tc = (s: number, total: object, last: object) => ({ timestamp: `2026-11-20T10:00:${String(s).padStart(2, '0')}.000Z`, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last, model_context_window: 272000 }, rate_limits: null } });
  writeFileSync(file, [
    { timestamp: '2026-11-20T10:00:00.000Z', type: 'session_meta', payload: { id, timestamp: '2026-11-20T10:00:00.000Z', cwd: '/work/demo', originator: 'codex_cli_rs', cli_version: '0.158.0', source: 'cli', model_provider: 'openai' } },
    { timestamp: '2026-11-20T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', cwd: '/work/demo', model: 'gpt-5.5' } },
    tc(10, u(200000, 150000, 4000), u(200000, 150000, 4000)),
    // The window overflowed: Codex sets the totals to the window size, every other count zero
    // (protocol.rs fill_to_context_window), and the last usage holds only the difference in total_tokens.
    tc(11, u(0, 0, 0, 272000), u(0, 0, 0, 68000)),
    // The next real call counts on from there.
    tc(20, { ...u(30000, 20000, 500), total_tokens: 272000 + 30500 }, u(30000, 20000, 500)),
    // A damaged line: a negative count.
    tc(30, { ...u(60000, 40000, 900), total_tokens: 272000 + 60900 }, u(30000, -20000, 400)),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const { events, reports } = await collect(file);
  assert.deepEqual(ofKind(events, 'usage').map((e) => [e.line, e.usage.input, e.usage.cacheRead, e.usage.output]), [
    [3, 50000, 150000, 4000],
    [5, 10000, 20000, 500],
  ], 'two calls: the reset is none, the damaged line is not counted');
  assert.equal(reports[3]!.status, 'mapped', 'the reset line is a known record');
  const unknown = ofKind(events, 'unknown');
  assert.deepEqual(unknown.map((e) => [e.line, e.reason, e.detail]), [[6, 'malformed_record', 'token_count with a negative count in last_token_usage']]);
  assert.ok(unknown[0]!.raw !== undefined, 'the damaged record is kept whole');
  const doc = await runDoctor({ files: [file], agents: ['codex'] });
  assert.equal(doc.clean, false, 'and doctor reports it');
});

/** Calls per day of a fixture Codex home, also through workers. */
async function daysOf(home: string, window: { since?: string; until?: string } = {}): Promise<[string, number][]> {
  const base = { home: NO_HOME, env: {}, agents: ['codex' as const], codexHome: FIXTURES + home, utc: true, ...window };
  const plain = await collectUsage({ ...base, workers: 0 });
  assert.deepEqual((await collectUsage({ ...base, workers: 2 })).rows, plain.rows, `${home}: the same rows with workers`);
  const days = new Map<string, number>();
  for (const r of plain.rows) days.set(r.date, (days.get(r.date) ?? 0) + r.calls);
  return [...days].sort();
}

test('a subagent\'s own settings line inside its first turn does not undate the calls made before it', async () => {
  // A parent with two calls and a plain subagent (Codex 0.158) with three, all on 2026-11-20
  // except where noted. The subagent's response items are written before its token counts.
  // h1: no settings line (control). h2: a settings change on the subagent's thread between
  // its second and third call. h3: the first turn cut off after two calls, the thread resumed
  // two days later (a settings line, then one more call on 2026-11-22).
  const day = { since: '2026-11-20', until: '2026-11-20' };
  assert.deepEqual(await daysOf('codex-subagent-settings/h1'), [['2026-11-20', 5]]);
  assert.deepEqual(await daysOf('codex-subagent-settings/h2'), [['2026-11-20', 5]]);
  assert.deepEqual(await daysOf('codex-subagent-settings/h2', day), [['2026-11-20', 5]]);
  assert.deepEqual(await daysOf('codex-subagent-settings/h3'), [['2026-11-20', 4], ['2026-11-22', 1]]);
  assert.deepEqual(await daysOf('codex-subagent-settings/h3', day), [['2026-11-20', 4]]);
  for (const h of ['h1', 'h2', 'h3']) {
    const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: FIXTURES + 'codex-subagent-settings/' + h, utc: true, workers: 0, ...day });
    assert.equal(report.undatedOutsideWindow, 0, `${h}: nothing is left undated`);
  }
});

test('two sessions of one family that each made a call with the same running totals made two calls', async () => {
  // A (3 calls on 2026-11-10) and two forks of it given the same prompt: the first call of
  // each fork reaches the same six running totals. From 0.152 each fork keys its own calls by
  // its own id and says so, and the two are counted apart: 7 calls.
  assert.deepEqual(await daysOf('codex-family/two-forks-0.158'), [['2026-11-10', 3], ['2026-11-20', 2], ['2026-11-21', 2]]);
  // A fork of A, and A itself resumed after the fork, each making one call with equal totals: 5 calls.
  assert.deepEqual(await daysOf('codex-family/fork-and-source-0.158'), [['2026-11-10', 3], ['2026-11-20', 1], ['2026-11-22', 1]]);
  // Control, 0.147: there nothing in a fork's file says where its own calls begin, so both
  // forks key their own calls by A, and two with equal totals are one key. That is the limit
  // the Codex header states; this change neither causes nor cures it.
  assert.deepEqual(await daysOf('codex-family/two-forks-0.147'), [['2026-11-10', 3], ['2026-11-20', 2], ['2026-11-21', 1]]);
});
