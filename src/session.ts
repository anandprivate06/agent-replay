import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  CASSETTE_VERSION,
  type CassetteData,
  type HttpInteraction,
  type HttpRequestRecord,
  type HttpResponseRecord,
  type Interaction,
  type RecordedError,
  type ToolInteraction,
  cassetteFileName,
  readCassette,
  writeCassette,
} from "./cassette.js";
import { Determinism, type FreezeOptions, RealDate, passthroughScope, resolveStartTime } from "./freeze.js";
import { jsonClone } from "./json.js";
import { type MatchOptions, explainMismatch, requestsMatch, toolKey } from "./match.js";
import { type RedactOptions, Redactor } from "./redact.js";

export type Mode = "record" | "replay" | "auto";
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const LIB_NAME = `agent-replay@${(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version}`;

export interface CassetteOptions {
  /** Directory for cassettes. Default `__cassettes__` under `process.cwd()`. */
  dir?: string;
  /** Explicit file path (overrides `dir` + name). */
  path?: string;
  /**
   * `record`: call through and overwrite the cassette. `replay`: never call through; unmatched
   * requests throw. `auto`: replay matching interactions, record anything new and append it.
   * The `AGENT_REPLAY_MODE` env var overrides this. Default: `replay` when `CI` is set, else `auto`.
   */
  mode?: Mode;
  match?: MatchOptions;
  /** Redaction applied before anything is stored (and to incoming requests before matching). `false` disables. */
  redact?: RedactOptions | false;
  /** Freeze time/ids/randomness. `true` = `{ time: true, ids: true, random: true }`. */
  freeze?: FreezeOptions | boolean;
  /** Real fetch used when recording. Default: `globalThis.fetch` at open time. */
  fetch?: FetchLike;
  /** `recorded` waits for each interaction's recorded duration during replay. Default `none`. */
  replayLatency?: "none" | "recorded";
  /** In replay, make `close()` throw if some recorded interactions were never used. Default false. */
  failOnUnused?: boolean;
  /** Env used for `AGENT_REPLAY_MODE` / `CI`. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export class UnmatchedRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnmatchedRequestError";
  }
}

export class CassetteNotFoundError extends Error {
  constructor(path: string) {
    super(`cassette not found: ${path}. Record it first (AGENT_REPLAY_MODE=record or mode: "record"/"auto").`);
    this.name = "CassetteNotFoundError";
  }
}

/** Error thrown during replay to reproduce a recorded tool or network error. */
export class ReplayedError extends Error {
  code?: string;
  constructor(rec: RecordedError) {
    super(rec.message);
    this.name = rec.name;
    if (rec.code) this.code = rec.code;
  }
}

export function resolveMode(opt: Mode | undefined, env: NodeJS.ProcessEnv): Mode {
  const fromEnv = env.AGENT_REPLAY_MODE?.trim().toLowerCase();
  if (fromEnv) {
    if (fromEnv !== "record" && fromEnv !== "replay" && fromEnv !== "auto") {
      throw new Error(`AGENT_REPLAY_MODE must be record, replay or auto (got ${JSON.stringify(fromEnv)})`);
    }
    return fromEnv;
  }
  if (opt) return opt;
  return env.CI && env.CI !== "false" && env.CI !== "0" ? "replay" : "auto";
}

const TEXT_TYPE = /^(text\/|application\/(json|.*\+json|x-ndjson|xml|javascript|x-www-form-urlencoded)|.*event-stream)/i;

function encodeBody(buf: Uint8Array, contentType: string | null): { body: string; bodyEncoding: "utf8" | "base64" } {
  if (buf.byteLength === 0) return { body: "", bodyEncoding: "utf8" };
  if (!contentType || TEXT_TYPE.test(contentType)) {
    try {
      return { body: new TextDecoder("utf-8", { fatal: true }).decode(buf), bodyEncoding: "utf8" };
    } catch {
      // fall through to base64
    }
  }
  return { body: Buffer.from(buf).toString("base64"), bodyEncoding: "base64" };
}

function decodeBody(body: string, enc: "utf8" | "base64"): Uint8Array {
  return enc === "base64" ? new Uint8Array(Buffer.from(body, "base64")) : new TextEncoder().encode(body);
}

function headersToRecord(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function toRecordedError(err: unknown): RecordedError {
  const e = err as { name?: unknown; message?: unknown; code?: unknown };
  const rec: RecordedError = {
    name: typeof e?.name === "string" ? e.name : "Error",
    message: typeof e?.message === "string" ? e.message : String(err),
  };
  if (typeof e?.code === "string") rec.code = e.code;
  return rec;
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

function buildResponse(rec: HttpResponseRecord, url: string): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(rec.headers)) {
    try {
      headers.set(k, v);
    } catch {
      // skip headers the platform refuses
    }
  }
  const body = NULL_BODY_STATUS.has(rec.status) ? null : decodeBody(rec.body, rec.bodyEncoding);
  const res = new Response(body as ConstructorParameters<typeof Response>[0], { status: rec.status, statusText: rec.statusText, headers });
  Object.defineProperty(res, "url", { value: url });
  return res;
}

/** Headers that describe the wire encoding, not the stored (already decoded) body. */
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding"]);

/**
 * A cassette opened for recording and/or replaying. Get one with `openCassette()`.
 */
export class Cassette {
  readonly mode: Mode;
  readonly path: string;
  readonly name: string;
  /** Deterministic clock/ids, if `freeze` was set. */
  readonly determinism?: Determinism;
  /** Counters for assertions in tests. */
  readonly stats = { replayed: 0, recorded: 0, unmatched: 0 };

