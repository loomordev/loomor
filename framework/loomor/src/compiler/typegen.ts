// Project Type Generator — declarations inferred from a Loomor project tree.
//
// The old `compiler/typeGenerator/` module could format metadata into `.d.ts`,
// but nothing produced that metadata and no build ever called it (row 57 of the
// capability audit). This module is the missing producer + consumer:
//
//   manifest + .island.loomor / .bridge.js sources
//     → island props schema, state/computed/method shapes
//     → bridge state shape (optionally enriched by data/<id>.json)
//     → .loomor/types/{islands,bridges}/*.d.ts + index.d.ts
//
// Inference is deliberately static: types written by the author win; otherwise
// literal defaults are inferred. No code is executed and no TypeScript checker
// is required, so generation works in a plain Node build. Where inference cannot
// know a type it says `unknown` rather than inventing `any`.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { parse } from '@babel/parser'
import traverseModule from '@babel/traverse'
import { parseFileBlocks } from './parser.js'
import { extractIslandConfig } from './codegen-script.js'
import { isStackOverflow, nestingDetail, nestingFailure } from './errorHandler.js'

// Babel is CommonJS and this package is ESM — narrow the interop once, typed
// (see compiler/codegen-script.ts PKG-03).
const traverse = (traverseModule.default ?? traverseModule) as typeof traverseModule.default

/** One generated declaration file. */
export interface GeneratedTypeFile {
  /** Absolute path on disk. */
  file: string
  /** The source it was generated from (project-relative). */
  source: string
  bytes: number
}

/** What a project type generation wrote. */
export interface ProjectTypegenResult {
  outDir: string
  islands: string[]
  bridges: string[]
  files: GeneratedTypeFile[]
  warnings: string[]
}

/** Options for `generateProjectTypes`. */
export interface ProjectTypegenOptions {
  rootDir: string
  manifest: any
  outDir?: string
  /** The record folder to read (`apps/<app>/__data`); used to enrich empty
   * bridge arrays. */
  dataDir?: string
}

// ──────────────────────────────────────────────
// Small AST utilities (no eval, no type checker)
// ──────────────────────────────────────────────

/** `CartBadge` → `CartBadge`; `cart-badge` → `CartBadge`; never an empty identifier. */
function pascalCase(value: string): string {
  const parts = String(value).split(/[^A-Za-z0-9_$]+/).filter(Boolean)
  const joined = parts.map((part) => part[0]!.toUpperCase() + part.slice(1)).join('')
  const safe = joined || 'Generated'
  return /^[A-Za-z_$]/.test(safe) ? safe : `_${safe}`
}

/** Quote an object key only when TypeScript requires it. */
function propertyKey(key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)
}

/** TypeScript text of a type annotation node (`:`, if present, excluded). */
function annotationText(node: any, source: string): string | null {
  const annotation = node?.typeAnnotation
  if (!annotation) return null
  const inner = annotation.typeAnnotation || annotation
  if (typeof inner.start !== 'number' || typeof inner.end !== 'number') return null
  const text = source.slice(inner.start, inner.end).trim()
  return text || null
}

/** Deduplicate type strings while preserving source order. */
function union(types: string[]): string {
  const unique = [...new Set(types.filter(Boolean))]
  if (unique.includes('any')) return 'any'
  // `unknown` is information too: `bridge.get(…).find(…) || null` really can be
  // anything, and narrowing that to `null` because the other branch was unknown
  // would be a pretty lie. Keep it in the union; callers see the honest ceiling.
  if (unique.length === 0) return 'unknown'
  return unique.length === 1 ? unique[0]! : unique.join(' | ')
}

/**
 * The type for a JavaScript value. Objects keep their keys (bounded depth), so a
 * bridge state `{ user: { name: '' } }` does not collapse to `Record<string, any>`.
 */
function typeFromValue(value: any, depth = 0): string {
  if (value === null || value === undefined) return 'unknown'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'number') return Number.isFinite(value) ? 'number' : 'number'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'function') return 'Function'
  if (Array.isArray(value)) {
    if (value.length === 0) return 'unknown[]'
    return `${union(value.map((item) => typeFromValue(item, depth + 1)))}[]`
  }
  if (typeof value === 'object') {
    if (depth >= 4) return 'Record<string, unknown>'
    const keys = Object.keys(value)
    if (keys.length === 0) return 'Record<string, unknown>'
    return `{ ${keys.map((key) => `${propertyKey(key)}: ${typeFromValue(value[key], depth + 1)}`).join('; ')} }`
  }
  return 'unknown'
}

