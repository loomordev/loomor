// Session cookies — the codec, the per-loader jar, and the one SIGNED cookie.
//
// A page loader may declare ONE response header — `setHeader('set-cookie', line)`,
// and that is the whole wire. Until this module every app wrote the line
// itself: the attribute order, the `Path`, the `Max-Age`, the epoch line that clears a
// cookie, and the rule that a `__Host-` name needs `Secure`, `Path=/` and no `Domain`
// were app code repeated per project. The framework now owns the CODEC (`serializeCookie`,
// `parseCookieHeader`), the JAR a loader reads and writes through (`createCookieJar`), and
// the session cookie's name/secret/scope as PROJECT CONFIGURATION (`session` in
// `loomor.config.*`, resolved by `resolveSessionOptions`).
//
// Three properties are the point, and each is a refusal rather than a best effort:
//
//   - a loader gets its OWN jar (one per loader, never one shared by the page's loaders).
//     The loaders run concurrently, so a shared jar would make "what the
//     author observes" depend on which round trip finished first — the one thing the
//     page-data contract keeps deterministic (merge order, header order, first failure).
//     Read-your-write therefore means: what this request ARRIVED with, plus what THIS
//     loader wrote — never a sibling's line;
//   - the jar writes through the loader's own header buffer, so the lines reach the
//     caller in declaration order and a loader that writes a cookie and then refuses
// (`error(401)`, `redirect('/login')`) still answers with its lines;
//   - writing where no response exists is `E_COOKIE_NO_SINK`, not a silent drop. `build`
//     writes files and `doctor` delivers nothing, so both have no visitor to carry a
//     cookie for: `canWrite()` says so up front, and a write that ignored it names the
//     page instead of leaving a page that believes it minted an identity.
//
// What this module deliberately does NOT do: keep a session store, decide who is asking,
// authorize anything, mint a cookie for every visitor, or write a personalized STORED
// render. A verified payload is DATA, not permission.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { codedMessage } from '../compiler/codedError.js'

/**
 * The response header a cookie line travels on.
 *
 * The one name in `PAGE_DATA_HEADERS`, and the one this module writes: a jar line is a
 * `set-cookie` line, so `dev`/`serve` collect it into the same list they already merge
 * into the answer.
 * @public
 */
export const COOKIE_HEADER = 'set-cookie'

/** The three `SameSite` values a browser has. @public */
export type CookieSameSite = 'lax' | 'strict' | 'none'

/**
 * The CLOSED option set of `cookies.set` / `serializeCookie`.
 *
 * A key outside this set is `E_COOKIE_OPTION`, never ignored: a cookie written with a
 * `maxAge` the codec dropped is a session cookie, and one written with a `domain` it
 * dropped reaches fewer hosts than the author believes.
 * @public
 */
export interface CookieOptions {
  /** Cookie path. Default `/`. */
  path?: string
  /** `Domain` attribute. Absent = host-only, which is what keeps `__Host-` legal. */
  domain?: string
  /** Lifetime in whole seconds (`Max-Age`). */
  maxAge?: number
  /** Absolute expiry (`Expires`); `maxAge` is the usual spelling. */
  expires?: Date
  /** `HttpOnly`. Default `true` — a cookie the page reads is the exception. */
  httpOnly?: boolean
  /** `Secure`. Default: the framework's own rule for the request (see `createCookieJar`). */
  secure?: boolean
  /** `SameSite`. Default `lax`; `none` needs `secure`. */
  sameSite?: CookieSameSite
}

/**
 * What `cookies.delete` accepts.
 *
 * The clearing line has to match the scope of the cookie it replaces — a browser matches
 * on name+domain+path — and it cannot take a lifetime or an `HttpOnly` of its own: those
 * are `E_COOKIE_OPTION`, because a `delete` that "sets" something is not a delete.
 * @public
 */
export interface CookieDeleteOptions {
  path?: string
  domain?: string
  secure?: boolean
}

/**
 * The project's `session` block.
 *
 * `cookieName` and `secret` are a PAIR: declaring one without the other is a boot refusal,
 * because the framework's session cookie is signed — that is what separates a verified
 * payload from a value any visitor can type. There is no invented default name: a project
 * that renders identities has one cookie, and guessing its name silently mints a SECOND
 * identity beside the one the app already issues.
 * @public
 */
