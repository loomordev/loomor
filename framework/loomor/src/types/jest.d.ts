/**
 * The jest-shaped globals the core's own tests run under.
 *
 * `npm run test:legacy` loads the harness's jest-compat shim, which installs these on
 * globalThis; the sources never see them. Declared so the in-tree *.test.ts
 * files stay type-checkable without pulling @types/jest into the build.
 */

export {}

declare global {
  interface Matchers {
    toBe(expected: unknown): void
    toEqual(expected: unknown): void
    toContain(expected: unknown): void
    toHaveLength(length: number): void
    toBeGreaterThan(value: number): void
    toBeLessThan(value: number): void
    toBeGreaterThanOrEqual(value: number): void
    toBeLessThanOrEqual(value: number): void
    toBeDefined(): void
    toBeUndefined(): void
    toBeTruthy(): void
    toBeFalsy(): void
    toBeInstanceOf(expected: unknown): void
    toMatch(pattern: RegExp | string): void
    toMatchObject(expected: unknown): void
    toHaveProperty(path: string, value?: unknown): void
    toHaveBeenCalled(): void
    toHaveBeenCalledWith(...args: unknown[]): void
    toHaveBeenCalledTimes(times: number): void
    toThrow(pattern?: RegExp | string): void
    not: Matchers
  }

  function describe(name: string, fn: () => void): void
  function test(name: string, fn: () => void | Promise<void>): void
  function it(name: string, fn: () => void | Promise<void>): void
  function beforeEach(fn: () => void | Promise<void>): void
  function afterEach(fn: () => void | Promise<void>): void
  function beforeAll(fn: () => void | Promise<void>): void
  function afterAll(fn: () => void | Promise<void>): void
  function expect(actual: unknown): Matchers

  const jest: {
    spyOn(target: object, key: string, access?: 'get' | 'set'): {
      mockRestore(): void
      mockClear(): void
    }
  }
}
