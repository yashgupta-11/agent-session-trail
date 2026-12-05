import { createHash } from 'node:crypto';
import { open, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { envValue, homeOf, list, makeRef, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { AgentId, SessionRef } from '../schema.js';
import { obj, tryJson } from '../util.js';

/**
 * Gemini CLI locations (gemini-cli 52ea5bea, utils/paths.ts and
 * config/storage.ts). The CLI's home is `$GEMINI_CLI_HOME` when set, else
 * the OS home; its folder is `<home>/.gemini`. Under macOS Seatbelt
 * sandboxing (`SANDBOX=sandbox-exec`) runtime state, chats included, moves
 * to `<home>/.cache/.gemini`, so that folder is searched too.
 *
 * Only `tmp/<project>/chats/` is read. Other folders under `~/.gemini`
 * (Antigravity's `antigravity/`, `config/`, `sandbox/`) are not Gemini CLI
 * sessions and are never listed.
 */
export function geminiHomes(options: Pick<FindOptions, 'geminiHome' | 'env' | 'home'> = {}): string[] {
  if (options.geminiHome) return [options.geminiHome];
  const base = envValue(options, 'GEMINI_CLI_HOME') ?? homeOf(options);
  return [join(base, '.gemini'), join(base, '.cache', '.gemini')];
}

/** The first 4 KiB of a file. */
export async function headText(file: string): Promise<string> {
  try {
    const fh = await open(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

/**
 * The session id of a main session file. Its name carries only the first
 * eight characters (`session-<time>-<shortId>.jsonl`), and subagent folders
 * are named after the full id, so discovery reads the metadata line (the
 * first line, a few hundred bytes; near the top of a legacy document) to
 * link them. Falls back to the file stem.
 */
export async function sessionIdOf(file: string): Promise<string> {
  const head = await headText(file);
  const m = /"sessionId"\s*:\s*"([^"\\]{1,200})"/.exec(head);
  return m?.[1] ?? basename(file).replace(/\.jsonl?$/, '');
}

const isSessionFile = (name: string): boolean => name.endsWith('.jsonl') || name.endsWith('.json');

/** `tmp/<project>/chats/*.jsonl|json` and `tmp/<project>/chats/<parentSessionId>/<sessionId>.jsonl`. */
export async function* findGeminiLike(agent: AgentId, tmpDir: string, options: FindOptions): AsyncGenerator<SessionRef> {
  for (const p of await list(tmpDir)) {
    if (!p.dir) continue;
    const chats = join(tmpDir, p.name, 'chats');
    const entries = await list(chats);
    const names = new Set(entries.map((e) => e.name));
    for (const e of entries) {
      const file = join(chats, e.name);
      if (e.file && isSessionFile(e.name)) {
        // A legacy `.json` is copied whole into `<name>.jsonl` when the session is resumed; read the copy only.
        if (e.name.endsWith('.json') && names.has(e.name + 'l')) continue;
        const ref = await makeRef(agent, file, '', { project: p.name }, options.modifiedSince);
        if (ref) yield { ...ref, id: await sessionIdOf(file) };
      } else if (e.dir && options.includeSubagents !== false) {
        for (const s of await list(file)) {
          if (!s.file || !s.name.endsWith('.jsonl')) continue;
          const id = s.name.slice(0, -'.jsonl'.length);
          const ref = await makeRef(agent, join(file, s.name), id, { project: p.name, parentSessionId: e.name, subagent: { agentId: id } }, options.modifiedSince);
          if (ref) yield ref;
        }
      }
    }
  }
}

export async function* findGemini(options: FindOptions): AsyncGenerator<SessionRef> {
  const seen = new Set<string>();
  for (const home of geminiHomes(options)) {
    const real = await realpath(home).catch(() => home);
    if (seen.has(real)) continue;
    seen.add(real);
    yield* findGeminiLike('gemini-cli', join(home, 'tmp'), options);
  }
}

/** Ref for a path given directly; project and subagent links come from the folder layout. */
export async function geminiLikeRefFor(agent: AgentId, file: string): Promise<SessionRef> {
  const dir = dirname(file);
  if (basename(dir) !== 'chats' && basename(dirname(dir)) === 'chats') {
    const id = basename(file).replace(/\.jsonl?$/, '');
    return refAt(agent, file, id, { project: basename(dirname(dirname(dir))), parentSessionId: basename(dir), subagent: { agentId: id } });
  }
  const extra = basename(dir) === 'chats' ? { project: basename(dirname(dir)) } : {};
  return refAt(agent, file, await sessionIdOf(file), extra);
}

export const geminiRefFor = (file: string): Promise<SessionRef> => geminiLikeRefFor('gemini-cli', file);

/** Path layout `.gemini/tmp/<project>/chats/`. */
export const geminiClaims = (path: string): boolean => /[\\/]\.gemini[\\/]tmp[\\/][^\\/]+[\\/]chats[\\/]/.test(path);

/**
 * Gemini CLI files open with the metadata line (`sessionId` and
 * `projectHash`), or a pretty-printed legacy document holding both. No other
 * agent here writes `projectHash`. A file whose first line is a `$set`,
 * `$patch` or `$rewindTo` record is a Gemini CLI log too.
 */
export const geminiSniff = (head: string): boolean =>
  /"projectHash"\s*:/.test(head) || /^\s*\{\s*"\$(set|patch|rewindTo)"\s*:/.test(head.split('\n').find((l) => l.trim()) ?? '');

/**
 * The working directory of a project folder under `tmp/`. New folders are
 * slugs: the folder's `.project_root` marker holds the path, and
 * `projects.json` maps path to slug. Old folders are the SHA-256 hex of the
 * path, which `projects.json` paths can be hashed to match; the metadata's
 * `projectHash` is always that hash.
 */
export async function geminiCwdResolver(ref: SessionRef): Promise<(projectHash: string | undefined) => string | undefined> {
  let chats = dirname(ref.file);
  if (basename(chats) !== 'chats') chats = dirname(chats);
  const projectDir = dirname(chats);
  const tmp = dirname(projectDir);
  if (basename(chats) !== 'chats' || basename(tmp) !== 'tmp') return () => undefined;
  const project = basename(projectDir);
  const home = dirname(tmp);
  let marker: string | undefined;
  try {
    const text = (await readFile(join(projectDir, '.project_root'), 'utf8')).trim();
    if (text && text.length < 4096) marker = text;
  } catch {
    // no marker: an old hash folder, or a slug made before markers
  }
  const byHash = new Map<string, string>();
  const bySlug = new Map<string, string>();
  try {
    const text = await readFile(join(home, 'projects.json'), 'utf8');
    const projects = text.length < 10_000_000 ? obj(obj(tryJson(text))?.projects) : undefined;
    for (const [path, slug] of Object.entries(projects ?? {})) {
      if (typeof slug === 'string') bySlug.set(slug, path);
      byHash.set(createHash('sha256').update(path).digest('hex'), path);
    }
  } catch {
    // no registry: a CLI from before slugs
  }
  return (projectHash) => marker ?? bySlug.get(project) ?? byHash.get(project) ?? (projectHash ? byHash.get(projectHash) : undefined);
}

