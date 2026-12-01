import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HttpRequestRecord } from "../src/cassette.js";
import { PII_PATTERNS, Redactor, requestKey, requestsMatch, toolKey, withCassette } from "../src/index.js";
import { deletePaths, jsonDiff, stableStringify } from "../src/json.js";

const req = (over: Partial<HttpRequestRecord> = {}): HttpRequestRecord => ({
  method: "POST",
  url: "https://api.test/v1/chat?b=2&a=1",
  headers: { "content-type": "application/json", "x-trace": "1" },
  body: '{"model":"m","messages":[{"role":"user","content":"hi"}],"metadata":{"id":"r1"}}',
  bodyEncoding: "utf8",
  ...over,
});

describe("request matching", () => {
  it("normalized mode ignores key order, query order, method case and headers", () => {
    const other = req({
      method: "post",
      url: "https://API.test/v1/chat?a=1&b=2",
      headers: { "x-trace": "2" },
      body: '{ "metadata": {"id":"r1"}, "messages":[{"content":"hi","role":"user"}], "model":"m" }',
    });
    expect(requestsMatch(req(), other)).toBe(true);
    expect(requestsMatch(req(), other, { mode: "exact" })).toBe(false);
    expect(requestsMatch(req(), req(), { mode: "exact" })).toBe(true);
  });

  it("ignores body paths and query params on request", () => {
    const a = req();
    const b = req({ body: a.body?.replace("r1", "r2") ?? null, url: "https://api.test/v1/chat?b=2&a=1&ts=99" });
    expect(requestsMatch(a, b)).toBe(false);
    expect(requestsMatch(a, b, { ignoreBodyPaths: ["metadata.id"], ignoreQueryParams: ["ts"] })).toBe(true);
  });

  it("can require specific headers to match", () => {
    expect(requestsMatch(req(), req({ headers: { "X-Trace": "2" } }), { headers: ["x-trace"] })).toBe(false);
    expect(requestsMatch(req(), req({ headers: { "X-Trace": "1" } }), { headers: ["x-trace"] })).toBe(true);
  });

  it("compares non-JSON bodies with whitespace collapsed (normalized)", () => {
    expect(requestsMatch(req({ body: "a  b\n" }), req({ body: "a b" }))).toBe(true);
    expect(requestsMatch(req({ body: null }), req({ body: "" }))).toBe(true);
  });

  it("custom matcher can decide or defer", () => {
    expect(requestsMatch(req(), req({ url: "https://elsewhere.test" }), { custom: () => true })).toBe(true);
    expect(requestsMatch(req(), req(), { custom: () => undefined })).toBe(true);
    expect(requestsMatch(req(), req(), { custom: () => false })).toBe(false);
  });

  it("tool keys use structural args and optional ignored arg paths", () => {
    expect(toolKey("t", [{ a: 1, b: 2 }])).toBe(toolKey("t", [{ b: 2, a: 1 }]));
    expect(toolKey("t", [{ a: 1, ts: 1 }], { ignoreArgPaths: ["0.ts"] })).toBe(toolKey("t", [{ a: 1, ts: 2 }], { ignoreArgPaths: ["0.ts"] }));
    expect(toolKey("t", [1])).not.toBe(toolKey("u", [1]));
    expect(requestKey(req())).toContain("json:");
  });
});

describe("json helpers", () => {
  it("deletePaths supports wildcards and array indexes", () => {
    const v = { messages: [{ id: 1, c: "a" }, { id: 2, c: "b" }], meta: { x: 1 } };
    deletePaths(v, ["messages.*.id", "meta.x", "missing.path"]);
    expect(v).toEqual({ messages: [{ c: "a" }, { c: "b" }], meta: {} });
    const arr = [{ p: 1 }, 2];
    deletePaths(arr, ["0.p", "1"]);
    expect(arr).toEqual([{}, null]);
  });

  it("stableStringify and jsonDiff", () => {
    expect(stableStringify({ b: 1, a: [undefined, { d: 1, c: 2 }] })).toBe('{"a":[null,{"c":2,"d":1}],"b":1}');
    expect(jsonDiff({ a: 1, b: [1, 2], c: 1 }, { a: 2, b: [1], d: 1 })).toEqual([
      { path: "a", kind: "changed", a: 1, b: 2 },
      { path: "b.1", kind: "removed", a: 2 },
      { path: "c", kind: "removed", a: 1 },
      { path: "d", kind: "added", b: 1 },
    ]);
  });
});

