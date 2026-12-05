import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collect, ofKind } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'agent-session-trail-injected-'));
const write = (name: string, lines: unknown[]) => {
  const f = join(dir, name);
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n'));
  return f;
};

test('Codex: a typed prompt that starts with a tag is still typed; Codex wrappers are injected', async () => {
  const msg = (text: string) => ({ timestamp: '2026-11-20T11:00:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const f = write('rollout-2026-11-20T11-00-00-cccccccc-cccc-4ccc-8ccc-cccccccccccc.jsonl', [
    { timestamp: '2026-11-20T11:00:00.000Z', type: 'session_meta', payload: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', cli_version: '0.150.0', cwd: '/work/demo' } },
    msg('<button> overlaps the footer on mobile, fix it'),
    msg('<environment_context>\n  <cwd>/work/demo</cwd>\n</environment_context>'),
    msg('<user_instructions>Be brief.</user_instructions>'),
    msg('# AGENTS.md instructions for /work/demo'),
  ]);
  const { events } = await collect(f);
  assert.deepEqual(ofKind(events, 'message').map((m) => !!m.injected), [false, true, true, true]);
});

test('Claude Code: interruption notices and command output are injected; slash commands stay typed', async () => {
  const user = (content: unknown) => ({ type: 'user', message: { role: 'user', content }, uuid: 'u', timestamp: '2026-11-20T10:00:00.000Z', cwd: '/work/demo', sessionId: 's', version: '2.1.330' });
  const f = write('dddddddd-dddd-4ddd-8ddd-dddddddddddd.jsonl', [
    user('[Request interrupted by user]'),
    user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
    user('<local-command-stdout>Compacted</local-command-stdout>'),
    user('<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>'),
    user('<command-name>/clear</command-name>'),
    user('Fix the build.'),
  ]);
  const { events } = await collect(f, { agent: 'claude-code' });
  assert.deepEqual(ofKind(events, 'message').map((m) => !!m.injected), [true, true, true, true, false, false]);
});
