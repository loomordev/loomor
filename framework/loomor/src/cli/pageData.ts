// Page Data Loader — the ONE server-side data path.
//
//   orders.html
//   orders.page.data.ts
//     export default async function load({ params, request, url, setHeader }) {
//       setHeader('set-cookie', 'demo=u-5; Path=/')   // the ONE header a loader owns
//       return { orders: [...] }        // JSON + Date | Map | Set | URL
//     }
//
// The loader runs on the server BEFORE the page renders: its object is merged
// into every island's props on that page (route params < page data < marker
// props < explicit per-island props), so SSR prints real content with JS off and
// the hydration map carries the exact same object. Navigation needs no extra
// code: a soft navigation fetches the page HTML, which is this same SSR output.
//
// It is app code in the standard tree, not framework config: discovery lives in
// scanProject (`page.dataFile`), execution lives here.
//
// Three things a loader can do besides return data, and they are the same three
// SvelteKit's `load` has — spelled as throws, because a return value would have to
// be recognised by every caller and one of them would forget:
//
//   throw redirect('/login')        → 303 + `location` (the server answers, no page)
//   throw error(404, 'not found')   → that status, no page body in production
//   setHeader('set-cookie', '…')    → the ONE response header a page loader owns
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { graphKey } from './freshImports.js'
import { COOKIE_HEADER, createCookieJar } from './cookies.js'
// The refusal constructor is the codec's, so the loader boundary and the props script name a
// value the wire cannot carry with ONE vocabulary and ONE message shape (F13).
import { codecRefusal } from '../utils/pageDataCodec.js'
import type { CookieJar, ResolvedSession } from './cookies.js'

// The cookie codec and the jar are the loader's FIFTH key's implementation,
// and app code needs the codec's helpers beside `redirect`/`error`: one subpath, one
// import, no second entry point to document (`loomor/server/pageData`).
export { COOKIE_HEADER, createCookieJar, parseCookieHeader, serializeCookie, signCookieValue, verifyCookieValue } from './cookies.js'
export type { CookieDeleteOptions, CookieJar, CookieJarSession, CookieOptions, CookieSameSite, ResolvedSession, SessionConfig } from './cookies.js'
export { resolveSessionOptions } from './cookies.js'

/**
 * The ONE response header a page loader may set.
 *
 * A loader owns its DATA; the RESPONSE belongs to the framework, which decides the
 * delivery of the page it just chose (`content-type`, the cache policy, `x-loomor-cache`,
 * the `etag` a dev 304 compares). Exactly one header is the loader's, because no other
 * layer can write it for a page whose answer depends on the request: a visitor whose
 * identity the render just decided must be able to carry that decision back without a
 * second round trip (`cookies.set` in SvelteKit, a `Set-Cookie` from a Remix loader).
 * @public
 */
export const PAGE_DATA_HEADERS = ['set-cookie'] as const

/** The code a `redirect()` carries, so a server recognises it without guessing. @public */
export const PAGE_DATA_REDIRECT = 'E_PAGE_DATA_REDIRECT'

/** The code an `error()` carries. @public */
export const PAGE_DATA_ERROR = 'E_PAGE_DATA_ERROR'

/**
 * Answer this request with a redirect instead of a page.
 *
 * `throw redirect('/login')` rather than `return`: a redirect is a decision about the
 * RESPONSE, and a loader's return value is data. The server turns this into the status
 * and a `location` header, and nothing is stored or prerendered.
 *
 * @param location - Where the visitor goes; absolute or origin-relative
 * @param status - A 3xx status code (303 by default, like SvelteKit)
 * @public
 */
export function redirect(location: string, status = 303): never {
  const target = String(location ?? '').trim()
  if (!target) throw new Error('redirect() needs a location — `throw redirect(\'/login\')`')
  const code = Number(status)
  if (!Number.isInteger(code) || code < 300 || code > 399) {
    throw new Error(`redirect() takes a 3xx status, got '${String(status)}'`)
  }
  const answer: any = new Error(`page loader redirects to '${target}' (${code})`)
  answer.code = PAGE_DATA_REDIRECT
  answer.location = target
  answer.status = code
  throw answer
}