/** The type of an expression, from its syntax alone. */
function typeFromExpression(node: any, source: string, depth = 0): string {
  if (!node) return 'unknown'
  const annotated = annotationText(node, source)
  if (annotated) return annotated
  switch (node.type) {
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      return typeFromExpression(node.expression, source, depth)
    case 'TSTypeAssertion':
      return annotationText(node, source) || typeFromExpression(node.expression, source, depth)
    case 'StringLiteral':
      return 'string'
    case 'NumericLiteral':
      return 'number'
    case 'BooleanLiteral':
      return 'boolean'
    case 'NullLiteral':
      return 'null'
    case 'TemplateLiteral':
      return 'string'
    case 'ArrayExpression': {
      const elements = node.elements.filter(Boolean)
      if (elements.length === 0) return 'unknown[]'
      return `${union(elements.map((element: any) => typeFromExpression(element, source, depth + 1)))}[]`
    }
    case 'ObjectExpression': {
      if (depth >= 4) return 'Record<string, unknown>'
      const fields: string[] = []
      for (const property of node.properties) {
        if (property.type !== 'ObjectProperty' || property.computed) return 'Record<string, unknown>'
        const key = property.key.type === 'Identifier' ? property.key.name
          : property.key.type === 'StringLiteral' ? property.key.value
            : null
        if (key === null) return 'Record<string, unknown>'
        fields.push(`${propertyKey(key)}: ${typeFromExpression(property.value, source, depth + 1)}`)
      }
      return fields.length === 0 ? 'Record<string, unknown>' : `{ ${fields.join('; ')} }`
    }
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return 'Function'
    case 'BinaryExpression': {
      if (['==', '===', '!=', '!==', '<', '>', '<=', '>=', 'in', 'instanceof'].includes(node.operator)) return 'boolean'
      return 'number'
    }
    case 'LogicalExpression':
      return union([typeFromExpression(node.left, source, depth), typeFromExpression(node.right, source, depth)])
    case 'UnaryExpression':
      return node.operator === '!' ? 'boolean' : node.operator === 'typeof' ? 'string' : 'number'
    case 'ConditionalExpression':
      return union([typeFromExpression(node.consequent, source, depth), typeFromExpression(node.alternate, source, depth)])
    default:
      return 'unknown'
  }
}

/** Return expressions of a function, excluding nested functions. */
function returnExpressions(fn: any): any[] {
  if (!fn) return []
  if (fn.body && fn.body.type !== 'BlockStatement') return [fn.body]
  const out: any[] = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      return
    }
    if (node.type === 'ReturnStatement') {
      if (node.argument) out.push(node.argument)
      return
    }
    for (const key of Object.keys(node)) {
      const value = node[key]
      if (Array.isArray(value)) value.forEach(walk)
      else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value)
    }
  }
  walk(fn.body)
  return out
}

/** The return type of a computed/method function: annotation first, then returns. */
function returnType(fn: any, source: string): string {
  // Babel stores a function's return annotation on `returnType`, not on the
  // generic `typeAnnotation` slot that identifiers/expressions use.
  const annotation = fn?.returnType?.typeAnnotation
  if (annotation && typeof annotation.start === 'number' && typeof annotation.end === 'number') {
    const text = source.slice(annotation.start, annotation.end).trim()
    if (text) return text
  }
  const returns = returnExpressions(fn)
  if (returns.length === 0) return 'void'
  return union(returns.map((expression) => typeFromExpression(expression, source)))
}

/** Parameter list text for a method signature. */
function parameterList(fn: any, source: string): string {
  const params: string[] = []
  for (const [index, param] of (fn.params || []).entries()) {
    if (param.type === 'Identifier') {
      const type = annotationText(param, source) || 'unknown'
      const optional = param.optional ? '?' : ''
      params.push(`${param.name}${optional}: ${type}`)
    } else if (param.type === 'AssignmentPattern' && param.left?.type === 'Identifier') {
      const type = annotationText(param.left, source) || typeFromExpression(param.right, source)
      params.push(`${param.left.name}?: ${type}`)
    } else if (param.type === 'RestElement' && param.argument?.type === 'Identifier') {
      const type = annotationText(param.argument, source) || 'unknown'
      params.push(`...${param.argument.name}: ${type}[]`)
    } else {
      params.push(`arg${index}: unknown`)
    }
  }
  return params.join(', ')
}

