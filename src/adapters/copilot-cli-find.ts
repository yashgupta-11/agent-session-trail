import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { envValue, homeOf, list, makeRef, pathsFingerprint, refAt, fileFingerprint, type Fingerprint } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';
import { EXTRA_TYPES, SCHEMA_TYPES } from './copilot-cli-catalog.js';

/**
 * Where GitHub Copilot CLI keeps its sessions.
 *
 * Everything lives under one home folder: `options.copilotHome`, else
 * `$COPILOT_HOME` (which "replaces the entire ~/.copilot path", GitHub Docs,
 * CLI configuration directory reference), else `<home>/.copilot`, the same on
 * every OS. Inside it:
 *
 * - `session-state/<uuid>/events.jsonl`, the event log, with `workspace.yaml`
 *   (cwd, git_root, repository, branch, a /rename `name`) and sidecar folders
 *   (`checkpoints/`, `files/`, `research/`, `rewind-file-snapshots/`) beside
 *   it. CLI 1.0.11 introduced this layout. A folder can exist without an
 *   events.jsonl (jazzyalex/agent-sessions found 20 of 32 such folders on one machine):
 *   there is nothing to read in it, so it is skipped.
 * - `session-state/<uuid>.jsonl`, the flat layout before 1.0.11, same events.
 * - `history-session-state/`, scanned with the same two layouts. Splitrail
 *   (copilot_cli.rs L19 @ 7e27f21) scans it without saying why; Inference: an
 *   older or moved-aside copy of session-state. It costs one listing.
 * - `session-store.db` is deliberately not read. It is a SQLite index the CLI
 *   rebuilds with `/chronicle reindex`: `sessions` (id, cwd, repository,
 *   branch, summary), `turns` (user message and final answer per turn), an FTS
 *   `search_index`, and `assistant_usage_events` (per-call tokens and nano-AIU,
 *   read by tokscale). Everything in it is derived from, or a subset of, the
 *   event logs, so reading both would count the same calls twice.
 */
export function copilotHome(options: Pick<FindOptions, 'copilotHome' | 'env' | 'home'> = {}): string {
  return options.copilotHome ?? envValue(options, 'COPILOT_HOME') ?? join(homeOf(options), '.copilot');
}

const STATE_DIRS = ['session-state', 'history-session-state'];
const EVENTS = 'events.jsonl';
const WORKSPACE = 'workspace.yaml';
/** workspace.yaml is a handful of lines; anything bigger is not read whole. */
const MAX_WORKSPACE_BYTES = 64 * 1024;

export async function* findCopilotCli(options: FindOptions): AsyncGenerator<SessionRef> {
  const home = copilotHome(options);
  for (const stateDir of STATE_DIRS) {
    const root = join(home, stateDir);
    for (const e of await list(root)) {
      const path = join(root, e.name);
      if (e.dir) {
        const ref = await makeRef('copilot-cli', join(path, EVENTS), e.name, {}, options.modifiedSince);
        if (!ref) continue;
        // One small sidecar read per session, for the project folder; the event log itself is not opened.
        const ws = await readWorkspace(path);
        const project = ws?.values.cwd ?? ws?.values.git_root;
        yield project ? { ...ref, project } : ref;
      } else if (e.file && e.name.endsWith('.jsonl')) {
        const ref = await makeRef('copilot-cli', path, e.name.slice(0, -'.jsonl'.length), {}, options.modifiedSince);
        if (ref) yield ref;
      }
    }
  }
}

/** A path given directly: a session folder, its events.jsonl, or a flat `<uuid>.jsonl`. */
export async function copilotRefFor(path: string): Promise<SessionRef> {
  if (basename(path) === EVENTS) return refAt('copilot-cli', path, basename(dirname(path)), {});
  if (basename(path) === WORKSPACE) return copilotRefFor(dirname(path));
  if (!path.endsWith('.jsonl')) return refAt('copilot-cli', join(path, EVENTS), basename(path), {});
  return refAt('copilot-cli', path, basename(path).slice(0, -'.jsonl'.length), {});
}

/** True when the ref is the folder layout, whose workspace.yaml also feeds the session. */
export const isFolderLayout = (ref: SessionRef): boolean => basename(ref.file) === EVENTS;

export async function copilotFingerprint(ref: SessionRef): Promise<Fingerprint | undefined> {
  return isFolderLayout(ref) ? pathsFingerprint([ref.file, join(dirname(ref.file), WORKSPACE)]) : fileFingerprint(ref);
}

const IN_STATE_DIR = /[\\/]\.copilot[\\/](history-)?session-state[\\/]/;

