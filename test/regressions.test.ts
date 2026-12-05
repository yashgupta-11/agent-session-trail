// Regression tests: a session whose read failed is never cached, the
// Cline and Continue fingerprints cover the shared index values that feed
// usage, an odd Cline SDK version value does not break reading, and
// `show <db>#<id>` opens one session of a multi-session database.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rename, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cline } from '../src/adapters/cline.js';
import { continueAgent } from '../src/adapters/continue.js';
import { findSessions, refForFile } from '../src/discover.js';
import { MTIME_SETTLE_MS, mtimeSettled } from '../src/fsutil.js';
import type { SessionRef } from '../src/schema.js';
import { collectUsage, usageOf } from '../src/usage.js';
import { sqliteTest, CLAUDE_DIR, FIXTURES, NO_HOME, buildDb, collect, isolatedEnv, ofKind, settle } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const tmp = (p: string) => mkdtemp(join(tmpdir(), `agent-session-trail-${p}-`));

// A read can fail for a reason that leaves the file's size and mtime alone:
// permissions, a cloud placeholder that is offline, a file another program
// holds locked, a file that was moved away between listing and reading. If
// such a result were cached, the fingerprint would still match once the
// cause had cleared, and the session's usage would stay missing until the
// file was next written.
//
// Each way below makes the read fail and then undoes itself, leaving size
// and mtime exactly as discovery saw them, which is what makes the test bite:
// - moving the file away after it was listed and back afterwards (a rename
//   keeps both on every file system; the read fails with ENOENT). This is the
//   one way that works on every system, Windows included.
// - mode 000 on systems that have POSIX modes and enforce them (not on
//   Windows, where chmod only toggles the read-only attribute and the read
//   would succeed; not for root, who can read anything). It is an extra
//   route to the same check, EACCES instead of ENOENT, not a replacement.
const READ_FAILURES: [name: string, fail: (file: string) => Promise<void>, undo: (file: string) => Promise<void>][] = [
  ['moved away after discovery', (f) => rename(f, f + '.away'), (f) => rename(f + '.away', f)],
];
if (process.platform !== 'win32' && process.getuid?.() !== 0) READ_FAILURES.push(['mode 000', (f) => chmod(f, 0o000), (f) => chmod(f, 0o644)]);

for (const [name, fail, undo] of READ_FAILURES) {
  test(`a session that could not be read (${name}) is not cached, so its usage returns once it is readable`, async () => {
    const root = await tmp('unreadable');
    await cp(CLAUDE_DIR, join(root, 'claude'), { recursive: true });
    // Old enough for the cache to keep what it reads; otherwise nothing
    // would be stored and the test could not tell a refusal to cache a
    // failed read from a refusal to cache anything.
    await settle(join(root, 'claude'));
    const file = join(root, 'claude', 'projects', '-work-demo', '11111111-1111-4111-8111-111111111111.jsonl');
    const base = { env: { CLAUDE_CONFIG_DIR: join(root, 'claude'), CODEX_HOME: join(root, 'none') }, home: NO_HOME, utc: true, workers: 0 };
    const cache = join(root, 'cache');
    const fresh = await collectUsage(base);
    const refs: SessionRef[] = [];
    for await (const r of findSessions(base)) refs.push(r);
    const at = refs.findIndex((r) => r.file === file);
    assert.ok(at >= 0 && refs.length > 1, 'discovery lists the file and at least one other session');
    const before = await stat(file);

    await fail(file);
    let failed;
    try {
      failed = await usageOf(refs, { cache, workers: 0 });
    } finally {
      await undo(file);
    }
    assert.equal(failed.failures[at], 'error', 'the read did fail');
    assert.equal(failed.failures.filter((f) => f !== undefined).length, 1, 'and only that one');
    const now = await stat(file);
    assert.deepEqual([now.size, now.mtimeMs], [before.size, before.mtimeMs], 'size and mtime are what they were, so the fingerprint is too');

    const after = await collectUsage({ ...base, cache });
    assert.equal(after.read, 1, 'the file that failed is read again; the others came from the cache');
    assert.equal(after.unreadable, 0);
    assert.deepEqual(after.rows, fresh.rows);
    const warm = await collectUsage({ ...base, cache });
    assert.equal(warm.read, 0, 'and once read cleanly it is cached like any other');
  });
}