export interface SessionConfig {
  /** The session cookie's name. Required (`E_COOKIE_SESSION_NAME` when read and absent). */
  cookieName?: string
  /** The signing secret. Required with `cookieName` (`E_CONFIG_SESSION_SECRET`). */
  secret?: string
  /** Cookie path; default `/`. */
  path?: string
  /** `Domain` (opt-in SSO shape); absent = host-only. */
  domain?: string
  /** `SameSite`; default `lax`. */
  sameSite?: CookieSameSite
  /** `Secure`. Unset = the framework's rule: on, except a loopback http request. */
  secure?: boolean
  /** Session lifetime in seconds; absent = a session cookie that dies with the browser. */
  maxAge?: number
}

/**
 * A project's session block after the project-level defaults and the front's override
 * have been merged, and after the boot validation.
 * @public
 */
export interface ResolvedSession {
  cookieName: string
  secret: string
  path: string
  domain: string | null
  sameSite: CookieSameSite
  /** `null` = the framework's rule (Secure except on a loopback http request). */
  secure: boolean | null
  maxAge: number | null
}

/**
 * The `session` accessor a jar carries: the ONE cookie the framework knows by name.
 *
 * `get` verifies the signature and answers the payload, or `null` when the cookie is
 * absent or its signature does not verify (a tampered or rotated cookie reads as "no
 * session", never as a thrown page). `set` signs what it writes. Neither decides anything
 * about the visitor — that is the app's rule.
 * @public
 */
export interface CookieJarSession {
  /** The configured name, or `null` when the project declares no session. */
  name(): string | null
  /** The verified payload, or `null`. */
  get(): string | null
  /**
   * Sign `value` and write it as the session cookie.
   *
   * The configured name, secret and scope are the defaults; `options` OVERRIDE them key by
   * key, so a "remember me" `maxAge` is one call. The set is `set`'s closed one, `httpOnly`
   * included: `HttpOnly` is the framework's DEFAULT for the session like every other
   * attribute, and a call that states it wins (`cookies.set`'s rule). An option outside the
   * closed set is `E_COOKIE_OPTION`, never a silently dropped key — a scope that quietly
   * ignored what the call stated is the one thing this module refuses everywhere else.
   */
  set(value: string, options?: CookieOptions): void
  /** Clear the session cookie with a line scoped like the one it replaces. */
  delete(options?: CookieDeleteOptions): void
}

/**
 * What a page loader reads and writes cookies through.
 *
 * One jar per LOADER: the loaders of a page run concurrently and see none of each
 * other's answers, so a shared jar would turn "what the author observes" into a
 * scheduling detail.
 * @public
 */
export interface CookieJar {
  /** The value this request arrived with, or what this loader wrote — `undefined` otherwise. */
  get(name: string): string | undefined
  /** Does the jar know this name at all? */
  has(name: string): boolean
  /** Declare one `set-cookie` LINE for this render. */
  set(name: string, value: string, options?: CookieOptions): void
  /** Declare the clearing line for `name`, scoped like the cookie it replaces. */
  delete(name: string, options?: CookieDeleteOptions): void
  /** The amended request header: `name=value; name2=value2` (no attributes). */
  header(): string
  /** Can this render carry a line at all? (`build` and `doctor` answer `false`.) */
  canWrite(): boolean
  /** The lines this jar declared, in declaration order. */
  lines(): string[]
  /** Every name the jar knows: what arrived, plus what this loader wrote. */
  names(): string[]
  session: CookieJarSession
}

/** What `createCookieJar` needs; every field is optional. @public */
export interface CookieJarOptions {
  /** The request's `cookie` header. */
  header?: string | null
  /** Where a declared line goes (the loader's own header buffer). */
  sink?: ((line: string) => void) | null
  /** Whether the render has a response at all. Default: `sink` is present. */
  canWrite?: boolean
  /** The request URL, read only for the loopback rule (see `secure` below). */
  url?: URL | string | null
  /** Override the `Secure` default for this jar's writes. */
  secure?: boolean
  /** The resolved `session` block, or `null` when the project declares none. */
  session?: ResolvedSession | null
  /** Why this render has no response — used by the `E_COOKIE_NO_SINK` message. */
  noSinkReason?: string
}

/** The set `cookies.set` accepts, in one place so the refusal can name it. @private */
const SET_OPTIONS = ['path', 'domain', 'maxAge', 'expires', 'httpOnly', 'secure', 'sameSite'] as const
/** The set `cookies.delete` accepts: a scope, never a lifetime. @private */
const DELETE_OPTIONS = ['path', 'domain', 'secure'] as const
/** A cookie NAME is an RFC 2616 token — no `=`, no separator, no whitespace. @private */
const COOKIE_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/
/**
 * The octets a cookie VALUE may hold (RFC 6265 §4.1.1): printable ASCII without
 * `"`, `,`, `;` and `\`. Space is outside too — a value the browser trims is a value
 * that changed on the way back.
 * @private
 */