// ──────────────────────────────────────────────
// Island declarations
// ──────────────────────────────────────────────

/**
 * Top-level type declarations authored in the island script.
 *
 * A generated signature can mention `Ctx`, `Product`, or a local union alias. The
 * declaration file must be self-contained, so those declarations are carried over
 * verbatim (non-exported) instead of emitting a signature that no consumer can
 * resolve.
 */
function localTypeDeclarations(script: string): string[] {
  try {
    const ast = parse(script, { sourceType: 'module', plugins: ['typescript', 'jsx'] })
    const out: string[] = []
    for (const node of ast.program.body as any[]) {
      if (node.type === 'TSInterfaceDeclaration' || node.type === 'TSTypeAliasDeclaration' ||
          node.type === 'TSEnumDeclaration') {
        if (typeof node.start === 'number' && typeof node.end === 'number') {
          out.push(script.slice(node.start, node.end))
        }
      }
    }
    return out
  } catch {
    return []
  }
}

/** `defineIsland({ … })` / `export default { … }` object of a script. */
function islandConfigNode(script: string): any {
  let configNode: any = null
  try {
    const ast = parse(script, { sourceType: 'module', plugins: ['typescript', 'jsx'] })
    traverse(ast, {
      CallExpression(path: any) {
        const callee = path.node.callee
        if (callee?.type === 'Identifier' && callee.name === 'defineIsland' &&
            path.node.arguments[0]?.type === 'ObjectExpression') {
          configNode = path.node.arguments[0]
          path.stop()
        }
      },
      ExportDefaultDeclaration(path: any) {
        if (path.node.declaration?.type === 'ObjectExpression') {
          configNode = path.node.declaration
          path.stop()
        }
      },
    })
  } catch {
    // A malformed script is reported by the compiler; typegen simply falls back
    // to the metadata extractor below rather than duplicating its diagnostics.
  }
  return configNode
}

/** One property of an object literal by name. */
function objectProperty(objectNode: any, name: string): any {
  if (!objectNode || objectNode.type !== 'ObjectExpression') return null
  return objectNode.properties.find(
    (property: any) => property.type === 'ObjectProperty' &&
      ((property.key.type === 'Identifier' && property.key.name === name) ||
       (property.key.type === 'StringLiteral' && property.key.value === name)),
  ) || null
}

/** The type name a declared prop rule maps to. */
function propRuleType(rule: any): string {
  if (Array.isArray(rule?.values) && rule.values.length > 0) {
    return rule.values.map((value: any) => typeof value === 'string' ? JSON.stringify(value) : String(value)).join(' | ')
  }
  const type = String(rule?.type || '').toLowerCase()
  if (type === 'string' || type === 'number' || type === 'boolean') return type
  if (type === 'array') return 'unknown[]'
  if (type === 'object') return 'Record<string, unknown>'
  if (type === 'any') return 'any'
  if (rule?.default !== undefined) return typeFromValue(rule.default)
  return 'unknown'
}

/** Props interface from the compiler's validated schema (names-only array is allowed). */
function propsInterface(name: string, names: string[], schema: Record<string, any>): string {
  const lines = [`export interface ${name}Props {`]
  for (const propName of names) {
    const rule = schema?.[propName]
    lines.push(`  ${propertyKey(propName)}${rule?.required === true ? '' : '?'}: ${propRuleType(rule)};`)
  }
  lines.push('}')
  return lines.join('\n')
}

/** State interface from the AST (annotations win; literals are inferred). */
function stateInterface(name: string, configNode: any, source: string, fallback: any): string {
  const stateProp = objectProperty(configNode, 'state')
  const lines = [`export interface ${name}State {`]
  if (stateProp?.value?.type === 'ObjectExpression') {
    for (const property of stateProp.value.properties) {
      if (property.type !== 'ObjectProperty' || property.computed) continue
      const key = property.key.type === 'Identifier' ? property.key.name
        : property.key.type === 'StringLiteral' ? property.key.value
          : null
      if (key === null) continue
      const type = annotationText(property.value, source) || typeFromExpression(property.value, source)
      lines.push(`  ${propertyKey(key)}: ${type};`)
    }
  } else {
    for (const [key, value] of Object.entries<any>(fallback || {})) {
      lines.push(`  ${propertyKey(key)}: ${typeFromValue(value)};`)
    }
  }
  if (lines.length === 1) lines.push('  [key: string]: unknown;')
  lines.push('}')
  return lines.join('\n')
}

