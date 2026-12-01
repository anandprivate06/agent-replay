import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CassetteNotFoundError,
  type CassetteOptions,
  ReplayedError,
  UnmatchedRequestError,
  openCassette,
  validateCassette,
  withCassette,
} from "../src/index.js";
import { API_KEY, fakeLLM, noNetwork, runAgent, weatherService } from "./fake-agent.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-replay-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Request ids and timestamps change every run; ignore them unless time/ids are frozen. */
const MATCH = { ignoreBodyPaths: ["metadata.request_id", "metadata.sent_at"] };
const base = (): CassetteOptions => ({ dir, env: {}, match: MATCH });

async function recordWeather(opts: CassetteOptions = {}, question = "What's the weather in Paris?") {
  const llm = fakeLLM();
  const svc = weatherService();
  const result = await withCassette("weather", { ...base(), mode: "record", fetch: llm.fetch, ...opts }, (c) =>
    runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", svc.getWeather) }, question }),
  );
  return { llm, svc, result };
}

describe("record and replay a fake agent loop", () => {
  it("records LLM calls and tool calls, then replays with no network and no tool execution", async () => {
    const { llm, svc, result } = await recordWeather();
    expect(result.answer).toBe("It is 20°C in Paris.");
    expect(llm.calls).toBe(2);
    expect(svc.calls).toBe(1);

    const file = join(dir, "weather.cassette.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(validateCassette(saved)).toEqual([]);
    expect(saved.interactions.map((i: { kind: string }) => i.kind)).toEqual(["http", "tool", "http"]);
    expect(saved.interactions[1]).toMatchObject({ name: "get_weather", args: [{ city: "Paris" }], result: { city: "Paris", tempC: 20 } });
    expect(saved.interactions[0].request.headers.authorization).toBe("[REDACTED]");
    expect(readFileSync(file, "utf8")).not.toContain(API_KEY);

    const svc2 = weatherService();
    const replayed = await withCassette("weather", { ...base(), mode: "replay", fetch: noNetwork }, async (c) => {
      const r = await runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", svc2.getWeather) }, question: "What's the weather in Paris?" });
      expect(c.stats).toEqual({ replayed: 3, recorded: 0, unmatched: 0 });
      return r;
    });
    expect(replayed.answer).toBe(result.answer);
    expect(svc2.calls).toBe(0);
  });

  it("recorded cassettes validate against the published JSON Schema", async () => {
    await recordWeather();
    const schema = JSON.parse(readFileSync(new URL("../schema/cassette.v1.schema.json", import.meta.url), "utf8"));
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(schema);
    const data = JSON.parse(readFileSync(join(dir, "weather.cassette.json"), "utf8"));
    expect(validate(data), JSON.stringify(validate.errors)).toBe(true);
    // and the schema rejects what the structural validator rejects
    const broken = { ...data, interactions: [{ ...data.interactions[1], result: 1, error: { name: "E", message: "m" } }] };
    expect(validate(broken)).toBe(false);
    expect(validateCassette(broken).length).toBeGreaterThan(0);
  });

  it("replay fails loudly on an unmatched request, with a hint about what changed", async () => {
    await recordWeather();
    const c = await openCassette("weather", { ...base(), mode: "replay", fetch: noNetwork });
    const svc = weatherService();
    await expect(
      runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", svc.getWeather) }, question: "What's the weather in Oslo?" }),
    ).rejects.toThrow(/messages\.1\.content \(changed: "What's the weather in Paris\?" -> "What's the weather in Oslo\?"\)/);
    // close() re-throws so a swallowed error still fails the test
    await expect(c.close()).rejects.toThrow(UnmatchedRequestError);
    expect(c.stats.unmatched).toBe(1);
  });

  it("replay mode needs an existing cassette", async () => {
    await expect(openCassette("missing", { ...base(), mode: "replay" })).rejects.toThrow(CassetteNotFoundError);
  });

  it("auto mode records on first run and replays on the second; new requests are appended", async () => {
    const llm = fakeLLM();
    const svc = weatherService();
    const run = (question: string) =>
      withCassette("auto", { ...base(), mode: "auto", fetch: llm.fetch }, (c) =>
        runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", svc.getWeather) }, question }),
      );
    const first = await run("weather in Rome?");
    expect([llm.calls, svc.calls]).toEqual([2, 1]);
    const second = await run("weather in Rome?");
    expect(second.answer).toBe(first.answer);
    expect([llm.calls, svc.calls]).toEqual([2, 1]);
    await run("weather in Lima?");
    expect([llm.calls, svc.calls]).toEqual([4, 2]);
    const saved = JSON.parse(readFileSync(join(dir, "auto.cassette.json"), "utf8"));
    expect(saved.interactions).toHaveLength(6);
    expect(saved.interactions.map((i: { id: number }) => i.id)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("records and replays tool errors", async () => {
    const llm = fakeLLM();
    const failing = weatherService({ failFor: "Atlantis" });
    const q = "weather in Atlantis?";
    const rec = await withCassette("err", { ...base(), mode: "record", fetch: llm.fetch }, (c) =>
      runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", failing.getWeather) }, question: q }),
    );
    expect(rec.answer).toMatch(/could not get the weather: weather service unavailable/);
    const saved = JSON.parse(readFileSync(join(dir, "err.cassette.json"), "utf8"));
    expect(saved.interactions[1].error).toEqual({ name: "ServiceError", message: "weather service unavailable for Atlantis", code: "E_UNAVAILABLE" });
    expect(saved.interactions[1]).not.toHaveProperty("result");

    // full agent replay reproduces the same answer without calling the tool
    const svc = weatherService({ failFor: "Atlantis" });
    const replayed = await withCassette("err", { ...base(), mode: "replay", fetch: noNetwork }, (c) =>
      runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", svc.getWeather) }, question: q }),
    );
    expect(replayed.answer).toBe(rec.answer);
    expect(svc.calls).toBe(0);

    // the replayed error keeps name, message and code
    await withCassette("err", { ...base(), mode: "replay", fetch: noNetwork }, async (c) => {
      const tool = c.wrapTool("get_weather", svc.getWeather);
      const err = await tool({ city: "Atlantis" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReplayedError);
      expect(err).toMatchObject({ name: "ServiceError", message: "weather service unavailable for Atlantis", code: "E_UNAVAILABLE" });
    });
  });

  it("each recorded interaction is used once unless allowReuse is set", async () => {
    await withCassette("once", { ...base(), mode: "record" }, async (c) => {
      const t = c.wrapTool("add", async (a: number, b: number) => a + b);
      expect(await t(1, 2)).toBe(3);
    });
    const c = await openCassette("once", { ...base(), mode: "replay" });
    const t = c.wrapTool("add", async (_a: number, _b: number) => 0);
    expect(await t(1, 2)).toBe(3);
    await expect(t(1, 2)).rejects.toThrow(/already used/);
    await expect(c.close()).rejects.toThrow();

    await withCassette("once", { ...base(), mode: "replay", match: { allowReuse: true } }, async (c2) => {
      const t2 = c2.wrapTool("add", async (_a: number, _b: number) => 0);
      expect([await t2(1, 2), await t2(1, 2)]).toEqual([3, 3]);
    });
  });

  it("failOnUnused reports interactions that were never replayed", async () => {
    await recordWeather();
    await expect(
      withCassette("weather", { ...base(), mode: "replay", failOnUnused: true }, async () => {}),
    ).rejects.toThrow(/3 recorded interaction\(s\) .* never used/);
  });

  it("network errors are recorded and replayed", async () => {
    const boom = async () => {
      const e = new TypeError("fetch failed") as TypeError & { code?: string };
      e.code = "ECONNREFUSED";
      throw e;
    };
    await withCassette("neterr", { ...base(), mode: "record", fetch: boom }, async (c) => {
      await expect(c.fetch("https://down.test/x")).rejects.toThrow("fetch failed");
    });
    await withCassette("neterr", { ...base(), mode: "replay", fetch: noNetwork }, async (c) => {
      await expect(c.fetch("https://down.test/x")).rejects.toMatchObject({ name: "TypeError", message: "fetch failed", code: "ECONNREFUSED" });
    });
  });

  it("binary and streamed (SSE) bodies round-trip", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 1, 2]);
    const sse = "data: {\"delta\":\"Hel\"}\n\ndata: {\"delta\":\"lo\"}\n\ndata: [DONE]\n\n";
    const real = async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/img")) return new Response(png, { headers: { "content-type": "image/png" } });
      const stream = new ReadableStream({
        start(ctrl) {
          for (const chunk of sse.split("\n\n")) if (chunk) ctrl.enqueue(new TextEncoder().encode(`${chunk}\n\n`));
          ctrl.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    };
    await withCassette("bin", { ...base(), mode: "record", fetch: real }, async (c) => {
      await (await c.fetch("https://x.test/img")).arrayBuffer();
      await (await c.fetch("https://x.test/stream", { method: "POST", body: "{}" })).text();
    });
    const saved = JSON.parse(readFileSync(join(dir, "bin.cassette.json"), "utf8"));
    expect(saved.interactions[0].response.bodyEncoding).toBe("base64");
    expect(saved.interactions[1].response.bodyEncoding).toBe("utf8");
    await withCassette("bin", { ...base(), mode: "replay", fetch: noNetwork }, async (c) => {
      const img = new Uint8Array(await (await c.fetch("https://x.test/img")).arrayBuffer());
      expect([...img]).toEqual([...png]);
      const res = await c.fetch("https://x.test/stream", { method: "POST", body: "{}" });
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      expect(res.url).toBe("https://x.test/stream");
      // read it as a stream, like an SDK would
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      expect(text).toBe(sse);
    });
  });

  it("installFetch patches and restores globalThis.fetch", async () => {
    const original = globalThis.fetch;
    const llm = fakeLLM();
    await withCassette("global", { ...base(), mode: "record", fetch: llm.fetch }, async (c) => {
      const restore = c.installFetch();
      expect(globalThis.fetch).not.toBe(original);
      const svc = weatherService();
      await runAgent({ fetch: (i, init) => fetch(i, init), tools: { get_weather: c.wrapTool("get_weather", svc.getWeather) }, question: "weather in Kyiv" });
      restore();
      expect(globalThis.fetch).toBe(original);
    });
    expect(llm.calls).toBe(2);
  });

  it("AGENT_REPLAY_MODE overrides the mode; CI defaults to replay", async () => {
    await expect(openCassette("nope", { dir, env: { CI: "true" } })).rejects.toThrow(CassetteNotFoundError);
    const c = await openCassette("nope", { dir, env: { CI: "true", AGENT_REPLAY_MODE: "record" }, mode: "replay" });
    expect(c.mode).toBe("record");
    await c.close();
    const d = await openCassette("nope2", { dir, env: {} });
    expect(d.mode).toBe("auto");
    await d.close();
    await expect(openCassette("x", { dir, env: { AGENT_REPLAY_MODE: "rewind" } })).rejects.toThrow(/AGENT_REPLAY_MODE/);
  });
});
