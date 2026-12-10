// Codex rollouts compressed to `.jsonl.zst` (codex-rs/rollout/src/
// compression.rs at rust-v0.174.0: rollouts older than seven days, one zstd
// frame at level 3, the plain file removed once the compressed one is
// written). On a Node with zstd (22.15 and later) a compressed rollout must
// read exactly like the plain file it was made from, through every reader;
// on an older Node it stays one counted, noted read error. The compressed
// fixture is CODEX_MAIN, synthetic, compressed once and committed so that the
// Node lines without zstd can run the fallback tests too. Other compressed
// files are made here from synthetic lines with Node's own encoder.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { COMPRESSED_NOT_READ } from '../src/adapters/codex-find.js';
import { detectAgent, findSessions } from '../src/discover.js';
import { runDoctor, strictFailure } from '../src/doctor.js';
import { readLines, ZSTD_MISSING, type LineItem, type LineOptions } from '../src/lines.js';
import { peekSession, readSession } from '../src/read.js';
import type { SessionEvent } from '../src/schema.js';
import { collectUsage } from '../src/usage.js';
import { CODEX_MAIN, CODEX_MAIN_ZST, FIXTURES, NO_HOME, collect, native, noZstdTest, ofKind, settle, zstdTest } from './helpers.js';

const MAIN_NAME = basename(CODEX_MAIN);
const zstd = (data: Buffer | string): Buffer => (zlib as unknown as { zstdCompressSync: (b: Buffer) => Buffer }).zstdCompressSync(Buffer.from(data));

/** Events with every path of the two files made equal, so a plain and a compressed read compare whole. */
const sameFile = (events: SessionEvent[], from: string, to: string): string => JSON.stringify(events).replaceAll(JSON.stringify(from).slice(1, -1), JSON.stringify(to).slice(1, -1));

async function lines(file: string, options: LineOptions = {}, byteLimit?: number): Promise<LineItem[]> {
  const out: LineItem[] = [];
  for await (const item of readLines(file, options, byteLimit)) out.push(item);
  return out;
}

/** A Codex home in a temp folder holding the given files under sessions/2026/11/20. */
function homeWith(files: Record<string, Buffer | string>): { home: string; day: string } {
  const home = mkdtempSync(join(tmpdir(), 'ast-codex-zstd-'));
  const day = join(home, 'sessions', '2026', '11', '20');
  mkdirSync(day, { recursive: true });
  for (const [name, data] of Object.entries(files)) writeFileSync(join(day, name), data);
  return { home, day };
}

const readError = (events: SessionEvent[]): Extract<SessionEvent, { kind: 'unknown' }>[] => ofKind(events, 'unknown').filter((e) => e.reason === 'read_error');

zstdTest('a compressed rollout reads exactly like the plain file it was made from (events, records reported, session)', async () => {
  const plain = await collect(CODEX_MAIN);
  const packed = await collect(CODEX_MAIN_ZST);
  assert.deepEqual(readError(packed.events), [], 'no read error');
  assert.ok(ofKind(packed.events, 'usage').length > 0, 'the known positive: usage events come out of the compressed file');
  assert.equal(sameFile(packed.events, native(CODEX_MAIN_ZST), native(CODEX_MAIN)), JSON.stringify(plain.events));
  assert.deepEqual(packed.reports, plain.reports);
  const a = (await readSession(CODEX_MAIN)).session;
  const b = (await readSession(CODEX_MAIN_ZST)).session;
  assert.deepEqual({ ...b, file: a.file }, a);
  const pa = await peekSession(CODEX_MAIN, { records: 3 });
  const pb = await peekSession(CODEX_MAIN_ZST, { records: 3 });
  assert.deepEqual({ ...pb, file: pa.file, endedAt: pa.endedAt }, pa, 'peek stops early in the compressed stream with the same result');
});

noZstdTest('without zstd (Node before 22.15) a compressed rollout is one read error that says which Node reads it', async () => {
  const { events, reports } = await collect(CODEX_MAIN_ZST);
  assert.equal(events.length, 1);
  assert.match(readError(events)[0]!.detail!, new RegExp(`^${COMPRESSED_NOT_READ}: .*needs Node 22\\.15 or later`));
  assert.deepEqual(reports.map((r) => r.type), ['<compressed>']);
  const items = await lines(CODEX_MAIN_ZST);
  assert.equal(items.length, 1);
  assert.ok('readError' in items[0]! && items[0].readError.startsWith(ZSTD_MISSING), JSON.stringify(items));
});

