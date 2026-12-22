// dom-props.ts — the ONE rule for how a template element reaches the DOM: the NAMESPACE
// it must be CREATED in, and the member — IDL property or content attribute — each
// `:binding` writes. Both answers come from the same fact the parser carries (the
// element's namespace) and both have to agree, or the element exists and stays empty.
//
// A `:binding` is authored with the ATTRIBUTE name a reader sees in the HTML spec
// (`:tabindex`, `:maxlength`), but the compiler emits a DOM PROPERTY assignment —
// and it has to: a boolean attribute only reflects "present", so
// `setAttribute('disabled', 'false')` would still disable the control, and
// `input.value` must be the property or the caret and the user's typing fight the
// renderer. For most names the two spellings are identical (`value`, `disabled`,
// `hidden`), but the spec's reflection tables differ in case for a handful:
// `tabindex` reflects `tabIndex`, `readonly` reflects `readOnly`, and so on.
//
// Writing `el.tabindex = x` invented an expando on the element: no attribute, no
// focusability, no error. The binding looked supported and silently did nothing, and
// it only "worked" if the author happened to know to spell it `:tabIndex`. HTML
// attribute names are ASCII case-insensitive, so `:tabindex` is the spelling the
// spec, the editor and every other framework accept — it has to mean `tabIndex`.
//
// The table is the intersection of two lists: names whose HTML content attribute and
// IDL attribute differ (HTML Standard, "reflecting content attributes"), and names an
// LDT template can bind on a real element. A name that is not here passes through
// verbatim, so `:value`, `:disabled`, `:data-*` and `:aria-*` are untouched.
//
// A name can LOOK like it belongs here and not: `srcset` reflects `srcset` — the IDL
// attribute is all-lowercase (`HTMLImageElement.srcset`), so mapping it to the JSX
// spelling `srcSet` invented an expando and a bound `<Image :src>` silently lost its
// ladder (`image-plan.test.js` is what caught it). JSX's camelCase props are NOT the
// DOM: the table follows the IDL, and a name that is already its own IDL name is
// absent here.

/**
 * Content attribute → the IDL property that reflects it, for the names where the two
 * spellings differ. Keys are lowercase, exactly as they are authored.
 */
export const DOM_PROPERTY_ALIASES: Record<string, string> = {
  acceptcharset: 'acceptCharset',
  accesskey: 'accessKey',
  cellpadding: 'cellPadding',
  cellspacing: 'cellSpacing',
  colspan: 'colSpan',
  contenteditable: 'contentEditable',
  crossorigin: 'crossOrigin',
  datetime: 'dateTime',
  for: 'htmlFor',
  formaction: 'formAction',
  formenctype: 'formEnctype',
  formmethod: 'formMethod',
  formnovalidate: 'formNoValidate',
  formtarget: 'formTarget',
  inputmode: 'inputMode',
  ismap: 'isMap',
  maxlength: 'maxLength',
  minlength: 'minLength',
  novalidate: 'noValidate',
  readonly: 'readOnly',
  rowspan: 'rowSpan',
  tabindex: 'tabIndex',
  usemap: 'useMap',
}

/**
 * The DOM property an authored `:binding` name means.
 *
 * The authored spelling wins when it is already the IDL name (`:tabIndex`), and a
 * lowercase name is looked up: `:tabindex` → `tabIndex`. Everything else is returned
 * unchanged, so a hyphenated name (`:data-testid`, `:aria-expanded`) still reaches the
 * caller's attribute branch as the attribute it is.
 *
 * @param name - The binding name as authored, without the leading `:`
 * @returns The DOM property name to assign
 */
export function domPropertyName(name: string): string {
  return DOM_PROPERTY_ALIASES[name] ?? name
}

/**
 * The three namespaces a template element can be parsed in, with the values the parser
 * uses (`compiler/parser.ts` copies Vue's `ns`). HTML is 0 and needs no names anywhere
 * else in this file: `createElement` already means it, and `ns === 0` is what an element
 * carries when the parser saw no reason to move it.
 *
 * A THIRD namespace is the reason these are numbers and not the boolean this module used
 * to take: SVG and MathML are siblings — both are foreign content the parser enters from
 * an ancestor, both have their own namespace URL and their own root tag — so a flag named
 * `svg` would answer "is this MathML?" with `false` and create MathML elements in the HTML
 * namespace. That is the same silent, unpainted DOM the SVG half of this rule was written
 * for, which is why the namespace travels as the value it is.
 */
