import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, homeOf, list, makeRef, refAt } from '../fsutil.js';
import { memoJsonDoc } from '../jsondoc.js';
import type { FindOptions } from '../options.js';
import type { SessionRef, SubagentInfo } from '../schema.js';
import { arr, defined, obj, str, tryJson, type Obj } from '../util.js';

/**
 * Where Kimi Code and the older Kimi CLI keep sessions.
 *
 * Kimi Code (MoonshotAI/kimi-code 2dc6a9a9; docs/en/configuration/
 * data-locations.md; packages/agent-core-v2/src/app/bootstrap/bootstrap.ts
 * `resolveKimiHome`, project/sessionLifecycle/internal/addressing.ts):
 *   `$KIMI_CODE_HOME` (taken as written: no `~` expansion upstream), else
 *   `<home>/.kimi-code`, on every OS; sessions at
 *   `sessions/<workspaceId>/<sessionId>/` (`wd_<slug>_<12 hex>` for a
 *   project folder, `wm_<uuid>` for a managed workspace), with
 *   `state.json` (title, cwd, `forkedFrom`, the agents map) and one
 *   `agents/<agentId>/wire.jsonl` per agent: `main`, and `agent-0`,
 *   `agent-1`, ... for subagents.
 *   The Kimi desktop app runs the same runtime with its own home
 *   (`kimi-desktop/daimon-share/daimon/runtime/kimi-code/home` under the
 *   macOS Application Support folder, `~/.config`, `~/.local/share` or
 *   `%APPDATA%`; from kenn-io/agentsview internal/parser/types.go at
 *   09f3d1a8, not from Moonshot's own source, which does not include the
 *   desktop app). Every one of these is probed. Its `ctitle-*`, `sklsum-*`
 *   and `dvlt-*` session folders are the app's own model calls (titles,
 *   summaries), kept because their tokens were spent.
 *
 * Kimi CLI (MoonshotAI/kimi-cli 9ab1286b; src/kimi_cli/share.py,
 * metadata.py, session.py, subagents/store.py):
 *   `$KIMI_SHARE_DIR`, else `<home>/.kimi`; sessions at
 *   `sessions/<md5 of the work dir>/<sessionId>/` (the folder name gets a
 *   `<kaos>_` prefix for a non-local work dir) holding `wire.jsonl` (the
 *   event log), `context.jsonl` (the model's message history) and
 *   `state.json`; subagents at `subagents/<agentId>/` with the same two
 *   files and `meta.json`. The oldest sessions are a flat
 *   `sessions/<md5>/<sessionId>.jsonl` context file (kimi-cli moves it into
 *   the folder when it next lists sessions). `kimi.json` lists the work
 *   dirs, which gives the cwd for each md5 folder.
 *   A session is read from `wire.jsonl` when that file holds more than its
 *   header line; the context file has no timestamps and no token counts, so
 *   it is read only for sessions written before the wire log existed.
 *
 * Ref ids: a main session is its folder name; a subagent is
 * `<sessionId>:<agentId>` (agent ids repeat across sessions) with the
 * session as `parentSessionId`. Kimi Code imports Kimi CLI sessions on
 * `kimi migrate` without their token counts, so both copies can be listed
 * and nothing counts twice.
 */
export function kimiCodeHomes(options: Pick<FindOptions, 'kimiCodeHomes' | 'env' | 'home'> = {}): string[] {
  if (options.kimiCodeHomes) return [...options.kimiCodeHomes];
  const home = homeOf(options);
  const env = envValue(options, 'KIMI_CODE_HOME');
  const runtime = join('kimi-desktop', 'daimon-share', 'daimon', 'runtime', 'kimi-code', 'home');
  const out = [
    env ? resolve(env) : join(home, '.kimi-code'),
    join(home, 'Library', 'Application Support', runtime),
    join(home, '.config', runtime),
    join(home, '.local', 'share', runtime),
    join(envValue(options, 'APPDATA') ?? join(home, 'AppData', 'Roaming'), runtime),
  ];
  return [...new Set(out)];
}

