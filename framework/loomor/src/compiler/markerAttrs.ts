// markerAttrs.ts — where an island's settings live and what a page marker may say.
//
// Two files, two jobs, and the line between them is the point of this module:
//
//   declaration (.island.loomor)          usage (page .html)
//   <Island name="OrdersTable"            <div data-loomor-island="OrdersTable"
//           priority="high"                     data-loomor-props='{"pageSize":20}'></div>
//           preload="visible"
//           lazy="true">
//
// The page is plain HTML. It names the island it mounts and hands it data; it never
// configures it. Hydration settings — priority, preload, lazy, ssr, preserve and the
// host-slot relation — belong to the island itself, written once on its root tag
// next to the name that identities it. A page that repeats them was describing the
// same island differently in every file that mounted it, and none of those copies
// was the island's own answer.
//
// The DOM contract did NOT move: the compiler still writes the resolved settings as
// `data-loomor-*` attributes on the emitted marker, because that is what the runtime
// reads at hydration time. The attributes are compiler OUTPUT now — authors write
// the declaration — so `readMarker` refuses them, and `readIslandSettings` is the
// only author-facing reader.
//
// The keys are a CLOSED set with closed enums. A typo is a compile error, not an
// attribute nobody reads.
//
// Internal attributes (`data-loomor-ref`, `data-loomor-iref`, `data-loomor-item`,
// `data-loomor-id` when generated) are COMPILER OUTPUT too: codegen writes them so
// the mount path can find bound elements and item roots.

/** The closed priority enum. @public */
export const MARKER_PRIORITIES = ['high', 'medium', 'low'] as const

/** The closed preload enum. @public */
export const MARKER_PRELOADS = ['immediate', 'visible', 'interaction', 'idle', 'manual'] as const

/** One of the three hydration priorities. @public */
export type MarkerPriority = (typeof MARKER_PRIORITIES)[number]

/** One of the five module-fetch triggers. @public */
export type MarkerPreload = (typeof MARKER_PRELOADS)[number]

/**
 * Every setting a declaration may write, and the value it takes when nobody does.
 *
 * `preload` does NOT depend on `lazy`: the trigger and the code-splitting flag
 * are independent, and the runtime implements exactly that. A lazy
 * island whose author wrote no trigger still hydrates on `immediate`; write
 * `preload="visible"` when you want to wait for the viewport.
 * @public
 */
export const MARKER_DEFAULTS = {
  priority: 'medium',
  preload: 'immediate',
  lazy: false,
  ssr: true,
  preserve: false,
} as const

/** An island's effective settings: what the compiler acts on and the marker carries. @public */
export interface IslandSettings {
  priority: MarkerPriority
  preload: MarkerPreload
  lazy: boolean
  ssr: boolean
  preserve: boolean
  /** `<Feature>:<slot>` — the host-slot relation. */
  hostOf?: string
}

/** One rejected declaration; `code` is the contract code. @public */
export interface MarkerError {
  code: string
  message: string
}

/** What the root tag declares, after the table and the defaults are applied. @public */
export interface IslandDeclaration {
  settings: IslandSettings
  /** The settings the author actually wrote, in grammar order. */
  declared: string[]
  /** Every attribute on the root tag as written (name included). */
  attrs: Record<string, string>
  /** Every rule the declaration broke. */
  errors: MarkerError[]
}

/** What one marker says, after both the name and the optional instance id. @public */
export interface MarkerResolution {
  name: string
  /** The authored instance id, or undefined when the compiler must generate one. */
  id?: string
  /** Every attribute as written (props included). */
  attrs: Record<string, string>
  /** Every rule the marker broke. */
  errors: MarkerError[]
}

/**
 * The settings a root tag may write, and the attribute the compiler emits for each.
 *
 * `host-of` is the one key whose attribute name is not a prefix of the key itself;
 * the table exists so the declaration and the DOM contract cannot drift apart.
 * @public
 */
export const ISLAND_SETTINGS: Record<string, string> = {
  priority: 'data-loomor-priority',
  preload: 'data-loomor-preload',
  lazy: 'data-loomor-lazy',
  ssr: 'data-loomor-ssr',
  preserve: 'data-loomor-preserve',
  'host-of': 'data-loomor-host-of',
}

/**
 * The MARKER contract — what a page's `<div>` may say and what the compiler writes back
 * onto it. A page marker is the only place these appear; an island template that writes
 * one is asking for an attribute the injector will overwrite.
 * @public
 */
export const MARKER_ATTRS = new Set([
  'data-loomor-island', 'data-loomor-id', 'data-loomor-props', 'data-loomor-priority',
  'data-loomor-preload', 'data-loomor-lazy', 'data-loomor-ssr', 'data-loomor-preserve',
  'data-loomor-host-of',
])

