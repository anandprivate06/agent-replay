# Contributing to agent-replay

Thanks for helping! Bug reports, docs fixes and code are all welcome.

## Setup

```bash
git clone <your fork>
cd agent-replay
npm ci
npm test          # vitest, fully offline (fake LLM + fake tools)
npm run lint      # eslint
npm run typecheck # tsc --noEmit, strict
npm run build     # emits dist/
node examples/weather-agent.mjs   # replays the committed example cassette
```

You need Node.js 20 or newer.

## Ground rules

- **Tests run offline.** No API keys and no network. Use the fake LLM and agent loop in `test/fake-agent.ts`, and pass `noNetwork` as `fetch` in replay tests to prove nothing leaves the process.
- **No runtime dependencies.** Today there are none; `vitest` is an optional peer used only by `agent-replay/vitest`. Discuss before adding one.
- **Format changes:** anything that changes the cassette JSON must update `schema/cassette.v1.schema.json`, the structural validator (`validateCassette` in `src/cassette.ts`) and the schema test in `test/agent.test.ts`. Breaking changes need a new format version.
- **Redaction** must keep applying before storage *and* to incoming requests before matching.
- Add or update tests for behaviour changes and add an entry to `CHANGELOG.md` under "Unreleased".

## Code map

| Path | What it does |
|---|---|
| `src/cassette.ts` | Types, validation, read/write, file naming |
| `src/session.ts` | `Cassette`: modes, fetch interception, tool wrapping, close/save |
| `src/match.ts` | Request/tool matching and mismatch explanations |
| `src/redact.ts` | Redaction defaults and `Redactor` |
| `src/freeze.ts` | Frozen time, seeded ids and randomness |
| `src/testing.ts`, `src/vitest.ts` | `useCassette` helpers |
| `src/inspect.ts`, `src/cli.ts` | `inspect`, `diff`, `validate` |
| `schema/` | Published JSON Schema |

## Commits and PRs

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Keep each PR focused on one logical change. CI (lint, typecheck, tests on Node 20 and 22) must pass.

Starter tasks are in [docs/good-first-issues.md](docs/good-first-issues.md).

By contributing you agree that your contributions are licensed under Apache-2.0 and that you'll follow the [Code of Conduct](CODE_OF_CONDUCT.md).
