# Good first issues

Each item can be done in a day or two without deep knowledge of the codebase. Comment on the matching GitHub issue before you start (or open one, copying the text below). Tests must stay offline; see `test/fake-agent.ts`.

---

### 1. `agent-replay prune <cassette>`: drop interactions by index

**Context:** After a prompt change, people want to drop a few stale interactions without re-recording everything.
**Acceptance criteria:** `prune <file> --drop 2,5` removes those interactions, renumbers `id`s, validates, and writes atomically. `--dry-run` prints what would change. Tests are in `test/freeze-testing-cli.test.ts`.
**Pointers:** `src/cli.ts`, `src/cassette.ts` (`writeCassette`).

### 2. `inspect --filter tool|http`

**Context:** Long agent runs make `inspect` output noisy.
**Acceptance criteria:** `--filter tool` or `--filter http` limits the listing and the `--bodies` section. Header counts stay the totals. Add tests.
**Pointers:** `src/inspect.ts` (`formatInspect`), `src/cli.ts`.

### 3. Anthropic-style usage in `inspect` totals for cache tokens

**Context:** `inspect` reads `input_tokens` and `output_tokens` but ignores `cache_read_input_tokens` and `cache_creation_input_tokens`.
**Acceptance criteria:** show cache tokens when present, in both the per-row tag and the totals. Unit test with a hand-written cassette.
**Pointers:** `src/inspect.ts` (`llmInfo`).

### 4. Mismatch explanation for non-JSON bodies

**Context:** For text bodies the error only says "bodies differ".
**Acceptance criteria:** show the first differing line, or a 60-character window around the first differing character. Add a test in `test/match-redact.test.ts`.
**Pointers:** `src/match.ts` (`explainMismatch`).

### 5. Mismatch explanation for tool calls

**Context:** Unmatched tool calls don't say which arg differs from the closest recording.
**Acceptance criteria:** reuse `jsonDiff` to list up to 5 differing arg paths against the first recorded call with the same name. Add a test.
**Pointers:** `src/session.ts` (`callTool`), `src/json.ts` (`jsonDiff`).

### 6. `AGENT_REPLAY_DIR` env var

**Context:** Monorepos want one cassette directory without passing `dir` everywhere.
**Acceptance criteria:** when `dir` is not given, use `AGENT_REPLAY_DIR` (relative paths resolve from `process.cwd()`). Explicit `dir` or `path` still win. Document it in the README options table and add a test.
**Pointers:** `src/session.ts` (`cassettePath`, `openCassette`).

### 7. Jest example and test

**Context:** `useCassette` is designed to work with jest globals, but only vitest is tested.
**Acceptance criteria:** add `examples/jest/` with a minimal jest config and test that uses `useCassette`, plus a CI job that runs it. No changes to the main test suite.
**Pointers:** `src/testing.ts`, `.github/workflows/ci.yml`.

### 8. `node:test` helper

**Context:** `node:test` users must call `withCassette` by hand.
**Acceptance criteria:** add an `agent-replay/node-test` entry that wires `before`/`after`/`beforeEach`/`afterEach` from `node:test` (like `src/vitest.ts`), an `exports` entry, and a test run with `node --test`.
**Pointers:** `src/vitest.ts`, `package.json` `exports`.

### 9. Redact response JSON paths separately from request paths

**Context:** `redact.paths` applies to every body. Some users only want response fields redacted.
**Acceptance criteria:** add `requestPaths` and `responsePaths` alongside `paths`, and make sure incoming-request redaction uses `paths` plus `requestPaths`. Add tests that still replay correctly.
**Pointers:** `src/redact.ts`.

### 10. `diff` alignment by request target instead of position

**Context:** Inserting one interaction early makes every later one show as changed.
**Acceptance criteria:** add `--align target`, which pairs interactions by method+URL or tool name in order (LCS over keys) before diffing. Default behaviour stays the same. Add tests.
**Pointers:** `src/inspect.ts` (`diffCassettes`).

### 11. Warn on large cassettes

**Context:** Accidentally recording big binary responses bloats repos.
**Acceptance criteria:** add a `maxBodyBytes` option (default unset). When set, `close()` throws if any stored body is larger, and the message names the interaction. Document it and add a test.
**Pointers:** `src/session.ts` (`close`).

### 12. More secret patterns, each with a test

**Context:** `SECRET_PATTERNS` covers a handful of formats.
**Acceptance criteria:** add patterns for 2 or 3 widely used token formats that have documented, stable prefixes. Each one needs a positive and a negative test (no false positive on ordinary text).
**Pointers:** `src/redact.ts`, `test/match-redact.test.ts`.

### 13. `inspect` totals per model

**Context:** Runs that mix models are hard to read.
**Acceptance criteria:** after the table, print one line per model with call count and input/output tokens. Add a test.
**Pointers:** `src/inspect.ts`.