export function kimiShareDir(options: Pick<FindOptions, 'kimiShareDir' | 'env' | 'home'> = {}): string {
  if (options.kimiShareDir) return options.kimiShareDir;
  const env = envValue(options, 'KIMI_SHARE_DIR');
  return env ? resolve(env) : join(homeOf(options), '.kimi');
}

const WIRE = 'wire.jsonl';
const CONTEXT = 'context.jsonl';
const MAX_SIDECAR = 4_000_000;

/** A small JSON sidecar (state.json, meta.json), or undefined. */
export async function readSidecar(file: string): Promise<Obj | undefined> {
  try {
    const s = await stat(file);
    if (!s.isFile() || s.size > MAX_SIDECAR) return undefined;
    return obj(tryJson(await readFile(file, 'utf8')));
  } catch {
    return undefined;
  }
}

async function size(file: string): Promise<number> {
  try {
    const s = await stat(file);
    return s.isFile() ? s.size : -1;
  } catch {
    return -1;
  }
}

/**
 * Whether a Kimi CLI wire log holds a record besides its header. The
 * header is one short line (`{"type": "metadata", "protocol_version":
 * "1.10"}`), so a file of at most 120 bytes is read to check.
 */
async function wireHasRecords(file: string): Promise<boolean> {
  const n = await size(file);
  if (n <= 0) return false;
  if (n > 120) return true;
  try {
    const lines = (await readFile(file, 'utf8')).split('\n').filter((l) => l.trim());
    return lines.some((l) => !/^\s*\{\s*"type"\s*:\s*"metadata"/.test(l));
  } catch {
    return false;
  }
}

/** The file a Kimi CLI session or subagent folder is read from, or undefined when it holds neither. */
async function legacyFile(dir: string): Promise<string | undefined> {
  if (await wireHasRecords(join(dir, WIRE))) return join(dir, WIRE);
  if ((await size(join(dir, CONTEXT))) > 0) return join(dir, CONTEXT);
  return undefined;
}

export async function* findKimi(options: FindOptions): AsyncGenerator<SessionRef> {
  for (const home of kimiCodeHomes(options)) yield* findKimiCode(home, options);
  yield* findKimiCli(kimiShareDir(options), options);
}

async function* findKimiCode(home: string, options: FindOptions): AsyncGenerator<SessionRef> {
  const sessions = join(home, 'sessions');
  for (const ws of await list(sessions)) {
    if (!ws.dir) continue;
    for (const s of await list(join(sessions, ws.name))) {
      if (!s.dir) continue;
      const dir = join(sessions, ws.name, s.name);
      const state = await readSidecar(join(dir, 'state.json'));
      if (options.includeArchived === false && state?.archived === true) continue;
      const agents = await list(join(dir, 'agents'));
      for (const a of agents) {
        if (!a.dir || a.name !== 'main') continue;
        const ref = await makeRef('kimi-code', join(dir, 'agents', a.name, WIRE), s.name, { project: ws.name }, options.modifiedSince);
        if (ref) yield ref;
      }
      if (options.includeSubagents === false) continue;
      for (const a of agents) {
        if (!a.dir || a.name === 'main') continue;
        const extra = { project: ws.name, parentSessionId: s.name, subagent: kimiCodeSubagent(state, a.name) };
        const ref = await makeRef('kimi-code', join(dir, 'agents', a.name, WIRE), `${s.name}:${a.name}`, extra, options.modifiedSince);
        if (ref) yield ref;
      }
    }
  }
}

/** A subagent's entry in the session's `state.json` agents map (`AgentMeta`: type, parentAgentId, labels.profileName). */
function kimiCodeSubagent(state: Obj | undefined, agentId: string): SubagentInfo {
  const meta = obj(obj(state?.agents)?.[agentId]);
  const labels = obj(meta?.labels);
  return defined({ agentId, type: str(labels?.profileName) });
}

async function* findKimiCli(share: string, options: FindOptions): AsyncGenerator<SessionRef> {
  const sessions = join(share, 'sessions');
  for (const wd of await list(sessions)) {
    if (!wd.dir) continue;
    const wdDir = join(sessions, wd.name);
    const entries = await list(wdDir);
    const folders = new Set(entries.filter((e) => e.dir).map((e) => e.name));
    for (const e of entries) {
      if (e.file && e.name.endsWith('.jsonl')) {
        // The oldest layout: a flat context file, until kimi-cli moves it into its folder.
        const id = e.name.slice(0, -'.jsonl'.length);
        if (folders.has(id) && (await legacyFile(join(wdDir, id)))) continue;
        const ref = await makeRef('kimi-code', join(wdDir, e.name), id, { project: wd.name }, options.modifiedSince);
        if (ref) yield ref;
        continue;
      }
      if (!e.dir) continue;
      const dir = join(wdDir, e.name);
      if (options.includeArchived === false && (await readSidecar(join(dir, 'state.json')))?.archived === true) continue;
      const file = await legacyFile(dir);
      if (file) {
        const ref = await makeRef('kimi-code', file, e.name, { project: wd.name }, options.modifiedSince);
        if (ref) yield ref;
      }
      if (options.includeSubagents === false) continue;
      const subRoot = join(dir, 'subagents');
      for (const a of await list(subRoot)) {
        if (!a.dir) continue;
        const subFile = await legacyFile(join(subRoot, a.name));
        if (!subFile) continue;
        const extra = { project: wd.name, parentSessionId: e.name, subagent: await kimiCliSubagent(join(subRoot, a.name), a.name) };
        const ref = await makeRef('kimi-code', subFile, `${e.name}:${a.name}`, extra, options.modifiedSince);
        if (ref) yield ref;
      }
    }
  }
}

/** `meta.json` beside a Kimi CLI subagent (`AgentInstanceRecord`: agent_id, subagent_type, description, launch_spec). */
async function kimiCliSubagent(dir: string, agentId: string): Promise<SubagentInfo> {
  const m = await readSidecar(join(dir, 'meta.json'));
  return defined({ agentId: str(m?.agent_id) ?? agentId, type: str(m?.subagent_type), description: str(m?.description) || undefined });
}

/** Agent ids under a Kimi CLI session's `subagents/` that have a `wire.jsonl`, whatever its size. */
export async function kimiCliSubagentLogs(sessionDir: string): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  const root = join(sessionDir, 'subagents');
  for (const a of await list(root)) if (a.dir && (await size(join(root, a.name, WIRE))) >= 0) out.add(a.name);
  return out;
}