  private readonly recorded: Interaction[];
  private readonly used = new Set<number>();
  private readonly fresh: Interaction[] = [];
  private readonly pending = new Set<Promise<unknown>>();
  private readonly errors: Error[] = [];
  private readonly redactor: Redactor;
  private readonly realFetch: FetchLike;
  private readonly meta: CassetteData["meta"];
  private restoreFetch?: () => void;
  private closed = false;

  /** Intercepting fetch. Pass it to SDKs (`new OpenAI({ fetch: cassette.fetch })`) or use `installFetch()`. */
  readonly fetch: FetchLike;

  constructor(
    name: string,
    path: string,
    mode: Mode,
    existing: CassetteData | undefined,
    private readonly opts: CassetteOptions,
  ) {
    this.name = name;
    this.path = path;
    this.mode = mode;
    this.recorded = mode === "record" ? [] : (existing?.interactions ?? []);
    this.redactor = new Redactor(opts.redact ?? {});
    this.realFetch = opts.fetch ?? (globalThis.fetch.bind(globalThis) as FetchLike);
    const freeze: FreezeOptions | undefined =
      opts.freeze === true ? { time: true, ids: true, random: true } : opts.freeze || undefined;
    const keepMeta = mode !== "record" ? existing?.meta : undefined;
    if (freeze) {
      const start = resolveStartTime(freeze.time ?? true, keepMeta?.frozenTime);
      const seed = freeze.seed ?? keepMeta?.seed ?? 1;
      this.determinism = new Determinism(start, seed, freeze);
      this.determinism.install();
    }
    this.meta = {
      recordedWith: LIB_NAME,
      recordedAt: keepMeta?.recordedAt ?? (this.determinism ? new RealDate(this.determinism.startTime).toISOString() : new RealDate().toISOString()),
      ...(this.determinism ? { frozenTime: new RealDate(this.determinism.startTime).toISOString(), seed: this.determinism.seed } : {}),
    };
    this.fetch = (input, init) => this.track(this.handleFetch(input, init));
  }

  /** Current wall-clock for timing records: frozen when time is frozen. */
  private startedAt(): string {
    return this.determinism && this.opts.freeze && (this.opts.freeze === true || this.opts.freeze.time)
      ? new RealDate(this.determinism.startTime).toISOString()
      : new RealDate().toISOString();
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.pending.add(p);
    const done = () => this.pending.delete(p);
    p.then(done, done);
    return p;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(`cassette "${this.name}" is closed`);
  }

  /** All interactions that will be saved (replayed ones in order, then new ones). */
  get interactions(): readonly Interaction[] {
    return [...this.recorded, ...this.fresh];
  }

  private findHttp(req: HttpRequestRecord): HttpInteraction | undefined {
    const m = this.opts.match ?? {};
    const pick = (allowUsed: boolean) =>
      this.recorded.find(
        (i): i is HttpInteraction =>
          i.kind === "http" && (allowUsed || !this.used.has(i.id)) && requestsMatch(req, i.request, m),
      );
    return pick(false) ?? (m.allowReuse ? pick(true) : undefined);
  }

  private findTool(name: string, args: unknown[]): ToolInteraction | undefined {
    const m = this.opts.match ?? {};
    const key = toolKey(name, args, m);
    const pick = (allowUsed: boolean) =>
      this.recorded.find(
        (i): i is ToolInteraction =>
          i.kind === "tool" && (allowUsed || !this.used.has(i.id)) && toolKey(i.name, i.args, m) === key,
      );
    return pick(false) ?? (m.allowReuse ? pick(true) : undefined);
  }

  private async latency(ms: number): Promise<void> {
    if (this.opts.replayLatency === "recorded" && ms > 0) await new Promise((r) => setTimeout(r, ms));
  }

