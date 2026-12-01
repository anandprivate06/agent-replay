import { type Cassette, type CassetteOptions, openCassette } from "./session.js";

type Hook = (fn: () => Promise<void> | void) => void;

export interface TestHooks {
  beforeAll?: Hook;
  afterAll?: Hook;
  beforeEach?: Hook;
  afterEach?: Hook;
  /** Returns the running test's name (used by `scope: "test"`). Default: `expect.getState().currentTestName`. */
  testName?: () => string | undefined;
}

export interface UseCassetteOptions extends CassetteOptions {
  /**
   * `suite` (default): one cassette for the enclosing `describe`, opened in beforeAll.
   * `test`: one cassette per test, named `<name>/<test name>`, opened in beforeEach.
   */
  scope?: "suite" | "test";
  /** Patch `globalThis.fetch` while the cassette is open. Default true. */
  installFetch?: boolean;
  /** Test-runner hooks. Default: the globals (`beforeAll`, ... as provided by jest or vitest with `globals: true`). */
  hooks?: TestHooks;
}

export interface CassetteHandle {
  /** The open cassette. Only valid inside tests (after the before hook ran). */
  readonly cassette: Cassette;
  /** Shorthand for `cassette.fetch`. */
  readonly fetch: Cassette["fetch"];
  /** Shorthand for `cassette.wrapTool`. */
  wrapTool: Cassette["wrapTool"];
}

function currentTestName(): string | undefined {
  const expectGlobal = (globalThis as { expect?: { getState?: () => { currentTestName?: string } } }).expect;
  return expectGlobal?.getState?.().currentTestName;
}

function pickHooks(hooks: TestHooks | undefined): Required<TestHooks> {
  const g = globalThis as unknown as TestHooks;
  const h = { beforeAll: g.beforeAll, afterAll: g.afterAll, beforeEach: g.beforeEach, afterEach: g.afterEach, testName: currentTestName, ...hooks };
  const missing = (["beforeAll", "afterAll", "beforeEach", "afterEach"] as const).filter((k) => typeof h[k] !== "function");
  if (missing.length) {
    throw new Error(
      `useCassette: test hooks not found (${missing.join(", ")}). With vitest, import { useCassette } from "agent-replay/vitest" or enable globals; ` +
        `otherwise pass { hooks: { beforeAll, afterAll, beforeEach, afterEach } }.`,
    );
  }
  return h as Required<TestHooks>;
}

/**
 * Register hooks that open a cassette before tests and close (and save) it after.
 *
 * ```ts
 * describe("agent", () => {
 *   const tape = useCassette("weather-agent");
 *   it("answers", async () => {
 *     const answer = await runAgent({ fetch: tape.fetch, tools: { weather: tape.wrapTool("weather", getWeather) } });
 *   });
 * });
 * ```
 */
export function useCassette(name: string, opts: UseCassetteOptions = {}): CassetteHandle {
  const hooks = pickHooks(opts.hooks);
  let current: Cassette | undefined;
  let restore: (() => void) | undefined;
  const open = async () => {
    const testName = opts.scope === "test" ? hooks.testName() : undefined;
    current = await openCassette(testName ? `${name}/${testName}` : name, opts);
    if (opts.installFetch !== false) restore = current.installFetch();
  };
  const close = async () => {
    restore?.();
    const c = current;
    current = undefined;
    await c?.close();
  };
  if (opts.scope === "test") {
    hooks.beforeEach(open);
    hooks.afterEach(close);
  } else {
    hooks.beforeAll(open);
    hooks.afterAll(close);
  }
  const get = (): Cassette => {
    if (!current) throw new Error(`cassette "${name}" is not open (use it inside a test)`);
    return current;
  };
  return {
    get cassette() {
      return get();
    },
    get fetch() {
      return ((input, init) => get().fetch(input, init)) as Cassette["fetch"];
    },
    wrapTool: ((toolName: string, fn: (...a: unknown[]) => unknown) =>
      (...args: unknown[]) =>
        get().wrapTool(toolName, fn)(...args)) as Cassette["wrapTool"],
  };
}