/** Computed interface: each computed is a readonly property on `ctx.computed`. */
function computedInterface(name: string, configNode: any, source: string, fallback: any): string {
  const computedProp = objectProperty(configNode, 'computed')
  const lines = [`export interface ${name}Computed {`]
  if (computedProp?.value?.type === 'ObjectExpression') {
    for (const property of computedProp.value.properties) {
      if (property.type !== 'ObjectProperty' && property.type !== 'ObjectMethod') continue
      const key = property.key.type === 'Identifier' ? property.key.name
        : property.key.type === 'StringLiteral' ? property.key.value
          : null
      if (key === null) continue
      const fn = property.type === 'ObjectMethod' ? property : property.value
      lines.push(`  readonly ${propertyKey(key)}: ${fn?.type === 'ObjectMethod' || fn?.type === 'ArrowFunctionExpression' || fn?.type === 'FunctionExpression' ? returnType(fn, source) : 'unknown'};`)
    }
  } else {
    for (const key of Object.keys(fallback || {})) lines.push(`  readonly ${propertyKey(key)}: unknown;`)
  }
  if (lines.length === 1) lines.push('  [key: string]: unknown;')
  lines.push('}')
  return lines.join('\n')
}

/** Methods interface: each method is callable on `ctx.methods` / handlers. */
function methodsInterface(name: string, configNode: any, source: string, fallback: any): string {
  const methodsProp = objectProperty(configNode, 'methods')
  const lines = [`export interface ${name}Methods {`]
  if (methodsProp?.value?.type === 'ObjectExpression') {
    for (const property of methodsProp.value.properties) {
      if (property.type !== 'ObjectProperty' && property.type !== 'ObjectMethod') continue
      const key = property.key.type === 'Identifier' ? property.key.name
        : property.key.type === 'StringLiteral' ? property.key.value
          : null
      if (key === null) continue
      const fn = property.type === 'ObjectMethod' ? property : property.value
      const signature = fn?.type === 'ObjectMethod' || fn?.type === 'ArrowFunctionExpression' || fn?.type === 'FunctionExpression'
        ? `${parameterList(fn, source)}`
        : ''
      const result = fn?.type === 'ObjectMethod' || fn?.type === 'ArrowFunctionExpression' || fn?.type === 'FunctionExpression'
        ? returnType(fn, source)
        : 'void'
      lines.push(`  ${propertyKey(key)}(${signature}): ${result};`)
    }
  } else {
    for (const key of Object.keys(fallback || {})) lines.push(`  ${propertyKey(key)}(...args: unknown[]): void;`)
  }
  if (lines.length === 1) lines.push('  [key: string]: (...args: unknown[]) => unknown;')
  lines.push('}')
  return lines.join('\n')
}

/**
 * `extractIslandConfig` for the `.d.ts` writer: a stack overflow is the nesting limit,
 * named with the file.
 *
 * `generateProjectTypes` parses every island's `<Script>` again, and `loomor build`
 * generates declarations too — a call that sits outside `compilePipeline`, so an engine
 * limit used to arrive here as the bare `Maximum call stack size exceeded` (F35). The
 * conversion is the shared one.
 * @private
 */
function readScriptConfig(blocks: any, script: string, filePath: string) {
  try {
    return extractIslandConfig(script)
  } catch (error: any) {
    if (!isStackOverflow(error)) throw error
    throw nestingFailure(error, {
      file: filePath,
      detail: nestingDetail(blocks?.template?.content || '', script),
    })
  }
}

/**
 * Generate the declaration module for one `.island.loomor` source.
 *
 * @param source - Full file text
 * @param name - Island name (manifest is authoritative)
 * @param filePath - Optional path for diagnostics
 */