/**
 * Refuse this page with an HTTP status.
 *
 * The loader's counterpart of `error()`: a page whose data is not allowed, not found or
 * not ready answers its own status instead of rendering a 200 with empty content — the
 * failure mode this project refuses, because a believable wrong page is worse than none.
 *
 * @param status - A 4xx/5xx status code
 * @param message - The reason, printed by `dev` and logged by `serve` (never sent in prod)
 * @public
 */
export function error(status: number, message?: string): never {
  const code = Number(status)
  if (!Number.isInteger(code) || code < 400 || code > 599) {
    throw new Error(`error() takes a 4xx/5xx status, got '${String(status)}'`)
  }
  const reason = message === undefined ? 'refused' : String(message)
  const answer: any = new Error(`page loader answered ${code}: ${reason}`)
  answer.code = PAGE_DATA_ERROR
  answer.status = code
  answer.reason = reason
  throw answer
}

/** Did this loader `throw redirect(…)`? @public */
export function isPageDataRedirect(value: any): boolean {
  return value?.code === PAGE_DATA_REDIRECT && typeof value?.location === 'string'
}

/** Did this loader `throw error(…)`? @public */
export function isPageDataError(value: any): boolean {
  return value?.code === PAGE_DATA_ERROR && Number.isInteger(value?.status)
}

/**
 * One loader FILE a page runs, and the export to call inside it.
 *
 * A page may run several (`data-loomor-pagedata="identity,tenant#load"`):
 * each is a shared module in the page app's `shared/pageData/`, and their objects merge
 * in declaration order — later wins, one level deep, so a page composes "who is asking"
 * and "what this page shows" without one loader having to know both.
 * @public
 */
export interface PageDataLoaderRef {
  /** Path from the project root, as the manifest recorded it. */
  file: string
  /** The export to call; `default` when absent. */
  export?: string
}

/** The loader's argument shape — the contract is `{ params, request, url, setHeader, cookies }`. */
export interface PageDataArgs {
  params: Record<string, string>
  request: Request
  url: URL | string
  /**
   * Declare a RESPONSE header for the page this loader renders.
   *
   * The set is CLOSED (`PAGE_DATA_HEADERS`): only `set-cookie` is accepted, and anything
   * else throws `E_PAGE_DATA_HEADER` naming it — the page's delivery belongs to the page's
   * declaration, not to app code. When no response exists (`loomor build`, `doctor`) the
   * call is accepted and the header is dropped by that caller, with one line saying so.
   */
  setHeader?: (name: string, value: string) => void
  /**
   * This loader's OWN cookie jar: what the request arrived with, plus what
   * THIS loader writes — never a sibling's line, because the loaders of a page run
   * concurrently and only the page's own order is deterministic.
   *
   * A write becomes one `set-cookie` line on the loader's channel (`onHeader`), so it
   * survives a loader that then refuses and reaches the answer in declaration order. Where
   * no response exists (`build`, `doctor`) `canWrite()` is `false` and a write is
   * `E_COOKIE_NO_SINK` naming the cookie and the reason.
   */
  cookies: CookieJar
}

/** One page's loader signature. */
export type PageDataLoader = (args: PageDataArgs) => unknown | Promise<unknown>