export const NS_HTML = 0

/** SVG — foreign content entered at `<svg>`. */
export const NS_SVG = 1

/** MathML — foreign content entered at `<math>`. */
export const NS_MATHML = 2

/** The SVG namespace URL. Exported so the emit sites, their tests and the docs quote one spelling. */
export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

/** The MathML namespace URL, the sibling of `SVG_NAMESPACE`. */
export const MATHML_NAMESPACE = 'http://www.w3.org/1998/Math/MathML'

/** Foreign namespace → its URL. HTML is absent because it is `createElement`'s default. */
export const NAMESPACE_URLS: Record<number, string> = {
  [NS_SVG]: SVG_NAMESPACE,
  [NS_MATHML]: MATHML_NAMESPACE,
}

/**
 * Foreign namespace → the element that SUPPLIES its parse context.
 *
 * A string of markup only lands in a namespace when the context it is parsed in is in
 * that namespace: `<template>.innerHTML` parses in HTML (so `<svg>...</svg>` gets SVG
 * and a bare `<g>`/`<mi>` gets HTML unknown elements), and `innerHTML` on an element in a
 * foreign namespace parses in THAT namespace. Two rules read this — a static subtree may
 * ride a shell only when its root is the context it needs (`compiler/staticShell.ts`),
 * and the `<Html>` region materializes its value in a holder of this tag
 * (`compiler/codegen-updates.ts`).
 */
export const NAMESPACE_ROOT_TAGS: Record<number, string> = {
  [NS_SVG]: 'svg',
  [NS_MATHML]: 'math',
}

/**
 * Whether a parser namespace is foreign content (anything but HTML).
 *
 * Every name on such an element is written as an ATTRIBUTE, and the element must be
 * created with `createElementNS`: the two answers travel together because they come from
 * the same fact.
 *
 * @param ns - The element's parser namespace (`element.ns`)
 * @returns True for SVG and MathML, false for HTML and for an absent flag
 */
export function isForeignNamespace(ns?: number): boolean {
  return ns === NS_SVG || ns === NS_MATHML
}

/**
 * Whether one `:binding` must be written as an ATTRIBUTE rather than an IDL property.
 *
 * Two reasons, and they are both hard requirements rather than style:
 *
 *   - a hyphenated name (`:data-amount`, `:aria-expanded`, `:stroke-width`) is not a
 *     property at all — `el.data-amount = x` is not even valid JavaScript;
 *   - an element in a FOREIGN namespace takes EVERY name as an attribute. SVG's geometry
 *     and data attributes (`cx`, `cy`, `r`, `x`, `y`, `d`, `points`, ...) are read-only
 *     `SVGAnimated*` accessors, so `el.cx = 4` throws
 *     ("which has only a getter") and the binding never paints — measured on a
 *     `<circle :cx>` and on the reference store's `<path :d>`. The namespace is not
 *     knowable from the element's tag alone, which is why the parser carries it. The same
 *     rule covers MathML, whose elements have no reflecting IDL surface to write through.
 *
 * The caller answers with `isForeignNamespace(element.ns)`: this rule does not care
 * WHICH foreign namespace the element is in, because the write is the same for both —
 * only the CREATION needs to tell SVG from MathML.
 *
 * @param property - The DOM property name (already passed through `domPropertyName`)
 * @param foreign - Whether the target element is in a foreign namespace (`isForeignNamespace`)
 * @returns True when the value must go through setAttribute/removeAttribute
 */
export function bindingIsAttribute(property: string, foreign = false): boolean {
  if (foreign) return true
  return !/^[A-Za-z_$][\w$]*$/.test(property)
}