export function islandDeclaration(source: string, name: string, filePath = 'island.loomor'): string {
  const blocks = parseFileBlocks(source, filePath)
  const script = blocks.script?.content || ''
  const extracted = readScriptConfig(blocks, script, filePath) as { config: any }
  const config = extracted.config || {}
  const configNode = islandConfigNode(script)
  const safeName = pascalCase(name)
  const sections: string[] = []
  const localTypes = localTypeDeclarations(script)

  const propNames: string[] = Array.isArray(config.props) && config.props.length > 0
    ? config.props
    : Object.keys(config.propsSchema || {})
  if (localTypes.length > 0) sections.push(localTypes.join('\n\n'))
  if (propNames.length > 0) {
    sections.push(propsInterface(safeName, propNames, config.propsSchema || {}))
  }
  if (config.state && Object.keys(config.state).length > 0 || objectProperty(configNode, 'state')?.value?.type === 'ObjectExpression') {
    sections.push(stateInterface(safeName, configNode, script, config.state))
  }
  if (config.computed && Object.keys(config.computed).length > 0 || objectProperty(configNode, 'computed')?.value?.type === 'ObjectExpression') {
    sections.push(computedInterface(safeName, configNode, script, config.computed))
  }
  if (config.methods && Object.keys(config.methods).length > 0 || objectProperty(configNode, 'methods')?.value?.type === 'ObjectExpression') {
    sections.push(methodsInterface(safeName, configNode, script, config.methods))
  }

  const islandFields = [`  readonly name: ${JSON.stringify(name)};`]
  if (sections.some((section) => section.includes(`interface ${safeName}Props`))) islandFields.push(`  props: ${safeName}Props;`)
  if (sections.some((section) => section.includes(`interface ${safeName}State`))) islandFields.push(`  state: ${safeName}State;`)
  if (sections.some((section) => section.includes(`interface ${safeName}Computed`))) islandFields.push(`  computed: ${safeName}Computed;`)
  if (sections.some((section) => section.includes(`interface ${safeName}Methods`))) islandFields.push(`  methods: ${safeName}Methods;`)
  sections.push(`export interface ${safeName}Island {\n${islandFields.join('\n')}\n}`)

  return [
    '/**',
    ` * Type definitions for ${name} Island`,
    ' * Generated by Loomor from the island source — do not edit by hand.',
    ' */',
    '',
    ...sections.flatMap((section) => [section, '']),
    `export default ${safeName}Island;`,
    '',
  ].join('\n')
}

// ──────────────────────────────────────────────
// Bridge declarations
// ──────────────────────────────────────────────

/** The `createBridge` / `createDerivedBridge` call for one bridge id. */
function bridgeCallNode(source: string, id: string): { call: any; derived: boolean } | null {
  let found: { call: any; derived: boolean } | null = null
  try {
    const ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] })
    traverse(ast, {
      CallExpression(path: any) {
        const callee = path.node.callee
        if (callee?.type !== 'Identifier') return
        if (callee.name !== 'createBridge' && callee.name !== 'createDerivedBridge') return
        const first = path.node.arguments[0]
        if (first?.type !== 'StringLiteral' || first.value !== id) return
        found = { call: path.node, derived: callee.name === 'createDerivedBridge' }
        path.stop()
      },
    })
  } catch {
    // A malformed bridge module is the app's error; typegen reports it upstream.
  }
  return found
}

/** State shape of one bridge, optionally enriched from its data record. */
function bridgeStateType(callNode: any, dataSample: any): { fields: string[]; hasState: boolean } {
  const configArg = callNode?.arguments?.[1]
  const stateProp = objectProperty(configArg, 'state')
  const fields: string[] = []
  if (stateProp?.value?.type === 'ObjectExpression') {
    for (const property of stateProp.value.properties) {
      if (property.type !== 'ObjectProperty' || property.computed) continue
      const key = property.key.type === 'Identifier' ? property.key.name
        : property.key.type === 'StringLiteral' ? property.key.value
          : null
      if (key === null) continue
      // `data/<id>.json` is the record's real shape; it fills in empty arrays and
      // objects that the bridge's `state` only declares as a placeholder.
      const sample = dataSample && typeof dataSample === 'object' && !Array.isArray(dataSample)
        ? dataSample[key]
        : key === 'items' && Array.isArray(dataSample) ? dataSample : undefined
      let type = typeFromExpression(property.value, '')
      if ((type === 'unknown[]' || type === 'any[]' || type === 'unknown') && sample !== undefined) {
        type = typeFromValue(sample)
      }
      fields.push(`${propertyKey(key)}: ${type}`)
    }
  }
  if (fields.length === 0 && dataSample !== undefined) {
    const inferred = typeFromValue(dataSample)
    if (inferred.startsWith('{ ')) {
      return { fields: [`  value: ${inferred};`], hasState: true }
    }
    return { fields: [`  value: ${inferred};`], hasState: true }
  }
  return { fields: fields.map((field) => `  ${field};`), hasState: fields.length > 0 }
}

