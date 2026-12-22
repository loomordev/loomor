// page-mode.ts — THE page render-strategy declaration, in one place.
//
// A page states how it wants to be delivered inside its own HTML, on `<body>`
// This module is the ONLY reader and the ONLY validator of that
// declaration: `compiler/scan.ts` calls it once per page at boot, so `dev`, `build`
// and `serve` all read one compiler-written answer — the runtime never inspects the
// document to guess a mode.
//
//   ssr   (default)  — rendered per request; nothing is frozen
//   ssg              — built once, served as the built artifact; never expires
//   isr              — cached; regenerated after a positive TTL, or on demand
//   csr              — the shell is static, the page needs its islands to be meaningful
//
// Rules (tightened where a dead declaration would be the alternative):
//   - the enum is closed: `mode` outside it is a compile error;
//   - `isr` REQUIRES a positive `ttl` — an ISR page with no TTL is plain SSR spelled
//     in a way that promises caching;
//   - `ssg`, `csr` and `ssr` must NOT carry a positive `ttl` — a TTL those modes
//     ignore is exactly the silent no-op this project keeps removing;
//   - a `ttl` with no `mode` is the shipped spelling of `isr` and
//     stays valid, because it has exactly one meaning. It is reported as
//     `declared: false` — the author declared a cache, not a mode.
//
// `declared` is not decoration: `loomor build` treats an EXPLICIT `ssr` as an opt-out
// (a static snapshot contradicts "render me per request"), while an undeclared page
// keeps building — that is the difference between "the tree never said" and "the tree
// said no".
import { LEGACY_PAGE_DATA_ATTR, PAGE_DATA_ATTR } from './markerAttrs.js'
import { maskHtmlComments } from './parser.js'

/** The closed render-mode enum (RuntimeAPI `PageMode`). @public */
export const PAGE_MODES = ['ssr', 'ssg', 'isr', 'csr'] as const

/** One of the four render modes a page may declare. @public */
export type PageMode = (typeof PAGE_MODES)[number]

/** One reason a declaration was rejected; `code` is the contract code. @public */
export interface PageDeclarationError {
  code: string
  message: string
}

/**
 * The loader a page NAMES instead of writing a sibling file.
 *
 * `data-loomor-pagedata="identity"` resolves in the page app's `shared/pageData/`
 * folder, the same "a name is a file in a declared folder" rule `data-loomor-header`
 * follows for layouts. It exists so a project with ONE server rule (an identity, a
 * tenant, a locale) keeps one module instead of a three-line re-export per page.
 * @public
 */
export interface PageDataDeclaration {
  /** The file stem, resolved in the page app's `shared/pageData/` folder. */
  name: string
  /** The export to call; `default` when the page writes no `#export`. */
  exportName: string
}

/** What one page's `<body>` says about its delivery. @public */
export interface PageRenderDeclaration {
  /** The settled mode; `ssr` when the page declares nothing. */
  mode: PageMode
  /** Seconds; always 0 outside `isr`. */
  ttl: number
  /** True when the author wrote `data-loomor-mode` (not when a `ttl` implied one). */
  declared: boolean
  /**
   * The page-data names this page declares, in the order it wrote them; empty when it
   * writes none.
   *
   * The list exists because one page often needs two answers from two owners — "who is
   * asking" from the app's session module, "what this page shows" from the feature's own
   * They merge in this order, later winning, one level deep.
   *
   * A page that has BOTH this and a sibling `<stem>.page.data.*` file is refused at
   * scan: a declaration the sibling silently outranks is the silent no-op this project
   * keeps removing, so the author picks one.
   */
  pageData: PageDataDeclaration[]
  /** Every rule the declaration broke; the caller decides how loud to be. */
  errors: PageDeclarationError[]
}

/**
 * The `<body …>` open tag, or null for a document without one.
 *
 * Found in a COMMENT-BLANKED copy and read out of the original (02 §2): a page note that
 * quotes `<body data-loomor-mode="isr" data-loomor-ttl="60">` declares no mode, and this
 * reader decides a page's DELIVERY policy — the last place that may take prose for a
 * declaration.
 * @private
 */
function bodyTagOf(html: string): string | null {
  const match = /<body\b[^>]*>/i.exec(maskHtmlComments(html))
  return match ? html.slice(match.index, match.index + match[0].length) : null
}

/**
 * One attribute's value from an open tag, quoted or not.
 *
 * The name is matched with a `(?![-\w])` guard so `data-loomor-mode` never reads
 * `data-loomor-mode-x`, and the search is case-insensitive because browsers are.
 * @private
 */
