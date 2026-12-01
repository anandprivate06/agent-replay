# agent-replay

**Record an AI agent run once, then replay it in tests: same LLM responses, same tool results, no network, no API bill.** Like VCR, but it also records tool calls and can freeze time, ids and randomness so replays are deterministic.

> Package name `agent-replay`: npm name availability is `[to verify before publishing]`. Not yet published.

## Why

Agent tests are slow, flaky and cost money: every run calls a model, the model's answer varies, and tools hit real services. Mocking each SDK call by hand is tedious and drifts from reality. agent-replay sits at two seams every agent has:

- **HTTP** (`fetch`), which nearly every LLM SDK uses, so you don't mock SDKs one by one;
- **tool functions**, which you wrap once, so recorded results come back on replay without side effects.

Recordings are plain JSON "cassettes" you commit next to your tests and review in PRs.

## Install

```bash
npm install --save-dev agent-replay   # Node.js >= 20
```

Until it is published: clone, `npm ci && npm run build && npm link`.

## 60-second quickstart

```ts
// agent.test.ts (vitest)
import { describe, expect, it } from "vitest";
import { useCassette } from "agent-replay/vitest";
import OpenAI from "openai";
import { runMyAgent, searchDocs } from "../src/agent.js";

describe("support agent", () => {
  const tape = useCassette("support-agent", {
    match: { ignoreBodyPaths: ["metadata.request_id"] }, // fields that change every run
  });

  it("answers a refund question", async () => {
    const client = new OpenAI({ fetch: tape.fetch });            // or rely on the patched global fetch
    const search = tape.wrapTool("search_docs", searchDocs);    // recorded on first run, replayed after
    const answer = await runMyAgent({ client, tools: { search_docs: search } }, "How do refunds work?");
    expect(answer).toMatch(/refund/i);
  });
});
```

1. First run (`auto` mode, the local default): real calls happen and are saved to `__cassettes__/support-agent.cassette.json`. The `Authorization` header and common key formats are redacted before saving.
2. Every later run replays from the cassette: no network, no tool side effects, the same answer.
3. In CI (`CI` env var set) the default mode is `replay`, so a request that isn't in the cassette **fails the test** instead of silently calling the API.
4. Changed the prompt on purpose? Re-record: `AGENT_REPLAY_MODE=record npx vitest run`. Review the cassette diff with `npx agent-replay diff`.

A runnable, offline version is in [`examples/weather-agent.mjs`](examples/weather-agent.mjs) (`npm run build && node examples/weather-agent.mjs`).

## Modes

| Mode | Matching request in cassette | No matching request | On close |
|---|---|---|---|
| `record` | ignored | real call, recorded | overwrite cassette with this run |
| `replay` | replayed | **throws `UnmatchedRequestError`** | throws again if anything went unmatched (even if your agent swallowed the error) |
| `auto` | replayed | real call, recorded | append new interactions, keep the rest |

Mode precedence: `AGENT_REPLAY_MODE` env var > `mode` option > default (`replay` when `CI` is set, else `auto`). `replay` needs the cassette to exist (`CassetteNotFoundError` otherwise).

Each recorded interaction answers one request, matched in recorded order (first unused match), so an agent that asks the same thing twice gets the two recorded answers in order. Set `match.allowReuse: true` to let one recording answer repeated identical requests.

## API

### `openCassette(name, options)` / `withCassette(name, options, fn)`

```ts
import { openCassette, withCassette } from "agent-replay";

const cassette = await openCassette("my-run", { dir: "test/__cassettes__" });
cassette.installFetch();                 // optional: patch globalThis.fetch (restored on close)
const tool = cassette.wrapTool("lookup", lookup);
// ... run the agent with cassette.fetch / tool ...
await cassette.close();                  // saves, restores globals, throws on unmatched replays

// or, with automatic close:
const answer = await withCassette("my-run", {}, async (c) => runAgent(c.fetch));
```

Options:

| Option | Default | Meaning |
|---|---|---|
| `dir` | `__cassettes__` | Directory for `<name>.cassette.json` (names may contain `/` for folders) |
| `path` | | Explicit cassette file path |
| `mode` | see above | `record`, `replay`, `auto` |
| `match` | `{ mode: "normalized" }` | See [Matching](#matching) |
| `redact` | defaults on | See [Redaction](#redaction); `false` disables |
| `freeze` | off | See [Deterministic replay](#deterministic-replay) |
| `fetch` | `globalThis.fetch` | Real fetch used for live calls |
| `replayLatency` | `none` | `recorded` waits each interaction's recorded duration |
| `failOnUnused` | `false` | In replay, `close()` throws if recorded interactions were never used |

`Cassette` members: `fetch`, `wrapTool(name, fn)`, `installFetch()`, `close()`, `mode`, `path`, `stats` (`{ replayed, recorded, unmatched }`), `interactions`, `unused()`, `now()`, `uuid()`.

### Wrapping tools

```ts
const getWeather = cassette.wrapTool("get_weather", async ({ city }: { city: string }) => api.weather(city));
await getWeather({ city: "Paris" });
```

Records name, positional args, result (or error `name`/`message`/`code`) and timing. On replay the real function is **not** called; the recorded result is returned (after a JSON round trip), or a `ReplayedError` with the recorded `name`, `message` and `code` is thrown. Args and results must be JSON-serializable. A standalone `wrapTool(cassette, name, fn)` is exported too.

### Test-runner helpers

- **vitest**: `import { useCassette } from "agent-replay/vitest"`.
- **jest** (or vitest with `globals: true`): `import { useCassette } from "agent-replay"`, which uses the global hooks.
- **anything else** (`node:test`, plain scripts): `withCassette`, or pass hooks: `useCassette(name, { hooks: { beforeAll, afterAll, beforeEach, afterEach } })`.

`useCassette(name, options)` takes all cassette options plus:

- `scope`: `"suite"` (default; one cassette per `describe`, opened in `beforeAll`) or `"test"` (one per test, named `<name>/<test name>`).
- `installFetch`: patch `globalThis.fetch` while open (default `true`).

It returns `{ cassette, fetch, wrapTool }`, usable inside tests.

### Matching

```ts
match: {
  mode: "normalized",                     // or "exact"
  ignoreBodyPaths: ["metadata.request_id", "messages.*.id"],
  ignoreQueryParams: ["ts"],
  headers: ["x-model-version"],           // headers that must match (default: none)
  ignoreArgPaths: ["0.requestId"],        // for tool args
  custom: (incoming, recorded) => undefined, // return true/false to decide, undefined to fall back
  allowReuse: false,
}
```

- `normalized` (default): method is case-insensitive, query parameters are sorted, JSON bodies are compared structurally (key order ignored), other text bodies with whitespace collapsed.
- `exact`: method, full URL and body string must be identical. Works well with `freeze`.

When replay can't find a match, the error names the closest recorded request and the JSON paths that differ, e.g. `body differs at: messages.1.content (changed: "...Paris?" -> "...Oslo?")`.

### Redaction

On by default. Applied **before anything is written**, and to incoming requests before matching (so redacted recordings still match).

- Headers: `authorization`, `proxy-authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, `cookie`, `set-cookie`.
- URL query params: `key`, `api_key`, `apikey`, `access_token`, `token`, `sig`, `signature`; plus credentials in URLs.
- `SECRET_PATTERNS`: common key shapes (OpenAI/Anthropic-style `sk-…`, AWS access key ids, GitHub and Slack tokens, Google API keys, bearer tokens), applied to every stored string.

```ts
redact: {
  headers: ["x-tenant-token"],
  queryParams: ["session"],
  paths: ["user.email", "messages.*.content", "0.password"], // JSON bodies and tool args/results
  patterns: [/order-\d+/g, ...PII_PATTERNS],                  // PII_PATTERNS (emails, phone-like numbers) is opt-in
  replacement: "[REDACTED]",
  hook: (interaction) => interaction,                          // last word on what gets stored
}
```

Redaction is best-effort pattern matching. **Review cassettes before committing them**; they contain prompts and model outputs. The live caller always receives the real, unredacted response. The `hook` only shapes the stored copy and is not applied to incoming requests during matching; if it changes fields used for matching, mirror that with `ignoreBodyPaths` or `match.custom`.

### Deterministic replay

```ts
freeze: true  // = { time: true, ids: true, random: true }
freeze: { time: "2026-01-01T00:00:00Z", tickMs: 0, ids: true, random: true, seed: 7 }
```

- `time`: `Date.now()` and `new Date()` return a frozen time (advancing by `tickMs` per read). `true` uses the time stored in the cassette, or the current time for a new recording.
- `ids`: `crypto.randomUUID()` (global and `node:crypto`) returns a seeded sequence.
- `random`: `Math.random()` returns a seeded sequence.
- Time and seed are stored in the cassette (`meta.frozenTime`, `meta.seed`) and reused on replay, so ids and timestamps your agent puts into requests are identical and `match.mode: "exact"` works.
- Code running *inside* a live call being recorded (the real fetch, a real tool) sees real time and randomness, so work that only happens while recording doesn't shift the seeded sequences.
- Globals are restored on `close()`. Without patching globals, use `cassette.now()` and `cassette.uuid()`.

## Cassette format

Versioned JSON (`"version": 1`) with a JSON Schema at [`schema/cassette.v1.schema.json`](schema/cassette.v1.schema.json) (also exported as `agent-replay/schema/cassette.v1.schema.json`). Each interaction is either:

- `http`: `request` (method, url, headers, body, bodyEncoding), `response` (status, statusText, headers, body, bodyEncoding) or `error`, and `timing` (`startedAt`, `durationMs`);
- `tool`: `name`, `args`, `result` or `error`, and `timing`.

Bodies are UTF-8 text when they decode cleanly, else base64. Interactions are in call order, with `id` equal to the index. `content-encoding`/`content-length` headers are dropped because bodies are stored decoded.

## CLI

```
agent-replay inspect <cassette> [--bodies] [--max-body <n>] [--json]
agent-replay diff <a> <b> [--timing] [--ignore <path>]... [--json]
agent-replay validate <cassette>...
```

- `inspect` lists interactions with outcome, duration and, for LLM-shaped JSON responses, model and token usage.
- `diff` compares two cassettes interaction by interaction (JSON bodies compared structurally) and exits 1 when they differ. Timings are ignored unless `--timing` is set. Handy for reviewing a re-recording: `git show HEAD:path > /tmp/old.json && agent-replay diff /tmp/old.json path`.
- `validate` checks files against the format; exits 1 if any is invalid.

## Works with

Anything that makes HTTP calls through `fetch` and lets you pass a custom `fetch` or uses the global one: for example the official OpenAI and Anthropic TypeScript SDKs (`fetch` client option) and Vercel AI SDK providers (`fetch` option). Check your SDK's docs for its custom-fetch option. Clients built on `node:http`, `axios` or gRPC are not intercepted (see Limitations).

## Data handling

- No telemetry, no network calls of its own. In replay mode nothing leaves your machine.
- Cassettes are written only to the directory you choose, atomically (temp file + rename).
- Redaction defaults are described above; they are best-effort, not a guarantee.

## Limitations

- Only `fetch` is intercepted. `node:http`/`https`, `axios`, `undici.request`, WebSockets and gRPC are not (yet).
- Streaming responses (SSE) are recorded whole and replayed as one stream: content and order are preserved, chunk timing is not.
- Tool args/results must survive a JSON round trip (no class instances, `Date`s become strings, `undefined` results are omitted).
- Freezing patches globals (`Date`, `Math.random`, `crypto.randomUUID`); `Date()` called *without* `new` is not supported while frozen. Don't run frozen cassettes concurrently in the same process.
- Matching is per request; it doesn't model conversation state beyond "first unused match in recorded order".

## Roadmap

- `node:http`/`undici` interceptors
- Chunk-timed SSE replay
- Cassette "trimming" (drop unused interactions after a replay run)
- Python port sharing the cassette schema
- Jest-specific entry point with per-test naming tested on jest itself

Good starter tasks: [docs/good-first-issues.md](docs/good-first-issues.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security: [SECURITY.md](SECURITY.md).

## License

Apache-2.0. Copyright 2026 Anand Mishra.
