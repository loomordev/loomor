// DX Sugar Layer (optional) — helpers that expand to Core API primitives.
// Normative: sugar rules; every helper expands to get/set/commit only.
//
// They are NOT "compile-away" in the shipped implementation: the compiler leaves a
// call site as written and the helper runs from the runtime bundle. The
// expansion-to-core-primitives rule is what matters — no helper keeps state of its
// own outside a bridge, so behavior is identical whether a future compiler inlines
// one or the runtime evaluates it.

import { createBridge, getBridge, type BridgeApi, type BridgeState } from './Bridge.js'
import { LoomorError } from './errors.js'

/** Any reactive state bag a sugar helper may read or write. */
export type MutableState = Record<string, unknown>

/** The list-oriented sugar surface `useBridge` returns. */
export interface BridgeSugarApi {
  readonly state: BridgeState
  add(item: unknown, key?: string): void
  removeById(id: unknown, key?: string): void
  removeByIndex(index: number, key?: string): void
  update(updater: readonly unknown[] | ((items: unknown[]) => unknown[]), key?: string): void
  clear(key?: string): void
  toggle(index: number, prop: string, key?: string): void
  batch(fn: () => void): void
  select(key: string, predicate?: unknown): unknown
  _core: BridgeApi
}

/**
 * Bridge Sugar APIs — all expansions go through the Bridge core (get/set).
 *
 * Public API: an app imports this, the framework never does. It finds
 * the bridge or creates it, so a sugar-only island can list-mutate shared state
 * without writing the four `bridge.set({ items: … })` calls by hand.
 */
export function useBridge(bridgeId: string, initialState: BridgeState = {}): BridgeSugarApi {
  let bridge: BridgeApi
  try {
    bridge = getBridge(bridgeId)
  } catch {
    bridge = createBridge(bridgeId, { state: initialState })
  }

  const readList = (key: string): unknown[] => (bridge.get(key) ?? []) as unknown[]

  return {
    get state() {
      return bridge.get()
    },

    add(item, key = 'items') {
      bridge.set({ [key]: [...readList(key), item] })
    },

    removeById(id, key = 'items') {
      bridge.set({ [key]: readList(key).filter((item) => (item as { id?: unknown })?.id !== id) })
    },

    removeByIndex(index, key = 'items') {
      bridge.set({ [key]: readList(key).filter((_, i) => i !== index) })
    },

    update(updater, key = 'items') {
      const current = bridge.get(key)
      const updated = typeof updater === 'function' ? updater([...(readList(key))]) : updater
      void current
      bridge.set({ [key]: updated })
    },

    clear(key = 'items') {
      bridge.set({ [key]: [] })
    },

    toggle(index, prop, key = 'items') {
      const current = readList(key)
      if (!current[index]) return
      const next = current.map((item, i) => (i === index
        ? { ...(item as MutableState), [prop]: !(item as MutableState)[prop] }
        : item))
      bridge.set({ [key]: next })
    },

    /** batch(fn) — every set() inside fn coalesces into one atomic commit. */
    batch(fn) {
      return bridge.batch(fn)
    },

    /** select(key) — read sugar; predicate form is forbidden. */
    select(key, predicate) {
      if (typeof predicate === 'function') {
        throw new LoomorError('E_BRIDGE_SELECT_PREDICATE', `select() with a predicate is forbidden on '${bridgeId}'`)
      }
      return bridge.select(key)
    },

    _core: bridge,
  }
}

/**
 * List Mutation Helpers
 */
function mutateList(
  state: MutableState,
  listKey: string,
  index: number,
  mutator: (item: MutableState) => void,
): void {
  if (!state[listKey] || !Array.isArray(state[listKey])) {
    console.error(`[Sugar] "${listKey}" is not an array`)
    return
  }

  const updateList = state.updateList
  if (typeof updateList === 'function') {
    ;(updateList as (key: string, fn: (list: MutableState[]) => MutableState[]) => void)(listKey, (list) => {
      if (list[index]) {
        mutator(list[index])
      }
      return list
    })
  } else {
    const list = state[listKey] as MutableState[]
    if (list[index]) {
      mutator(list[index])
    }
  }
}

/**
 * Generic mutation helper
 */
export function mutate(state: MutableState, listKey: string, index: number, prop: string, value: unknown): void {
  mutateList(state, listKey, index, (item) => {
    item[prop] = value
  })
}