/** A bridge's declaration matching the runtime BridgeApi / DerivedBridgeInstance. */
export function bridgeDeclaration(
  source: string,
  id: string,
  options: { dataSample?: any } = {},
): string | null {
  const found = bridgeCallNode(source, id)
  if (!found) return null
  const safeName = pascalCase(id)
  const state = bridgeStateType(found.call, options.dataSample)
  const stateName = state.hasState ? `${safeName}State` : 'Record<string, unknown>'
  const sections: string[] = []
  if (state.hasState) {
    sections.push(`export interface ${safeName}State {\n${state.fields.join('\n')}\n}`)
  }

  if (found.derived) {
    sections.push([
      `export interface ${safeName}Derived {`,
      `  readonly name: ${JSON.stringify(id)};`,
      '  readonly derived: true;',
      `  get(): ${stateName};`,
      `  get<K extends keyof ${stateName} & string>(key: K): ${stateName}[K];`,
      `  subscribe(fn: (state: ${stateName}) => void): string;`,
      `  subscribe<K extends keyof ${stateName} & string>(key: K, fn: (value: ${stateName}[K], phase: string) => void): string;`,
      '  unsubscribe(id: string): void;',
      '  set(updates: object): never;',
      '  commit(tx: unknown): never;',
      '  destroy(): void;',
      '}',
    ].join('\n'))
    sections.push(`export default ${safeName}Derived;`)
  } else {
    const stateType = stateName
    sections.push([
      `export interface ${safeName}Bridge {`,
      `  readonly name: ${JSON.stringify(id)};`,
      `  defaults(): ${stateType};`,
      `  get(): ${stateType};`,
      `  get<K extends keyof ${stateType} & string>(key: K): ${stateType}[K];`,
      `  get<K extends keyof ${stateType} & string>(keys: readonly K[]): ${stateType}[K][];`,
      `  set(updates: Partial<${stateType}>): void;`,
      `  set<K extends keyof ${stateType} & string>(key: K, value: ${stateType}[K]): void;`,
      `  subscribe(fn: (updates: Partial<${stateType}>) => void): string;`,
      `  subscribe<K extends keyof ${stateType} & string>(key: K, fn: (value: ${stateType}[K], phase: string) => void): string;`,
      '  unsubscribe(id: string): void;',
      `  commit(blocks: Partial<${stateType}> | { SET?: Partial<${stateType}>; GET?: Record<string, string | readonly string[]> }): void | Record<string, unknown>;`,
      '  batch(fn: () => void): void;',
      `  select<K extends keyof ${stateType} & string>(key: K): ${stateType}[K];`,
      '  destroy(): void;',
      '}',
    ].join('\n'))
    sections.push(`export default ${safeName}Bridge;`)
  }

  return [
    '/**',
    ` * Type definitions for ${id} Bridge`,
    ' * Generated by Loomor from the bridge source — do not edit by hand.',
    ' */',
    '',
    ...sections.flatMap((section) => [section, '']),
  ].join('\n')
}

// ──────────────────────────────────────────────
// Project entry point
// ──────────────────────────────────────────────