const COOKIE_VALUE = /^[\u0021\u0023-\u002B\u002D-\u003A\u003C-\u005B\u005D-\u007E]*$/
/** How `sameSite` is written on the wire. @private */
const SAME_SITE: Record<CookieSameSite, string> = { lax: 'Lax', strict: 'Strict', none: 'None' }

/**
 * One refusal: the code a caller branches on, and the catalogue's sentence.
 *
 * Every raise site passes `codedMessage('CODE', params)` itself — the literal appears where the
 * refusal lives, so the generator's `builtInSource` claim is checkable
 * (`error-messages-from-catalogue.test.js`) and the sentence it will print has one source.
 * @private
 */
function cookieFailure(code: string, message: string): Error {
  const failure: any = new Error(message)
  failure.code = code
  return failure
}

/**
 * The first character that may not appear in a cookie value, or `null`.
 * @private
 */
function illegalValueChar(value: string): string | null {
  for (const char of value) {
    if (!COOKIE_VALUE.test(char)) return char
  }
  return null
}

/**
 * Validate a cookie NAME and answer it unchanged.
 *
 * @param name - The name to check
 * @throws `E_COOKIE_NAME` naming the offending character
 * @private
 */
function assertCookieName(name: unknown): string {
  const text = String(name ?? '')
  if (text && COOKIE_NAME.test(text)) return text
  let reason = 'it is empty'
  if (text) {
    let legal = 0
    for (const char of text) {
      if (!COOKIE_NAME.test(char)) {
        reason = `it contains '${char}' at position ${legal}`
        break
      }
      legal += 1
    }
  }
  throw cookieFailure('E_COOKIE_NAME', codedMessage('E_COOKIE_NAME', { name: text || '(empty)', reason }))
}

/**
 * Validate a cookie VALUE and answer it unchanged.
 *
 * The codec never rewrites an app's bytes: a value it cannot carry is refused with the
 * character that broke it, and the author decides whether to encode it.
 * @private
 */
