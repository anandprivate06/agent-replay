import type { HttpRequestRecord, Interaction } from "./cassette.js";
import { deletePaths, jsonDiff, stableStringify, tryParseJson } from "./json.js";

export type MatchMode = "exact" | "normalized";

export interface MatchOptions {
  /**
   * `normalized` (default): method case-insensitive, URL query params sorted, JSON bodies compared
   * structurally (key order ignored), non-JSON bodies compared with whitespace collapsed.
   * `exact`: method, full URL and body string must be identical.
   */
  mode?: MatchMode;
  /** Header names that must also match. Default none (headers are ignored). */
  headers?: string[];
  /** Query params to ignore (normalized mode). */
  ignoreQueryParams?: string[];
  /** Dot paths removed from JSON request bodies before comparing, e.g. `metadata.request_id`, `messages.*.id`. */
  ignoreBodyPaths?: string[];
  /** Dot paths removed from tool args before comparing, e.g. `0.requestId`. */
  ignoreArgPaths?: string[];
  /**
   * Custom matcher for HTTP requests. Return `true`/`false` to decide, or `undefined` to fall back
   * to the built-in comparison. Both requests have already been redacted.
   */
  custom?: (incoming: HttpRequestRecord, recorded: HttpRequestRecord) => boolean | undefined;
  /** Allow one recorded interaction to answer several identical requests. Default false (each is used once, in order). */
  allowReuse?: boolean;
}

function normUrl(url: string, opts: MatchOptions): string {
  try {
    const u = new URL(url);
    const ignore = new Set(opts.ignoreQueryParams ?? []);
    const params = [...u.searchParams.entries()].filter(([k]) => !ignore.has(k)).sort(([a, x], [b, y]) => (a === b ? x.localeCompare(y) : a.localeCompare(b)));
    const q = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname}${q ? `?${q}` : ""}`;
  } catch {
    return url;
  }
}

function normBody(body: string | null, encoding: string, opts: MatchOptions): string {
  if (body === null || body === "") return "";
  if (encoding !== "utf8") return `b64:${body}`;
  const parsed = tryParseJson(body);
  if (parsed.ok) {
    if (opts.ignoreBodyPaths?.length) deletePaths(parsed.value, opts.ignoreBodyPaths);
    return `json:${stableStringify(parsed.value)}`;
  }
  return `text:${body.replace(/\s+/g, " ").trim()}`;
}

function headerKey(h: Record<string, string>, names: string[]): string {
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
  return names.map((n) => `${n.toLowerCase()}=${lower[n.toLowerCase()] ?? ""}`).join("\n");
}

/** Canonical key for a request; two requests match when their keys are equal. */
export function requestKey(r: HttpRequestRecord, opts: MatchOptions = {}): string {
  const hk = opts.headers?.length ? `\n${headerKey(r.headers, opts.headers)}` : "";
  if (opts.mode === "exact") return `${r.method} ${r.url}\n${r.bodyEncoding}:${r.body ?? ""}${hk}`;
  return `${r.method.toUpperCase()} ${normUrl(r.url, opts)}\n${normBody(r.body, r.bodyEncoding, opts)}${hk}`;
}

export function requestsMatch(a: HttpRequestRecord, b: HttpRequestRecord, opts: MatchOptions = {}): boolean {
  const c = opts.custom?.(a, b);
  if (c !== undefined) return c;
  return requestKey(a, opts) === requestKey(b, opts);
}

export function toolKey(name: string, args: unknown[], opts: MatchOptions = {}): string {
  const copy = JSON.parse(JSON.stringify(args ?? [])) as unknown[];
  if (opts.ignoreArgPaths?.length) deletePaths(copy, opts.ignoreArgPaths);
  return `${name}\n${stableStringify(copy)}`;
}

/** Short human explanation of why `incoming` differs from the closest recorded request. */
export function explainMismatch(incoming: HttpRequestRecord, recorded: Interaction[], opts: MatchOptions = {}): string {
  const http = recorded.filter((i) => i.kind === "http");
  if (!http.length) return "the cassette has no HTTP interactions";
  const sameTarget = http.filter(
    (i) => i.request.method.toUpperCase() === incoming.method.toUpperCase() && normUrl(i.request.url, opts) === normUrl(incoming.url, opts),
  );
  if (!sameTarget.length) {
    const targets = [...new Set(http.map((i) => `${i.request.method} ${i.request.url}`))].slice(0, 5);
    return `no recorded request to ${incoming.method} ${incoming.url}; recorded targets: ${targets.join(", ")}`;
  }
  const closest = sameTarget[0] as Extract<Interaction, { kind: "http" }>;
  const pa = tryParseJson(incoming.body ?? "");
  const pb = tryParseJson(closest.request.body ?? "");
  if (pa.ok && pb.ok) {
    if (opts.ignoreBodyPaths?.length) {
      deletePaths(pa.value, opts.ignoreBodyPaths);
      deletePaths(pb.value, opts.ignoreBodyPaths);
    }
    const changes = jsonDiff(pb.value, pa.value).slice(0, 5);
    if (changes.length) {
      const fmt = (v: unknown) => {
        const s = JSON.stringify(v) ?? "undefined";
        return s.length > 80 ? `${s.slice(0, 77)}...` : s;
      };
      return `closest recorded request is interaction #${closest.id}; body differs at: ${changes
        .map((c) => `${c.path} (${c.kind}${c.kind === "changed" ? `: ${fmt(c.a)} -> ${fmt(c.b)}` : ""})`)
        .join("; ")}`;
    }
    return `closest recorded request is interaction #${closest.id} (already used; set match.allowReuse to replay it again)`;
  }
  return `closest recorded request is interaction #${closest.id}; bodies differ`;
}
