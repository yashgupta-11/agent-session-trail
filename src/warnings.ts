/**
 * Silences Node's "SQLite is an experimental feature" warning for the CLI
 * and the usage worker threads, and nothing else.
 *
 * Node 22.13 and later 22.x releases print an ExperimentalWarning to stderr
 * the first time `node:sqlite` is loaded, and each worker thread loads it
 * again, so `stats` printed it once per thread. People read it as an error
 * from this tool. The library itself does not call this: a program that
 * imports the library owns its own process and decides what warnings it
 * wants. The CLI and the worker threads are processes and threads this
 * package starts, so they filter that one message. Every other warning,
 * including other experimental features, still prints.
 */
export function quietSqliteWarning(): void {
  const emit = process.emitWarning;
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    const type =
      warning instanceof Error
        ? warning.name
        : typeof rest[0] === 'string'
          ? rest[0]
          : (rest[0] as { type?: unknown } | undefined)?.type;
    const message = warning instanceof Error ? warning.message : String(warning);
    if (type === 'ExperimentalWarning' && /^SQLite\b/.test(message)) return;
    (emit as (...args: unknown[]) => void).apply(process, [warning, ...rest]);
  };
  process.emitWarning = filtered as typeof process.emitWarning;
}