zstdTest('readLines on a .zst file gives the same lines as on the plain file, for any buffer size and byte limit (counted after decompression)', async () => {
  const size = statSync(CODEX_MAIN).size;
  const text = readFileSync(CODEX_MAIN);
  const lineEnd = text.indexOf(0x0a, 2000) + 1;
  for (const highWaterMark of [64, 1000, undefined]) {
    const options: LineOptions = highWaterMark === undefined ? {} : { highWaterMark };
    for (const limit of [undefined, 0, 1, 500, lineEnd, size - 1, size, size + 100]) {
      assert.deepEqual(await lines(CODEX_MAIN_ZST, options, limit), await lines(CODEX_MAIN, options, limit), `highWaterMark ${highWaterMark}, limit ${limit}`);
    }
  }
  // The line size limit applies to decompressed lines.
  assert.deepEqual(await lines(CODEX_MAIN_ZST, { maxLineBytes: 200 }), await lines(CODEX_MAIN, { maxLineBytes: 200 }));
});

zstdTest('a damaged .zst file is one read error, never a throw, and its session counts as unreadable', async () => {
  const good = readFileSync(CODEX_MAIN_ZST);
  const { home } = homeWith({
    'rollout-2026-11-20T09-00-00-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.jsonl.zst': Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0, 0]),
    // Cut in the middle of the frame. Node 22 and 23 end such a stream
    // quietly with no output; the frame check makes it an error there too.
    'rollout-2026-11-20T09-10-00-ffffffff-ffff-4fff-8fff-ffffffffffff.jsonl.zst': good.subarray(0, Math.floor(good.length / 2)),
    'rollout-2026-11-20T09-20-00-dddddddd-dddd-4ddd-8ddd-dddddddddddd.jsonl.zst': good.subarray(0, good.length - 1),
  });
  const refs = [];
  for await (const r of findSessions({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home })) refs.push(r);
  assert.equal(refs.length, 3);
  for (const ref of refs) {
    const { events } = await collect(ref);
    assert.equal(readError(events).length, 1, ref.file);
    assert.match(readError(events)[0]!.detail!, /^zstd file is cut short/, ref.file);
  }
  const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home, workers: 0 });
  assert.equal(report.unreadable, 3);
  assert.equal(report.unreadableNeedingZstd, 0);
});

zstdTest('zstd frames of every shape Node\'s encoder writes decode whole; a second frame or trailing data is an error after the first frame\'s lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ast-codex-zstd-frames-'));
  const z = zlib as unknown as { zstdCompressSync: (b: Buffer, o?: object) => Buffer; createZstdCompress: () => NodeJS.ReadWriteStream; constants: Record<string, number> };
  // Several blocks (over 128 KiB), a run that compresses to RLE blocks, and varied text.
  const text = Buffer.from(Array.from({ length: 4000 }, (_, i) => JSON.stringify({ n: i, pad: 'x'.repeat(i % 97), word: (i * 7919).toString(36) })).join('\n') + '\n' + 'a'.repeat(300_000) + '\n');
  const streamed = async (): Promise<Buffer> => {
    // The stream encoder writes no content size: the frame header then has a window descriptor.
    const enc = z.createZstdCompress();
    const parts: Buffer[] = [];
    const done = new Promise<void>((resolve, reject) => {
      enc.on('data', (b: Buffer) => parts.push(b));
      enc.on('end', resolve);
      enc.on('error', reject);
    });
    enc.end(text);
    await done;
    return Buffer.concat(parts);
  };
  const shapes: Record<string, Buffer> = {
    plain: z.zstdCompressSync(text),
    checksum: z.zstdCompressSync(text, { params: { [z.constants.ZSTD_c_checksumFlag!]: 1 } }),
    streamed: await streamed(),
  };
  const plainFile = join(dir, 'plain.jsonl');
  writeFileSync(plainFile, text);
  const want = await lines(plainFile);
  for (const [name, data] of Object.entries(shapes)) {
    const file = join(dir, `${name}.jsonl.zst`);
    writeFileSync(file, data);
    assert.deepEqual(await lines(file, { highWaterMark: 333 }), want, name);
  }
  for (const [name, data] of Object.entries({ 'two frames': Buffer.concat([shapes.plain!, shapes.plain!]), 'trailing data': Buffer.concat([shapes.plain!, Buffer.from('junk')]) })) {
    const file = join(dir, `${name.replace(' ', '-')}.jsonl.zst`);
    writeFileSync(file, data);
    const got = await lines(file);
    assert.deepEqual(got.slice(0, -1), want, name);
    const lastItem = got[got.length - 1]!;
    assert.ok('readError' in lastItem && /data after its zstd frame/.test(lastItem.readError), `${name}: ${JSON.stringify(lastItem)}`);
  }
});