function attributeIn(tag: string, name: string): string | null {
  const pattern = new RegExp(`${name}(?![\\w-])\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i')
  const match = pattern.exec(tag)
  if (!match) return null
  return match[1] ?? match[2] ?? match[3] ?? ''
}

/** A whole number of seconds, or null when the text is not one. @private */
function secondsOf(raw: string): number | null {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

/** A page-data name is a file stem: letters, digits, dot, dash, underscore. @private */
const PAGE_DATA_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** The export a page-data target may name: an identifier. @private */
const PAGE_DATA_EXPORT = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/**
 * Read and validate one page's render declaration.
 *
 * Pure: no I/O, no throwing. `scan.ts` reads a page's HTML once, hands it here, and
 * turns `errors` into a boot-time failure — a page whose declaration lies must not
 * reach a server.
 *
 * @param html - The page document as it sits in the tree
 * @returns The settled mode, its TTL, and every rule the declaration broke
 */
export function readPageRenderDeclaration(html: string): PageRenderDeclaration {
  const errors: PageDeclarationError[] = []
  const tag = bodyTagOf(String(html ?? ''))
  if (!tag) return { mode: 'ssr', ttl: 0, declared: false, pageData: [], errors }

  const rawMode = attributeIn(tag, 'data-loomor-mode')
  const rawTtl = attributeIn(tag, 'data-loomor-ttl')

  let declared = false
  let mode: PageMode = 'ssr'
  if (rawMode !== null) {
    declared = true
    const candidate = rawMode.trim().toLowerCase()
    if ((PAGE_MODES as readonly string[]).includes(candidate)) {
      mode = candidate as PageMode
    } else {
      errors.push({
        code: 'E_COMPILE_PAGE_MODE',
        message: `page declares data-loomor-mode="${rawMode}"; the render-mode enum is closed: ` +
          `${PAGE_MODES.join(' | ')}.`,
      })
    }
  }

  let ttl = 0
  if (rawTtl !== null) {
    const seconds = secondsOf(rawTtl)
    if (seconds === null) {
      errors.push({
        code: 'E_COMPILE_PAGE_TTL',
        message: `data-loomor-ttl="${rawTtl}" is not a whole number of seconds.`,
      })
    } else {
      ttl = seconds
    }
  }

  // A page may NAME its loader instead of shipping a sibling file. The
  // grammar is closed for the same reason `mode` is an enum: a target nobody can
  // resolve must fail the boot, not render a page that quietly has no loader.
  //
  // The attribute lost its hyphens in 1.102 (`page-data` → `pagedata`, so it is spelled
  // like the folder it resolves in). The old spelling is REFUSED BY NAME rather than
  // ignored: a declaration nothing reads is the silent no-op this compiler keeps
  // removing, and the page would render with no loader while the markup still claimed
  // one.
  const pageData: PageDataDeclaration[] = []
  if (attributeIn(tag, LEGACY_PAGE_DATA_ATTR) !== null) {
    errors.push({
      code: 'E_COMPILE_PAGE_DATA_RENAMED',
      message: `page writes ${LEGACY_PAGE_DATA_ATTR}; the attribute is ${PAGE_DATA_ATTR} now — ` +
        'rename it on the <body> tag and nothing else changes.',
    })
  }
  const rawPageData = attributeIn(tag, PAGE_DATA_ATTR)
  if (rawPageData !== null) {
    // A LIST, in declaration order: `identity,tenant#load` runs both and merges
    // them, later winning. The grammar is closed per entry for the same reason the mode is an
    // enum — a target nobody can resolve must fail the boot, not render a page with no loader.
    for (const rawEntry of rawPageData.split(',')) {
      const entry = rawEntry.trim()
      const parts = entry.split('#')
      const name = (parts[0] ?? '').trim()
      const exportName = (parts[1] ?? '').trim() || 'default'
      if (entry === '' || parts.length > 2 || !PAGE_DATA_NAME.test(name) || !PAGE_DATA_EXPORT.test(exportName)) {
        errors.push({
          code: 'E_COMPILE_PAGE_DATA_TARGET',
          message: `page declares ${PAGE_DATA_ATTR}="${rawPageData}"; a page-data target is ` +
            "NAME[#export] — a file stem in the page app's shared/pageData/ folder and an optional " +
            'identifier, and several targets are comma-separated (`identity,tenant#load`).',
        })
        break
      }
      pageData.push({ name, exportName })
    }
  }

  // A ttl with no mode is the shipped ISR spelling: one meaning, no
  // second knob, so it settles the mode instead of being another silent attribute.
  if (rawMode === null && ttl > 0) mode = 'isr'

  if (errors.length === 0) {
    if (mode === 'isr' && ttl <= 0) {
      errors.push({
        code: 'E_COMPILE_PAGE_TTL',
        message: 'mode "isr" requires a positive data-loomor-ttl (seconds); this page declares none.',
      })
    } else if (mode !== 'isr' && ttl > 0) {
      errors.push({
        code: 'E_COMPILE_PAGE_TTL',
        message: `data-loomor-ttl is ISR-only; this page declares mode "${mode}" — drop the ttl, ` +
          'or declare mode "isr".',
      })
    }
  }

  return {
    mode: errors.length > 0 ? 'ssr' : mode,
    ttl: errors.length > 0 || mode !== 'isr' ? 0 : ttl,
    declared,
    pageData: errors.length > 0 ? [] : pageData,
    errors,
  }
}