export interface BindFormOptions {
  autoSubmit?: boolean
  validate?: ((state: MutableState) => unknown | Promise<unknown>) | null
}

/**
 * Form helpers - User-defined UI binding
 * CRITICAL: No magic UI updates, user must define validation and display logic
 */
export function bindForm(
  form: HTMLFormElement,
  state: MutableState,
  options: BindFormOptions = {},
): () => void {
  const { autoSubmit = false, validate = null } = options

  if (typeof validate !== 'function' && validate !== null) {
    throw new Error('[Sugar] validate must be a user-defined function or null')
  }

  const inputs = form.querySelectorAll<HTMLInputElement>('[name]')
  // Every listener gets its OWN reference so the disposer can remove exactly the
  // listener it added. `removeEventListener('input', () => {})` removes nothing:
  // a fresh closure is a different listener, which left detached islands writing
  // into their old state on every keystroke (file 08, two-way binding row).
  const inputHandlers: Array<{ input: HTMLInputElement; handler: (event: Event) => void }> = []

  inputs.forEach((input) => {
    const name = input.getAttribute('name')
    if (!name) return

    // USER-RESPONSIBILITY: Initial value setting - no automatic formatting
    if (state[name] !== undefined) {
      input.value = String(state[name])
    }

    // USER-RESPONSIBILITY: Input handling - user defines transformation logic
    const handler = (e: Event) => {
      state[name] = (e.target as HTMLInputElement).value
    }
    input.addEventListener('input', handler)
    inputHandlers.push({ input, handler })
  })

  let submitHandler: ((event: SubmitEvent) => void) | null = null
  if (autoSubmit) {
    submitHandler = async (e: SubmitEvent) => {
      e.preventDefault()

      if (validate) {
        const errors = await validate(state)
        if (errors) {
          console.error('[Sugar] Form validation failed:', errors)
          return
        }
      }

      const formData = new FormData(form)
      const data = Object.fromEntries(formData)

      Object.keys(data).forEach((key) => {
        state[key] = data[key]
      })
    }
    form.addEventListener('submit', submitHandler as EventListener)
  }

  return () => {
    for (const { input, handler } of inputHandlers) input.removeEventListener('input', handler)
    if (submitHandler) form.removeEventListener('submit', submitHandler as EventListener)
  }
}

export interface ActionOptions {
  loading?: string
  error?: string
  success?: string
}

/**
 * Async action helper — sets loading/error/success keys on the caller's state.
 */
export function action(
  fn: (this: unknown, ...args: unknown[]) => Promise<unknown>,
  options: ActionOptions = {},
): (this: unknown, ...args: unknown[]) => Promise<unknown> {
  const { loading = 'loading', error = 'error', success = 'success' } = options

  return async function (this: unknown, ...args: unknown[]) {
    const holder = (this ?? {}) as { state?: MutableState } & MutableState
    const state = (holder.state ?? holder) as MutableState

    if (state[loading] !== undefined) {
      state[loading] = true
    }

    if (state[error] !== undefined) {
      state[error] = null
    }

    try {
      const result = await fn.apply(this, args)

      if (state[success] !== undefined) {
        state[success] = true
      }

      return result
    } catch (err: any) {
      if (state[error] !== undefined) {
        state[error] = (err as Error).message
      }
      throw err
    } finally {
      if (state[loading] !== undefined) {
        state[loading] = false
      }
    }
  }
}

/**
 * Debounce helper
 */
export function debounce(
  fn: (this: unknown, ...args: unknown[]) => unknown,
  delay = 300,
): (this: unknown, ...args: unknown[]) => void {
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  return function (this: unknown, ...args: unknown[]) {
    clearTimeout(timeoutId)
    timeoutId = setTimeout(() => fn.apply(this, args), delay)
  }
}

/**
 * Throttle helper
 */
export function throttle(
  fn: (this: unknown, ...args: unknown[]) => unknown,
  limit = 100,
): (this: unknown, ...args: unknown[]) => void {
  let inThrottle: boolean | undefined
  return function (this: unknown, ...args: unknown[]) {
    if (!inThrottle) {
      fn.apply(this, args)
      inThrottle = true
      setTimeout(() => { inThrottle = false }, limit)
    }
  }
}

/** A lazily-evaluated value with an explicit invalidate(). */
export interface ComputedHandle<T = unknown> {
  get(): T
  invalidate(): void
}

/**
 * Computed property helper
 */