test('discovery: a plain rollout wins over a compressed one of the same name anywhere in the home, also when a date filter drops the plain one', async () => {
  const name = (n: number, ext: string): string => `rollout-2026-11-20T09-0${n}-00-0000000${n}-0000-4000-8000-00000000000${n}${ext}`;
  const { home, day } = homeWith({
    [name(1, '.jsonl')]: '{}\n',
    [name(1, '.jsonl.zst')]: 'x',
    [name(2, '.jsonl.zst')]: 'x',
    [name(3, '.jsonl')]: '{}\n',
    [name(4, '.jsonl')]: '{}\n',
    [name(4, '.jsonl.zst')]: 'x',
  });
  const archived = join(home, 'archived_sessions');
  mkdirSync(archived);
  writeFileSync(join(archived, name(3, '.jsonl.zst')), 'x');
  const old = new Date('2026-01-01T00:00:00Z');
  utimesSync(join(day, name(4, '.jsonl')), old, old);
  const listed = async (modifiedSince?: Date): Promise<string[]> => {
    const out: string[] = [];
    for await (const r of findSessions({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home, ...(modifiedSince ? { modifiedSince } : {}) })) out.push(basename(r.file));
    return out.sort();
  };
  assert.deepEqual(await listed(), [name(1, '.jsonl'), name(2, '.jsonl.zst'), name(3, '.jsonl'), name(4, '.jsonl')]);
  assert.deepEqual(await listed(new Date('2026-06-01T00:00:00Z')), [name(1, '.jsonl'), name(2, '.jsonl.zst'), name(3, '.jsonl')], 'the compressed twin of a filtered plain file stays out');
});

test('a bare .jsonl.zst path is a Codex rollout whatever its name (its bytes cannot be sniffed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ast-codex-zstd-bare-'));
  const file = join(dir, 'session.jsonl.zst');
  copyFileSync(CODEX_MAIN_ZST, file);
  assert.equal(await detectAgent(file), 'codex');
});

zstdTest('usage: a home of compressed rollouts totals the same as the plain home, sequential, through workers and from the cache', async () => {
  const plain = homeWith({ [MAIN_NAME]: readFileSync(CODEX_MAIN) });
  const packed = homeWith({ [MAIN_NAME + '.zst']: readFileSync(CODEX_MAIN_ZST) });
  await settle(packed.home);
  const base = { home: NO_HOME, env: {}, agents: ['codex' as const], utc: true };
  const want = await collectUsage({ ...base, codexHome: plain.home, workers: 0 });
  assert.ok(want.rows.length > 0);
  const cache = join(packed.home, '..', basename(packed.home) + '-cache');
  for (const opts of [{ workers: 0 }, { workers: 2 }, { workers: 0, cache }, { workers: 0, cache }]) {
    const got = await collectUsage({ ...base, ...opts, codexHome: packed.home });
    assert.deepEqual(got.rows, want.rows, JSON.stringify(opts));
    assert.equal(got.unreadable, 0);
    assert.equal(got.unreadableNeedingZstd, 0);
  }
  const again = await collectUsage({ ...base, codexHome: packed.home, workers: 0, cache });
  assert.equal(again.read, 0, 'a settled compressed rollout is served from the cache');
});

zstdTest('doctor: a compressed rollout is checked like a plain one, clean, with nothing "not read"', async () => {
  const { home } = homeWith({ [MAIN_NAME + '.zst']: readFileSync(CODEX_MAIN_ZST) });
  const doc = await runDoctor({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home });
  const a = doc.agents.find((x) => x.agent === 'codex')!;
  assert.equal(doc.clean, true, JSON.stringify(a.versions));
  assert.ok(a.records > 0);
  assert.equal(a.compressedNotRead, undefined);
  assert.equal(doc.compressedNotRead, 0);
  assert.equal(strictFailure(doc), undefined);
});