/**
 * The COMPILER half of the `data-loomor-*` namespace: codegen writes these so the mount
 * path can find bound elements, item roots and capsules. Authors never write them — a
 * hand-written `data-loomor-item` would collide with the reconciler's own identity and
 * compile to an element its updates cannot find.
 *
 * This table is the registry the user-facing docs point at ("written by the compiler, not
 * by you"): a new attribute is filed here before it is emitted, so a name cannot quietly
 * mean one thing to codegen and another to an author.
 * @public
 */
export const COMPILER_ATTRS = new Set([
  // Element handles and item identity
  'data-loomor-ref', 'data-loomor-iref', 'data-loomor-item', 'data-loomor-arm',
  // A `<Sandbox>` host and its settings
  'data-loomor-sandbox', 'data-loomor-sandbox-profile', 'data-loomor-sandbox-lazy',
  // Runtime stamps and the markup the runtime writes on failure
  'data-loomor-hydrated', 'data-loomor-island-error', 'data-loomor-sandbox-error',
  // `loomor dev` / `loomor serve` diagnostics
  'data-loomor-dev', 'data-loomor-error', 'data-loomor-error-message',
  'data-loomor-error-overlay', 'data-loomor-missing-page',
])

/**
 * The AUTHOR half: names a project writes and Loomor reads.
 *
 * `data-loomor-target` names an element for the island's own script;
 * `host` connects a template to a slot; `head`/`header`/`footer` name the
 * shared layout a page fills; `mode` and `ttl` opt a page into a render mode
 * and ISR; `navigation` opts a document into soft navigation; `module` names a hand
 * written entry's module, and `safe` lets a script survive a page swap. `permanent`
 * keeps a non-island element across a soft swap and `focus` names the element focus
 * lands on after one. `pagedata` NAMES the loader a page uses instead of
 * writing one beside itself (`shared/pageData/<name>`). Nothing else in the
 * family is authored.
 * @public
 */
export const AUTHOR_ATTRS = new Set([
  'data-loomor-target', 'data-loomor-host', 'data-loomor-head', 'data-loomor-header',
  'data-loomor-footer', 'data-loomor-mode', 'data-loomor-ttl', 'data-loomor-navigation',
  'data-loomor-module', 'data-loomor-safe', 'data-loomor-permanent', 'data-loomor-focus',
  'data-loomor-pagedata',
])

/**
 * The one attribute a page writes to NAME its loader.
 *
 * One word for one file kind: the value is a module of kind `page.data.*` in the page
 * app's `shared/pageData/`, so the attribute is written the way the folder is
 * (`pageData` → `pagedata`), with no hyphen inside the kind's own name. The hyphenated
 * sibling names (`data-loomor-page-data`) were the first spelling and are refused below.
 * @public
 */
export const PAGE_DATA_ATTR = 'data-loomor-pagedata'

/**
 * The spelling 1.100 shipped, read only to REFUSE it by name.
 *
 * A declaration the compiler no longer reads is the worst kind of silent no-op: the page
 * renders with no loader and nothing says why. So the old spelling fails the boot with a
 * message that names the new one, and the author changes one word.
 * @public
 */
export const LEGACY_PAGE_DATA_ATTR = 'data-loomor-page-data'

/** The keys a root tag may write after `name`, in documentation order. @private */
const DECLARATION_KEYS = ['name', ...Object.keys(ISLAND_SETTINGS)] as const

/** Attributes whose values are booleans in the declaration grammar. @private */
const BOOLEAN_KEYS = new Set(['lazy', 'ssr', 'preserve'])

/**
 * Parse `key="value"` / `key='value'` attributes from a tag's opening string.
 *
 * Single quotes matter: props JSON arrives single-quoted.
 * @public
 */
export function readAttributes(open: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const double = /([\w-]+)="([^"]*)"/g
  const single = /([\w-]+)='([^']*)'/g
  let match: RegExpExecArray | null
  while ((match = double.exec(open))) attrs[match[1]] = match[2]
  while ((match = single.exec(open))) if (!(match[1] in attrs)) attrs[match[1]] = match[2]
  return attrs
}

/**
 * Attributes written without a value (`<Island lazy>`, `<div data-loomor-lazy>`).
 *
 * The grammar has no valueless flag — every setting states its value — so a bare
 * attribute is a typo, not a shorthand. `readAttributes` skips them (it reads pairs),
 * which would let one sit in the tree saying nothing; this finds them so the caller can
 * refuse them by name.
 * @private
 */
function bareAttributes(open: string, known: Record<string, string>): string[] {
  const bare: string[] = []
  const re = /\s([\w-]+)(?=\s|\/?>)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(open))) if (!(match[1] in known)) bare.push(match[1])
  return bare
}

/** One enumeration read, or undefined when the value is outside the closed set. @private */
function readEnum(raw: string, allowed: readonly string[]): string | undefined {
  const value = raw.trim()
  return allowed.includes(value) ? value : undefined
}