  private unmatched(message: string): never {
    this.stats.unmatched++;
    const err = new UnmatchedRequestError(message);
    this.errors.push(err);
    throw err;
  }

  private async handleFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    this.assertOpen();
    const request = new Request(input, init);
    const reqBuf = request.body ? new Uint8Array(await request.clone().arrayBuffer()) : null;
    const reqBody = reqBuf ? encodeBody(reqBuf, request.headers.get("content-type")) : null;
    const rawRecord: HttpRequestRecord = {
      method: request.method,
      url: request.url,
      headers: headersToRecord(request.headers),
      body: reqBody ? reqBody.body : null,
      bodyEncoding: reqBody ? reqBody.bodyEncoding : "utf8",
    };
    const redactedReq = this.redactor.request(rawRecord);

    if (this.mode !== "record") {
      const hit = this.findHttp(redactedReq);
      if (hit) {
        this.used.add(hit.id);
        this.stats.replayed++;
        await this.latency(hit.timing.durationMs);
        if (hit.error) throw new ReplayedError(hit.error);
        return buildResponse(hit.response as HttpResponseRecord, rawRecord.url);
      }
      if (this.mode === "replay") {
        this.unmatched(
          `agent-replay: no recorded interaction matches ${rawRecord.method} ${redactedReq.url} in cassette "${this.name}" (${this.path}). ` +
            `${explainMismatch(redactedReq, this.recorded, this.opts.match)}. Re-record with AGENT_REPLAY_MODE=record if the change is intended.`,
        );
      }
    }

    // record (or auto miss): call through
    const slot = this.reserve();
    const startedAt = this.startedAt();
    const t0 = performance.now();
    let res: Response;
    try {
      res = await passthroughScope.run(true, () => this.realFetch(request));
    } catch (err) {
      this.fill(slot, {
        kind: "http",
        id: -1,
        request: rawRecord,
        error: toRecordedError(err),
        timing: { startedAt, durationMs: Math.round(performance.now() - t0) },
      });
      throw err;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const durationMs = Math.round(performance.now() - t0);
    const headers = Object.fromEntries(
      Object.entries(headersToRecord(res.headers)).filter(([k]) => !DROP_RESPONSE_HEADERS.has(k)),
    );
    const response: HttpResponseRecord = {
      status: res.status,
      statusText: res.statusText,
      headers,
      ...encodeBody(buf, res.headers.get("content-type")),
    };
    this.fill(slot, { kind: "http", id: -1, request: rawRecord, response, timing: { startedAt, durationMs } });
    // Return the unredacted response to the caller; only the stored copy is redacted.
    return buildResponse(response, res.url || rawRecord.url);
  }

  private reserve(): number {
    this.fresh.push(undefined as unknown as Interaction);
    return this.fresh.length - 1;
  }

  private fill(slot: number, i: Interaction): void {
    this.fresh[slot] = this.redactor.interaction(i);
    this.stats.recorded++;
  }

  /**
   * Wrap an async (or sync) tool function. Recording calls the real function and stores
   * args, result or error and timing; replay returns the recorded result (or throws the
   * recorded error) without calling it.
   */
  wrapTool<A extends unknown[], R>(name: string, fn: (...args: A) => R | Promise<R>): (...args: A) => Promise<Awaited<R>> {
    if (!name) throw new Error("wrapTool: name is required");
    return (...args: A) => this.track(this.callTool(name, fn, args));
  }

  private async callTool<A extends unknown[], R>(name: string, fn: (...args: A) => R | Promise<R>, args: A): Promise<Awaited<R>> {
    this.assertOpen();
    const storedArgs = this.redactor.value(jsonClone(args)) as unknown[];
    if (this.mode !== "record") {
      const hit = this.findTool(name, storedArgs);
      if (hit) {
        this.used.add(hit.id);
        this.stats.replayed++;
        await this.latency(hit.timing.durationMs);
        if (hit.error) throw new ReplayedError(hit.error);
        return jsonClone(hit.result) as Awaited<R>;
      }
      if (this.mode === "replay") {
        const sameName = this.recorded.filter((i) => i.kind === "tool" && i.name === name).length;
        this.unmatched(
          `agent-replay: no recorded call to tool "${name}" with args ${JSON.stringify(storedArgs).slice(0, 200)} in cassette "${this.name}" ` +
            `(${sameName} recorded call(s) to "${name}" with other args or already used).`,
        );
      }
    }
    const slot = this.reserve();
    const startedAt = this.startedAt();
    const t0 = performance.now();
    try {
      const result = await passthroughScope.run(true, () => fn(...args));
      const rec: ToolInteraction = { kind: "tool", id: -1, name, args: jsonClone(args) as unknown[], timing: { startedAt, durationMs: Math.round(performance.now() - t0) } };
      if (result !== undefined) rec.result = jsonClone(result);
      this.fill(slot, rec);
      return result as Awaited<R>;
    } catch (err) {
      this.fill(slot, {
        kind: "tool",
        id: -1,
        name,
        args: jsonClone(args) as unknown[],
        error: toRecordedError(err),
        timing: { startedAt, durationMs: Math.round(performance.now() - t0) },
      });
      throw err;
    }
  }