function assertCookieValue(name: string, value: unknown): string {
  const text = String(value ?? '')
  const illegal = illegalValueChar(text)
  if (illegal !== null) {
    const code = illegal.codePointAt(0) ?? 0
    const shown = code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, '0')}` : illegal
    throw cookieFailure('E_COOKIE_VALUE', codedMessage('E_COOKIE_VALUE', { name, reason: `it contains '${shown}'` }))
  }
  return text
}

/**
 * Refuse an option outside the closed set, or one whose value the wire cannot hold.
 *
 * @param options - The caller's object
 * @param allowed - The closed key set for this operation
 * @param where - `set` or `delete`, for the refusal
 * @throws `E_COOKIE_OPTION` naming the key and the set
 * @private
 */
function assertOptions(options: unknown, allowed: readonly string[], where: string): Record<string, unknown> {
  if (options === undefined || options === null) return {}
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw cookieFailure('E_COOKIE_OPTION', codedMessage('E_COOKIE_OPTION', {
      option: Array.isArray(options) ? 'an array' : typeof options,
      where,
      reason: 'the options are one object',
      allowed: allowed.join(', '),
    }))
  }
  for (const key of Object.keys(options as Record<string, unknown>)) {
    if (!allowed.includes(key)) {
      throw cookieFailure('E_COOKIE_OPTION', codedMessage('E_COOKIE_OPTION', {
        option: key,
        where,
        reason: 'it is not one of them',
        allowed: allowed.join(', '),
      }))
    }
  }
  return options as Record<string, unknown>
}

/** The fully-resolved attributes one line is built from. @private */
interface CookieAttributes {
  path: string
  domain: string | null
  secure: boolean
  httpOnly: boolean
  sameSite: CookieSameSite
  expires: Date | null
  maxAge: number | null
}

/**
 * The defaults one jar (or one standalone `serializeCookie`) applies before the caller's
 * own options. @private
 */
interface CookieDefaults {
  path: string
  domain: string | null
  secure: boolean
  httpOnly: boolean
  sameSite: CookieSameSite
  maxAge: number | null
}

/**
 * Validate every attribute and answer the resolved set.
 *
 * The prefix rules are checked here rather than at the wire, because a browser silently
 * DROPS a line that breaks them: the server would believe it set a cookie that never
 * arrived.
 * @private
 */
function resolveAttributes(name: string, options: Record<string, unknown>, defaults: CookieDefaults, where: string): CookieAttributes {
  const path = options.path === undefined ? defaults.path : options.path
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw cookieFailure('E_COOKIE_OPTION', codedMessage('E_COOKIE_OPTION', { option: 'path', where, reason: "a path is a string that starts with '/'", allowed: SET_OPTIONS.join(', ') }))
  }
  const domain = options.domain === undefined ? defaults.domain : options.domain
  if (domain !== null && (typeof domain !== 'string' || domain.trim() === '')) {
    throw cookieFailure('E_COOKIE_OPTION', codedMessage('E_COOKIE_OPTION', { option: 'domain', where, reason: 'a domain is a non-empty string', allowed: SET_OPTIONS.join(', ') }))
  }
  const httpOnly = options.httpOnly === undefined ? defaults.httpOnly : options.httpOnly
  if (typeof httpOnly !== 'boolean') {
    throw cookieFailure('E_COOKIE_OPTION', codedMessage('E_COOKIE_OPTION', { option: 'httpOnly', where, reason: 'httpOnly is a boolean', allowed: SET_OPTIONS.join(', ') }))
  }
  const secure = options.secure === undefined ? defaults.secure : options.secure
  if (typeof secure !== 'boolean') {
    throw cookieFailure('E_COOKIE_OPTION', codedMessage('E_COOKIE_OPTION', { option: 'secure', where, reason: 'secure is a boolean', allowed: SET_OPTIONS.join(', ') }))
  }
  const sameSite = (options.sameSite === undefined ? defaults.sameSite : options.sameSite) as CookieSameSite
  if (!Object.prototype.hasOwnProperty.call(SAME_SITE, String(sameSite))) {
    throw cookieFailure('E_COOKIE_SAMESITE', codedMessage('E_COOKIE_SAMESITE', { value: String(sameSite), reason: 'it is not one of them' }))
  }
  if (sameSite === 'none' && !secure) {
    throw cookieFailure('E_COOKIE_SAMESITE', codedMessage('E_COOKIE_SAMESITE', { value: 'none', reason: 'it needs `secure: true`' }))
  }
  const maxAge = options.maxAge === undefined ? defaults.maxAge : options.maxAge
  if (maxAge !== null && (typeof maxAge !== 'number' || !Number.isFinite(maxAge) || !Number.isInteger(maxAge) || maxAge < 0)) {
    throw cookieFailure('E_COOKIE_MAXAGE', codedMessage('E_COOKIE_MAXAGE', { value: String(maxAge) }))
  }
  const expires = options.expires === undefined ? null : options.expires
  if (expires !== null && (!(expires instanceof Date) || Number.isNaN(expires.getTime()))) {
    throw cookieFailure('E_COOKIE_EXPIRES', codedMessage('E_COOKIE_EXPIRES', { value: String(expires) }))
  }

  // The prefix rules (`__Host-`, `__Secure-`): a name that claims one and breaks it is
  // refused rather than written, because the browser drops the line and the app never
  // learns that its session cookie was not stored.
  if (name.startsWith('__Secure-') && !secure) {
    throw cookieFailure('E_COOKIE_PREFIX', codedMessage('E_COOKIE_PREFIX', { name, reason: '`__Secure-` requires `secure: true`' }))
  }
  if (name.startsWith('__Host-')) {
    if (!secure) throw cookieFailure('E_COOKIE_PREFIX', codedMessage('E_COOKIE_PREFIX', { name, reason: '`__Host-` requires `secure: true`' }))
    if (path !== '/') throw cookieFailure('E_COOKIE_PREFIX', codedMessage('E_COOKIE_PREFIX', { name, reason: '`__Host-` requires `path: \'/\'`' }))
    if (domain !== null) throw cookieFailure('E_COOKIE_PREFIX', codedMessage('E_COOKIE_PREFIX', { name, reason: '`__Host-` forbids `domain`' }))
  }

  return { path, domain: domain as string | null, secure, httpOnly, sameSite, expires: expires as Date | null, maxAge: maxAge as number | null }
}

/**
 * The line itself, in the ONE attribute order the contract fixes:
 * `Path`, `Domain`, `Secure`, `HttpOnly`, `SameSite`, `Expires`, `Max-Age`.
 *
 * The order is not cosmetic: a deployment's gate reads the header byte for byte, so a
 * reordering here would change every app's wire without anything asking for it.
 * @private
 */
function cookieLine(name: string, value: string, attributes: CookieAttributes): string {
  let line = `${name}=${value}`
  line += `; Path=${attributes.path}`
  if (attributes.domain) line += `; Domain=${attributes.domain}`
  if (attributes.secure) line += '; Secure'
  if (attributes.httpOnly) line += '; HttpOnly'
  line += `; SameSite=${SAME_SITE[attributes.sameSite]}`
  if (attributes.expires) line += `; Expires=${attributes.expires.toUTCString()}`
  if (attributes.maxAge !== null) line += `; Max-Age=${attributes.maxAge}`
  return line
}

