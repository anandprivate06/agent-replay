import type { HttpInteraction, HttpRequestRecord, Interaction, ToolInteraction } from "./cassette.js";
import { mapStrings, replacePaths, tryParseJson } from "./json.js";

/** Headers redacted by default (case-insensitive). */
export const DEFAULT_REDACT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cookie",
  "set-cookie",
];

/** URL query parameters redacted by default. */
export const DEFAULT_REDACT_QUERY = ["key", "api_key", "apikey", "access_token", "token", "sig", "signature"];

/**
 * Best-effort patterns for common secret shapes, applied to every string by default.
 * They reduce, but do not eliminate, the risk of committing a secret. Review cassettes before committing.
 */
export const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI / Anthropic style keys
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API keys
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g, // bearer tokens inside bodies/logs
];

/** Opt-in, best-effort PII patterns (emails and phone-number-like digit runs). */
export const PII_PATTERNS: RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /\+?\d[\d\s().-]{8,}\d/g,
];

export interface RedactOptions {
  /** Extra header names to redact (added to the defaults unless `useDefaults: false`). */
  headers?: string[];
  /** Extra URL query parameters to redact. */
  queryParams?: string[];
  /**
   * Dot paths inside JSON request/response bodies and tool args/results whose values are replaced,
   * e.g. `user.email`, `messages.*.content`, `0.password` (tool arg 0). `*` matches any key/index.
   */
  paths?: string[];
  /** Regexes applied to every string (URLs, header values, bodies, tool data). Use the `g` flag. */
  patterns?: RegExp[];
  /** Apply `SECRET_PATTERNS`. Default true. */
  secretPatterns?: boolean;
  /** Include default headers and query params. Default true. */
  useDefaults?: boolean;
  /** Replacement text. Default `[REDACTED]`. */
  replacement?: string;
  /** Final hook: receives a copy of each interaction and returns the version to store. */
  hook?: (interaction: Interaction) => Interaction;
}

export class Redactor {
  private readonly headers: Set<string>;
  private readonly query: Set<string>;
  private readonly patterns: RegExp[];
  readonly replacement: string;

  constructor(private readonly opts: RedactOptions | false = {}) {
    const o = opts || {};
    const defaults = opts !== false && o.useDefaults !== false;
    this.headers = new Set([...(defaults ? DEFAULT_REDACT_HEADERS : []), ...(o.headers ?? [])].map((h) => h.toLowerCase()));
    this.query = new Set([...(defaults ? DEFAULT_REDACT_QUERY : []), ...(o.queryParams ?? [])]);
    this.patterns = [...(opts !== false && o.secretPatterns !== false ? SECRET_PATTERNS : []), ...(o.patterns ?? [])];
    this.replacement = o.replacement ?? "[REDACTED]";
  }

  get enabled(): boolean {
    return this.opts !== false;
  }

  text(s: string): string {
    let out = s;
    for (const p of this.patterns) {
      const re = p.global ? p : new RegExp(p.source, `${p.flags}g`);
      re.lastIndex = 0;
      out = out.replace(re, this.replacement);
    }
    return out;
  }

  url(u: string): string {
    if (!this.enabled) return u;
    let out = u;
    try {
      const parsed = new URL(u);
      let changed = false;
      for (const k of [...parsed.searchParams.keys()]) {
        if (this.query.has(k)) {
          parsed.searchParams.set(k, this.replacement);
          changed = true;
        }
      }
      if (parsed.username || parsed.password) {
        parsed.username = "";
        parsed.password = "";
        changed = true;
      }
      if (changed) out = parsed.toString();
    } catch {
      // not an absolute URL; patterns still apply
    }
    return this.text(out);
  }

  headersMap(h: Record<string, string>): Record<string, string> {
    if (!this.enabled) return h;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(h)) out[k] = this.headers.has(k.toLowerCase()) ? this.replacement : this.text(v);
    return out;
  }

  /** Redact a JSON-ish value (tool args/results, parsed bodies). */
  value(v: unknown): unknown {
    if (!this.enabled || v === undefined) return v;
    const copy = mapStrings(v, (s) => this.text(s));
    if (this.opts && this.opts.paths?.length) replacePaths(copy, this.opts.paths, this.replacement);
    return copy;
  }

  /** Redact a body string. JSON bodies are parsed so `paths` apply; others get pattern redaction only. */
  body(body: string | null, encoding: "utf8" | "base64"): string | null {
    if (!this.enabled || body === null || encoding !== "utf8") return body;
    const parsed = tryParseJson(body);
    if (parsed.ok && this.opts && this.opts.paths?.length) {
      const red = this.value(parsed.value);
      return JSON.stringify(red);
    }
    return this.text(body);
  }

  request(r: HttpRequestRecord): HttpRequestRecord {
    if (!this.enabled) return r;
    return { ...r, url: this.url(r.url), headers: this.headersMap(r.headers), body: this.body(r.body, r.bodyEncoding) };
  }

  interaction<T extends Interaction>(i: T): T {
    if (!this.enabled) return i;
    let out: Interaction;
    if (i.kind === "http") {
      const h = i as HttpInteraction;
      out = {
        ...h,
        request: this.request(h.request),
        response: h.response && {
          ...h.response,
          headers: this.headersMap(h.response.headers),
          body: this.body(h.response.body, h.response.bodyEncoding) ?? "",
        },
        error: h.error && { ...h.error, message: this.text(h.error.message) },
      };
    } else {
      const t = i as ToolInteraction;
      out = {
        ...t,
        args: this.value(t.args) as unknown[],
        ...(t.result !== undefined ? { result: this.value(t.result) } : {}),
        error: t.error && { ...t.error, message: this.text(t.error.message) },
      };
      if (out.error === undefined) delete out.error;
    }
    if (out.kind === "http" && out.error === undefined) delete out.error;
    if (out.kind === "http" && out.response === undefined) delete out.response;
    const hooked = this.opts && this.opts.hook ? this.opts.hook(structuredClone(out)) : out;
    return hooked as T;
  }
}
