/**
 * Path rewriting for `doctor` output, so a report can be read or shared
 * without the paths in it giving away who ran it.
 *
 * Paths reach a doctor report in two places: `invalidLines[].file` (the
 * session file, folder or database a bad record came from) and the free-text
 * `detail` of a read error, where the operating system or SQLite quotes the
 * path it failed on. Those paths hold the account name and, for Claude Code,
 * the encoded project folder (`-Users-<name>-<client>-<repo>`), so a report
 * pasted into a public issue as it stands publishes both.
 *
 * Two levels:
 * - `home`: the home folder is written as `~`. The default for doctor's text
 *   output, which is read by the person who ran it. JSON output keeps full
 *   paths, because programs that consume it need paths they can open.
 * - `redact`: every path is replaced by the agent's name and a short hash
 *   (`claude-code:3f9a0c1d`), in text and JSON alike. The same path gets the
 *   same token within one report, so "these three bad lines are in one file"
 *   survives. The hash is salted with a value made fresh for each run:
 *   without a salt, a guessable path (the default location of an agent's
 *   database under a common account name) could be confirmed by hashing
 *   guesses, and nothing needs tokens to match across reports.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DoctorReport } from './doctor.js';

export type PathMode = 'full' | 'home' | 'redact';

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A path written unquoted: it starts at the beginning of the text or after
 * whitespace, `(` or `=`, with a POSIX root, `~/`, a drive letter or a UNC
 * prefix, and runs to the next whitespace or delimiter. Unquoted paths with
 * spaces are cut at the space; error messages from Node quote their paths,
 * which the quoted pattern below handles whole.
 */
const BARE_PATH = /(^|[\s(=])((?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/)[^\s'"()<>,;]+)/g;
/** A path in single or double quotes, spaces included. */
const QUOTED_PATH = /(['"])((?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/)[^'"]*)\1/g;

export class PathRewriter {
  private readonly salt = randomBytes(16);
  private readonly tokens = new Map<string, string>();
  private readonly homeRe: RegExp | undefined;

  constructor(
    readonly mode: PathMode,
    home: string | undefined,
  ) {
    // A home of "/" (or none) would turn every path into "~...": skip it.
    const h = home?.replace(/[\\/]+$/, '');
    if (h && h.length > 1) {
      // The home folder only where a whole path segment ends: /home/al must
      // not shorten /home/alice. Windows paths compare without case.
      this.homeRe = new RegExp(`${escapeRe(h)}(?=$|[\\\\/'"\\s:)])`, process.platform === 'win32' ? 'gi' : 'g');
    }
  }

  /** The token that stands for `path` in redacted output. */
  token(agent: string, path: string): string {
    const key = `${agent}\0${path}`;
    let t = this.tokens.get(key);
    if (!t) {
      t = `${agent}:${createHash('sha256').update(this.salt).update(path).digest('hex').slice(0, 8)}`;
      this.tokens.set(key, t);
    }
    return t;
  }

  /** A path field (a whole path). */
  path(agent: string, p: string): string {
    if (this.mode === 'redact') return this.token(agent, p);
    if (this.mode === 'home') return this.text(agent, p, []);
    return p;
  }

  /**
   * Free text that may contain paths. `known` are paths this text is likely
   * to quote (the file the line came from): they are replaced first and
   * whole, so a path with spaces in it, or a file inside a session folder,
   * keeps a token for the session plus its own short name.
   */
  text(agent: string, s: string, known: readonly string[]): string {
    if (this.mode === 'full') return s;
    if (this.mode === 'home') return this.homeRe ? s.replace(this.homeRe, '~') : s;
    let out = s;
    for (const k of [...known].sort((a, b) => b.length - a.length)) if (k) out = out.split(k).join(this.token(agent, k));
    out = out.replace(QUOTED_PATH, (_m, q: string, p: string) => `${q}${this.token(agent, p)}${q}`);
    out = out.replace(BARE_PATH, (_m, lead: string, p: string) => `${lead}${this.token(agent, p)}`);
    return out;
  }
}

/**
 * A copy of `report` with every path rewritten for `mode`: the files and
 * details of invalid lines, the notes, and the record types and field names
 * (they are names, not paths, but one written by a future agent release
 * could hold a path, and a report shared with `--redact` must not carry it).
 */
export function rewriteReportPaths(report: DoctorReport, mode: PathMode, home: string | undefined): DoctorReport {
  if (mode === 'full') return report;
  const rw = new PathRewriter(mode, home);
  const copy = structuredClone(report);
  const keys = (agent: string, o: Record<string, number>): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(o)) {
      const nk = rw.text(agent, k, []);
      out[nk] = (out[nk] ?? 0) + v;
    }
    return out;
  };
  for (const a of copy.agents) {
    const files = a.invalidLines.map((l) => l.file);
    for (const l of a.invalidLines) {
      if (l.detail !== undefined) l.detail = rw.text(a.agent, l.detail, files);
      l.file = rw.path(a.agent, l.file);
    }
    a.notes = a.notes.map((n) => rw.text(a.agent, n, files));
    for (const v of a.versions) {
      v.unknownTypes = keys(a.agent, v.unknownTypes);
      v.unknownFields = keys(a.agent, v.unknownFields);
    }
  }
  return copy;
}