/**
 * Read a request's `cookie` header into a name → value map.
 *
 * Duplicates keep the FIRST occurrence (the browser sends the more specific path first),
 * a pair without `=` is skipped, and a value is returned exactly as it arrived — the
 * codec never decodes something the writer did not encode.
 * @public
 */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at <= 0) continue
    const name = part.slice(0, at).trim()
    if (!name || !COOKIE_NAME.test(name)) continue
    if (Object.prototype.hasOwnProperty.call(out, name)) continue
    out[name] = part.slice(at + 1).trim()
  }
  return out
}

/**
 * Build ONE `set-cookie` line, without a request and without a jar.
 *
 * Defaults: `path: '/'`, `httpOnly: true`, `secure: true`, `sameSite: 'lax'`, no
 * `Domain` (host-only), no lifetime. The standalone default is the SAFE one — a server
 * writing a session line directly is not a dev server on loopback, and `createCookieJar`
 * is where the loopback exception lives.
 *
 * `serializeCookie(name, value, { maxAge: 604800, secure: false })` is
 * `name=value; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800` — the byte-for-byte shape
 * an app's own line has today.
 * @public
 */
export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  const cookieName = assertCookieName(name)
  const cookieValue = assertCookieValue(cookieName, value)
  const kept = assertOptions(options, SET_OPTIONS, 'set')
  const attributes = resolveAttributes(cookieName, kept, { path: '/', domain: null, secure: true, httpOnly: true, sameSite: 'lax', maxAge: null }, 'set')
  return cookieLine(cookieName, cookieValue, attributes)
}

/** The MAC of one payload, base64url. @private */
function cookieMac(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

/**
 * Sign a value for the session cookie: `<base64url(value)>.<hmac>`.
 *
 * The payload is encoded FIRST so the signed value is always a legal cookie value, and
 * the last `.` separates it from the MAC — a value that itself contains dots survives.
 *
 * @param value - The app's payload (an id, a small JSON object as text)
 * @param secret - A non-empty secret, from the environment — never the repository
 * @throws {Error} when the secret is empty: signing with no secret signs nothing
 * @public
 */
export function signCookieValue(value: string, secret: string): string {
  const key = String(secret ?? '')
  if (!key) throw new Error('[Loomor cookies] signCookieValue needs a secret — configure `session.secret`')
  const payload = Buffer.from(String(value ?? ''), 'utf8').toString('base64url')
  return `${payload}.${cookieMac(payload, key)}`
}

/**
 * Verify a signed value and answer the payload, or `null`.
 *
 * A value that does not carry the signature this secret would have produced reads as
 * "no session" — never as a thrown page: a forged, truncated or rotated cookie is the
 * normal state of a public origin, and the app's job is to decide what to do without one.
 * The comparison is constant-time.
 * @public
 */
export function verifyCookieValue(token: string | null | undefined, secret: string): string | null {
  const key = String(secret ?? '')
  if (!key) throw new Error('[Loomor cookies] verifyCookieValue needs a secret — configure `session.secret`')
  const raw = String(token ?? '')
  const at = raw.lastIndexOf('.')
  if (at <= 0 || at === raw.length - 1) return null
  const payload = raw.slice(0, at)
  const given = Buffer.from(raw.slice(at + 1))
  const expected = Buffer.from(cookieMac(payload, key))
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    return Buffer.from(payload, 'base64url').toString('utf8')
  } catch {
    return null
  }
}

/**
 * The shape a `Host` header must have to be used as an origin.
 *
 * `Host` is client input, and the URL parser THROWS on the hosts it refuses: `evil host with
 * spaces`, a port above 65535 or a zone-id IPv6 literal each turned a request the caller
 * controls into a 500 on both servers. A host that is not `host[:port]` or a bracketed IPv6
 * literal is replaced by `localhost` — the base the framework used before it read the request
 * at all — which `isLoopbackHttp` then judges on the request's own scheme.
 * @private
 */
const HOST_SHAPE = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\.?)(?::\d{1,5})?$/

/**
 * The `Host` of a request, or `localhost` when it is missing or malformed.
 *
 * A host that passes the shape check is re-read through the URL parser, so the origin is
 * written the one way the parser writes a host — lowercase, punycoded, a default port dropped
 * — and so nothing the header can hold reaches a `new URL` that would throw on it.
 * @private
 */
function requestHost(req: any): string {
  const raw = String(req?.headers?.host ?? '').trim()
  if (!HOST_SHAPE.test(raw)) return 'localhost'
  try {
    return new URL(`http://${raw}/`).host || 'localhost'
  } catch {
    return 'localhost'
  }
}

