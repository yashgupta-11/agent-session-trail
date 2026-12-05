# Changelog

All notable changes to this package are listed here, newest first. Versions follow [Semantic Versioning](https://semver.org/). While the version is 0.x, a release that breaks the public API or the event schema raises the minor version (0.1 to 0.2) and says so under "Breaking"; fixes and additions raise the patch version.

## 0.1.1 (2026-12-05)

### Fixed

- Codex: a rollout that holds its history by reference (`history_base` in its session metadata, written for forks and reverted threads) was read as its own records only, with the history it continues missing. The referenced rollouts are now read up to the reference point, a chain of forks included, and their records come before the rollout's own, marked with the new optional event field `inheritedFrom`. Records are cut by record number where the lines carry one, else by byte offset. Inherited records give no usage events, so usage totals do not change. A referenced rollout that is missing, compressed, too short, has a gap or forms a loop gives one `read_error` unknown event saying why, and the rollout is read with its own records only; `doctor` reports these in a note (`historyNotRead`), not as drift.
- Claude Code: `requestSessionId` on assistant records (written by recent Claude Code versions) is a known field, so `doctor --strict` no longer reports it as drift.

### Changed

- npm keywords name every supported agent.

## 0.1.0 (2026-12-05)

First release.

- Reads session histories of Claude Code, Codex CLI, Gemini CLI, Qwen Code, OpenCode, Kilo (current and the legacy Kilo Code extension), Cline, Roo Code, GitHub Copilot CLI, Continue, Goose and Cursor into one versioned schema (`SCHEMA_VERSION` 1).
- `findSessions`, `readEvents`, `readSession`, `peekSession`, `collectUsage`, `UsageAggregator`, `runDoctor` and the adapter interface.
- Token cost from a pinned LiteLLM price list plus sourced overrides; no network at runtime.
- `agent-session-trail` CLI: `list`, `show`, `stats`, `doctor` (with `--strict` and `--redact`).
- Requires Node 22.13 or later.
