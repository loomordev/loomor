// Props runtime, emitted by the compiler.
//
// The schema is statically known at compile time, so both generated modules (SSR
// and the client entry) carry ONE self-contained helper:
//
//   const { props, errors } = __applyIslandProps(input)
//
// It fills schema defaults (explicit values always win), then validates required /
// type / enum rules. The SSR module throws on errors (a 500 with the island name is
// better than silently rendering the wrong page); the client module reports them
// through `reportError` in dev and keeps rendering. Neither path re-implements the
// rules: both call this emitted function, which mirrors `utils/props.ts` exactly.

/** A normalized rule map (see utils/props.ts). */
export type EmittedPropsSchema = Record<string, { type?: string; required?: boolean; default?: unknown; values?: unknown[] }>

/** True when the schema carries anything to apply or validate. */
function hasPropsRules(schema: EmittedPropsSchema | null | undefined): boolean {
  return !!schema && Object.keys(schema).length > 0
}

/**
 * The generated helper lines, or `[]` when the island declares no rules (an array
 * declaration or no props at all). The caller inserts them at module scope.
 */
export function propsRuntimeCode(schema: EmittedPropsSchema | null | undefined, islandName: string): string[] {
  if (!hasPropsRules(schema)) return []

  const defaults: Record<string, unknown> = {}
  for (const [key, rule] of Object.entries(schema!)) {
    if (rule && rule.default !== undefined) defaults[key] = rule.default
  }

  return [
    '// Props schema: defaults first, explicit values win, then validate.',
    `const __propsSchema = ${JSON.stringify(schema)}`,
    `const __propsDefaults = ${JSON.stringify(defaults)}`,
    `const __propsIsland = ${JSON.stringify(islandName)}`,
    'const __cloneDefault = (value) => (value === null || typeof value !== \'object\')',
    '  ? value',
    '  : (typeof structuredClone === \'function\' ? structuredClone(value) : JSON.parse(JSON.stringify(value)))',
    'function __applyIslandProps(input) {',
    '  const props = { ...(input || {}) }',
    '  for (const key of Object.keys(__propsDefaults)) {',
    '    if (props[key] === undefined) props[key] = __cloneDefault(__propsDefaults[key])',
    '  }',
    '  const errors = []',
    '  for (const key of Object.keys(__propsSchema)) {',
    '    const rule = __propsSchema[key] || {}',
    '    const value = props[key]',
    '    if (value === undefined || value === null) {',
    '      if (rule.required) errors.push(`[${__propsIsland}] Prop "${key}" is required`)',
    '      continue',
    '    }',
    '    if (rule.values && !rule.values.includes(value)) {',
    '      errors.push(`[${__propsIsland}] Prop "${key}" must be one of: ${rule.values.join(\', \')}`)',
    '      continue',
    '    }',
    '    const type = rule.type',
    '    if (!type || type === \'any\') continue',
    '    const ok = (type === \'string\' && typeof value === \'string\')',
    '      || (type === \'number\' && typeof value === \'number\' && Number.isFinite(value))',
    '      || (type === \'boolean\' && typeof value === \'boolean\')',
    '      || (type === \'array\' && Array.isArray(value))',
    '      || (type === \'object\' && typeof value === \'object\' && !Array.isArray(value))',
    '    if (!ok) errors.push(`[${__propsIsland}] Prop "${key}" must be a ${type}, got ${Array.isArray(value) ? \'array\' : value === null ? \'null\' : typeof value}`)',
    '  }',
    '  return { props, errors }',
    '}',
  ]
}