/** What `runPageLoader` needs; `page.dataFile` comes from the manifest. */
export interface PageDataSpec {
  rootDir: string
  /**
   * `dataFile` is the module the scan resolved; `dataExport` is the function inside it.
   *
   * A sibling `<stem>.page.data.*` file default-exports its loader, so `dataExport` is
   * ABSENT and `default` is called. A page that NAMED its loader
   * (`data-loomor-pagedata="name#export"`) records the export in the manifest, because
   * the module it names is shared and may export several.
   *
   * `dataLoaders` is the LIST a page declares several of; when it is present it is the
   * whole answer and `dataFile`/`dataExport` are its first entry (kept for readers that
   * predate the list).
   */
  page: {
    name?: string
    route: string
    dataFile?: string
    dataExport?: string
    dataLoaders?: PageDataLoaderRef[]
  }
  params?: Record<string, string>
  url?: URL | string
  request?: Request
  /**
   * Where a loader's declared response headers go; the CALLER owns the response.
   *
   * Called once per DECLARED LINE, so a caller collects a list per name rather than a
   * value: `set-cookie` may legitimately answer twice (a session and a flag), and a
   * collector keyed by name would keep only the last one. `serve` and `dev` write the
   * list as repeated header lines; `build` and `doctor` have no visitor to carry a
   * cookie for, so they pass a collector that drops it with one line.
   * Absent → the call is accepted and dropped.
   */
  onHeader?: (name: string, value: string) => void
  /**
   * The project's resolved `session` declaration for the front being rendered
   * (`cli/cookies.ts :: resolveSessionOptions`), or `null`/absent when it declares none.
   *
   * The jar's `session` accessor reads it: the cookie's NAME, the signing secret and the
   * scope are configuration, never a value an app passes per call. Absent → `cookies.session`
   * refuses with `E_COOKIE_SESSION_NAME`, and `cookies.set(name, value)` still works.
   */
  session?: ResolvedSession | null
  /**
   * Why this render cannot CARRY a response header — `build` writes a file and `doctor`
   * delivers nothing, so neither has a visitor to hand a cookie to.
   *
   * When set, the loader's jar answers `canWrite() === false` and a write is
   * `E_COOKIE_NO_SINK` naming this sentence; the header channel itself is unchanged (a
   * `setHeader` line is still accepted and dropped with the caller's own line).
   */
  noResponse?: string
  /**
   * `dev` only: called when a loader declares `set-cookie` with `setHeader(...)` — the
   * shape this module's jar exists to replace — so the server can say so ONCE per route
   * A jar's own lines never reach it: they are not the legacy form.
   */
  onLegacyCookieHeader?: () => void
}

/**
 * Reject anything the wire cannot carry, and CLONE what it can.
 *
 * Refused: functions, `undefined`, `symbol`, `bigint`, non-finite numbers, class
 * instances and cycles — every one of those is a loader bug that would otherwise render
 * a believable page with a silently missing value.
 *
 * Every refusal is NAMED by the codec's own constructor (`E_CODEC_BIGINT`,
 * `E_CODEC_CIRCULAR`, `E_CODEC_UNSERIALIZABLE`) and carries the key `path`, so a loader that
 * returns a `bigint` answers in dev with the code on the page — not with a bare 500 a client
 * cannot branch on. The value never reached the props script, so the code could never come
 * from there; it comes from here (F13).
 *
 * Carried: plain JSON, plus the four structured types the codec tags (`Date`, `Map`,
 * `Set`, `URL`) — a loader may hand an island the real value and let the island decide
 * how to print it, instead of stringifying on the server and losing the type.
 * @private
 */
function clonePageValue(value: unknown, path: string, seen: WeakSet<object>): unknown {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value as number)) {
      throw codecRefusal('E_CODEC_UNSERIALIZABLE', path, `is ${String(value)}; JSON has no such number`, 'page data')
    }
    return value
  }
  if (type === 'bigint') {
    throw codecRefusal('E_CODEC_BIGINT', path, 'is a bigint — JSON has no bigint; send a string or a number and convert on the client', 'page data')
  }
  if (type !== 'object') {
    // function / undefined / symbol: JSON would drop or alter it.
    throw codecRefusal('E_CODEC_UNSERIALIZABLE', path, `is a ${type}; the loader must return JSON values only`, 'page data')
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw codecRefusal('E_CODEC_UNSERIALIZABLE', path, 'is an invalid Date', 'page data')
    }
    return new Date(value.getTime())
  }
  if (value instanceof URL) return new URL(value.href)

  const object = value as object
  if (seen.has(object)) {
    throw codecRefusal('E_CODEC_CIRCULAR', path, 'is a circular reference — JSON cannot write it; break the loop or send the id instead', 'page data')
  }
  seen.add(object)
  let out: unknown
  if (object instanceof Map) {
    out = new Map([...object.entries()].map(([key, entry], index) => [
      clonePageValue(key, `${path}<key ${index}>`, seen),
      clonePageValue(entry, `${path}<value ${index}>`, seen),
    ]))
  } else if (object instanceof Set) {
    out = new Set([...object.values()].map((entry, index) => clonePageValue(entry, `${path}[${index}]`, seen)))
  } else if (Array.isArray(object)) {
    out = object.map((entry, index) => clonePageValue(entry, `${path}[${index}]`, seen))
  } else {
    const prototype = Object.getPrototypeOf(object)
    if (prototype !== Object.prototype && prototype !== null) {
      throw codecRefusal('E_CODEC_UNSERIALIZABLE', path, `is a ${(object as any).constructor?.name || 'class'} instance; the loader must return plain objects`, 'page data')
    }
    const plain: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(object)) plain[key] = clonePageValue(entry, `${path}.${key}`, seen)
    out = plain
  }
  seen.delete(object)
  return out
}