/** A boolean read: only `true` / `false` are part of the grammar. @private */
function readFlag(raw: string): boolean | undefined {
  const value = raw.trim()
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}

/** The settings object with the table's defaults applied. @private */
function withDefaults(settings: Partial<IslandSettings>): IslandSettings {
  return {
    priority: settings.priority || MARKER_DEFAULTS.priority,
    preload: settings.preload || MARKER_DEFAULTS.preload,
    lazy: settings.lazy ?? MARKER_DEFAULTS.lazy,
    ssr: settings.ssr ?? MARKER_DEFAULTS.ssr,
    preserve: settings.preserve ?? MARKER_DEFAULTS.preserve,
    ...(settings.hostOf ? { hostOf: settings.hostOf } : {}),
  }
}

/**
 * Read the settings an island's root tag declares (`<Island name="Cart" priority="high">`).
 *
 * Pure and non-throwing: every problem is reported in `errors` so the caller decides
 * whether the declaration is fatal (scan and render: it is). `name` is not a setting —
 * it is the declaration's identity and the naming rule owns it — so it
 * is read here only to be skipped.
 *
 * @param opening - The root tag's opening text, e.g. `<Island name="Cart" priority="high">`
 * @public
 */
export function readIslandSettings(opening: string): IslandDeclaration {
  const attrs = readAttributes(opening)
  const settings: Partial<IslandSettings> = {}
  const declared: string[] = []
  const errors: MarkerError[] = []

  for (const key of bareAttributes(opening, attrs)) {
    if (!(DECLARATION_KEYS as readonly string[]).includes(key)) {
      errors.push({
        code: 'E_COMPILE_ISLAND_DECL',
        message: `the root tag carries '${key}', which is not an island setting; it holds ` +
          `name plus ${Object.keys(ISLAND_SETTINGS).join(' | ')}.`,
      })
      continue
    }
    errors.push({
      code: 'E_COMPILE_ISLAND_DECL',
      message: `${key} has no value; the grammar states one — ` +
        `${key === 'name' ? 'name="<Island>"' : `${key}="…"`}.`,
    })
  }

  for (const [key, raw] of Object.entries(attrs)) {
    if (!(DECLARATION_KEYS as readonly string[]).includes(key)) {
      errors.push({
        code: 'E_COMPILE_ISLAND_DECL',
        message: `the root tag carries '${key}', which is not an island setting; it holds ` +
          `name plus ${Object.keys(ISLAND_SETTINGS).join(' | ')}.`,
      })
      continue
    }
    if (key === 'name') continue
    declared.push(key)
    if (BOOLEAN_KEYS.has(key)) {
      const value = readFlag(raw)
      if (value === undefined) {
        errors.push({
          code: 'E_COMPILE_ISLAND_DECL',
          message: `${key}="${raw}" is not a boolean; the grammar accepts true | false.`,
        })
      } else {
        settings[key as 'lazy' | 'ssr' | 'preserve'] = value
      }
      continue
    }
    if (key === 'priority') {
      const value = readEnum(raw, MARKER_PRIORITIES)
      if (value === undefined) {
        errors.push({
          code: 'E_COMPILE_ISLAND_DECL',
          message: `priority="${raw}" is outside the closed enum ${MARKER_PRIORITIES.join(' | ')}.`,
        })
      } else {
        settings.priority = value as MarkerPriority
      }
      continue
    }
    if (key === 'preload') {
      const value = readEnum(raw, MARKER_PRELOADS)
      if (value === undefined) {
        errors.push({
          code: 'E_COMPILE_ISLAND_DECL',
          message: `preload="${raw}" is outside the closed enum ${MARKER_PRELOADS.join(' | ')}.`,
        })
      } else {
        settings.preload = value as MarkerPreload
      }
      continue
    }
    if (key === 'host-of') {
      if (!/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(raw.trim())) {
        errors.push({
          code: 'E_COMPILE_ISLAND_DECL',
          message: `host-of="${raw}" is not '<Host>:<slot>'; the relation names the host island ` +
            'and the slot it fills, separated by a colon.',
        })
      } else {
        settings.hostOf = raw.trim()
      }
    }
  }

  return { settings: withDefaults(settings), declared, attrs, errors }
}

/**
 * Read one page marker: its island's name, and the instance id when the author gave one.
 *
 * The marker is a NAME, not a configuration: settings written here are refused with the
 * declaration they belong on, and the retired `name=X; key=value` sugar is refused with
 * the bare spelling. `errors` is non-empty when the marker cannot be honoured; callers
 * must not silently fall back to defaults — that is how a typo becomes invisible.
 *
 * @param open - A tag's opening text, e.g. `<div data-loomor-island="OrdersTable">`
 * @public
 */
