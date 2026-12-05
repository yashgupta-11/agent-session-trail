/**
 * Worker thread for `usageOf`: receives one SessionRef at a time, reads it
 * with the same `readEvents` the main thread would use, and posts back its
 * usage events in compact form. Holding no state between refs keeps the
 * result identical to a sequential read.
 */
import { parentPort } from 'node:worker_threads';
import type { SessionRef } from './schema.js';
import { readUsageChecked } from './usage.js';
import { quietSqliteWarning } from './warnings.js';

// Each worker thread loads node:sqlite on its own, so Node 22 would print its
// experimental warning once per thread (see warnings.ts).
quietSqliteWarning();

parentPort?.on('message', (ref: SessionRef) => {
  readUsageChecked(ref).then(
    (r) => parentPort?.postMessage({ list: r.list, failure: r.failure }),
    // readEvents never throws on content. If something else fails, say so: the
    // main thread then reads this ref itself rather than count it as empty.
    (err: unknown) => parentPort?.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
});