/** Find a bridge's optional data record without throwing on malformed JSON. */
function readDataSample(rootDir: string, dataDir: string, id: string): any {
  const file = join(rootDir, dataDir, `${id}.json`)
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** Remove declaration files listed by the PREVIOUS generated manifest. */
function cleanPrevious(outDir: string): void {
  const manifestFile = join(outDir, 'generated.json')
  if (!existsSync(manifestFile)) return
  try {
    const previous = JSON.parse(readFileSync(manifestFile, 'utf8')) as { files?: string[] }
    const root = resolve(outDir)
    for (const file of previous.files || []) {
      const absolute = resolve(root, file)
      if (!absolute.startsWith(root + sep)) continue
      if (existsSync(absolute)) rmSync(absolute, { force: true })
    }
  } catch {
    // A corrupt manifest is not a reason to fail type generation; stale files are
    // harmless declarations and the next run rewrites the manifest.
  }
}

/**
 * Generate declarations for every island and bridge in a scanned manifest.
 *
 * @param options - Project root, manifest, output dir and optional data dir
 * @returns Written files, names and warnings
 */
export function generateProjectTypes(options: ProjectTypegenOptions): ProjectTypegenResult {
  const rootDir = resolve(options.rootDir)
  const manifest = options.manifest
  if (!manifest) throw new Error('[Loomor typegen] generateProjectTypes requires a manifest')
  const outDir = resolve(rootDir, options.outDir || '.loomor/types')
  // A record folder belongs to an app tree. The caller (`build`) always
  // names it; a direct caller with a manifest gets the same derivation from the one
  // app it holds.
  const apps = [...new Set<string>((manifest.pages || []).map((page: any) => page.app).filter(Boolean))]
  const dataDir = options.dataDir || (apps.length === 1 ? `apps/${apps[0]}/__data` : './data')
  mkdirSync(outDir, { recursive: true })
  cleanPrevious(outDir)

  const result: ProjectTypegenResult = {
    outDir,
    islands: [],
    bridges: [],
    files: [],
    warnings: [],
  }
  const generated: string[] = []

  const write = (relativeFile: string, content: string, source: string) => {
    const file = join(outDir, relativeFile)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    generated.push(relativeFile.split(sep).join('/'))
    result.files.push({
      file,
      source,
      bytes: Buffer.byteLength(content),
    })
  }

  for (const [key, island] of Object.entries<any>(manifest.islands || {})) {
    // The FILE is named by the registry key (an app island is `<app>/<Name>`, so two
    // apps may each ship a `Cart`); the DECLARATION is named by the runtime name, which
    // is what a marker, a hydration registry and every import of the island speak.
    const name = island.name || key
    const file = join(rootDir, island.file)
    if (!existsSync(file)) {
      result.warnings.push(`island '${key}': source ${island.file} is missing`)
      continue
    }
    try {
      const source = readFileSync(file, 'utf8')
      write(join('islands', `${key}.d.ts`), islandDeclaration(source, name, island.file), island.file)
      result.islands.push(key)
    } catch (error: any) {
      throw new Error(`[Loomor typegen] island '${name}' (${island.file}): ${error.message}`, { cause: error })
    }
  }

  // Bridge ids are unique per app, not per project: the same id may be
  // declared once in each front. The project's type contract is one file per id, so the
  // first declaration wins and the rest are the same contract in another tree.
  const seenBridges = new Set<string>()
  for (const bridge of manifest.bridges || []) {
    const id = typeof bridge === 'string' ? bridge : bridge.id
    const sourceFile = typeof bridge === 'string' ? null : bridge.file
    if (!id || !sourceFile || seenBridges.has(id)) continue
    seenBridges.add(id)
    const file = join(rootDir, sourceFile)
    if (!existsSync(file)) {
      result.warnings.push(`bridge '${id}': source ${sourceFile} is missing`)
      continue
    }
    try {
      const source = readFileSync(file, 'utf8')
      const declaration = bridgeDeclaration(source, id, {
        dataSample: readDataSample(rootDir, dataDir, id),
      })
      if (!declaration) {
        result.warnings.push(`bridge '${id}': no createBridge('${id}', …) declaration found in ${sourceFile}`)
        continue
      }
      write(join('bridges', `${id}.d.ts`), declaration, sourceFile)
      result.bridges.push(id)
    } catch (error: any) {
      throw new Error(`[Loomor typegen] bridge '${id}' (${sourceFile}): ${error.message}`, { cause: error })
    }
  }

  const index: string[] = [
    '// Generated by Loomor — import a module instead of editing this barrel.',
    '',
  ]
  for (const name of result.islands) index.push(`export * from ${JSON.stringify(`./islands/${name}`)};`)
  for (const id of result.bridges) {
    index.push(`export * as ${pascalCase(id)} from ${JSON.stringify(`./bridges/${id}`)};`)
  }
  write('index.d.ts', index.join('\n') + '\n', 'manifest')
  write('generated.json', JSON.stringify({ files: generated }, null, 2) + '\n', 'manifest')

  return result
}