/** Paths inside a Copilot state folder: `<state>/<uuid>/events.jsonl`, `<state>/<uuid>.jsonl`, or the session folder. */
export function copilotClaims(path: string): boolean {
  if (IN_STATE_DIR.test(path)) return true;
  const parent = basename(dirname(path));
  if (basename(path) === EVENTS) return STATE_DIRS.includes(basename(dirname(dirname(path))));
  // A flat legacy log, or a session folder named directly.
  return STATE_DIRS.includes(parent) && (path.endsWith('.jsonl') || !basename(path).includes('.'));
}

/**
 * Bare files elsewhere: the first line is a Copilot event envelope, a known
 * dotted event type ("session.start", "user.message") with a `data` object.
 * No other supported agent writes dotted record types, so a Claude Code
 * (`"type":"user"`) or Codex (`"type":"session_meta"`) line never matches.
 */
const TYPE_RE = /"type"\s*:\s*"([A-Za-z_]+(?:\.[A-Za-z_]+)+)"/;
export function copilotSniff(head: string): boolean {
  const first = head.split('\n').find((l) => l.trim()) ?? '';
  const type = TYPE_RE.exec(first)?.[1];
  return type !== undefined && (SCHEMA_TYPES.has(type) || EXTRA_TYPES.has(type)) && /"data"\s*:\s*\{/.test(first);
}

export interface Workspace {
  /** Parsed `key: value` pairs. */
  values: Record<string, string>;
  /** Keys in file order. */
  keys: string[];
  /** 1-based numbers of lines the reader could not parse (nested maps, lists, stray indentation). */
  badLines: number[];
}

/**
 * Read `<folder>/workspace.yaml`; undefined when it is missing or unreadable.
 * The file is small, so it is read whole (capped at 64 KiB).
 */
export async function readWorkspace(folder: string): Promise<Workspace | undefined> {
  try {
    const fh = await open(join(folder, WORKSPACE), 'r');
    try {
      const buf = Buffer.alloc(MAX_WORKSPACE_BYTES);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return parseFlatYaml(buf.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * A deliberately tiny YAML reader for workspace.yaml, which is a flat map of
 * scalars. The project has no runtime dependencies, and a full YAML parser
 * for five keys would be most of the package. It accepts exactly:
 *
 * - `key: value` at column 0, key of letters, digits, `_` or `-`;
 * - plain values, with a trailing ` # comment` removed;
 * - single-quoted values (`''` is a quote) and double-quoted values (JSON
 *   escapes; an invalid escape keeps the text between the quotes as written);
 * - block scalars (`|`, `>`, with `-`/`+` and an indentation digit), whose
 *   indented lines are joined with newlines (`|`) or spaces (`>`);
 * - blank lines and `#` comment lines; a leading `---` document marker.
 *
 * Anything else (nested maps, lists, flow collections, anchors, multi-line
 * plain scalars) is not interpreted: the line number goes to `badLines`, so
 * the adapter reports it as drift instead of guessing. Values are strings;
 * `~` and `null` become absent.
 */
export function parseFlatYaml(text: string): Workspace {
  const values: Record<string, string> = {};
  const keys: string[] = [];
  const badLines: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line) || (i === 0 && line.trim() === '---')) continue;
    const m = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line);
    if (!m) {
      badLines.push(i + 1);
      continue;
    }
    const key = m[1]!;
    const raw = (m[2] ?? '').trim();
    keys.push(key);
    const block = /^([|>])([+-]?\d?|\d[+-]?)(\s+#.*)?$/.exec(raw);
    if (block) {
      const body: string[] = [];
      let indent: number | undefined;
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (next.trim() === '') {
          body.push('');
          i++;
          continue;
        }
        const lead = /^[ \t]*/.exec(next)![0].length;
        if (lead === 0) break;
        indent ??= lead;
        body.push(next.slice(Math.min(lead, indent)));
        i++;
      }
      while (body.length && body[body.length - 1] === '') body.pop();
      if (body.length) values[key] = block[1] === '|' ? body.join('\n') : body.join(' ');
      continue;
    }
    if (raw === '' || raw === '~' || raw === 'null') continue;
    if (raw.startsWith("'")) {
      const end = /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(raw);
      if (end) values[key] = end[1]!.replace(/''/g, "'");
      else badLines.push(i + 1);
      continue;
    }
    if (raw.startsWith('"')) {
      const end = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(raw);
      if (!end) {
        badLines.push(i + 1);
        continue;
      }
      try {
        values[key] = JSON.parse(`"${end[1]!}"`) as string;
      } catch {
        values[key] = end[1]!;
      }
      continue;
    }
    if (/^[[{&*!]/.test(raw)) {
      // Flow collections, anchors, aliases and tags are beyond this reader.
      badLines.push(i + 1);
      continue;
    }
    values[key] = raw.replace(/\s+#.*$/, '');
  }
  return { values, keys, badLines };
}
