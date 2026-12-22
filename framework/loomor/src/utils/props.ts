// Prop schema — the ONE rule set shared by the compiler and the runtime.
//
// Authoring shape (`PropDef`):
//
//   props: {
//     pageSize: { type: 'number', default: 20 },
//     slug:     { type: 'string', required: true },
//   }
//
// A prop that is absent and has a `default` is filled from the schema BEFORE the
// template reads it, so SSR, hydration and the client mount all evaluate the same
// props object. Validation never invents values: it
// reports a missing required prop, a wrong type, or a value outside `values`.
//
// This module is intentionally pure (no DOM, no runtime imports) so the compiler
// can normalize a schema at build time and the runtime can apply the same rules
// without a layer cycle (the compiler never imports the runtime).

/** One declared prop. `default` is the authoring spelling; `defaultValue` is the legacy alias. */
export interface PropRule {
  type?: string
  required?: boolean
  default?: unknown
  defaultValue?: unknown
  values?: unknown[]
}

/** A normalized props schema: prop name → rule. */
export type PropsSchema = Record<string, PropRule>

/** Accepted declarations at the edge: a plain schema, a `PropType`, or an array of names. */
export type PropsDeclaration = PropsSchema | any[] | null | undefined

/** The default value of one rule, or `undefined` when the rule declares none. */
function ruleDefault(rule: PropRule | null | undefined): unknown {
  if (!rule || typeof rule !== 'object') return undefined
  return rule.default !== undefined ? rule.default : rule.defaultValue
}

/**
 * Normalize a props declaration to the plain rule map.
 *
 * An ARRAY is the legacy "declared names only" form: it has no types, no defaults
 * and no required entries, so it never validates (the store's islands rely on it).
 * A `PropType` instance is read through its public fields. Anything else is ignored
 * rather than guessed — a schema the runtime cannot understand must not reject a
 * valid props object.
 */
export function normalizePropSchema(declaration: PropsDeclaration): PropsSchema {
  if (!declaration || Array.isArray(declaration) || typeof declaration !== 'object') return {}
  const out: PropsSchema = {}
  for (const [key, raw] of Object.entries<any>(declaration)) {
    if (!raw || typeof raw !== 'object') continue
    const rule: PropRule = {}
    if (typeof raw.type === 'string') rule.type = raw.type
    if (raw.required === true) rule.required = true
    const fallback = raw.default !== undefined ? raw.default : raw.defaultValue
    if (fallback !== undefined) rule.default = fallback
    if (Array.isArray(raw.values)) rule.values = [...raw.values]
    out[key] = rule
  }
  return out
}

/** The declared prop names of any form (array or schema). */
export function propNames(declaration: PropsDeclaration): string[] {
  if (Array.isArray(declaration)) return declaration.filter((name) => typeof name === 'string')
  if (declaration && typeof declaration === 'object') return Object.keys(declaration)
  return []
}

/** Deep-copy a default so two instances never share a mutable array/object. */
function cloneDefault(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (typeof structuredClone === 'function') {
    try { return structuredClone(value) } catch { /* fall through to JSON */ }
  }
  return JSON.parse(JSON.stringify(value))
}

/**
 * Apply schema defaults to a props object. Explicit values always win — including
 * an explicit `null` (a present null is an authored value, not an absence), so the
 * precedence stays params < marker props < explicit props < schema defaults.
 */
export function applyPropDefaults(schema: PropsSchema | null | undefined, props: Record<string, any> = {}): Record<string, any> {
  const out: Record<string, any> = { ...(props || {}) }
  for (const [key, rule] of Object.entries(schema || {})) {
    if (out[key] !== undefined) continue
    const fallback = ruleDefault(rule)
    if (fallback !== undefined) out[key] = cloneDefault(fallback)
  }
  return out
}

/** True when the value matches a schema type name. */
export function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'boolean': return typeof value === 'boolean'
    case 'array': return Array.isArray(value)
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'any': return true
    default: return true // an unknown type name is not a licence to reject
  }
}

/**
 * Validate props against a normalized schema, returning human-readable messages.
 * A missing OPTIONAL prop is valid; a missing REQUIRED prop is not.
 */
export function validatePropsAgainst(schema: PropsSchema | null | undefined, props: Record<string, any> = {}, islandName = 'unknown'): string[] {
  const errors: string[] = []
  for (const [key, rule] of Object.entries(schema || {})) {
    const value = (props || {})[key]
    if (value === undefined || value === null) {
      if (rule.required) errors.push(`[${islandName}] Prop "${key}" is required`)
      continue
    }
    if (rule.values && !rule.values.includes(value)) {
      errors.push(`[${islandName}] Prop "${key}" must be one of: ${rule.values.join(', ')}`)
      continue
    }
    if (rule.type && !matchesType(rule.type, value)) {
      errors.push(`[${islandName}] Prop "${key}" must be a ${rule.type}, got ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`)
    }
  }
  return errors
}

/** Apply defaults and validate in one step (the shape generated code and the runtime call). */
export function resolveProps(
  schema: PropsSchema | null | undefined,
  props: Record<string, any> = {},
  islandName = 'unknown',
): { props: Record<string, any>; errors: string[] } {
  const resolved = applyPropDefaults(schema, props)
  return { props: resolved, errors: validatePropsAgainst(schema, resolved, islandName) }
}
