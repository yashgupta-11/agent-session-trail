import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { homeOf, list, makeRef, refAt, visitOnce } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef, SubagentInfo } from '../schema.js';
import { defined, num, obj, str, tryJson } from '../util.js';

/** The Claude Code config directories that would be searched, existing or not. */
export function claudeDirs(options: Pick<FindOptions, 'claudeDirs' | 'env' | 'home'> = {}): string[] {
  if (options.claudeDirs) return [...options.claudeDirs];
  const env = options.env ?? process.env;
  const fromEnv = env.CLAUDE_CONFIG_DIR;
  if (fromEnv && fromEnv.trim()) return fromEnv.split(',').map((s) => s.trim()).filter(Boolean);
  const home = homeOf(options);
  return [join(home, '.config', 'claude'), join(home, '.claude')];
}

/** `<config>/projects/<project>/<session>.jsonl` and the subagent transcripts beside them. */
export async function* findClaudeCode(options: FindOptions): AsyncGenerator<SessionRef> {
  const seen = new Set<string>();
  const roots = new Set<string>();
  // Real paths of the project folders already walked. People link a project
  // folder under a second name (a renamed repository, a folder kept on
  // another disk), and a link beside its own target, or two links to one
  // folder, would otherwise list every session in it twice: `list` and
  // `doctor` would show and count each twice (stats would not, the calls
  // share their keys). The first name in sorted order is the one kept.
  const projectsSeen = new Set<string>();
  for (const root of claudeDirs(options)) {
    // ~/.config/claude is often a link to ~/.claude: search each real folder once.
    const real = await realpath(root).catch(() => root);
    if (roots.has(real)) continue;
    roots.add(real);
    const projects = join(root, 'projects');
    for (const p of await list(projects)) {
      if (!p.dir) continue;
      const projectDir = join(projects, p.name);
      if (!(await visitOnce(projectDir, projectsSeen))) continue;
      for (const e of await list(projectDir)) {
        if (e.file && e.name.endsWith('.jsonl')) {
          const file = join(projectDir, e.name);
          if (seen.has(file)) continue;
          seen.add(file);
          const ref = await makeRef('claude-code', file, e.name.slice(0, -6), { project: p.name }, options.modifiedSince);
          if (ref) yield ref;
        } else if (e.dir && options.includeSubagents !== false) {
          yield* subagents(join(projectDir, e.name, 'subagents'), e.name, p.name, options.modifiedSince, new Set());
        }
      }
    }
  }
}

/** `<session>/subagents/agent-<id>.jsonl`, also nested (workflows/<run>/agent-<id>.jsonl). */
async function* subagents(dir: string, parentSessionId: string, project: string, since: Date | undefined, seen: Set<string>): AsyncGenerator<SessionRef> {
  if (!(await visitOnce(dir, seen))) return;
  for (const e of await list(dir)) {
    const path = join(dir, e.name);
    if (e.dir) {
      yield* subagents(path, parentSessionId, project, since, seen);
      continue;
    }
    if (!e.file || !e.name.startsWith('agent-') || !e.name.endsWith('.jsonl')) continue;
    const stem = e.name.slice(0, -6);
    const subagent: SubagentInfo = { agentId: stem.slice('agent-'.length), ...(await sidecar(join(dir, stem + '.meta.json'))) };
    const ref = await makeRef('claude-code', path, stem, { project, parentSessionId, subagent }, since);
    if (ref) yield ref;
  }
}

/** The small `agent-<id>.meta.json` written next to a subagent transcript. */
async function sidecar(file: string): Promise<Partial<SubagentInfo>> {
  try {
    const text = await readFile(file, 'utf8');
    if (text.length > 1_000_000) return {};
    const m = obj(tryJson(text));
    if (!m) return {};
    return defined({
      type: str(m.agentType),
      description: str(m.description),
      parentToolCallId: str(m.toolUseId),
      depth: num(m.spawnDepth),
    });
  } catch {
    return {};
  }
}

/** A ref for a transcript path given directly; subagent links come from the folder layout. */
export async function claudeRefFor(file: string): Promise<SessionRef> {
  const stem = basename(file).replace(/\.jsonl$/, '');
  const parts = dirname(file).split(/[\\/]/);
  const subIdx = parts.lastIndexOf('subagents');
  if (stem.startsWith('agent-') && subIdx > 0) {
    // <project>/<session>/subagents[/workflows/<run>]/agent-<id>.jsonl
    const parentSessionId = parts[subIdx - 1]!;
    const project = parts[subIdx - 2];
    const subagent: SubagentInfo = { agentId: stem.slice('agent-'.length), ...(await sidecar(join(dirname(file), stem + '.meta.json'))) };
    return refAt('claude-code', file, stem, { parentSessionId, subagent, ...(project ? { project } : {}) });
  }
  const project = parts.at(-1);
  return refAt('claude-code', file, stem, project ? { project } : {});
}
