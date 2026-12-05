#!/usr/bin/env node
/**
 * Runs the compiled tests (.test-build/test/*.test.js) with the Node that
 * runs this script. `node --test <folder>` and test globs behave differently
 * across Node releases, so the files are listed here and passed by
 * name. Used by `npm test` and by CI on every supported Node.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join('.test-build', 'test');
const files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => join(dir, f));
if (!files.length) {
  process.stderr.write(`no compiled tests in ${dir}\n`);
  process.exit(1);
}
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
