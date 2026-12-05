# Changelog

All notable changes to this package are listed here, newest first. Versions follow [Semantic Versioning](https://semver.org/). While the version is 0.x, a release that breaks the public API or the event schema raises the minor version (0.1 to 0.2) and says so under "Breaking"; fixes and additions raise the patch version.

## 0.1.0 (2026-12-05)

First release.

- Reads session histories of Claude Code, Codex CLI, Gemini CLI, Qwen Code, OpenCode, Kilo (current and the legacy Kilo Code extension), Cline, Roo Code, GitHub Copilot CLI, Continue, Goose and Cursor into one versioned schema (`SCHEMA_VERSION` 1).
- `findSessions`, `readEvents`, `readSession`, `peekSession`, `collectUsage`, `UsageAggregator`, `runDoctor` and the adapter interface.
- Token cost from a pinned LiteLLM price list plus sourced overrides; no network at runtime.
- `agent-session-trail` CLI: `list`, `show`, `stats`, `doctor` (with `--strict` and `--redact`).
- Requires Node 22.13 or later.