/**
 * The HTML BOOLEAN attributes: names whose value is PRESENCE, never a string.
 *
 * Two sides of one render have to agree about a bound boolean, and they only can if they
 * agree about WHICH NAMES are boolean. A template's `:disabled="expr"` is read as HTML
 * (the client assigns `el.disabled`), where `true` is the empty value and `false` is no
 * attribute at all; `:aria-pressed="expr"` is read as a STRING (ARIA's enumerated
 * attributes ARE "true"/"false"/"mixed"), where the boolean spelling is not merely
 * different but wrong — an empty `aria-pressed` is not a pressed state.
 *
 * The list is the spec's own set of boolean content attributes, in the lowercase spelling
 * an author writes (`:readonly`, `:formnovalidate`). A name here is serialized with the
 * boolean convention by the SERVER and reached as the property by the client
 * (`bindingIsBooleanAttribute` is read by `codegen-ssr`; `bindingIsAttribute` decides the
 * client's path). Everything else is a string on both sides.
 * @public
 */
export const BOOLEAN_ATTRIBUTES = new Set([
  'allowfullscreen', 'async', 'autofocus', 'autoplay', 'checked', 'controls', 'default',
  'defer', 'disabled', 'formnovalidate', 'hidden', 'inert', 'ismap', 'itemscope', 'loop',
  'multiple', 'muted', 'nomodule', 'novalidate', 'open', 'playsinline', 'readonly',
  'required', 'reversed', 'selected',
])

/**
 * Whether one `:binding` is written with the HTML BOOLEAN convention — present, empty
 * value, or absent — rather than as a string.
 *
 * Only a name the CLIENT reaches as a property can be boolean: a hyphenated name
 * (`:aria-pressed`, `:data-active`) and every name on a foreign-namespace element are
 * written with `setAttribute(name, String(v))`, where the value IS the string and
 * "false" is a real, non-empty state. So the attribute path answers `false` here, and
 * the boolean table is consulted only for the property path.
 *
 * @param name - The binding name as authored, without the leading `:`
 * @param foreign - Whether the target element is in a foreign namespace
 * @returns True when the presence convention applies
 * @public
 */
/**
 * URL-bearing and URL-ish attributes, plus dynamic raw HTML (`srcdoc`), live in
 * `utils/urlGuard.ts`: the compiler and the runtime read ONE list.
 */
export { URL_ATTRIBUTES, isURLAttribute } from '../utils/urlGuard.js'

export function bindingIsBooleanAttribute(name: string, foreign = false): boolean {
  if (foreign || bindingIsAttribute(name)) return false
  return BOOLEAN_ATTRIBUTES.has(String(name).toLowerCase())
}

/**
 * The expression that creates ONE template element, in the namespace it was parsed in.
 *
 * `createElement` cannot build an SVG or MathML element: the parser's HTML rules put it
 * in the HTML namespace, so `document.createElement('svg')` is an `HTMLUnknownElement`
 * named `svg`, and a `<circle>` built the same way never paints — no throw, no console
 * line, an empty chart and an island that reports success. Every element the CLIENT builds
 * needs this answer, not only the bound ones: a `<For>` row, an `<If>` arm, a `<Show>` or
 * `<ClientOnly>` body and a CSR island's own tree are all built by the client, while a
 * static subtree rides a `<template>` parse (which the browser's own parser puts in the
 * right namespace) and an ADOPTED marker is the server's markup.
 *
 * The namespace comes from `element.ns`, which `compiler/parser.ts` copies from Vue's own
 * `ns`, because the tag cannot decide it (`<a>`, `<title>` and `<script>` are legal in
 * both) and it is inherited: inside `<foreignObject>` the parser hands HTML back, so an
 * `<input>` there is created as an HTML element with no special case here.
 *
 * @param tag - The element's tag, exactly as authored
 * @param ns - The parser namespace (`element.ns`; absent means HTML)
 * @returns A JavaScript expression for the emitter to interpolate
 */
export function elementCreationExpression(tag: string, ns?: number): string {
  const url = ns === undefined || ns === null ? undefined : NAMESPACE_URLS[ns]
  return url
    ? `document.createElementNS('${url}', '${tag}')`
    : `document.createElement('${tag}')`
}