/** The model a Kimi CLI subagent ran on, from its `meta.json` launch spec. */
export async function kimiCliSubagentModel(dir: string): Promise<string | undefined> {
  const m = await readSidecar(join(dir, 'meta.json'));
  const spec = obj(m?.launch_spec);
  return str(spec?.effective_model) ?? str(spec?.model_override);
}

/** What a path's place in either layout says about it. */
export interface KimiPlace {
  layout: 'kimi-code' | 'kimi-cli' | 'unknown';
  /** The session folder (holding state.json). */
  sessionDir?: string;
  sessionId?: string;
  /** The workspace or work dir folder name. */
  project?: string;
  /** For a subagent: its agent id. */
  agentId?: string;
  /** The data root (`.kimi-code` or `.kimi`). */
  root?: string;
}

export function kimiPlace(file: string): KimiPlace {
  const name = basename(file);
  const dir = dirname(file);
  if (name === WIRE && basename(dirname(dir)) === 'agents') {
    // <root>/sessions/<ws>/<sid>/agents/<agentId>/wire.jsonl
    const sessionDir = dirname(dirname(dir));
    const agentId = basename(dir);
    return defined({
      layout: 'kimi-code' as const,
      sessionDir,
      sessionId: basename(sessionDir),
      project: basename(dirname(sessionDir)),
      agentId: agentId === 'main' ? undefined : agentId,
      root: dirname(dirname(dirname(sessionDir))),
    });
  }
  if ((name === WIRE || name === CONTEXT) && basename(dirname(dir)) === 'subagents') {
    // <share>/sessions/<md5>/<sid>/subagents/<agentId>/wire.jsonl
    const sessionDir = dirname(dirname(dir));
    return {
      layout: 'kimi-cli',
      sessionDir,
      sessionId: basename(sessionDir),
      project: basename(dirname(sessionDir)),
      agentId: basename(dir),
      root: dirname(dirname(dirname(sessionDir))),
    };
  }
  if (name === WIRE || name === CONTEXT) {
    // <share>/sessions/<md5>/<sid>/wire.jsonl
    return { layout: 'kimi-cli', sessionDir: dir, sessionId: basename(dir), project: basename(dirname(dir)), root: dirname(dirname(dirname(dir))) };
  }
  if (name.endsWith('.jsonl') && basename(dirname(dirname(file))) === 'sessions') {
    // <share>/sessions/<md5>/<sid>.jsonl, the oldest flat context file.
    return { layout: 'kimi-cli', sessionId: name.slice(0, -'.jsonl'.length), project: basename(dir), root: dirname(dirname(dir)) };
  }
  return { layout: 'unknown' };
}