  /** Patch `globalThis.fetch` so every fetch-based SDK goes through this cassette. Returns a restore function. */
  installFetch(): () => void {
    this.assertOpen();
    if (!this.restoreFetch) {
      const prev = globalThis.fetch;
      globalThis.fetch = this.fetch as typeof globalThis.fetch;
      this.restoreFetch = () => {
        if (globalThis.fetch === (this.fetch as unknown)) globalThis.fetch = prev;
        this.restoreFetch = undefined;
      };
    }
    return () => this.restoreFetch?.();
  }

  /** Deterministic time (ms) when frozen, else real time. Handy for agent code that takes a clock. */
  now(): number {
    return this.determinism ? this.determinism.now() : RealDate.now();
  }

  /** Deterministic UUID when frozen, else a random one. */
  uuid(): string {
    return this.determinism ? this.determinism.uuid() : globalThis.crypto.randomUUID();
  }

  /** Interactions in the cassette that were never replayed. */
  unused(): Interaction[] {
    return this.recorded.filter((i) => !this.used.has(i.id));
  }

  /**
   * Wait for in-flight calls, restore patched globals, save new interactions, and throw if any
   * request went unmatched during replay (even if the agent swallowed the error).
   */
  async close(): Promise<void> {
    if (this.closed) return;
    await Promise.allSettled([...this.pending]);
    this.closed = true;
    this.restoreFetch?.();
    this.determinism?.restore();
    const fresh = this.fresh.filter(Boolean);
    if (this.mode === "record" || fresh.length > 0) {
      const all = [...this.recorded, ...fresh].map((i, id) => ({ ...i, id }));
      await writeCassette(this.path, {
        $schema: "https://raw.githubusercontent.com/anandprivate06/agent-replay/main/schema/cassette.v1.schema.json",
        version: CASSETTE_VERSION,
        name: this.name,
        meta: this.meta,
        interactions: all,
      });
    }
    if (this.errors.length) {
      throw new UnmatchedRequestError(
        `${this.errors.length} unmatched call(s) during replay of "${this.name}":\n${this.errors.map((e) => `  - ${e.message}`).join("\n")}`,
      );
    }
    if (this.mode === "replay" && this.opts.failOnUnused) {
      const unused = this.unused();
      if (unused.length) {
        throw new UnmatchedRequestError(
          `${unused.length} recorded interaction(s) in "${this.name}" were never used: ${unused
            .map((i) => (i.kind === "http" ? `#${i.id} ${i.request.method} ${i.request.url}` : `#${i.id} tool ${i.name}`))
            .join(", ")}`,
        );
      }
    }
  }
}

export function cassettePath(name: string, opts: CassetteOptions = {}): string {
  if (opts.path) return isAbsolute(opts.path) ? opts.path : resolve(opts.path);
  const dir = opts.dir ?? "__cassettes__";
  return join(isAbsolute(dir) ? dir : resolve(dir), cassetteFileName(name));
}

/** Open (and, for replay/auto, load) a cassette. Remember to `await cassette.close()`. */
export async function openCassette(name: string, opts: CassetteOptions = {}): Promise<Cassette> {
  const mode = resolveMode(opts.mode, opts.env ?? process.env);
  const path = cassettePath(name, opts);
  const existing = mode === "record" ? undefined : await readCassette(path);
  if (mode === "replay" && !existing) throw new CassetteNotFoundError(path);
  return new Cassette(name, path, mode, existing, opts);
}

/** Run `fn` with an open cassette and always close it. Works with any test runner (or none). */
export async function withCassette<T>(name: string, opts: CassetteOptions, fn: (cassette: Cassette) => Promise<T>): Promise<T> {
  const c = await openCassette(name, opts);
  let result: T;
  try {
    result = await fn(c);
  } catch (err) {
    await c.close().catch(() => {});
    throw err;
  }
  await c.close();
  return result;
}

/** Standalone helper: `wrapTool(cassette, "search", search)`. */
export function wrapTool<A extends unknown[], R>(
  cassette: Cassette,
  name: string,
  fn: (...args: A) => R | Promise<R>,
): (...args: A) => Promise<Awaited<R>> {
  return cassette.wrapTool(name, fn);
}
