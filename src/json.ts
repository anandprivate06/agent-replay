/** Small JSON helpers shared by matching, redaction and diffing. */

export type JsonPath = string;

/** JSON with object keys sorted recursively; `undefined` members are dropped. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableStringify(x))).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** JSON round trip: what a value looks like after being stored in a cassette. */
export function jsonClone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

export function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const t = text.trim();
  if (!t || !"{[".includes(t[0] as string)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(t) };
  } catch {
    return { ok: false };
  }
}

function splitPath(path: JsonPath): string[] {
  return path.split(".").filter((p) => p.length > 0);
}

/**
 * Visit every location matching a dot path (`a.b`, `messages.*.content`, `0.password`).
 * `*` matches any array index or object key. The callback receives the parent and key.
 */
export function visitPath(
  root: unknown,
  path: JsonPath,
  fn: (parent: Record<string, unknown> | unknown[], key: string | number) => void,
): void {
  const parts = splitPath(path);
  const walk = (node: unknown, i: number): void => {
    if (node === null || typeof node !== "object") return;
    const part = parts[i] as string;
    const last = i === parts.length - 1;
    const keys: (string | number)[] =
      part === "*"
        ? Array.isArray(node)
          ? node.map((_, j) => j)
          : Object.keys(node)
        : Array.isArray(node)
          ? /^\d+$/.test(part)
            ? [Number(part)]
            : []
          : [part];
    for (const k of keys) {
      const container = node as Record<string, unknown> & unknown[];
      if (!(k in container)) continue;
      if (last) fn(container, k);
      else walk(container[k as never], i + 1);
    }
  };
  if (parts.length) walk(root, 0);
}

export function deletePaths(root: unknown, paths: JsonPath[]): void {
  for (const p of paths) {
    visitPath(root, p, (parent, key) => {
      if (Array.isArray(parent)) parent[key as number] = null;
      else delete parent[key as string];
    });
  }
}

export function replacePaths(root: unknown, paths: JsonPath[], replacement: unknown): void {
  for (const p of paths) {
    visitPath(root, p, (parent, key) => {
      (parent as Record<string | number, unknown>)[key] = replacement;
    });
  }
}

/** Apply `fn` to every string inside a JSON value (keys untouched). Returns a new value. */
export function mapStrings(v: unknown, fn: (s: string) => string): unknown {
  if (typeof v === "string") return fn(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapStrings(x, fn);
    return out;
  }
  return v;
}

export interface JsonChange {
  path: string;
  kind: "added" | "removed" | "changed";
  a?: unknown;
  b?: unknown;
}

/** Structural diff of two JSON values, reporting leaf-level changes with dot paths. */
export function jsonDiff(a: unknown, b: unknown, path = "", out: JsonChange[] = []): JsonChange[] {
  const isObj = (x: unknown) => x !== null && typeof x === "object";
  if (isObj(a) && isObj(b) && Array.isArray(a) === Array.isArray(b)) {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    const keys = Array.isArray(a) ? [...new Set([...ka, ...kb])].sort((x, y) => Number(x) - Number(y)) : [...new Set([...ka, ...kb])].sort();
    for (const k of keys) {
      const p = path ? `${path}.${k}` : k;
      const inA = Object.prototype.hasOwnProperty.call(a, k);
      const inB = Object.prototype.hasOwnProperty.call(b, k);
      const va = (a as Record<string, unknown>)[k];
      const vb = (b as Record<string, unknown>)[k];
      if (inA && !inB) out.push({ path: p, kind: "removed", a: va });
      else if (!inA && inB) out.push({ path: p, kind: "added", b: vb });
      else jsonDiff(va, vb, p, out);
    }
    return out;
  }
  if (stableStringify(a) !== stableStringify(b)) out.push({ path: path || "(root)", kind: "changed", a, b });
  return out;
}
