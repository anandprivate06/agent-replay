# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-01

### Added

- Cassette format version 1 (JSON) with a published JSON Schema (`schema/cassette.v1.schema.json`) and a matching structural validator. It records HTTP interactions (request, response or network error, timing) and tool calls (name, args, result or error, timing).
- `openCassette` / `withCassette` with `record`, `replay` (unmatched requests throw, and throw again on close) and `auto` (replay what matches, record and append the rest) modes. Mode can be overridden with `AGENT_REPLAY_MODE`. When `CI` is set the default is `replay`.
- `fetch` interception, both as an explicit `cassette.fetch` and by patching the global with `installFetch()`. Binary bodies are stored as base64; SSE streams are stored whole and replayed as a stream.
- `wrapTool` to record and replay arbitrary async or sync tool functions, including errors with `name`, `message` and `code`.
- Request matching: `normalized` (default) or `exact`, ignored body paths and query params, required headers, a custom matcher, `allowReuse`, and explanations that point to the closest recorded request.
- Redaction hooks: default sensitive headers and query params, secret patterns, JSON paths, custom patterns, opt-in PII patterns, and a final hook. Applied before storage and when matching.
- Deterministic replay: frozen time (with optional tick), seeded `crypto.randomUUID` (global and `node:crypto`) and `Math.random`. Values are stored in the cassette and reused on replay. Live calls being recorded see real values.
- Test helpers: `useCassette` (jest or vitest globals, plus `agent-replay/vitest`) with suite or per-test scope.
- CLI: `agent-replay inspect`, `diff` and `validate`.
