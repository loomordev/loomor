// Dev-only island error reporting (row 61).
//
// A browser reports an uncaught error at the position of the GENERATED module: V8
// does not apply source maps to `error.stack` the way Node does — resolving it is
// DevTools' job, in its own UI. So the client half of this file ships the RAW position
// to the dev server, and the server half resolves it through the map it compiled the
// island with. The developer then reads the authored `.loomor` line in the terminal
// AND on the page, without opening DevTools at all.
//
// Nothing here reaches a production bundle: the dev server injects the script into the
// pages it serves, and the endpoint exists only on that server.

import { resolveGeneratedPosition, type SourceMapV3 } from '../compiler/sourceMap.js'

/** Where the client half reports. Reserved on the dev server. */
export const ERROR_ENDPOINT = '/__loomor/error'
/** The module the served islands import; dev server only. */
export const ERROR_REPORTER_URL = '/__loomor/reporter.js'

/** One frame of a stack, reduced to what this server can resolve. */
export interface ErrorFrame {
  /** `/islands/<feature>/<name>.mjs` */
  pathname: string
  /** 1-based line in the GENERATED module */
  line: number
  /** 1-based column in the GENERATED module */
  column: number
}

/** The raw report the injected script sends. */
export interface IslandErrorReport {
  message?: string
  stack?: string
  url?: string
  pathname?: string
  line?: number
  column?: number
}

/** What the server answers: the authored position, or `mapped: false` and why. */
export interface IslandErrorAnswer {
  mapped: boolean
  file?: string | null
  line?: number
  column?: number
  source?: string | null
  approximate?: boolean
  message?: string
  generated?: { pathname: string, line: number, column: number }
  reason?: string
}

/** The `/islands/<feature>/<name>.mjs` pathname a URL names, or null. @private */
function islandPathname(url: unknown): string | null {
  try {
    const pathname = new URL(String(url ?? ''), 'http://loomor.invalid').pathname
    return /^\/islands\/[^/]+\/[^/]+\.mjs$/.test(pathname) ? pathname : null
  } catch {
    return null
  }
}

/**
 * The first frame of a stack that is a compiled island module — the frame that has an
 * authored origin. Later frames are runtime/utility code this server did not compile.
 *
 * @param report The client's report
 * @returns The frame, or null when the report carries no island frame
 */
function islandFrameFrom(report: IslandErrorReport): ErrorFrame | null {
  // The client sends the parsed frame when it can; the stack is the fallback, so a
  // report from a client that could not parse its own frames still resolves.
  const explicit = islandPathname(report?.pathname)
  if (explicit && Number.isFinite(Number(report?.line))) {
    return { pathname: explicit, line: Number(report.line), column: Number(report.column) || 1 }
  }
  for (const raw of String(report?.stack ?? '').split('\n')) {
    const match = /((?:[a-zA-Z][\w+.-]*:\/\/)?[^\s()]+?\.mjs):(\d+):(\d+)\)?\s*$/.exec(raw.trim())
    if (!match) continue
    const pathname = islandPathname(match[1])
    if (pathname) return { pathname, line: Number(match[2]), column: Number(match[3]) }
  }
  return null
}

/**
 * Resolve one island report to an authored `.loomor` position.
 *
 * The caller owns the HTTP and the logging; this owns the mapping, so a test can drive
 * it without a server: it compiles nothing itself, it asks `moduleFor` for the module
 * the frame names (the dev server's own cache) and reads its map.
 *
 * @param report The client's report
 * @param moduleFor The dev server's module lookup (`moduleFor(pathname)`)
 * @returns The answer to send back (and to log)
 */
export async function resolveIslandErrorReport(
  report: IslandErrorReport,
  moduleFor: (pathname: string) => Promise<{ map?: SourceMapV3 | null } | null>,
): Promise<IslandErrorAnswer> {
  const message = String(report?.message ?? 'island error').slice(0, 500)
  const frame = islandFrameFrom(report)
  if (!frame) return { mapped: false, message, reason: 'no island frame in the report' }
  const generated = { pathname: frame.pathname, line: frame.line, column: frame.column }
  const asset = await moduleFor(frame.pathname)
  if (!asset) return { mapped: false, message, generated, reason: `${frame.pathname} is not a module this server serves` }
  if (!asset.map) return { mapped: false, message, generated, reason: 'this server serves that island without a map (sourcemaps: false)' }
  const at = resolveGeneratedPosition(asset.map, frame.line, { fallback: 12 })
  if (!at) return { mapped: false, message, generated, reason: `line ${frame.line} has no mapping, and none within 12 lines above it` }
  return {
    mapped: true,
    file: at.file,
    line: at.line,
    column: at.column,
    source: at.source,
    approximate: at.approximate,
    message,
    generated,
  }
}