noZstdTest('without zstd: doctor notes the compressed rollout and strict fails; usage counts it as needing zstd', async () => {
  const { home } = homeWith({ [MAIN_NAME + '.zst']: readFileSync(CODEX_MAIN_ZST) });
  const doc = await runDoctor({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home });
  const a = doc.agents.find((x) => x.agent === 'codex')!;
  assert.equal(a.compressedNotRead, 1);
  assert.equal(doc.clean, true, 'not read is not drift');
  assert.match(a.notes.join('\n'), /1 compressed rollout \(\.jsonl\.zst\) not read: reading them needs zstd, Node 22\.15 or later/);
  assert.match(strictFailure(doc) ?? '', /1 compressed file not read/);
  for (const workers of [0, 2]) {
    const report = await collectUsage({ home: NO_HOME, env: {}, agents: ['codex'], codexHome: home, workers });
    assert.equal(report.unreadable, 1);
    assert.equal(report.unreadableNeedingZstd, 1);
    assert.deepEqual(report.rows, []);
  }
});

// history_base into a compressed rollout. The fixture home of
// codex-history-base.test.ts (ordinal references) with its referenced
// rollouts compressed, and a byte-offset reference written here.
const id = (n: number): string => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HB_DAY = join('sessions', '2026', '12', '01');
const P = `rollout-2026-12-01T10-00-00-${id(1)}.jsonl`;
const F1 = `rollout-2026-12-01T10-10-00-${id(2)}.jsonl`;
const F2 = `rollout-2026-12-01T10-20-00-${id(3)}.jsonl`;
const ORIGINAL = `rollout-2026-12-01T11-00-00-${id(6)}.jsonl`;
const REVERTED = `rollout-2026-12-01T11-10-00-${id(6)}_${id(7)}.jsonl`;

const messages = (events: SessionEvent[]): [string, string][] => ofKind(events, 'message').map((m) => [m.text, m.inheritedFrom?.sessionId ?? 'own']);
const problems = (events: SessionEvent[]): string[] => readError(events).map((e) => e.detail!);

/** A copy of the history-base home with the named rollouts compressed (the plain files removed, as Codex does). */
function compressedHistoryHome(names: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'ast-codex-zstd-history-'));
  cpSync(FIXTURES + 'codex-history-base', home, { recursive: true });
  for (const name of names) {
    const file = join(home, HB_DAY, name);
    writeFileSync(file + '.zst', zstd(readFileSync(file)));
    unlinkSync(file);
  }
  return home;
}

zstdTest('history_base: a fork whose source (and source\'s source) was compressed reads the same inherited history', async () => {
  const plainHome = FIXTURES + 'codex-history-base';
  const home = compressedHistoryHome([P, F1, ORIGINAL]);
  for (const name of [F2, REVERTED]) {
    const want = await collect(join(plainHome, HB_DAY, name));
    const got = await collect(join(home, HB_DAY, name));
    assert.deepEqual(problems(got.events), []);
    assert.deepEqual(messages(got.events), messages(want.events), name);
    assert.ok(got.events.filter((e) => e.inheritedFrom).every((e) => e.inheritedFrom!.file.endsWith('.jsonl.zst')), 'inherited events name the compressed file');
  }
  // A compressed fork that references a compressed source.
  const f1 = await collect(join(home, HB_DAY, F1 + '.zst'));
  assert.deepEqual(messages(f1.events), messages((await collect(join(plainHome, HB_DAY, F1))).events));
  assert.deepEqual(problems(f1.events), []);
});

noZstdTest('history_base without zstd: a compressed source is named as the reason, and the fork keeps its own lines', async () => {
  const { day } = homeWith({});
  // Only the name matters: the reader never opens a compressed file it cannot decode.
  writeFileSync(join(day, `rollout-2026-11-20T09-00-00-${id(51)}.jsonl.zst`), 'x');
  const fork = join(day, `rollout-2026-11-20T09-10-00-${id(52)}.jsonl`);
  writeFileSync(fork, [meta(id(52), undefined, { thread_id: id(51), end_ordinal_exclusive: 2, end_byte_offset: 10 }), said('fork')].map((l) => JSON.stringify(l) + '\n').join(''));
  const { events } = await collect(fork);
  assert.deepEqual(messages(events), [['fork', 'own']]);
  assert.match(problems(events)[0]!, new RegExp(`rollout ${id(51)} is compressed \\(\\.jsonl\\.zst\\) and Node .* has no zstd decoder`));
});

