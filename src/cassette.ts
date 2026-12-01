import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Current cassette format version. Bump on breaking changes to the JSON shape. */
export const CASSETTE_VERSION = 1;

export type BodyEncoding = "utf8" | "base64";

export interface RecordedError {
  name: string;
  message: string;
  /** Optional error code (e.g. `ECONNRESET`). */
  code?: string;
}

export interface Timing {
  /** ISO-8601 timestamp when the call started (frozen clock when time is frozen). */
  startedAt: string;
  durationMs: number;
}

export interface HttpRequestRecord {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** `null` when the request had no body. */
  body: string | null;
  bodyEncoding: BodyEncoding;
}

export interface HttpResponseRecord {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: BodyEncoding;
}

export interface HttpInteraction {
  kind: "http";
  /** Position in the cassette, 0-based. */
  id: number;
  request: HttpRequestRecord;
  /** Absent when the request failed at the network level (see `error`). */
  response?: HttpResponseRecord;
  error?: RecordedError;
  timing: Timing;
}

export interface ToolInteraction {
  kind: "tool";
  id: number;
  name: string;
  /** Positional arguments after a JSON round trip. */
  args: unknown[];
  /** Return value after a JSON round trip. Absent when the tool returned `undefined` or threw. */
  result?: unknown;
  error?: RecordedError;
  timing: Timing;
}

export type Interaction = HttpInteraction | ToolInteraction;

export interface CassetteMeta {
  /** Library that wrote the file. */
  recordedWith: string;
  /** When the cassette was (last) recorded. Frozen value when time is frozen. */
  recordedAt: string;
  /** Frozen wall-clock time (ISO) used during recording, if time was frozen. */
  frozenTime?: string;
  /** Seed for deterministic ids/random, if used. */
  seed?: number;
}

export interface CassetteData {
  $schema?: string;
  version: typeof CASSETTE_VERSION;
  name: string;
  meta: CassetteMeta;
  interactions: Interaction[];
}