/** The one-line summary a server log (and the overlay) leads with. */
export function formatIslandError(answer: IslandErrorAnswer): string {
  if (!answer.mapped) {
    return `[loomor] island error (unmapped: ${answer.reason})\n    ${answer.message}`
  }
  const at = `${answer.file ?? '(unknown source)'}:${answer.line}${answer.approximate ? ' (nearest mapping)' : ''}`
  const generated = answer.generated ? ` [${answer.generated.pathname}:${answer.generated.line}]` : ''
  const authored = answer.source ? `\n    ${answer.line} | ${String(answer.source).trim()}` : ''
  return `[loomor] island error ${at}${generated}\n    ${answer.message}${authored}`
}

/**
 * The client half: report an uncaught error or rejection, and show what the server
 * resolved.
 *
 * Deliberately dependency-free and ES5-shaped — it runs before (and after) any bundler
 * touches the page, and a reporter that itself throws is worse than none. It is a
 * MODULE, not an injected `<script>` tag: the dev server appends its import to the
 * island modules it serves, so a page's HTML stays byte-for-byte what `loomor build`
 * writes (the inject-into-HTML version broke build parity).
 * @returns The module source the dev server serves at ERROR_REPORTER_URL
 */
export function errorReporterModule(): string {
  return [
    `// Loomor dev error reporter (${ERROR_ENDPOINT}). Never built, never served in production.`,
    '(function () {',
    '  var shown = 0',
    '  function islandFrame(stack) {',
    "    var lines = String(stack || '').split('\\n')",
    '    for (var i = 0; i < lines.length; i++) {',
    "      var m = /((?:https?:\\/\\/[^\\s()]*)?\\/islands\\/[^\\s():]+\\.mjs):(\\d+):(\\d+)/.exec(lines[i])",
    '      if (m) return { pathname: m[1].replace(/^https?:\\/\\/[^/]+/, ""), line: Number(m[2]), column: Number(m[3]) }',
    '    }',
    '    return null',
    '  }',
    '  function show(info) {',
    '    if (shown++ > 2) return',
    "    var box = document.createElement('div')",
    "    box.setAttribute('data-loomor-error-overlay', '')",
    "    box.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#1b1b1f;color:#f7f7fa;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;padding:10px 12px;border-top:2px solid #ff5f56;white-space:pre-wrap;cursor:pointer'",
    "    box.textContent = '[loomor] ' + info.file + ':' + info.line + (info.approximate ? ' (nearest mapping)' : '')",
    "      + '\\n' + info.message + (info.source ? '\\n' + String(info.line) + ' | ' + info.source.trim() : '')",
    "    box.title = 'click to dismiss'",
    "    box.addEventListener('click', function () { box.remove() })",
    '    document.body.appendChild(box)',
    '  }',
    '  function report(payload) {',
    '    var frame = islandFrame(payload.stack)',
    '    if (frame) { payload.pathname = frame.pathname; payload.line = frame.line; payload.column = frame.column }',
    '    try {',
    "      fetch('" + ERROR_ENDPOINT + "', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })",
    '        .then(function (r) { return r.json() })',
    '        .then(function (info) { if (info && info.mapped) show(info) })',
    '        .catch(function () {})',
    '    } catch (e) {}',
    '  }',
    "  window.addEventListener('error', function (event) {",
    "    report({ message: String((event.error && event.error.message) || event.message || 'error'), stack: (event.error && event.error.stack) || '', url: location.href })",
    '  })',
    "  window.addEventListener('unhandledrejection', function (event) {",
    '    var reason = event.reason || {}',
    "    report({ message: String(reason.message || reason), stack: String(reason.stack || ''), url: location.href })",
    '  })',
    '})()',
  ].join('\n')
}