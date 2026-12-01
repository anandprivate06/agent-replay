import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);

/** The real Date, captured at import so frozen clocks never leak into internals. */
export const RealDate = Date;

/**
 * Code running inside a live call that is being recorded (the real fetch, a real tool function)
 * sees real time, ids and randomness. Otherwise work that only happens while recording would
 * consume the seeded sequences and replay would drift.
 */
export const passthroughScope = new AsyncLocalStorage<true>();
const live = () => passthroughScope.getStore() === true;

export interface FreezeOptions {
  /**
   * Freeze wall-clock time. `true` uses the time recorded in the cassette (or the current
   * time when recording a new one); a string/number/Date sets it explicitly.
   */
  time?: boolean | string | number | Date;
  /** Advance the frozen clock by this many ms on every read. Default 0. */
  tickMs?: number;
  /** Make `crypto.randomUUID()` (global and `node:crypto`) return a seeded sequence. */
  ids?: boolean;
  /** Make `Math.random()` return a seeded sequence. */
  random?: boolean;
  /** Seed for ids/random. Default: from the cassette, else 1. */
  seed?: number;
}

/** mulberry32: small, fast, deterministic PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uuidFrom(rand: () => number): string {
  const b = Array.from({ length: 16 }, () => Math.floor(rand() * 256));
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = b.map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Deterministic clock, ids and randomness. Use the methods directly (`now()`, `uuid()`)
 * or `install()` to patch `Date`, `Math.random` and `crypto.randomUUID` globally.
 */
export class Determinism {
  private t: number;
  private readonly tick: number;
  private readonly idRand: () => number;
  private readonly mathRand: () => number;
  private restoreFns: (() => void)[] = [];

  constructor(
    readonly startTime: number,
    readonly seed: number,
    private readonly opts: FreezeOptions,
  ) {
    this.t = startTime;
    this.tick = opts.tickMs ?? 0;
    this.idRand = mulberry32(seed);
    this.mathRand = mulberry32(seed ^ 0x9e3779b9);
  }

  now(): number {
    const v = this.t;
    this.t += this.tick;
    return v;
  }

  isoNow(): string {
    return new RealDate(this.now()).toISOString();
  }

  uuid(): string {
    return uuidFrom(this.idRand);
  }

  random(): number {
    return this.mathRand();
  }

  get installed(): boolean {
    return this.restoreFns.length > 0;
  }

  /** Patch globals according to the options. Returns a restore function (also called by `restore()`). */
  install(): () => void {
    if (this.installed) return () => this.restore();
    const opts = this.opts;
    if (opts.time !== undefined && opts.time !== false) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const self = this;
      const Frozen = class extends RealDate {
        constructor(...args: unknown[]) {
          if (args.length === 0) super(live() ? RealDate.now() : self.now());
          else super(...(args as [string | number | Date]));
        }
        static override now(): number {
          return live() ? RealDate.now() : self.now();
        }
      };
      const prev = globalThis.Date;
      globalThis.Date = Frozen as DateConstructor;
      this.restoreFns.push(() => {
        globalThis.Date = prev;
      });
    }
    if (opts.random) {
      const prev = Math.random;
      Math.random = () => (live() ? prev() : this.random());
      this.restoreFns.push(() => {
        Math.random = prev;
      });
    }
    if (opts.ids) {
      const webCrypto = globalThis.crypto as unknown as { randomUUID: () => string };
      const hadOwn = Object.prototype.hasOwnProperty.call(webCrypto, "randomUUID");
      const prevWeb = webCrypto.randomUUID;
      const realUUID = prevWeb.bind(webCrypto);
      const fn = () => (live() ? realUUID() : this.uuid()) as `${string}-${string}-${string}-${string}-${string}`;
      Object.defineProperty(webCrypto, "randomUUID", { value: fn, configurable: true, writable: true });
      const nodeCrypto = require("node:crypto") as { randomUUID: () => string };
      const prevNode = nodeCrypto.randomUUID;
      nodeCrypto.randomUUID = fn;
      syncBuiltinESMExports();
      this.restoreFns.push(() => {
        if (hadOwn) Object.defineProperty(webCrypto, "randomUUID", { value: prevWeb, configurable: true, writable: true });
        else delete (webCrypto as unknown as Record<string, unknown>).randomUUID;
        nodeCrypto.randomUUID = prevNode;
        syncBuiltinESMExports();
      });
    }
    return () => this.restore();
  }

  restore(): void {
    for (const fn of this.restoreFns.reverse()) fn();
    this.restoreFns = [];
  }
}

/** Resolve the frozen start time from options and (when replaying) the cassette. */
export function resolveStartTime(opt: FreezeOptions["time"], recorded?: string): number {
  if (opt instanceof RealDate) return opt.getTime();
  if (typeof opt === "number") return opt;
  if (typeof opt === "string") {
    const t = RealDate.parse(opt);
    if (Number.isNaN(t)) throw new Error(`freeze.time: invalid date ${JSON.stringify(opt)}`);
    return t;
  }
  if (recorded) return RealDate.parse(recorded);
  return RealDate.now();
}