test('the usage cache does not keep a session whose file was modified a moment ago, so a rewrite of the same size in the same clock tick is seen', async () => {
  const root = await tmp('same-tick');
  const day = join(root, 'codex', 'sessions', '2026', '11', '20');
  await mkdir(day, { recursive: true });
  const file = join(day, 'rollout-2026-11-20T11-00-00-33333333-3333-4333-8333-333333333333.jsonl');
  // Two contents of exactly the same length that differ in one token count.
  const rollout = (output: number): string =>
    [
      { timestamp: '2026-11-20T11:00:00.000Z', type: 'session_meta', payload: { id: '33333333-3333-4333-8333-333333333333', cwd: '/work/demo', cli_version: '0.150.0' } },
      { timestamp: '2026-11-20T11:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5' } },
      {
        timestamp: '2026-11-20T11:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: 1000 + output },
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: 1000 + output },
          },
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  assert.equal(rollout(111).length, rollout(999).length);
  const base = { env: { CLAUDE_CONFIG_DIR: join(root, 'none'), CODEX_HOME: join(root, 'codex') }, home: NO_HOME, utc: true, workers: 0, cache: join(root, 'cache') };
  const outputOf = (r: { rows: { usage: { output: number } }[] }): number => r.rows.reduce((n, row) => n + row.usage.output, 0);

  // The worst case, made certain instead of left to timing: both writes
  // carry the very same mtime, as two writes inside one tick of a coarse
  // clock do. The mtime is a minute ahead rather than "now", so that a
  // machine that stalls for seconds between these lines cannot let the file
  // age past the window and turn this into a test of something else; the
  // rule treats "not yet older than the window" as one case (mtimeSettled,
  // tested at its boundary below).
  const tick = new Date(Date.now() + 60_000);
  await writeFile(file, rollout(111));
  await utimes(file, tick, tick);
  const first = await collectUsage(base);
  assert.equal(outputOf(first), 111);
  await writeFile(file, rollout(999));
  await utimes(file, tick, tick);
  const second = await collectUsage(base);
  assert.equal(second.read, 1, 'a file modified this recently was not cached');
  assert.equal(outputOf(second), 999, 'so the second content is what is counted');

  // The same file once it has been quiet for longer than the window: cached, and a hit.
  const quiet = new Date(Date.now() - 10 * MTIME_SETTLE_MS);
  await utimes(file, quiet, quiet);
  assert.equal((await collectUsage(base)).read, 1, 'first run after it settled reads and stores it');
  const hit = await collectUsage(base);
  assert.equal(hit.read, 0, 'then it comes from the cache');
  assert.equal(outputOf(hit), 999);
});

test('mtimeSettled: older than the window passes; inside it, now, the future and an unreadable time do not', () => {
  const now = 1_800_000_000_000;
  assert.equal(mtimeSettled(now - MTIME_SETTLE_MS - 1, now), true);
  assert.equal(mtimeSettled(now - MTIME_SETTLE_MS, now), false);
  assert.equal(mtimeSettled(now - 1, now), false);
  assert.equal(mtimeSettled(now, now), false);
  assert.equal(mtimeSettled(now + 86_400_000, now), false, 'a file dated in the future is never trusted');
  assert.equal(mtimeSettled(Number.NaN, now), false);
  assert.ok(MTIME_SETTLE_MS > 2000, 'longer than the coarsest common mtime tick (FAT, 2 s)');
});

test('Cline legacy fingerprint follows this task model and provider in the shared index', async () => {
  const root = await tmp('cline-fp');
  const storage = join(root, 'Code/User/globalStorage/saoudrizwan.claude-dev');
  await cp(join(FIXTURES, 'cline/vscode/Code/User/globalStorage/saoudrizwan.claude-dev'), storage, { recursive: true });
  const ref = { agent: 'cline' as const, id: '1733000000000', file: join(storage, 'tasks/1733000000000'), size: 0, modifiedAt: new Date(0).toISOString() };
  const before = await cline.fingerprint!(ref);
  const indexFile = join(storage, 'state/taskHistory.json');
  const index = JSON.parse(await readFile(indexFile, 'utf8')) as { id: string; modelId?: string; ts?: number }[];
  // A change to another task, or to fields that do not feed usage, keeps the fingerprint.
  index[1]!.ts = 1;
  await writeFile(indexFile, JSON.stringify(index));
  assert.deepEqual(await cline.fingerprint!(ref), before);
  index[0]!.modelId = 'gpt-other';
  await writeFile(indexFile, JSON.stringify(index));
  assert.notEqual((await cline.fingerprint!(ref))!.key, before!.key);
});

