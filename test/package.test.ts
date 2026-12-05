// The package as a dependent meets it: loadable through require() (no
// top-level await anywhere in the import graph), and sessions recorded on
// Windows read the same on every platform.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { readSession } from '../src/read.js';
import { PathRewriter } from '../src/redact.js';
import { FIXTURES } from './helpers.js';

test('the command in package.json is written the way npm publishes it', () => {
  // `npm publish` normalises package.json, and it treats a `bin` path that
  // starts with "./" as invalid: it prints "script name was invalid and
  // removed" and publishes the package with no command at all, so
  // `npx agent-session-trail` would find nothing to run. `npm pack` and a local
  // install of its tarball do not apply that rule, which is why only a publish
  // rehearsal (`npm publish --dry-run`) shows it. The path must also stay
  // inside dist/, the only built folder the package ships.
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { bin: Record<string, string> };
  assert.deepEqual(Object.keys(pkg.bin), ['agent-session-trail']);
  for (const path of Object.values(pkg.bin)) {
    assert.ok(!path.startsWith('./') && !path.startsWith('/'), `bin path "${path}" must be relative without a leading "./"`);
    assert.match(path, /^dist\/[\w./-]+\.js$/);
  }
});

test('CommonJS consumers can require() the package entry', () => {
  // require(esm) works unflagged from Node 22.12; a top-level await anywhere
  // in the graph makes it throw ERR_REQUIRE_ASYNC_MODULE.
  const require = createRequire(import.meta.url);
  const lib = require('../src/index.js') as typeof import('../src/index.js');
  assert.equal(typeof lib.findSessions, 'function');
  assert.equal(typeof lib.readSession, 'function');
  assert.equal(lib.SCHEMA_VERSION, 1);
});

test('sessions recorded on Windows keep their drive-letter paths', async () => {
  const claude = await readSession(FIXTURES + 'windows/claude/projects/C--work-demo/12341234-1234-4234-8234-123412341234.jsonl', { keepEvents: true });
  assert.equal(claude.session.agent, 'claude-code');
  assert.equal(claude.session.cwd, 'C:\\work\\demo');
  assert.equal(claude.session.usage.input, 100);
  const call = claude.events!.find((e) => e.kind === 'tool_call');
  assert.deepEqual(call && call.kind === 'tool_call' ? call.input : undefined, { file_path: 'C:\\work\\demo\\package.json' });
  const codex = await readSession(FIXTURES + 'windows/codex/sessions/2026/11/21/rollout-2026-11-21T10-00-00-56785678-5678-4678-8678-567856785678.jsonl');
  assert.equal(codex.session.agent, 'codex');
  assert.equal(codex.session.cwd, 'C:\\work\\demo');
});

test('doctor path rewriting handles Windows paths, quoted with spaces and bare', () => {
  const redact = new PathRewriter('redact', undefined);
  const out = redact.text('codex', `EPERM: operation not permitted, open 'C:\\Users\\Jane Doe\\.codex\\x.jsonl' near C:\\work\\demo\\y`, []);
  assert.ok(!/Jane|Users|work/.test(out), out);
  assert.match(out, /open 'codex:[0-9a-f]{8}' near codex:[0-9a-f]{8}$/);
});