export function computed<T>(fn: () => T): ComputedHandle<T> {
  let cached: T | null = null
  let dirty = true

  return {
    get() {
      if (dirty) {
        cached = fn()
        dirty = false
      }
      return cached as T
    },
    invalidate() {
      dirty = true
    },
  }
}

/** A composable island-ish unit (mount/unmount are optional). */
export interface Composable {
  mount?(element: Element, builder?: unknown): void
  unmount?(): void
}

/**
 * Island composition helper
 * NOTE: This is a compile-away helper
 * In production, compiler transforms compose() calls into direct Island.mount() calls
 * This runtime version exists only for development/testing without compiler
 */
export function compose(...islands: Composable[]): {
  islands: Composable[]
  mount(element: Element, builder?: unknown): void
  unmount(): void
} {
  return {
    islands,
    mount(element, builder) {
      islands.forEach((island) => {
        if (typeof island.mount === 'function') {
          island.mount(element, builder)
        }
      })
    },
    unmount() {
      islands.forEach((island) => {
        if (typeof island.unmount === 'function') {
          island.unmount()
        }
      })
    },
  }
}

/**
 * Optimistic UI helper
 * Performs an action with optimistic update, with automatic rollback on error
 *
 * @param state - Reactive state object
 * @param key - State key to update
 * @param optimisticValue - Value to set optimistically
 * @param asyncFn - Async function to execute
 * @returns Result of async function
 */
export async function optimistic<T>(
  state: MutableState,
  key: string,
  optimisticValue: unknown,
  asyncFn: () => Promise<T> | T,
): Promise<T> {
  if (!state || typeof key !== 'string') {
    throw new Error('[Sugar] optimistic requires state and key')
  }

  const originalValue = state[key]
  state[key] = optimisticValue

  try {
    const result = await asyncFn()
    return result
  } catch (error: any) {
    state[key] = originalValue
    throw error
  }
}

/** The three list operations `optimisticList` understands. */
export type ListOperation =
  | { type: 'add'; item: unknown }
  | { type: 'remove'; itemId: unknown }
  | { type: 'update'; itemId: unknown; updates: MutableState }

/**
 * Optimistic list mutation helper
 * Optimistically adds/removes items from a list, with rollback on error
 */
export async function optimisticList<T>(
  state: MutableState,
  listKey: string,
  operation: ListOperation,
  asyncFn: () => Promise<T> | T,
): Promise<T> {
  if (!state[listKey] || !Array.isArray(state[listKey])) {
    throw new Error(`[Sugar] "${listKey}" is not an array`)
  }

  const originalList = [...(state[listKey] as MutableState[])]

  switch (operation.type) {
    case 'add':
      state[listKey] = [...originalList, operation.item]
      break
    case 'remove':
      state[listKey] = originalList.filter((item) => item.id !== operation.itemId)
      break
    case 'update':
      state[listKey] = originalList.map((item) =>
        item.id === operation.itemId ? { ...item, ...operation.updates } : item,
      )
      break
    default:
      throw new Error(`[Sugar] Unknown operation type: ${(operation as { type: string }).type}`)
  }

  try {
    const result = await asyncFn()
    return result
  } catch (error: any) {
    state[listKey] = originalList
    throw error
  }
}

export interface RetryOptions {
  maxRetries?: number
  delayMs?: number
  backoff?: number
  /** Stop retrying (and rethrow) when this returns false for a failure. */
  shouldRetry?: (error: unknown, attempt: number) => boolean
  /** Abort waiting and retrying; the signal is also visible to the caller's fn. */
  signal?: AbortSignal
}

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** Sleep, but wake immediately (and reject) when the signal aborts. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Retry helper with exponential backoff.
 *
 * By default any failure is retried, except an AbortError: a cancelled request
 * is not a transient network failure, and retrying it would undo the abort. An
 * aborted signal stops both the wait and the next attempt.
 */
export async function retry<T>(fn: () => Promise<T> | T, options: RetryOptions = {}): Promise<T> {
  const { maxRetries = 3, delayMs = 1000, backoff = 2, shouldRetry, signal } = options
  let lastError: unknown

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw abortError()
    try {
      return await fn()
    } catch (error: any) {
      lastError = error
      const aborted = signal?.aborted || (error as { name?: string })?.name === 'AbortError'
      if (aborted || attempt === maxRetries) throw error
      if (shouldRetry && !shouldRetry(error, attempt)) throw error
      await delay(delayMs * Math.pow(backoff, attempt), signal)
    }
  }

  throw lastError
}