export class CassetteFormatError extends Error {
  constructor(
    message: string,
    readonly errors: string[] = [],
  ) {
    super(errors.length ? `${message}:\n  - ${errors.join("\n  - ")}` : message);
    this.name = "CassetteFormatError";
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrMap = (v: unknown) => isObj(v) && Object.values(v).every((x) => typeof x === "string");

function checkTiming(t: unknown, where: string, errors: string[]): void {
  if (!isObj(t)) return void errors.push(`${where}.timing must be an object`);
  if (typeof t.startedAt !== "string" || Number.isNaN(Date.parse(t.startedAt))) errors.push(`${where}.timing.startedAt must be an ISO date string`);
  if (typeof t.durationMs !== "number" || t.durationMs < 0) errors.push(`${where}.timing.durationMs must be a non-negative number`);
}

function checkError(e: unknown, where: string, errors: string[]): void {
  if (e === undefined) return;
  if (!isObj(e) || typeof e.name !== "string" || typeof e.message !== "string") {
    errors.push(`${where}.error must have string name and message`);
  } else if (e.code !== undefined && typeof e.code !== "string") errors.push(`${where}.error.code must be a string`);
}

const ENCODINGS = new Set(["utf8", "base64"]);

/**
 * Structural validation matching `schema/cassette.v1.schema.json`.
 * Returns a list of problems (empty when valid).
 */
export function validateCassette(data: unknown): string[] {
  const errors: string[] = [];
  if (!isObj(data)) return ["cassette must be a JSON object"];
  if (data.version !== CASSETTE_VERSION) {
    errors.push(`unsupported cassette version ${JSON.stringify(data.version)} (expected ${CASSETTE_VERSION})`);
    return errors;
  }
  if (typeof data.name !== "string" || !data.name) errors.push("name must be a non-empty string");
  if (!isObj(data.meta)) errors.push("meta must be an object");
  else {
    if (typeof data.meta.recordedWith !== "string") errors.push("meta.recordedWith must be a string");
    if (typeof data.meta.recordedAt !== "string") errors.push("meta.recordedAt must be a string");
    if (data.meta.frozenTime !== undefined && typeof data.meta.frozenTime !== "string") errors.push("meta.frozenTime must be a string");
    if (data.meta.seed !== undefined && !Number.isInteger(data.meta.seed)) errors.push("meta.seed must be an integer");
  }
  if (!Array.isArray(data.interactions)) {
    errors.push("interactions must be an array");
    return errors;
  }
  data.interactions.forEach((it: unknown, i: number) => {
    const w = `interactions[${i}]`;
    if (!isObj(it)) return void errors.push(`${w} must be an object`);
    if (it.id !== i) errors.push(`${w}.id must equal its index (${i})`);
    checkTiming(it.timing, w, errors);
    checkError(it.error, w, errors);
    if (it.kind === "http") {
      const rq = it.request;
      if (!isObj(rq)) errors.push(`${w}.request must be an object`);
      else {
        if (typeof rq.method !== "string") errors.push(`${w}.request.method must be a string`);
        if (typeof rq.url !== "string") errors.push(`${w}.request.url must be a string`);
        if (!isStrMap(rq.headers)) errors.push(`${w}.request.headers must map strings to strings`);
        if (rq.body !== null && typeof rq.body !== "string") errors.push(`${w}.request.body must be a string or null`);
        if (!ENCODINGS.has(rq.bodyEncoding as string)) errors.push(`${w}.request.bodyEncoding must be utf8 or base64`);
      }
      if (it.response === undefined) {
        if (it.error === undefined) errors.push(`${w} needs a response or an error`);
      } else if (!isObj(it.response)) errors.push(`${w}.response must be an object`);
      else {
        const rs = it.response;
        if (!Number.isInteger(rs.status) || (rs.status as number) < 100 || (rs.status as number) > 599) errors.push(`${w}.response.status must be an HTTP status`);
        if (typeof rs.statusText !== "string") errors.push(`${w}.response.statusText must be a string`);
        if (!isStrMap(rs.headers)) errors.push(`${w}.response.headers must map strings to strings`);
        if (typeof rs.body !== "string") errors.push(`${w}.response.body must be a string`);
        if (!ENCODINGS.has(rs.bodyEncoding as string)) errors.push(`${w}.response.bodyEncoding must be utf8 or base64`);
      }
    } else if (it.kind === "tool") {
      if (typeof it.name !== "string" || !it.name) errors.push(`${w}.name must be a non-empty string`);
      if (!Array.isArray(it.args)) errors.push(`${w}.args must be an array`);
      if (it.result !== undefined && it.error !== undefined) errors.push(`${w} cannot have both result and error`);
    } else errors.push(`${w}.kind must be "http" or "tool"`);
  });
  return errors;
}

export function parseCassette(text: string, where = "cassette"): CassetteData {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new CassetteFormatError(`${where}: invalid JSON: ${(err as Error).message}`);
  }
  const errors = validateCassette(data);
  if (errors.length) throw new CassetteFormatError(`${where}: invalid cassette`, errors);
  return data as CassetteData;
}

export async function readCassette(path: string): Promise<CassetteData | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return parseCassette(text, path);
}

/** Pretty JSON with a trailing newline, written atomically so a crash never leaves half a cassette. */
export async function writeCassette(path: string, data: CassetteData): Promise<void> {
  const errors = validateCassette(data);
  if (errors.length) throw new CassetteFormatError("refusing to write an invalid cassette", errors);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
  await rename(tmp, path);
}

/** Make a cassette name safe as a relative file path: keeps `/` for folders, strips `..` and odd characters. */
export function cassetteFileName(name: string): string {
  const parts = name
    .split(/[/\\]+/)
    .map((p) =>
      p
        .trim()
        .replace(/[^\w.-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .replace(/^\.+/, ""),
    )
    .filter((p) => p && p !== "." && p !== "..");
  if (!parts.length) throw new Error(`invalid cassette name ${JSON.stringify(name)}`);
  return `${parts.join("/")}.cassette.json`;
}
