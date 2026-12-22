// Loomor normative errors — machine-readable codes (docs/contracts/errors.json).
// Shared module to avoid import cycles between Bridge/Effect/DerivedBridge.

/** ONE global constant, shared by every cascade guard. */
export const MAX_UPDATE_DEPTH = 100

/** Machine-readable payload a normative error may carry (never the message text). */
export interface LoomorErrorMeta {
  bridge?: string
  key?: string
  field?: string
  value?: unknown
  unknown?: string[]
  chain?: string[]
  [extra: string]: unknown
}

/** Every framework failure that a caller is allowed to branch on. */
export class LoomorError extends Error {
  override readonly name: string = 'LoomorError'
  readonly code: string
  readonly meta: LoomorErrorMeta

  constructor(code: string, message: string, meta: LoomorErrorMeta = {}) {
    super(message)
    this.code = code
    this.meta = meta
  }
}

/**
 * THE dev gate — true outside production builds, and the only expression in the
 * runtime allowed to read `import.meta.env` (locked by dev-gate.test.js).
 *
 * Three environments have to agree here, which is why this is one constant rather
 * than a predicate repeated at every call site:
 *
 *   1 a bundler build defines `import.meta.env.DEV`/`PROD` statically, so the whole
 *      expression folds to a literal and a dev-only branch becomes dead code;
 *   2 a browser served by `loomor dev` has neither `process` nor a bundler-defined
 *      `env` — so "no production signal" must mean DEV, or every dev-only warning
 *      is silently dead in the one place the developer is looking;
 *   3 raw Node (tests, probes) has no `import.meta.env` at all and must fall back to
 *      `NODE_ENV`, never to the browser default.
 *
 * Computed once at module load: the answer cannot change inside one realm.
 */
export const IS_DEV: boolean = import.meta.env?.DEV ?? (
  typeof process !== 'undefined'
    ? process.env?.NODE_ENV !== 'production'
    : !(import.meta.env?.PROD ?? false)
)

/** The dev gate as a predicate — same value, for call sites that read better as a call. */
export const isDev = (): boolean => IS_DEV

/**
 * Was THIS DOCUMENT served by `loomor dev`? The page-level build signal.
 *
 * It is not `IS_DEV`, and the difference is a real page's bytes. A built artifact
 * opened from any origin has no bundler to define `import.meta.env` and no `process`,
 * so `IS_DEV` is TRUE there: the expression above answers "dev" for every statically
 * served page (deliberate — it keeps dev-only warnings alive in `loomor dev`). `IS_DEV`
 * therefore cannot decide whether a module belongs in the graph.
 *
 * The DOCUMENT can. `loomor dev` writes `data-loomor-dev="1"` on `<html>` — the marker
 * `devtools.ts` already trusted — and `serve`/`build` never write it. So this predicate
 * is the build-time environment signal, read off the response itself before a single
 * module runs. It is read at CALL time (a `dataset` read, on mount) rather than frozen
 * at import: one realm can be handed a document later (a test, an embed), and a cached
 * answer would then be the wrong answer with no way to ask again.
 *
 * `runtime/devtrack.ts` turns it into a graph decision: the DevTools module is reached
 * through a lazy import, and only when this is true.
 */
export const onDevServerPage = (): boolean => typeof document !== 'undefined' &&
  (document.documentElement as { dataset?: Record<string, string> } | null)?.dataset?.loomorDev === '1'

/** The DevTools channel: a dev realm on a page the dev server served. */
export const isDevChannel = (): boolean => IS_DEV && onDevServerPage()

/**
 * Dev-only AND there is a real document to report into — the gate every browser
 * diagnostic uses. A bare `typeof window` test is not enough on its own: a stub
 * `window` in a probe has no `dispatchEvent` (see `emitDevEvent`).
 */
export const isDevBrowser = (): boolean => IS_DEV && typeof window !== 'undefined'

/**
 * Emit a dev-only runtime event — the DevTools overlay's channel.
 *
 * One gate for every emitter: the caller's environment may not define
 * `import.meta.env` at all (raw Node, probes), which is exactly what `isDev()`
 * answers. A partial `window` stub has no `dispatchEvent`, and a diagnostic must
 * never become the error it was reporting.
 */
export function emitDevEvent(name: string, detail: unknown): void {
  if (typeof window === 'undefined') return
  if (typeof (window as any).dispatchEvent !== 'function') return
  if (typeof CustomEvent === 'undefined') return
  if (!IS_DEV) return
  window.dispatchEvent(new CustomEvent(name, { detail }))
}
