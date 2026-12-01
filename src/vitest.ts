import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { type CassetteHandle, type UseCassetteOptions, useCassette as useCassetteCore } from "./testing.js";

export type { CassetteHandle, UseCassetteOptions } from "./testing.js";

/** `useCassette` wired to vitest's hooks (no `globals: true` needed). */
export function useCassette(name: string, opts: UseCassetteOptions = {}): CassetteHandle {
  return useCassetteCore(name, { ...opts, hooks: { beforeAll, afterAll, beforeEach, afterEach, testName: () => expect.getState().currentTestName, ...opts.hooks } });
}
