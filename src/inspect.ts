import type { CassetteData, HttpInteraction, Interaction } from "./cassette.js";
import { type JsonChange, jsonDiff, tryParseJson } from "./json.js";

export interface InteractionSummary {
  id: number;
  kind: "http" | "tool";
  /** `POST https://...` or tool name */
  target: string;
  /** HTTP status, `ok`, or `error: <name>` */
  outcome: string;
  durationMs: number;
  requestBytes: number;
  responseBytes: number;
  /** For LLM-looking JSON bodies: model name and token usage if present. */
  model?: string;
  usage?: { input?: number; output?: number };
}

const bytes = (s: string | null | undefined, enc?: string) =>
  !s ? 0 : enc === "base64" ? Buffer.from(s, "base64").byteLength : Buffer.byteLength(s, "utf8");

/** Pull model/usage from common LLM response shapes (OpenAI-style and Anthropic-style). */
function llmInfo(i: HttpInteraction): Pick<InteractionSummary, "model" | "usage"> {
  if (!i.response || i.response.bodyEncoding !== "utf8") return {};
  const parsed = tryParseJson(i.response.body);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) return {};
  const v = parsed.value as Record<string, unknown>;
  const usage = v.usage as Record<string, unknown> | undefined;
  const num = (x: unknown) => (typeof x === "number" ? x : undefined);
  const out: Pick<InteractionSummary, "model" | "usage"> = {};
  if (typeof v.model === "string") out.model = v.model;
  if (usage && typeof usage === "object") {
    out.usage = {
      input: num(usage.prompt_tokens) ?? num(usage.input_tokens),
      output: num(usage.completion_tokens) ?? num(usage.output_tokens),
    };
  }
  return out;
}

export function summarizeInteraction(i: Interaction): InteractionSummary {
  if (i.kind === "http") {
    return {
      id: i.id,
      kind: "http",
      target: `${i.request.method} ${i.request.url}`,
      outcome: i.error ? `error: ${i.error.name}` : String(i.response?.status),
      durationMs: i.timing.durationMs,
      requestBytes: bytes(i.request.body, i.request.bodyEncoding),
      responseBytes: bytes(i.response?.body, i.response?.bodyEncoding),
      ...llmInfo(i),
    };
  }
  return {
    id: i.id,
    kind: "tool",
    target: i.name,
    outcome: i.error ? `error: ${i.error.name}` : "ok",
    durationMs: i.timing.durationMs,
    requestBytes: Buffer.byteLength(JSON.stringify(i.args)),
    responseBytes: i.result === undefined ? 0 : Buffer.byteLength(JSON.stringify(i.result)),
  };
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function trunc(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export interface InspectOptions {
  /** Print request/response bodies and tool args/results. */
  bodies?: boolean;
  /** Max characters per printed body. Default 2000. */
  maxBody?: number;
}

function pretty(body: string, enc: string, max: number): string {
  if (enc === "base64") return `<${bytes(body, enc)} bytes binary>`;
  const p = tryParseJson(body);
  const text = p.ok ? JSON.stringify(p.value, null, 2) : body;
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more chars)` : text;
}

/** Human-readable listing of a cassette. */
export function formatInspect(c: CassetteData, opts: InspectOptions = {}): string {
  const rows = c.interactions.map(summarizeInteraction);
  const http = rows.filter((r) => r.kind === "http").length;
  const totalMs = rows.reduce((a, r) => a + r.durationMs, 0);
  const tokIn = rows.reduce((a, r) => a + (r.usage?.input ?? 0), 0);
  const tokOut = rows.reduce((a, r) => a + (r.usage?.output ?? 0), 0);
  const lines = [
    `cassette: ${c.name} (format v${c.version})`,
    `recorded: ${c.meta.recordedAt} with ${c.meta.recordedWith}${c.meta.frozenTime ? `; frozen time ${c.meta.frozenTime}` : ""}${c.meta.seed !== undefined ? `; seed ${c.meta.seed}` : ""}`,
    `interactions: ${rows.length} (${http} http, ${rows.length - http} tool); recorded duration ${totalMs} ms` +
      (tokIn || tokOut ? `; tokens in/out ${tokIn}/${tokOut}` : ""),
    "",
  ];
  if (!rows.length) return lines.join("\n");
  lines.push(`${pad("#", 4)}${pad("kind", 6)}${pad("outcome", 16)}${pad("ms", 8)}target`);
  for (const r of rows) {
    const extra = r.model ? `  [${r.model}${r.usage ? ` ${r.usage.input ?? "?"}→${r.usage.output ?? "?"} tok` : ""}]` : "";
    lines.push(`${pad(String(r.id), 4)}${pad(r.kind, 6)}${pad(trunc(r.outcome, 15), 16)}${pad(String(r.durationMs), 8)}${trunc(r.target, 100)}${extra}`);
  }
  if (opts.bodies) {
    const max = opts.maxBody ?? 2000;
    for (const i of c.interactions) {
      lines.push("", `── #${i.id} ${i.kind === "http" ? `${i.request.method} ${i.request.url}` : `tool ${i.name}`}`);
      if (i.kind === "http") {
        if (i.request.body !== null) lines.push("request body:", pretty(i.request.body, i.request.bodyEncoding, max));
        if (i.response) lines.push(`response ${i.response.status}:`, pretty(i.response.body, i.response.bodyEncoding, max));
      } else {
        lines.push(`args: ${trunc(JSON.stringify(i.args), max)}`);
        if (i.result !== undefined) lines.push(`result: ${trunc(JSON.stringify(i.result, null, 2), max)}`);
      }
      if (i.error) lines.push(`error: ${i.error.name}: ${i.error.message}`);
    }
  }
  return lines.join("\n");
}