describe("redaction", () => {
  it("redacts default headers, query keys, URL credentials and secret patterns", () => {
    const r = new Redactor();
    const out = r.request({
      method: "GET",
      url: "https://user:pw@api.test/x?key=abc&q=ok",
      headers: { Authorization: "Bearer x", "X-Api-Key": "k", accept: "json" },
      body: "token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX and ghp_" + "a".repeat(36),
      bodyEncoding: "utf8",
    });
    expect(out.url).toBe("https://api.test/x?key=%5BREDACTED%5D&q=ok");
    expect(out.headers).toEqual({ Authorization: "[REDACTED]", "X-Api-Key": "[REDACTED]", accept: "json" });
    expect(out.body).toBe("token [REDACTED] and [REDACTED]");
  });

  it("redacts JSON paths in bodies and tool data, custom patterns, and opt-in PII patterns", () => {
    const r = new Redactor({ paths: ["user.email", "*.password"], patterns: [/order-\d+/g, ...PII_PATTERNS], replacement: "***" });
    expect(JSON.parse(r.body('{"user":{"email":"a@b.co","name":"Al"},"note":"order-42 call +1 415 555 0100"}', "utf8") as string)).toEqual({
      user: { email: "***", name: "Al" },
      note: "*** call ***",
    });
    expect(r.value([{ password: "hunter2", user: "x" }])).toEqual([{ password: "***", user: "x" }]);
    expect(r.body("AAAA", "base64")).toBe("AAAA");
  });

  it("can be disabled or customised", () => {
    expect(new Redactor(false).headersMap({ authorization: "x" })).toEqual({ authorization: "x" });
    const r = new Redactor({ useDefaults: false, secretPatterns: false, headers: ["x-mine"] });
    expect(r.headersMap({ authorization: "x", "X-Mine": "y" })).toEqual({ authorization: "x", "X-Mine": "[REDACTED]" });
    expect(r.text("sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX")).toBe("sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX");
  });

  describe("end to end", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "ar-redact-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("redacted cassettes still replay (incoming requests are redacted the same way)", async () => {
      const opts = { dir, env: {}, redact: { paths: ["user.ssn", "ssn"], hook: (i: import("../src/index.js").Interaction) => (i.kind === "tool" ? { ...i, result: "hooked" } : i) } };
      const echo = async () => Response.json({ ok: true, ssn: "123-45-6789" });
      await withCassette("red", { ...opts, mode: "record", fetch: echo }, async (c) => {
        const res = await c.fetch("https://api.test/u", { method: "POST", body: JSON.stringify({ user: { ssn: "123-45-6789", n: 1 } }) });
        // the live caller still sees the real response
        expect(((await res.json()) as { ssn: string }).ssn).toBe("123-45-6789");
        await c.wrapTool("t", async () => "real")();
      });
      const text = readFileSync(join(dir, "red.cassette.json"), "utf8");
      expect(text).not.toContain("123-45-6789");
      expect(JSON.parse(text).interactions[1].result).toBe("hooked");
      await withCassette("red", { ...opts, mode: "replay" }, async (c) => {
        const res = await c.fetch("https://api.test/u", { method: "POST", body: JSON.stringify({ user: { n: 1, ssn: "999-99-9999" } }) });
        expect(res.status).toBe(200);
        expect(await c.wrapTool("t", async () => "real")()).toBe("hooked");
      });
    });
  });
});