/**
 * Validate and clone a loader's return value.
 *
 * A loader that returns `undefined`, a class, a function or a cycle is a bug in
 * app code — it must fail the page loudly, never turn into "empty
 * data" that renders a believable but wrong page.
 */
function assertPageData(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`[Loomor page data] ${label} must return a plain object, got ${value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value}`)
  }
  return clonePageValue(value, label, new WeakSet()) as Record<string, unknown>
}

/**
 * The loader files a page runs, in the order it declared them.
 *
 * The list wins when present; a single `dataFile` (the sibling-file shape every page had
 * before the list existed) is the one-element answer, so nothing had to change for a
 * project that did not opt in.
 * @private
 */
function targetsOf(page: any): PageDataLoaderRef[] {
  const declared = Array.isArray(page?.dataLoaders) ? page.dataLoaders.filter((entry: any) => entry?.file) : []
  if (declared.length > 0) return declared
  return page?.dataFile ? [{ file: page.dataFile, export: page.dataExport }] : []
}

/** Import one loader module through the mtime-keyed graph (see `freshImports.ts`). @private */
async function importLoader(rootDir: string, relativeFile: string): Promise<Record<string, unknown>> {
  const file = join(rootDir, relativeFile)
  if (!existsSync(file)) {
    throw new Error(`[Loomor page data] '${relativeFile}' is in the manifest but not on disk — rescan the project`)
  }
  // The KEY is the loader's import graph, not the loader file: a save in a module the
  // loader imports must re-import the loader, or its own `import` statement is never
  // re-resolved and the edit is invisible (1.102; the file's mtime alone was the key in
  // 1.100/1.101). Within the re-imported graph, `freshImports`' resolve hook keys each
  // file by its own mtime, so an unchanged module keeps the instance it had.
  const version = graphKey(file)
  try {
    return await import(`${pathToFileURL(file).href}?v=${version}`)
  } catch (error: any) {
    const message = (error as Error).message || String(error)
    const hint = /Unknown file extension|ERR_UNKNOWN_FILE_EXTENSION|strip types/i.test(message)
      ? ' — a TypeScript loader needs a Node runtime with type stripping (Node >= 22.6, default in 24+)'
      : ''
    throw new Error(`[Loomor page data] cannot import '${relativeFile}'${hint}: ${message}`)
  }
}

/**
 * One loader's finished work: its validated data, or the answer/failure it threw, plus the
 * header LINES it declared before either.
 *
 * The lines travel on BOTH arms. A loader that clears a session cookie and THEN refuses
 * (`error(401)`) or redirects (`redirect('/login')`) is answering the request — a `no` to
 * the page is not a `no` to the cookie that explains it, and dropping the line left the
 * browser holding a dead session that made the same page refuse forever.
 * @private
 */
type PageDataAttempt =
  | { ok: true, data: Record<string, unknown>, headers: Array<[string, string]> }
  | { ok: false, failure: unknown, headers: Array<[string, string]> }

