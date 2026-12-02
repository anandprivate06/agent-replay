# Security policy

## Supported versions

Security fixes go to the latest released minor version only (currently 0.1.x).

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private vulnerability reporting (Security tab, then "Report a vulnerability") on this repository, or contact the maintainer at hello@vexlari.tech. Include steps to reproduce and the impact. We aim to acknowledge reports within 7 days.

## Data handling and threat model

- **Cassettes contain real traffic:** prompts, model outputs, tool arguments and results. Treat them like source code that may contain sensitive data, and review them before committing.
- **Redaction is on by default and best-effort.** It covers sensitive headers (`authorization`, `x-api-key`, cookies and others), common secret query parameters, credentials in URLs, and regex patterns for common key formats. It runs before anything is written. Pattern-based redaction can miss secrets in unusual formats. Add `paths`, `patterns` or a `hook` for your own data. PII patterns are opt-in (`PII_PATTERNS`).
- **Writes:** cassette names are sanitised into relative paths (no `..` or absolute segments) under the directory you configure. Files are written atomically.
- **Replay never touches the network.** In `replay` mode an unmatched request throws instead of falling through to a live call. Use replay mode in CI (it is the default when `CI` is set).
- **Global patching:** `installFetch()` and `freeze` modify `globalThis.fetch`, `Date`, `Math.random` and `crypto.randomUUID` until `close()`. Always close cassettes (`withCassette` and `useCassette` do this for you).
- **Loading cassettes:** loaded cassettes are validated against the format. Response bodies are returned to your code as recorded, so only replay cassettes you trust.
- **No telemetry.** agent-replay makes no network calls of its own.