export function readMarker(open: string): MarkerResolution {
  const attrs = readAttributes(open)
  const rawValue = attrs['data-loomor-island'] ?? ''
  const errors: MarkerError[] = []
  const name = rawValue.trim()

  if (!name) {
    errors.push({
      code: 'E_COMPILE_ISLAND_ATTR',
      message: 'data-loomor-island is empty; a marker names its island.',
    })
  } else if (name.includes('=')) {
    errors.push({
      code: 'E_COMPILE_ISLAND_ATTR',
      message: `data-loomor-island="${rawValue}" is not an island name. Settings are declared on the ` +
        'island itself, not on the page: write data-loomor-island="OrdersTable" here and put the ' +
        'keys on its root tag — <Island name="OrdersTable" priority="high">.',
    })
  } else if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    errors.push({
      code: 'E_COMPILE_ISLAND_ATTR',
      message: `data-loomor-island="${rawValue}" is not an island name; names are letters, digits, ` +
        '_ and -.',
    })
  }

  // A setting on the page is the one declaration that cannot be honoured: the island
  // already answered it, and two answers for one island is the ambiguity this contract
  // exists to remove.
  for (const [key, attribute] of Object.entries(ISLAND_SETTINGS)) {
    if (!(attribute in attrs)) continue
    errors.push({
      code: 'E_COMPILE_ISLAND_ATTR',
      message: `${attribute} does not belong on a page marker: '${key}' is the island's own setting. ` +
        `Declare it on the root tag — <Island name="${name || 'Name'}" ${key}="…"> in ` +
        `${name || 'Name'}.island.loomor — and leave the marker with its name.`,
    })
  }

  // A valueless contract attribute is still the page configuring its island.
  for (const key of bareAttributes(open, attrs)) {
    if (key in ISLAND_SETTINGS) {
      errors.push({
        code: 'E_COMPILE_ISLAND_ATTR',
        message: `${key} does not belong on a page marker and has no value: '${key.replace(/^data-loomor-/, '')}' ` +
          'is the island\'s own setting. Declare it on its root tag.',
      })
    }
  }

  const id = attrs['data-loomor-id']
  return { name, ...(id ? { id } : {}), attrs, errors }
}

/**
 * A tag's OPENING text, quote-aware: `>` INSIDE an attribute value is not the tag's end.
 *
 * This is a source string so every reader builds its own lastIndex-free RegExp and the
 * rule lives in one place. `[^>]*` looks equivalent and is not: a page marker's props
 * value legally contains `</script>` or a comparison (`q > 3`), and the shorter pattern
 * then ended the tag in the middle of the JSON — the marker received its id *inside* the
 * attribute, `parseMarkerProps` never saw the rest, and whatever followed the stray `>`
 * was parsed as markup. Measured on a field project: a prop holding `</script><script>`
 * became a live injected script (F1). Attributes are quoted; only an unquoted run or the
 * text after the closing quote can end the tag.
 *
 * @public
 */
export const PAGE_ATTRS_SOURCE = '(?:"[^"]*"|\'[^\']*\'|[^>"\'])*'

/** The attribute run of one tag — `PAGE_TAG_SOURCE` without its name and brackets. @public */
export const PAGE_TAG_SOURCE = `<[a-z][\\w:-]*${PAGE_ATTRS_SOURCE}>`

/**
 * Every tag in a document, matched quote-aware — see `PAGE_TAG_SOURCE`.
 * @public
 */
export function pageTagPattern(): RegExp {
  return new RegExp(PAGE_TAG_SOURCE, 'gi')
}

/** The one error a caller throws when a declaration cannot be honoured. @public */
export function markerFailure(errors: MarkerError[]): Error {
  const error: any = new Error(`[Loomor marker] ${errors.map((entry) => entry.message).join(' ')}`)
  error.code = errors[0].code
  error.validationErrors = errors
  return error
}

/**
 * Every marker declaration in a page document, validated.
 *
 * Used by `scanProject`, the one gate every command boots through: a page whose
 * marker lies must fail the boot, not a render three steps later.
 *
 * The scan is quote-aware (`PAGE_TAG_SOURCE`): a props value containing `>` is still
 * one attribute, so the tag being validated is the whole marker and not the half of it
 * before the first `>` inside the JSON.
 *
 * @param html - A page document as it sits in the tree
 * @public
 */
export function validatePageMarkers(html: string): MarkerError[] {
  const errors: MarkerError[] = []
  const tagRegex = pageTagPattern()
  let match: RegExpExecArray | null
  while ((match = tagRegex.exec(String(html ?? ''))) !== null) {
    const attrs = readAttributes(match[0])
    if (!('data-loomor-island' in attrs)) continue
    const marker = readMarker(match[0].replace(/>$/, ''))
    errors.push(...marker.errors)
  }
  return errors
}
