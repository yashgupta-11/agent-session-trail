import { dirname, join } from 'node:path';
import { pathsFingerprint } from '../fsutil.js';
import { memoJsonDoc } from '../jsondoc.js';
import { arr, obj, str, type Obj } from '../util.js';
import type { FindOptions } from '../options.js';
import type { Adapter } from './types.js';
import {
  LEGACY_TASK_FILES,
  clineClaims,
  clinePaths,
  clineRefFor,
  clineSniff,
  findSdkSessions,
  findTaskFolders,
  isSdkRef,
  sdkSessionFiles,
  type TaskTreeConfig,
} from './cline-find.js';
import { readTaskFolder } from './cline-legacy.js';
import { readSdkSession } from './cline-sdk.js';

/**
 * Cline's legacy task folders: every VS Code-family editor's
 * `globalStorage/saoudrizwan.claude-dev`, plus the Cline data folder that
 * JetBrains and standalone hosts use for the same tree ($CLINE_DATA_DIR, else
 * $CLINE_DIR/data, else ~/.cline/data: legacy-state-reader.ts `resolveDataDir`).
 */
export const CLINE_TASKS: TaskTreeConfig = {
  agent: 'cline',
  extensionId: 'saoudrizwan.claude-dev',
  extraRoots: (options: FindOptions) => [clinePaths(options).data],
  historyFile: join('state', 'taskHistory.json'),
};

/**
 * Cline (cline/cline): legacy task folders and SDK sessions. See
 * cline-find.ts for where each lives, cline-legacy.ts and cline-sdk.ts for
 * how each is read and how usage is normalised.
 */
export const cline: Adapter = {
  agent: 'cline',
  async *find(options) {
    yield* findTaskFolders(CLINE_TASKS, options);
    yield* findSdkSessions(options);
  },
  refFor: clineRefFor,
  read: (ref, ctx) => (isSdkRef(ref) ? readSdkSession(ref, ctx) : readTaskFolder(CLINE_TASKS, ref, ctx)),
  claims: clineClaims,
  sniff: clineSniff,
  /**
   * Every file that feeds the session's events. The task index
   * (taskHistory.json) is shared by every task and rewritten on each save, so
   * its stats would make every task look changed; but this task's `modelId`
   * and `apiProvider` in it decide the usage model and whether `tokensIn`
   * includes cache (for tasks with no model_usage or modelInfo). So only those
   * two values join the fingerprint, read from an index parsed once per change.
   */
  fingerprint: async (ref) => {
    if (isSdkRef(ref)) {
      const f = sdkSessionFiles(ref.file);
      return pathsFingerprint([ref.file, f.manifest, ...(f.compaction ? [f.compaction] : [])]);
    }
    const files = await pathsFingerprint(LEGACY_TASK_FILES.map((n) => join(ref.file, n)));
    if (files === undefined) return undefined;
    const item = (await taskIndex(join(dirname(dirname(ref.file)), CLINE_TASKS.historyFile)))?.get(ref.id);
    // The index's own mtime stays out of `newestMs`: its two values are in
    // the key themselves, so a rewrite of the index is seen by value.
    return { key: `${files.key}|${JSON.stringify([str(item?.modelId) ?? null, str(item?.apiProvider) ?? null])}`, newestMs: files.newestMs };
  },
};


/**
 * Task index items by id, parsed once per size and mtime of the index file
 * once it has settled (`memoJsonDoc`: Cline rewrites this file on every save,
 * often twice within one tick of the file system's clock and with the same
 * size, so a copy keyed on size and mtime alone could be the older one).
 */
const taskIndex = memoJsonDoc((doc): Map<string, Obj> => {
  const byId = new Map<string, Obj>();
  if ('value' in doc) {
    for (const v of arr(doc.value) ?? []) {
      const o = obj(v);
      const id = str(o?.id);
      if (o && id) byId.set(id, o);
    }
  }
  return byId;
});