const meta = (sid: string, ordinal: number | undefined, base?: object): object => ({
  timestamp: '2026-11-20T09:00:00.000Z',
  ...(ordinal === undefined ? {} : { ordinal }),
  type: 'session_meta',
  payload: { id: sid, timestamp: '2026-11-20T09:00:00.000Z', cwd: '/work/demo', originator: 'codex_cli_rs', cli_version: '0.174.0', source: 'cli', history_mode: ordinal === undefined ? 'legacy' : 'paginated', ...(base ? { history_base: base } : {}) },
});
const said = (text: string): object => ({
  timestamp: '2026-11-20T09:00:01.000Z',
  type: 'response_item',
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});

zstdTest('history_base by byte offset into a compressed source: the offset counts decompressed bytes, must end a line, and must not pass the end', async () => {
  const parentLines = [meta(id(61), undefined), said('kept'), said('also kept'), said('after the cut')].map((l) => JSON.stringify(l) + '\n');
  const cut = parentLines.slice(0, 3).reduce((n, l) => n + Buffer.byteLength(l), 0);
  const size = parentLines.reduce((n, l) => n + Buffer.byteLength(l), 0);
  const { day } = homeWith({ [`rollout-2026-11-20T09-00-00-${id(61)}.jsonl.zst`]: zstd(parentLines.join('')) });
  const fork = (n: number, offset: number): string => {
    const file = join(day, `rollout-2026-11-20T09-1${n}-00-${id(62 + n)}.jsonl`);
    writeFileSync(file, [meta(id(62 + n), undefined, { thread_id: id(61), end_ordinal_exclusive: 3, end_byte_offset: offset }), said('fork')].map((l) => JSON.stringify(l) + '\n').join(''));
    return file;
  };
  const ok = await collect(fork(0, cut));
  assert.deepEqual(problems(ok.events), []);
  assert.deepEqual(messages(ok.events), [['kept', id(61)], ['also kept', id(61)], ['fork', 'own']]);
  const whole = await collect(fork(1, size));
  assert.deepEqual(messages(whole.events), [['kept', id(61)], ['also kept', id(61)], ['after the cut', id(61)], ['fork', 'own']]);
  const mid = await collect(fork(2, cut - 5));
  assert.deepEqual(messages(mid.events), [['fork', 'own']]);
  assert.deepEqual(problems(mid.events), [`referenced history not read: the reference point ${cut - 5} is not the end of a line in rollout ${id(61)}`]);
  const past = await collect(fork(3, size + 10));
  assert.deepEqual(problems(past.events), [`referenced history not read: rollout ${id(61)} is ${size} bytes, shorter than the reference point ${size + 10}`]);
});

zstdTest('history_base: a plain source elsewhere in the home wins over a compressed one of the same id', async () => {
  const { home, day } = homeWith({});
  // The compressed copy sits beside the fork, the plain one in archived_sessions.
  writeFileSync(join(day, `rollout-2026-11-20T09-00-00-${id(71)}.jsonl.zst`), zstd([meta(id(71), undefined), said('compressed copy')].map((l) => JSON.stringify(l) + '\n').join('')));
  const archived = join(home, 'archived_sessions');
  mkdirSync(archived);
  const plainLines = [meta(id(71), undefined), said('plain copy')].map((l) => JSON.stringify(l) + '\n').join('');
  writeFileSync(join(archived, `rollout-2026-11-20T09-00-00-${id(71)}.jsonl`), plainLines);
  const fork = join(day, `rollout-2026-11-20T09-10-00-${id(72)}.jsonl`);
  writeFileSync(fork, [meta(id(72), undefined, { thread_id: id(71), end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(plainLines) }), said('fork')].map((l) => JSON.stringify(l) + '\n').join(''));
  const { events } = await collect(fork);
  assert.deepEqual(messages(events), [['plain copy', id(71)], ['fork', 'own']]);
});
