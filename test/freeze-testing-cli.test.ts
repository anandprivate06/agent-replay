import { randomUUID as nodeRandomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { Determinism, cassetteFileName, mulberry32, parseCassette, withCassette } from "../src/index.js";
import { useCassette } from "../src/vitest.js";
import { fakeLLM, noNetwork, runAgent, weatherService } from "./fake-agent.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ar-freeze-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("deterministic time, ids and randomness", () => {
  it("Determinism produces stable sequences and restores globals", () => {
    const realNow = Date.now;
    const d = new Determinism(Date.parse("2026-01-01T00:00:00Z"), 42, { time: true, ids: true, random: true, tickMs: 5 });
    const restore = d.install();
    try {
      expect(new Date().toISOString()).toBe("2026-01-01T00:00:00.000Z");
      expect(Date.now()).toBe(Date.parse("2026-01-01T00:00:00.005Z"));
      expect(new Date(0).toISOString()).toBe("1970-01-01T00:00:00.000Z");
      expect(new Date() instanceof Date).toBe(true);
      const a = [crypto.randomUUID(), nodeRandomUUID(), Math.random()];
      const d2 = new Determinism(0, 42, {});
      expect(a[0]).toBe(d2.uuid());
      expect(a[1]).toBe(d2.uuid());
      expect(a[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(a[2]).toBe(d2.random());
    } finally {
      restore();
    }
    expect(Date.now).toBe(realNow);
    expect(crypto.randomUUID()).not.toBe(crypto.randomUUID());
    expect(mulberry32(1)()).toBe(mulberry32(1)());
  });

  it("frozen record and replay produce byte-identical requests, so no ignore rules are needed", async () => {
    const llm = fakeLLM();
    const freeze = { time: "2026-03-01T12:00:00Z", ids: true, random: true, seed: 7 };
    const agent = (c: import("../src/index.js").Cassette) =>
      runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", weatherService().getWeather) }, question: "weather in Pune" });

    const rec = await withCassette("frozen", { dir, env: {}, mode: "record", fetch: llm.fetch, freeze, match: { mode: "exact" } }, agent);
    const saved = parseCassette(readFileSync(join(dir, "frozen.cassette.json"), "utf8"));
    expect(saved.meta).toMatchObject({ frozenTime: "2026-03-01T12:00:00.000Z", seed: 7, recordedAt: "2026-03-01T12:00:00.000Z" });
    expect(saved.interactions.every((i) => i.timing.startedAt === "2026-03-01T12:00:00.000Z")).toBe(true);

    // replay with `freeze: true` picks up time and seed from the cassette
    const rep = await withCassette("frozen", { dir, env: {}, mode: "replay", fetch: noNetwork, freeze: true, match: { mode: "exact" } }, agent);
    expect(rep).toEqual(rec); // includes the generated request ids
    expect(Date.now()).toBeGreaterThan(Date.parse("2026-03-01T12:00:00Z") + 1000 * 60 * 60 * 24 * 30 * 6);
  });
});

describe("useCassette (vitest)", () => {
  // Record once in a nested suite, then replay in another suite with the same name.
  const llm = fakeLLM();
  const shared = mkdtempSync(join(tmpdir(), "ar-use-"));
  afterAll(() => rmSync(shared, { recursive: true, force: true }));

  describe("records", () => {
    const tape = useCassette("suite-tape", { dir: shared, env: {}, mode: "record", fetch: llm.fetch, match: { ignoreBodyPaths: ["metadata"] } });
    it("agent uses the global fetch, which the cassette patched", async () => {
      const out = await runAgent({ fetch: (i, init) => fetch(i, init), tools: { get_weather: tape.wrapTool("get_weather", weatherService().getWeather) }, question: "weather in Goa" });
      expect(out.answer).toBe("It is 18°C in Goa.");
      expect(tape.cassette.mode).toBe("record");
    });
  });

  describe("replays", () => {
    const tape = useCassette("suite-tape", { dir: shared, env: {}, mode: "replay", match: { ignoreBodyPaths: ["metadata"] } });
    it("same answer, no LLM calls", async () => {
      const before = llm.calls;
      const out = await runAgent({ fetch: tape.fetch, tools: { get_weather: tape.wrapTool("get_weather", weatherService().getWeather) }, question: "weather in Goa" });
      expect(out.answer).toBe("It is 18°C in Goa.");
      expect(llm.calls).toBe(before);
    });
  });

  describe("per-test scope", () => {
    useCassette("scoped", { dir: shared, env: {}, mode: "record", scope: "test", fetch: async () => new Response("ok") });
    it("names the cassette after the test", async () => {
      expect(await (await fetch("https://x.test")).text()).toBe("ok");
    });
    afterAll(() => {
      const file = join(shared, cassetteFileName("scoped/useCassette (vitest) > per-test scope > names the cassette after the test"));
      expect(parseCassette(readFileSync(file, "utf8")).interactions).toHaveLength(1);
    });
  });

  it("explains how to pass hooks when globals are missing", async () => {
    const core = await import("../src/testing.js");
    expect(() => core.useCassette("x", {})).toThrow(/agent-replay\/vitest/);
  });
});

describe("cassette names", () => {
  it("sanitises names into safe relative paths", () => {
    expect(cassetteFileName("suite > my test: 1")).toBe("suite-my-test-1.cassette.json");
    expect(cassetteFileName("a/b/../c")).toBe("a/b/c.cassette.json");
    expect(cassetteFileName("/abs/../../etc/passwd")).toBe("abs/etc/passwd.cassette.json");
    expect(() => cassetteFileName("../..")).toThrow();
  });
});

describe("CLI", () => {
  let out = "";
  let err = "";
  const run = (...args: string[]) =>
    main(
      args,
      (s) => void (out += s),
      (s) => void (err += s),
    );
  beforeAll(() => {});
  beforeEach(() => {
    out = "";
    err = "";
  });

  async function makeCassettes(): Promise<[string, string]> {
    const llm = fakeLLM();
    const rec = (name: string, city: string) =>
      withCassette(name, { dir, env: {}, mode: "record", fetch: llm.fetch, freeze: { time: "2026-01-01T00:00:00Z", ids: true, seed: 1 } }, (c) =>
        runAgent({ fetch: c.fetch, tools: { get_weather: c.wrapTool("get_weather", weatherService().getWeather) }, question: `weather in ${city}` }),
      );
    await rec("a", "Delhi");
    await rec("b", "Mumbai");
    return [join(dir, "a.cassette.json"), join(dir, "b.cassette.json")];
  }

  it("inspect lists interactions with model and token usage", async () => {
    const [a] = await makeCassettes();
    expect(await run("inspect", a)).toBe(0);
    expect(out).toContain("cassette: a (format v1)");
    expect(out).toContain("interactions: 3 (2 http, 1 tool)");
    expect(out).toMatch(/0\s+http\s+200\s+\d+\s+POST https:\/\/llm\.test\/v1\/chat\/completions\s+\[fake-model-1 22→12 tok\]/);
    expect(out).toMatch(/1\s+tool\s+ok\s+\d+\s+get_weather/);
    out = "";
    expect(await run("inspect", a, "--bodies", "--max-body", "200")).toBe(0);
    expect(out).toContain('"content": "weather in Delhi"');
    out = "";
    expect(await run("inspect", a, "--json")).toBe(0);
    expect(JSON.parse(out).interactions[0]).toMatchObject({ kind: "http", outcome: "200", model: "fake-model-1" });
  });

  it("diff reports changed fields and exits 1; identical cassettes exit 0", async () => {
    const [a, b] = await makeCassettes();
    expect(await run("diff", a, a)).toBe(0);
    expect(out).toContain("no differences");
    out = "";
    expect(await run("diff", a, b)).toBe(1);
    expect(out).toContain("~ #0 http POST https://llm.test/v1/chat/completions");
    expect(out).toContain('request.body.messages.1.content: "weather in Delhi" -> "weather in Mumbai"');
    expect(out).toContain('~ #1 tool get_weather');
    out = "";
    expect(await run("diff", a, b, "--json")).toBe(1);
    expect(JSON.parse(out).same).toBe(false);
    out = "";
    // ignoring everything that differs makes them equal
    expect(await run("diff", a, b, "--ignore", "request.body", "--ignore", "response.body", "--ignore", "args", "--ignore", "result", "--ignore", "name")).toBe(0);
  });

  it("validate checks files and usage errors exit 2", async () => {
    const [a] = await makeCassettes();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ version: 1, name: "x", meta: {}, interactions: [{ kind: "nope" }] }));
    expect(await run("validate", a, bad)).toBe(1);
    expect(out).toContain(`✓ ${a}`);
    expect(out).toContain(`✗ ${bad}`);
    expect(out).toContain('kind must be "http" or "tool"');
    expect(await run("inspect", bad)).toBe(1);
    expect(await run("inspect", join(dir, "missing.json"))).toBe(2);
    expect(await run("inspect")).toBe(2);
    expect(await run("diff", a)).toBe(2);
    expect(await run("frobnicate")).toBe(2);
    expect(await run("inspect", a, "--max-body", "0")).toBe(2);
    expect(await run("--version")).toBe(0);
    expect(out).toContain("0.1.0");
    expect(await run("--help")).toBe(0);
  });
});