/**
 * The origin a Node request actually arrived on.
 *
 * The input the cookie's `Secure` rule reads beside the project's declaration. `loomor serve`
 * and `loomor dev` used to build every request URL from a hard-coded `http://localhost`, so
 * the loopback exception was applied to requests that reached a public host and a production
 * session cookie was written WITHOUT `Secure` — the one exception meant for a dev server,
 * dressed onto every deployment. The scheme is `x-forwarded-proto` — what the framework's own
 * nginx topology sets — and then the socket's own TLS state; the host is the
 * request's `Host`, which both supported topologies preserve.
 *
 * `Host` is the CLIENT's, so it is measured before it is used (`requestHost`): a header the
 * URL parser refuses falls back to the loopback origin instead of raising, because one header
 * a caller controls must not be able to turn a page into a 500.
 * @public
 */
export function requestOrigin(req: any): string {
  const forwarded = String(req?.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
  const proto = forwarded === 'https' || forwarded === 'http'
    ? forwarded
    : req?.socket?.encrypted === true ? 'https' : 'http'
  return `${proto}://${requestHost(req)}`
}

/**
 * The URL of a Node request, with its origin taken from the request itself.
 *
 * `requestOrigin`'s other half: `serve` and `dev` build EVERY loader `url` here. Both halves
 * of `new URL(req.url, origin)` are the caller's, and both used to reach the parser raw. The
 * `Host` one is measured in `requestHost`; the TARGET one is why the authority never survives
 * — a request line of `//evil host/x` makes the parser throw (a 500 on a handled request), and
 * an absolute-form or protocol-relative target naming another host would otherwise choose the
 * origin the `Secure` rule reads, letting a request line talk a public server into the dev
 * exception. Only the target's path and query survive, so the origin is the one the request
 * actually arrived on. A target the parser cannot read at all answers the origin's root.
 * @public
 */
export function requestUrl(req: any): URL {
  const base = requestOrigin(req)
  try {
    const parsed = new URL(String(req?.url || '/'), base)
    return new URL(`${parsed.pathname}${parsed.search}`, base)
  } catch {
    return new URL('/', base)
  }
}

/**
 * Is this request a plain-http LOOPBACK request?
 *
 * The one case where the framework writes a cookie without `Secure`: a dev server on
 * `http://localhost` is how every project is developed, and a `Secure` cookie there is a
 * cookie the browser may refuse — so a session would silently never arrive. Any other
 * origin, including a proxy's http upstream, keeps `Secure` on: being on http is a
 * deployment fact, and the browser's answer to it is the correct one.
 * @private
 */
function isLoopbackHttp(url: URL | string | null | undefined): boolean {
  if (!url) return false
  let parsed: URL
  try {
    parsed = url instanceof URL ? url : new URL(String(url))
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  const host = parsed.hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost')
}

/**
 * The cookie jar one page LOADER reads and writes through.
 *
 * Its view is the request's `cookie` header plus the lines THIS jar declared, in
 * declaration order — read-your-write inside one loader, and nothing else: a sibling
 * loader's write is invisible here by design, because the loaders run concurrently and
 * the page-data contract keeps what an author observes deterministic.
 *
 * `secure` resolves in three steps: the caller's override, then the project's
 * `session.secure`, then the framework's rule — `Secure` on, except a loopback http
 * request (`isLoopbackHttp`), where a `Secure` cookie would never come back.
 *
 * A jar with no sink (`build`, `doctor`, or a caller that passed no `onHeader`) answers
 * `canWrite() === false`, and a write is `E_COOKIE_NO_SINK` naming the cookie and the
 * reason — a silent drop would leave an app that believes it minted an identity.
 * @public
 */
export function createCookieJar(options: CookieJarOptions = {}): CookieJar {
  const incoming = parseCookieHeader(options.header ?? '')
  const view = new Map<string, string>(Object.entries(incoming))
  const declared: string[] = []
  const settings = options.session ?? null
  const sink = typeof options.sink === 'function' ? options.sink : null
  const canWrite = (options.canWrite ?? Boolean(sink)) === true && sink !== null
  const noSinkReason = options.noSinkReason || 'this render has no response to carry a cookie line'
  const secureDefault = options.secure ?? settings?.secure ?? !isLoopbackHttp(options.url)
  const defaults: CookieDefaults = { path: '/', domain: null, secure: secureDefault, httpOnly: true, sameSite: 'lax', maxAge: null }

  /** A line this render cannot carry is a refusal, not a no-op. @private */
  function requireSink(name: string): void {
    if (!canWrite || sink === null) throw cookieFailure('E_COOKIE_NO_SINK', codedMessage('E_COOKIE_NO_SINK', { name, where: noSinkReason }))
  }

  /** The session's configured name, or the refusal that says how to configure one. @private */
  function sessionName(): string {
    if (!settings) throw cookieFailure('E_COOKIE_SESSION_NAME', codedMessage('E_COOKIE_SESSION_NAME', {}))
    return settings.cookieName
  }

  const jar: CookieJar = {
    get(name: string): string | undefined {
      return view.get(assertCookieName(name))
    },
    has(name: string): boolean {
      return jar.get(name) !== undefined
    },
    set(name: string, value: string, cookieOptions: CookieOptions = {}): void {
      const key = assertCookieName(name)
      const cookieValue = assertCookieValue(key, value)
      requireSink(key)
      const kept = assertOptions(cookieOptions, SET_OPTIONS, 'set')
      const line = cookieLine(key, cookieValue, resolveAttributes(key, kept, defaults, 'set'))
      declared.push(line)
      sink?.(line)
      view.set(key, cookieValue)
    },
    delete(name: string, deleteOptions: CookieDeleteOptions = {}): void {
      const key = assertCookieName(name)
      requireSink(key)
      const kept = assertOptions(deleteOptions, DELETE_OPTIONS, 'delete')
      // A prefixed name is cleared WITH `Secure` whether or not the caller asks: a browser
      // rejects a `__Host-`/`__Secure-` line without it, so the plain line would leave the
      // cookie in place while the jar reported it gone.
      const prefixed = key.startsWith('__Host-') || key.startsWith('__Secure-')
      // A clearing line is the SAME scope with an empty value and an expiry in the past:
      // a browser matches on name+domain+path, so a line with another path clears nothing.
      const attributes = resolveAttributes(key, {
        path: kept.path ?? defaults.path,
        domain: kept.domain,
        secure: prefixed ? true : (kept.secure ?? defaults.secure),
        httpOnly: true,
        sameSite: defaults.sameSite,
        expires: new Date(0),
        maxAge: 0,
      }, defaults, 'delete')
      const line = cookieLine(key, '', attributes)
      declared.push(line)
      sink?.(line)
      view.delete(key)
    },
    header(): string {
      return [...view.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
    },
    canWrite(): boolean {
      return canWrite
    },
    lines(): string[] {
      return [...declared]
    },
    names(): string[] {
      return [...view.keys()]
    },
    session: {
      name(): string | null {
        return settings?.cookieName ?? null
      },
      get(): string | null {
        const key = sessionName()
        const raw = jar.get(key)
        if (raw === undefined) return null
        return verifyCookieValue(raw, settings!.secret)
      },
      set(value: string, options: CookieOptions = {}): void {
        const key = sessionName()
        // The caller's options OVERRIDE the configured scope key by key, and an unknown one is
        // `E_COOKIE_OPTION`: the `session` block is the DEFAULT, never a mode that discards what
        // the call stated. `httpOnly` is that default's first key, and it is overridable like
        // the rest — `cookies.set`'s rule, so one module cannot hold two answers for one key.
        // The payload is signed, so what lands on the wire is never the app's raw value: a
        // visitor who edits the cookie gets "no session", not one they wrote.
        const kept = assertOptions(options, SET_OPTIONS, 'set')
        const scope: Record<string, unknown> = {
          path: settings!.path,
          domain: settings!.domain ?? undefined,
          maxAge: settings!.maxAge ?? undefined,
          sameSite: settings!.sameSite,
          secure: settings!.secure ?? undefined,
          httpOnly: true,
        }
        for (const [option, override] of Object.entries(kept)) {
          if (override !== undefined) scope[option] = override
        }
        jar.set(key, signCookieValue(String(value), settings!.secret), scope as CookieOptions)
      },
      delete(deleteOptions: CookieDeleteOptions = {}): void {
        const key = sessionName()
        jar.delete(key, {
          path: deleteOptions.path ?? settings!.path,
          domain: deleteOptions.domain ?? settings!.domain ?? undefined,
          secure: deleteOptions.secure ?? settings!.secure ?? undefined,
        })
      },
    },
  }
  return jar
}

/**
 * Resolve a project's `session` declaration for ONE front, and refuse a half-declared one
 * at boot.
 *
 * The project's keys are the defaults; `fronts.<name>.session` overrides them key by key
 * (a front on its own subdomain may carry its own `domain`/`maxAge` and keep the rest).
 * `null` means the project declares no session at all — `cookies.session` then refuses
 * with `E_COOKIE_SESSION_NAME`, and `cookies.set(name, value)` still works.
 *
 * The refusals are boot refusals on purpose: a project that names a session cookie but no
 * secret would otherwise mint an identity nobody can verify, and the first place an author
 * could see it is a page that believes a forged cookie.
 *
 * @param config - The resolved project config (`session`, `fronts`)
 * @param frontName - The front being served, for its own override
 * @throws `E_COOKIE_SESSION_NAME` (a secret with no name), `E_CONFIG_SESSION_SECRET`
 *         (a name with no secret), `E_CONFIG_SESSION_DOMAIN` (a domain the fronts are not
 *         inside), or any codec refusal for the configured scope
 * @public
 */
export function resolveSessionOptions(config: any, frontName: string | null = null): ResolvedSession | null {
  const session = config?.session || {}
  const frontSession = (frontName ? config?.fronts?.[frontName]?.session : null) || {}
  const cookieName = String(frontSession.cookieName ?? session.cookieName ?? '').trim()
  const secret = String(frontSession.secret ?? session.secret ?? '').trim()
  if (!cookieName && !secret) return null
  if (!cookieName) throw cookieFailure('E_COOKIE_SESSION_NAME', codedMessage('E_COOKIE_SESSION_NAME', {}))
  if (!secret) throw cookieFailure('E_CONFIG_SESSION_SECRET', codedMessage('E_CONFIG_SESSION_SECRET', {}))

  const resolved: ResolvedSession = {
    cookieName,
    secret,
    path: String(frontSession.path ?? session.path ?? '/'),
    domain: (frontSession.domain ?? session.domain ?? null) as string | null,
    sameSite: (frontSession.sameSite ?? session.sameSite ?? 'lax') as CookieSameSite,
    secure: (frontSession.secure ?? session.secure ?? null) as boolean | null,
    maxAge: (frontSession.maxAge ?? session.maxAge ?? null) as number | null,
  }

  // ONE validation path: the scope this session will be written with is validated by the
  // codec that writes it, so a bad `path`, an illegal `sameSite`, a negative `maxAge` or a
  // `__Host-` name with a `domain` refuses HERE — naming the config, before a request.
  //
  // The probe validates the STRICT reading (`secure: false` when the project did not say),
  // because the automatic rule is "Secure except a loopback http request": a `__Host-`
  // name or `sameSite: 'none'` that leans on the automatic rule would be written WITHOUT
  // `Secure` by a dev server and silently dropped by the browser. A project that wants
  // either says `secure: true`, and then dev sends `Secure` too (browsers accept it on
  // localhost).
  serializeCookie(resolved.cookieName, 'probe', {
    path: resolved.path,
    domain: resolved.domain ?? undefined,
    sameSite: resolved.sameSite,
    secure: resolved.secure ?? false,
    maxAge: resolved.maxAge ?? undefined,
    httpOnly: true,
  })

  assertSessionDomain(config, resolved, frontName)
  return resolved
}

/**
 * Refuse a `session.domain` that some front is not inside (criterion 7).
 *
 * A cookie scoped to one registrable domain never reaches another, so two fronts outside
 * it would each mint their own identity for the same person — the silent shape this check
 * exists to prevent. The answer there is an ISSUER (OIDC), and the refusal says so.
 * @private
 */
function assertSessionDomain(config: any, resolved: ResolvedSession, frontName: string | null): void {
  const declared = resolved.domain
  if (!declared) return
  const domain = declared.replace(/^\./, '').toLowerCase()
  const fronts = config?.fronts || {}
  const check = (name: string, host: string | null) => {
    if (!host) return
    const lower = host.toLowerCase()
    if (lower === domain || lower.endsWith(`.${domain}`)) return
    throw cookieFailure('E_CONFIG_SESSION_DOMAIN', codedMessage('E_CONFIG_SESSION_DOMAIN', { domain: declared, front: name, host }))
  }
  for (const [name, declaration] of Object.entries<any>(fronts)) {
    if (name === 'default' || !declaration || typeof declaration !== 'object') continue
    const origin = declaration.origin ? hostOf(declaration.origin) : null
    check(name, origin)
    const own = declaration.session?.domain
    if (own && `${own}`.replace(/^\./, '').toLowerCase() !== domain) check(name, hostOf(`https://${String(own).replace(/^\./, '')}`))
  }
  // A front served by THIS process is the one the caller asked about; when it declares no
  // origin there is nothing to compare, and the cookie's own scope is the whole answer.
  void frontName
}

/** The host of an origin string, or `null` when it is not one. @private */
function hostOf(origin: string): string | null {
  try {
    return new URL(String(origin)).hostname
  } catch {
    return null
  }
}