test('Continue fingerprint follows this session dateCreated in sessions.json', async () => {
  const root = await tmp('continue-fp');
  await cp(join(FIXTURES, 'continue/sessions'), join(root, 'sessions'), { recursive: true });
  const ref = await refForFile(join(root, 'sessions/88888888-8888-4888-8888-888888888881.json'), 'continue');
  const before = await continueAgent.fingerprint!(ref);
  const indexFile = join(root, 'sessions/sessions.json');
  const index = JSON.parse(await readFile(indexFile, 'utf8')) as { sessionId?: string; dateCreated?: string; title?: string }[];
  const entry = index.find((e) => e.sessionId === '88888888-8888-4888-8888-888888888881')!;
  // The index as Continue leaves it after two saves inside one tick of the
  // file system's clock: `dateCreated` is always 13 digits, so the second
  // save has the size of the first, and here both are given the very same
  // mtime, a whole millisecond. Whether two real writes share
  // a tick depends on the disk and the machine's speed; setting the time
  // makes the case certain (a minute ahead, so a slow machine cannot let the
  // file settle between these lines). The fingerprint must follow the content anyway.
  const tick = new Date(Date.now() + 60_000);
  entry.title = 'Renamed';
  await writeFile(indexFile, JSON.stringify(index));
  await utimes(indexFile, tick, tick);
  const first = await stat(indexFile);
  assert.deepEqual(await continueAgent.fingerprint!(ref), before, 'a title is not part of the fingerprint');
  assert.notEqual(entry.dateCreated, '1700000000000');
  assert.equal(String(entry.dateCreated).length, 13, 'same length, so the rewrite keeps the file size');
  entry.dateCreated = '1700000000000';
  await writeFile(indexFile, JSON.stringify(index));
  await utimes(indexFile, tick, tick);
  const second = await stat(indexFile);
  assert.deepEqual([second.size, second.mtimeMs], [first.size, first.mtimeMs], 'same size and mtime as the copy read a moment before');
  assert.notEqual((await continueAgent.fingerprint!(ref))!.key, before!.key);
});

test('Cline SDK: a version value with its own toString key does not lose the session', async () => {
  const root = await tmp('cline-tostring');
  const src = join(FIXTURES, 'cline/dotcline/data/sessions/1784000000000_demo1');
  const dir = join(root, 'sessions/1784000000000_demo1');
  await mkdir(dir, { recursive: true });
  await cp(src, dir, { recursive: true });
  const manifest = join(dir, '1784000000000_demo1.json');
  const m = JSON.parse(await readFile(manifest, 'utf8')) as Record<string, unknown>;
  const good = await collect(join(dir, '1784000000000_demo1.messages.json'), { agent: 'cline' });
  m.version = { toString: 1 };
  await writeFile(manifest, JSON.stringify(m));
  const odd = await collect(join(dir, '1784000000000_demo1.messages.json'), { agent: 'cline' });
  assert.equal(ofKind(odd.events, 'unknown').filter((e) => e.reason === 'read_error').length, 0);
  assert.equal(ofKind(odd.events, 'usage').length, ofKind(good.events, 'usage').length);
  assert.ok(ofKind(good.events, 'usage').length > 0);
  assert.ok(odd.reports.some((r) => r.unknownFields.some((f) => f.startsWith('version:'))), 'the odd version is still reported as drift');
});

sqliteTest('show accepts <database>#<sessionId>', async () => {
  const dir = join(await tmp('show-db'), 'opencode');
  await mkdir(dir, { recursive: true });
  const sql = async (n: string) => readFile(join(FIXTURES, 'opencode', n), 'utf8');
  await buildDb(join(dir, 'opencode.db'), (await sql('schema-v1.sql')) + (await sql('v1.sql')));
  const r = spawnSync(process.execPath, [CLI, 'show', join(dir, 'opencode.db') + '#ses_v1main'], { env: isolatedEnv({ TZ: 'UTC' }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /opencode session ses_v1main/);
});

test('Cline SDK: an index path spelled differently from the scanned path is still one session', async () => {
  const root = await tmp('cline-index-path');
  const clineDir = join(root, 'dotcline');
  await cp(join(FIXTURES, 'cline/dotcline'), clineDir, { recursive: true });
  const sessions = join(clineDir, 'data', 'sessions');
  // The file backend's index names the transcript through a `./` segment
  // (Windows writers may also use forward slashes): the same file as the scan finds.
  const id = '1784000000000_demo1';
  const spelled = `${sessions}/./${id}/${id}.messages.json`;
  await writeFile(join(sessions, 'sessions.index.json'), JSON.stringify({ sessions: { [id]: { sessionId: id, cwd: '/work/indexed', messagesPath: spelled } } }));
  const refs = [];
  for await (const r of findSessions({ agents: ['cline'], home: NO_HOME, env: {}, vscodeUserDirs: [], clineDir })) if (r.id === id) refs.push(r);
  assert.equal(refs.length, 1, refs.map((r) => r.file).join(' | '));
  assert.equal(refs[0]!.project, '/work/indexed', 'the index row is matched to the scanned file');
});