// ---------------- diff ----------------

export interface InteractionDiff {
  index: number;
  status: "added" | "removed" | "changed";
  a?: InteractionSummary;
  b?: InteractionSummary;
  changes: JsonChange[];
}

export interface CassetteDiff {
  same: boolean;
  diffs: InteractionDiff[];
}

export interface DiffOptions {
  /** Compare timing too. Default false (timings always differ between recordings). */
  includeTiming?: boolean;
  /** Extra dot paths (within each interaction) to ignore, e.g. `response.headers.date`. */
  ignorePaths?: string[];
}

/** Turn an interaction into a comparable JSON value (bodies parsed when they are JSON). */
function comparable(i: Interaction, opts: DiffOptions): Record<string, unknown> {
  const v = JSON.parse(JSON.stringify(i)) as Record<string, unknown>;
  delete v.id;
  if (!opts.includeTiming) delete v.timing;
  if (i.kind === "http") {
    const req = v.request as Record<string, unknown>;
    if (typeof req.body === "string" && i.request.bodyEncoding === "utf8") {
      const p = tryParseJson(req.body);
      if (p.ok) req.body = p.value;
    }
    const res = v.response as Record<string, unknown> | undefined;
    if (res && typeof res.body === "string" && i.response?.bodyEncoding === "utf8") {
      const p = tryParseJson(res.body);
      if (p.ok) res.body = p.value;
    }
  }
  return v;
}

function ignored(path: string, ignore: string[]): boolean {
  return ignore.some((p) => path === p || path.startsWith(`${p}.`));
}

/**
 * Compare two cassettes interaction by interaction (by position). Useful to review what
 * changed after re-recording.
 */
export function diffCassettes(a: CassetteData, b: CassetteData, opts: DiffOptions = {}): CassetteDiff {
  const diffs: InteractionDiff[] = [];
  const n = Math.max(a.interactions.length, b.interactions.length);
  const ignore = opts.ignorePaths ?? [];
  for (let i = 0; i < n; i++) {
    const ia = a.interactions[i];
    const ib = b.interactions[i];
    if (ia && !ib) diffs.push({ index: i, status: "removed", a: summarizeInteraction(ia), changes: [] });
    else if (!ia && ib) diffs.push({ index: i, status: "added", b: summarizeInteraction(ib), changes: [] });
    else if (ia && ib) {
      const changes = jsonDiff(comparable(ia, opts), comparable(ib, opts)).filter((c) => !ignored(c.path, ignore));
      if (changes.length) diffs.push({ index: i, status: "changed", a: summarizeInteraction(ia), b: summarizeInteraction(ib), changes });
    }
  }
  return { same: diffs.length === 0, diffs };
}

export function formatDiff(d: CassetteDiff, nameA: string, nameB: string): string {
  if (d.same) return `no differences between ${nameA} and ${nameB}`;
  const fmt = (v: unknown) => {
    const s = JSON.stringify(v) ?? "undefined";
    return s.length > 120 ? `${s.slice(0, 117)}...` : s;
  };
  const lines = [`--- ${nameA}`, `+++ ${nameB}`, `${d.diffs.length} interaction(s) differ`, ""];
  for (const x of d.diffs) {
    if (x.status === "added") lines.push(`+ #${x.index} ${x.b?.kind} ${x.b?.target} (${x.b?.outcome})`);
    else if (x.status === "removed") lines.push(`- #${x.index} ${x.a?.kind} ${x.a?.target} (${x.a?.outcome})`);
    else {
      lines.push(`~ #${x.index} ${x.b?.kind} ${x.b?.target}`);
      for (const c of x.changes.slice(0, 20)) {
        if (c.kind === "added") lines.push(`    + ${c.path}: ${fmt(c.b)}`);
        else if (c.kind === "removed") lines.push(`    - ${c.path}: ${fmt(c.a)}`);
        else lines.push(`    ~ ${c.path}: ${fmt(c.a)} -> ${fmt(c.b)}`);
      }
      if (x.changes.length > 20) lines.push(`    … ${x.changes.length - 20} more change(s)`);
    }
  }
  return lines.join("\n");
}