export async function kimiRefFor(file: string): Promise<SessionRef> {
  const p = kimiPlace(file);
  if (p.layout === 'unknown' || !p.sessionId) return refAt('kimi-code', file, basename(file).replace(/\.jsonl$/, ''), {});
  if (p.agentId === undefined) return refAt('kimi-code', file, p.sessionId, defined({ project: p.project }));
  const subagent =
    p.layout === 'kimi-code'
      ? kimiCodeSubagent(p.sessionDir ? await readSidecar(join(p.sessionDir, 'state.json')) : undefined, p.agentId)
      : await kimiCliSubagent(dirname(file), p.agentId);
  return refAt('kimi-code', file, `${p.sessionId}:${p.agentId}`, defined({ project: p.project, parentSessionId: p.sessionId, subagent }));
}

/**
 * The work dir of each Kimi CLI session folder, from `kimi.json`
 * (`work_dirs: [{path, kaos}]`; the folder is the MD5 hex of the path,
 * prefixed `<kaos>_` when the KAOS is not "local").
 */
const workDirs = memoJsonDoc((doc) => {
  const out = new Map<string, string>();
  if (!('value' in doc)) return out;
  for (const w of arr(obj(doc.value)?.work_dirs) ?? []) {
    const path = str(obj(w)?.path);
    if (!path) continue;
    const kaos = str(obj(w)?.kaos) ?? 'local';
    const md5 = createHash('md5').update(path, 'utf8').digest('hex');
    out.set(kaos === 'local' ? md5 : `${kaos}_${md5}`, path);
  }
  return out;
});

export async function kimiCliWorkDir(root: string, project: string): Promise<string | undefined> {
  return (await workDirs(join(root, 'kimi.json')))?.get(project);
}

export const kimiClaims = (path: string): boolean =>
  /[\\/]\.kimi-code[\\/]sessions[\\/]/.test(path) ||
  /[\\/]\.kimi[\\/]sessions[\\/]/.test(path) ||
  /[\\/]kimi-desktop[\\/]daimon-share[\\/]daimon[\\/]runtime[\\/]kimi-code[\\/]home[\\/]sessions[\\/]/.test(path);

/**
 * Bare files elsewhere, by the first line: the wire header both versions
 * write (`{"type": "metadata", "protocol_version": ...}`; Python's
 * `json.dumps` puts a space after each colon and comma), a Kimi CLI wire
 * record from before the header (`{"timestamp": <seconds>, "message":
 * {"type": ...`), or a Kimi CLI context file, whose first line is one of
 * its own bookkeeping roles (`_system_prompt`, `_checkpoint`, `_usage`).
 * No other supported agent opens a file with any of these.
 */
export const kimiSniff = (head: string): boolean => {
  const first = head.split('\n').find((l) => l.trim()) ?? '';
  return (
    /^\s*\{\s*"type"\s*:\s*"metadata"\s*,\s*"protocol_version"\s*:/.test(first) ||
    /^\s*\{\s*"timestamp"\s*:\s*[\d.]+\s*,\s*"message"\s*:\s*\{\s*"type"\s*:/.test(first) ||
    /^\s*\{\s*"role"\s*:\s*"_(system_prompt|checkpoint|usage)"/.test(first)
  );
};
