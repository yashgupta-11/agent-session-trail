import { stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, homeOf, list, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';

export const MESSAGES = 'messages.jsonl';
export const META = 'meta.json';
const FOLDER = /^session_\d{8}_\d{6}_(.+)$/;

export async function* findVibe(options: FindOptions): AsyncGenerator<SessionRef> {
  const home = homeOf(options);
  const override = options.vibeHome ?? envValue(options, 'VIBE_HOME');
  const vibeHome = override === '~' ? home : override?.startsWith('~/') ? join(home, override.slice(2)) : override;
  const root = resolve(options.vibeSessionDir ?? join(vibeHome ?? join(home, '.vibe'), 'logs', 'session'));
  for (const entry of await list(root)) {
    // Unified session logs are nested below their own directory; old flat
    // files have no paired metadata. Neither is part of the 2.x format.
    if (!entry.dir || (!FOLDER.test(entry.name) && options.vibeSessionDir === undefined)) continue;
    const dir = join(root, entry.name);
    const pair = await list(dir);
    if (!pair.some((e) => e.file && e.name === MESSAGES) || !pair.some((e) => e.file && e.name === META)) continue;
    const ref = await vibeRefFor(dir);
    if (!options.modifiedSince || Date.parse(ref.modifiedAt) >= options.modifiedSince.getTime()) yield ref;
  }
}

export async function vibeRefFor(path: string): Promise<SessionRef> {
  const absolute = resolve(path);
  const dir = basename(absolute) === MESSAGES || basename(absolute) === META ? dirname(absolute) : absolute;
  const id = FOLDER.exec(basename(dir))?.[1] ?? basename(dir);
  const ref = await refAt('mistral-vibe', join(dir, MESSAGES), id, {});
  const metadata = await stat(join(dir, META)).catch(() => undefined);
  if (metadata && metadata.mtimeMs > Date.parse(ref.modifiedAt)) ref.modifiedAt = metadata.mtime.toISOString();
  return ref;
}

export function vibeClaims(path: string): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const last = parts.at(-1);
  const folder = last === MESSAGES || last === META ? parts.at(-2) : last;
  return folder !== undefined && FOLDER.test(folder);
}
