import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter } from '../src/adapters/types.js';
import type { RecordReport, SessionEvent } from '../src/schema.js';

// A whole-JSON-file agent (one file per session, messages in an array), the
// shape several agents not covered yet use. It proves the Adapter interface
// fits storage that is not JSONL, without registering it.
const wholeJson: Adapter = {
  agent: 'codex', // stands in for a future AgentId
  async *find() {},
  refFor: async (path) => ({ agent: 'codex', id: 'demo', file: path, size: 0, modifiedAt: new Date(0).toISOString() }),
  async *read(ref, ctx) {
    let doc: { messages?: { role?: string; text?: string; kind?: string }[] };
    try {
      doc = JSON.parse(await readFile(ref.file, 'utf8')) as typeof doc;
    } catch (err) {
      ctx.report({ type: '<invalid-json>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: 1, reason: 'invalid_json', detail: String(err) };
      return;
    }
    for (const [i, m] of (doc.messages ?? []).entries()) {
      if (m.role === 'user' || m.role === 'assistant') {
        ctx.report({ type: 'message', status: 'mapped', unknownFields: [] });
        yield { kind: 'message', line: i + 1, role: m.role, text: m.text ?? '' };
      } else {
        ctx.report({ type: String(m.kind), status: 'unknown', unknownFields: [] });
        yield { kind: 'unknown', line: i + 1, reason: 'unknown_record_type', raw: m };
      }
    }
  },
};

test('a non-JSONL adapter fits the interface', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-trail-iface-'));
  const f = join(dir, 'session.json');
  await writeFile(f, JSON.stringify({ messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }, { kind: 'checkpoint' }] }));
  const reports: Omit<RecordReport, 'agent'>[] = [];
  const events: SessionEvent[] = [];
  for await (const e of wholeJson.read(await wholeJson.refFor(f), { report: (r) => reports.push(r) })) events.push(e);
  assert.deepEqual(events.map((e) => e.kind), ['message', 'message', 'unknown']);
  assert.deepEqual(reports.map((r) => r.status), ['mapped', 'mapped', 'unknown']);
});