/**
 * Run one page's loaders, if the page has any.
 *
 * The loaders run CONCURRENTLY: the contract hands every one of them the
 * same `{ params, request, url, setHeader }` and gives none of them a way to see another's
 * answer (`parent()` does not exist here), so they are independent by construction and a
 * chain would only put their round trips one behind the other. SvelteKit's route loads are
 * concurrent for the same reason; this closes that difference without changing what a
 * page's data IS.
 *
 * What stays SEQUENTIAL is everything an author can observe: the objects merge one level
 * deep in declaration order (later wins), header lines reach the caller in declaration
 * order, and when more than one loader fails the FIRST declared failure is the one
 * reported. That keeps a page's answer deterministic no matter which loader finished
 * first — concurrency is a scheduling detail, not a semantic one.
 *
 * The one guarantee concurrency DOES remove: a loader is not a GATE. Every declared one
 * runs, even when an earlier one throws `redirect()`/`error()` (they all started together),
 * so a loader that writes, counts or sends does it regardless of what a sibling decided.
 * That is why the contract is read-only data: a side effect that must be skipped belongs
 * to the service the page's answer depends on, not to the loader.
 *
 * @returns the validated data object (the shallow merge of every declared loader, later
 *          winning), or `undefined` when the page has no loader
 * @throws a `redirect()`/`error()` answer as thrown (recognise with
 *         `isPageDataRedirect`/`isPageDataError`), or when a module cannot be imported,
 *         exports no such function, throws, or returns something the wire cannot carry
 */
