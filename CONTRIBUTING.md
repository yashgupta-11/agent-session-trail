# Contributing

Contributions of three kinds help most: a new agent adapter, a fix when an agent changes its format, and a report from someone who runs an agent this library has only read from source. Send issues and pull requests to https://github.com/yashgupta-11/agent-session-trail.

## Setup

```
npm install        # installs TypeScript and builds dist/ through the prepare script
npm run build      # runs tsc -p tsconfig.json
npm run typecheck  # type-checks src and test without writing files
npm test           # compiles src and test, runs every test with node --test
npm run doctor     # runs node dist/cli.js doctor
```

Requires Node 22.13 or later. Tests that build SQLite fixtures are skipped on a Node without `node:sqlite`. CI runs on Node 22, 24 and 26 on Linux, macOS and Windows, plus Node 22.13.0 and 22.12.0 on Linux. A pull request needs every job green, and every change in behaviour comes with a test.

## Fixtures are synthetic

Every fixture in `test/fixtures/` is written by hand. Never commit a real transcript, not even a short excerpt, and never commit real paths, user names, repository names, keys, tokens, email addresses or prompts. Session files hold private code, secrets and conversations, often without their owner noticing.

When a real file shows a new shape:

1. Survey it by structure only: record types, key names, value types and counts. A short script that prints `Object.keys()` per record type is enough. Do not paste values.
2. Write a new fixture by hand with that structure and made-up values: `/work/demo` for paths, `Add a health check` for prompts, round numbers for tokens, fixed UUIDs such as `11111111-1111-4111-8111-111111111111`.
3. SQLite fixtures are `.sql` text files (schema plus `INSERT` statements) built into a temporary folder at test time with `buildDb`. Never commit a database file.

Tests point default locations at a home folder that does not exist (`NO_HOME` in `test/helpers.ts`) and remove the agents' location variables from the environment, so local history never enters them. Keep new tests that way.

## Reporting a format change

Run `npx agent-session-trail doctor --redact`. Its output lists unknown record types and field names per agent version without message content. `--redact` replaces every file path with the agent name and a short hash. Paste that output into an issue with the agent's name and version. That is enough to start a fix. Do not attach session files.

## Adding an agent

Pull requests that add support for one more agent are welcome. Read "Adding an agent" in [README.md](README.md) first. A pull request contains:

- One adapter file and one catalogue file under `src/adapters/`, registered in `src/adapters/registry.ts`.
- A header comment in the adapter that names where the format was learned (the agent's source at a commit, its documentation, or another parser), the token usage rule with its source, the `dedupeKey`, and every inference, marked "Inference".
- Usage mapped to the shared rule: `input` excludes cache reads and writes, `output` includes reasoning, `cost` only when the agent recorded dollars.
- Never throw on content: anything not understood becomes an `unknown` event with its raw data.
- Synthetic fixtures and tests: discovery, every record type the catalogue lists, the usage rule, a drift fixture under `test/fixtures/drift/` that `doctor` must report, and bare-path detection against every other agent's fixtures.
- An entry in the README tables, with the verification status stated as it is.

## Changing usage or cost

Changes to an adapter's usage path, `src/usage.ts`, `src/stats.ts` or prices must keep results identical across sequential reads, worker threads and the cache. The tests in `test/usage-cost.test.ts` check this on fixtures. Prices come from `node scripts/update-prices.mjs` (LiteLLM at a pinned commit). A price LiteLLM lacks goes in `src/pricing-overrides.ts` with the provider page it came from and the date, never an estimate.

## Style

- TypeScript, ESM, strict types, no runtime dependencies.
- Comments explain why, at length when the reason is not obvious from the code: which upstream file a rule comes from, what breaks without it.
- Plain prose in documentation and messages.

Contributors follow the code of conduct in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) (Contributor Covenant 3.0).