export async function runPageLoader({ rootDir, page, params = {}, url, request, onHeader, session = null, noResponse, onLegacyCookieHeader }: PageDataSpec): Promise<Record<string, unknown> | undefined> {
  const targets = targetsOf(page)
  if (targets.length === 0) return undefined
  // Does this render have a response a cookie line can ride? `build` and `doctor` say no
  // through `noResponse`, and a caller with no `onHeader` has nowhere to put a line at all.
  const hasResponse = !noResponse && typeof onHeader === 'function'
  const noSinkReason = noResponse || 'runPageLoader was called without an onHeader sink, so no response can carry a line'

  const fallbackUrl = url ?? new URL(page.route, 'http://localhost')
  const effectiveRequest = request ?? new Request(String(fallbackUrl))
  // The loader's ONE writable header, and the refusal that keeps the rest the framework's.
  // The page's own delivery is a DECLARATION (`data-loomor-mode`/`ttl`), so a loader that
  // tried to set `cache-control` would be arguing with the page it belongs to — refused by
  // name rather than quietly overwritten.
  //
  // Each loader writes into its OWN buffer rather than calling the caller straight away:
  // the loaders now run at the same time, so a shared `onHeader` would deliver the lines in
  // whichever order the round trips happened to finish. The caller's order is the page's
  // declaration order, so the lines are replayed from the buffers below, in that order.
  const headerSinkFor = (sink: Array<[string, string]>, legacyNote?: () => void) => (name: string, value: string) => {
    const header = String(name).trim().toLowerCase()
    if (!(PAGE_DATA_HEADERS as readonly string[]).includes(header)) {
      const error: any = new Error(
        `set the response header '${header}' — a page loader may set only ` +
        `${PAGE_DATA_HEADERS.join(' | ')}. The rest of the answer is the page's own declaration ` +
        '(`data-loomor-mode` / `data-loomor-ttl`), so the framework owns it.',
      )
      error.code = 'E_PAGE_DATA_HEADER'
      throw error
    }
    // The LEGACY shape, told once per route: this call is what the jar exists to replace,
    // and a project that keeps it is not wrong — it is unverified.
    if (header === COOKIE_HEADER) legacyNote?.()
    sink.push([header, String(value)])
  }

  const many = targets.length > 1
  // Started together, not chained: see the note on this function about why that is safe.
  //
  // Each run ANSWERS instead of rejecting, because the lines it already declared are part
  // of the answer on both arms (see `PageDataAttempt`). Every run still settles before
  // anything is decided, so a fast failure cannot cancel a slow one half-way.
  const runs: Array<Promise<PageDataAttempt>> = targets.map(async (target, index): Promise<PageDataAttempt> => {
    const relativeFile = target.file
    const label = many ? `loader for '${page.route}' (${index + 1}/${targets.length}: ${relativeFile})` : `loader for '${page.route}'`
    const headers: Array<[string, string]> = []
    let data: unknown
    try {
      const module = await importLoader(rootDir, relativeFile)
      // The export to CALL: `default` for the sibling-file shape, or the name the page wrote
      // in its own `data-loomor-pagedata="name#export"` declaration. The manifest carries it,
      // so this stays a pure lookup and never re-reads the page's HTML.
      const exportName = target.export || 'default'
      const loader = module[exportName]
      if (typeof loader !== 'function') {
        throw new Error(exportName === 'default'
          ? `[Loomor page data] '${relativeFile}' must default-export an async function load({ params, request })`
          : `[Loomor page data] '${relativeFile}' must export a function named '${exportName}'; the page's ` +
            'data-loomor-pagedata declaration names it')
      }
      // ONE jar per loader: the loaders of a page run at the same time and
      // see none of each other's answers, so a shared jar would make what the author
      // observes depend on which round trip finished first.
      const writeHeader = headerSinkFor(headers, onLegacyCookieHeader)
      // The jar's lines travel the SAME channel as `setHeader`, but they are NOT the legacy
      // shape: a sink of their own, so a `cookies.set` never raises the `setHeader` nudge
      // (`PageDataSpec.onLegacyCookieHeader`).
      const writeCookieLine = headerSinkFor(headers)
      const cookies = createCookieJar({
        header: effectiveRequest.headers.get('cookie'),
        sink: (line: string) => writeCookieLine(COOKIE_HEADER, line),
        canWrite: hasResponse,
        url: fallbackUrl,
        session,
        noSinkReason,
      })
      data = await (loader as PageDataLoader)({
        params, request: effectiveRequest, url: fallbackUrl, setHeader: writeHeader, cookies,
      })
    } catch (thrown: any) {
      // `redirect()` / `error()` are the loader's ANSWER, not its failure: they travel as
      // thrown, so a caller can branch on `isPageDataRedirect`/`isPageDataError` instead of
      // matching prose. Wrapping them would erase the one thing they exist to carry.
      if (isPageDataRedirect(thrown) || isPageDataError(thrown)) return { ok: false, failure: thrown, headers }
      const wrapped: any = new Error(`[Loomor page data] ${label} failed: ${(thrown as Error).message || String(thrown)}`)
      // A refusal that already NAMES itself keeps its code through the wrap: the render's
      // boundary prints codes, so dropping one here would turn a machine-readable refusal
      // (`E_PAGE_DATA_HEADER`) into prose.
      if (thrown?.code) wrapped.code = thrown.code
      return { ok: false, failure: wrapped, headers }
    }

    // Validated OUTSIDE the loader's catch: the loader did not fail, its VALUE did, so the
    // message names the page (and the file) rather than calling a valid throw a failure.
    try {
      return { ok: true, data: assertPageData(data, `loader '${page.route}'${many ? ` (${relativeFile})` : ''}`), headers }
    } catch (invalid: any) {
      return { ok: false, failure: invalid, headers }
    }
  })

  const attempts = await Promise.all(runs)
  let merged: Record<string, unknown> | undefined
  // A flag, not `failure !== undefined`: a loader may `throw undefined`, and a page must
  // still fail rather than render as if that loader had returned nothing.
  let failed = false
  let failure: unknown
  for (const attempt of attempts) {
    // Replayed in declaration order, from EVERY run — including one that refused or threw:
    // the lines a loader declared are the page's answer even when its data is not, which is
    // what lets a logout clear its cookie and then `redirect('/login')`. A
    // successful loader's line still lands when a LATER loader is the one that failed.
    for (const [name, value] of attempt.headers) onHeader?.(name, value)
    if (!attempt.ok) {
      // The FIRST declared failure wins, exactly as a chain would report it — a page must
      // not get a different error because another loader answered sooner.
      if (!failed) {
        failed = true
        failure = attempt.failure
      }
      continue
    }
    // Later wins, one level deep: `identity` answers who is asking, `tenant` answers what
    // this page shows, and a key both return is the later loader's to decide.
    merged = merged ? { ...merged, ...attempt.data } : attempt.data
  }
  if (failed) throw failure
  return merged
}
