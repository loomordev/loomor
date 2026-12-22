// Loomor Transformer
// AST conversion and analysis: extract Islands, Cabins and their dependencies.
// Requirements 1 and 2.

import { walkAST } from './astWalker.js'

/**
 * Extract Islands and Cabins from the AST
 * @param {Object} ast - The AST produced by the parser
 * @returns {ComponentMetadata} The extracted component metadata
 */
export function extractComponents(ast: any) {
  const metadata = {
    islands: [] as any[],
    cabins: [] as any[]
  }

  walkAST(ast, (node: any, parentStack: any) => {
    // Only element nodes and cabin nodes are inspected
    if (node.type !== 'element' && node.type !== 1 && node.type !== 'cabin') return

    const tag = node.tag

    // Identify the Island
    if (tag === 'Island') {
      const islandMeta = extractIslandMetadata(node, parentStack)
      metadata.islands.push(islandMeta)
    }
    // Identify the Cabin
    else if (tag === 'Cabin' || node.type === 'cabin') {
      const cabinMeta = extractCabinMetadata(node, parentStack)
      metadata.cabins.push(cabinMeta)
    }
  })

  return metadata
}

/**
 * Extract metadata from the Island tag
 * @param {Object} node - AST node
 * @param {Array} parentStack - The parent stack
 * @returns {IslandMeta}
 */
function extractIslandMetadata(node: any, _parentStack: any) {
  const attrs = node.attrs || {}
  
  return {
    name: getAttributeValue(attrs, 'name'),
    lazy: getAttributeValue(attrs, 'lazy') === 'true' || getAttributeValue(attrs, 'lazy') === true,
    priority: getAttributeValue(attrs, 'priority') || 'medium',
    preload: getAttributeValue(attrs, 'preload') || 'idle',
    loc: node.loc || createDefaultLocation()
  }
}

/**
 * Extract metadata from the Cabin tag
 * @param {Object} node - AST node
 * @param {Array} parentStack - The parent stack
 * @returns {CabinMeta}
 */
function extractCabinMetadata(node: any, _parentStack: any) {
  const attrs = node.attrs || {}
  const props = extractPropsFromAttributes(attrs)
  
  return {
    name: getAttributeValue(attrs, 'name'),
    props,
    loc: node.loc || createDefaultLocation()
  }
}


/**
 * Read one attribute value from the attrs object
 * @param {Object} attrs - attributes object
 * @param {string} key - attribute name
 * @returns {string|boolean|null}
 */
function getAttributeValue(attrs: any, key: any) {
  const value = attrs[key]
  
  if (value === undefined || value === null) {
    return null
  }
  
  // An object means a dynamic binding
  if (typeof value === 'object' && value.value !== undefined) {
    return value.value
  }
  
  return value
}

/**
 * Extract props from the attributes
 * Props are the attributes that start with a colon
 * @param {Object} attrs - attributes object
 * @returns {Object} props object
 */
function extractPropsFromAttributes(attrs: any) {
  const props: Record<string, any> = {}
  
  for (const key in attrs) {
    // Props start with a colon (dynamic binding)
    if (key.startsWith(':')) {
      const propName = key.slice(1) // strip the colon
      props[propName] = getAttributeValue(attrs, key)
    }
  }
  
  return props
}

/**
 * A default location when the node has none
 * @returns {Object}
 */
function createDefaultLocation() {
  return {
    start: { line: 0, column: 0, offset: 0 },
    end: { line: 0, column: 0, offset: 0 },
    source: ''
  }
}

/**
 * @typedef {Object} ComponentMetadata
 * @property {IslandMeta[]} islands - The extracted Islands
 * @property {CabinMeta[]} cabins - The extracted Cabins
 */

/**
 * @typedef {Object} IslandMeta
 * @property {string|null} name - Island name
 * @property {boolean} lazy - Whether the island is lazily loaded
 * @property {string} priority - Priority: 'high' | 'medium' | 'low'
 * @property {string} preload - Preload strategy: 'immediate' | 'visible' | 'idle' | 'interaction'
 * @property {Object} loc - Source location
 */

/**
 * @typedef {Object} CabinMeta
 * @property {string|null} name - Cabin name
 * @property {Object} props - Props passed to the Cabin
 * @property {Object} loc - Source location
 */


/**
 * Analyze reactive dependencies from the AST and the script
 * @param {Object} ast - The AST produced by the parser
 * @param {string} script - The script block source
 * @returns {DependencyMetadata} The dependency metadata
 */
export function analyzeDependencies(ast: any, script = '') {
  const metadata = {
    bindings: [] as any[],
    handlers: [] as any[],
    effects: [] as any[],
    computed: [] as any[],
    methods: [] as any[]
  }

  // Extract bindings from the template
  walkAST(ast, (node: any, _parentStack: any) => {
    // Inspect text nodes for {{ }} bindings
    if (node.type === 2 || node.type === 'text') {
      extractTextBindings(node, metadata.bindings)
    }

    // Inspect element nodes for attribute bindings and event handlers
    if (node.type === 1 || node.type === 'element') {
      extractAttributeBindings(node, metadata.bindings)
      extractEventHandlers(node, metadata.handlers)
    }
  })

  // Extract effects, computed and methods from the script
  if (script) {
    extractEffects(script, metadata.effects)
    extractComputed(script, metadata.computed)
    extractMethods(script, metadata.methods)
  }

  return metadata
}

/**
 * Extract {{ }} bindings from a text node
 * @param {Object} node - text node
 * @param {Array} bindings - Array the bindings are collected into
 */
function extractTextBindings(node: any, bindings: any) {
  const content = node.value || node.content || ''
  const regex = /\{\{(.+?)\}\}/g
  let match

  while ((match = regex.exec(content)) !== null) {
    const expression = match[1].trim()
    const deps = extractDepsFromExpression(expression)
    
    bindings.push({
      type: 'text',
      expression,
      deps,
      loc: node.loc || createDefaultLocation()
    })
  }
}

/**
 * Extract attribute bindings such as :src="imageUrl"
 * @param {Object} node - element node
 * @param {Array} bindings - Array the bindings are collected into
 */
function extractAttributeBindings(node: any, bindings: any) {
  const attrs = node.attrs || node.props || {}
  
  // Ensure attrs is an object
  if (typeof attrs !== 'object' || attrs === null) return
  
  // An array means Vue-compiler compatibility
  if (Array.isArray(attrs)) {
    for (const prop of attrs) {
      // Look for dynamic bindings, which start with a colon
      if (prop.name && prop.name.startsWith(':')) {
        const attrName = prop.name.slice(1) // strip the colon
        const expression = getExpressionValue(prop)
        const deps = extractDepsFromExpression(expression)
        
        bindings.push({
          type: 'attribute',
          name: attrName,
          expression,
          deps,
          loc: prop.loc || node.loc || createDefaultLocation()
        })
      }
      // Look for directive bindings such as v-bind:src
      else if (prop.type === 7 && prop.name === 'bind') {
        const attrName = prop.arg ? (prop.arg.content || prop.arg) : 'unknown'
        const expression = getExpressionValue(prop.exp)
        const deps = extractDepsFromExpression(expression)
        
        bindings.push({
          type: 'attribute',
          name: attrName,
          expression,
          deps,
          loc: prop.loc || node.loc || createDefaultLocation()
        })
      }
    }
  } else {
    // Our parser hands attrs over as an object
    for (const [key, value] of Object.entries<any>(attrs)) {
      // Look for dynamic bindings, which start with a colon
      if (key.startsWith(':') && value && typeof value === 'object' && (value as any).dynamic) {
        const attrName = key.slice(1) // strip the colon
        const expression = (value as any).value || ''
        const deps = extractDepsFromExpression(expression)
        
        bindings.push({
          type: 'attribute',
          name: attrName,
          expression,
          deps,
          loc: node.loc || createDefaultLocation()
        })
      }
    }
  }
}

/**
 * Extract event handlers such as @click="handleClick"
 * @param {Object} node - element node
 * @param {Array} handlers - Array the handlers are collected into
 */
function extractEventHandlers(node: any, handlers: any) {
  const attrs = node.attrs || node.props || {}
  
  // Ensure attrs is an object
  if (typeof attrs !== 'object' || attrs === null) return
  
  // An array means Vue-compiler compatibility
  if (Array.isArray(attrs)) {
    for (const prop of attrs) {
      // Look for event handlers, which start with @
      if (prop.name && prop.name.startsWith('@')) {
        // `.stop`/`.prevent` are modifiers, not part of the event name.
        const eventName = prop.name.slice(1).split('.')[0] // strip the @
        const handlerName = getExpressionValue(prop)
        
        handlers.push({
          event: eventName,
          handler: handlerName,
          loc: prop.loc || node.loc || createDefaultLocation()
        })
      }
      // Look for directive handlers such as v-on:click
      else if (prop.type === 7 && prop.name === 'on') {
        const eventName = prop.arg ? (prop.arg.content || prop.arg) : 'unknown'
        const handlerName = getExpressionValue(prop.exp)
        
        handlers.push({
          event: eventName,
          handler: handlerName,
          loc: prop.loc || node.loc || createDefaultLocation()
        })
      }
    }
  } else {
    // Our parser hands attrs over as an object
    for (const [key, value] of Object.entries<any>(attrs)) {
      // Look for event handlers, which start with @
      if (key.startsWith('@') && value && typeof value === 'object' && (value as any).event) {
        const eventName = key.slice(1).split('.')[0] // strip the @
        const handlerName = (value as any).handler || ''
        
        handlers.push({
          event: eventName,
          handler: handlerName,
          loc: node.loc || createDefaultLocation()
        })
      }
    }
  }
}

/**
 * Extract effects from the script (onMount, onUpdate, onDestroy)
 * @param {string} script - The script source
 * @param {Array} effects - Array the effects are collected into
 */
function extractEffects(script: any, effects: any) {
  const effectTypes = ['onMount', 'onUpdate', 'onDestroy']
  
  for (const effectType of effectTypes) {
    // Looking for: onMount(() => { ... })
    const regex = new RegExp(`${effectType}\\s*\\(\\s*\\(\\)\\s*=>`, 'g')
    let match
    
    while ((match = regex.exec(script)) !== null) {
      effects.push({
        type: effectType,
        loc: {
          start: { line: 0, column: match.index, offset: match.index },
          end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length },
          source: match[0]
        }
      })
    }
  }
}

/**
 * Extract computed properties from the script
 * @param {string} script - The script source
 * @param {Array} computed - Array the computed properties are collected into
 */
function extractComputed(script: any, computed: any) {
  // Looking for: computed.propertyName = () => { ... }
  // or: computed: { propertyName() { ... } }
  const regex1 = /computed\.(\w+)\s*=\s*\(\)\s*=>/g
  const regex2 = /computed\s*:\s*\{([^}]+)\}/gs
  
  let match
  
  // Pattern 1: computed.propertyName = () => ...
  while ((match = regex1.exec(script)) !== null) {
    const name = match[1]
    computed.push({
      name,
      loc: {
        start: { line: 0, column: match.index, offset: match.index },
        end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length },
        source: match[0]
      }
    })
  }
  
  // Pattern 2: computed: { propertyName() { ... } }
  while ((match = regex2.exec(script)) !== null) {
    const computedBlock = match[1]
    const propertyRegex = /(\w+)\s*\([^)]*\)\s*\{/g
    let propMatch
    
    while ((propMatch = propertyRegex.exec(computedBlock)) !== null) {
      const name = propMatch[1]
      computed.push({
        name,
        loc: {
          start: { line: 0, column: match.index, offset: match.index },
          end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length },
          source: propMatch[0]
        }
      })
    }
  }
}

/**
 * Extract methods from the script
 * @param {string} script - The script source
 * @param {Array} methods - Array the methods are collected into
 */
function extractMethods(script: any, methods: any) {
  // Looking for: methods.methodName = () => { ... }
  // or: methods: { methodName() { ... } }
  // or: function methodName() { ... }
  const regex1 = /methods\.(\w+)\s*=\s*(?:\(\)\s*=>|function\s*\()/g
  const regex2 = /methods\s*:\s*\{([^}]+)\}/gs
  const regex3 = /function\s+(\w+)\s*\(/g
  
  let match
  
  // Pattern 1: methods.methodName = () => ... or methods.methodName = function() ...
  while ((match = regex1.exec(script)) !== null) {
    const name = match[1]
    methods.push({
      name,
      loc: {
        start: { line: 0, column: match.index, offset: match.index },
        end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length },
        source: match[0]
      }
    })
  }
  
  // Pattern 2: methods: { methodName() { ... } }
  while ((match = regex2.exec(script)) !== null) {
    const methodsBlock = match[1]
    const methodRegex = /(\w+)\s*\([^)]*\)\s*\{/g
    let methodMatch
    
    while ((methodMatch = methodRegex.exec(methodsBlock)) !== null) {
      const name = methodMatch[1]
      methods.push({
        name,
        loc: {
          start: { line: 0, column: match.index, offset: match.index },
          end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length },
          source: methodMatch[0]
        }
      })
    }
  }
  
  // Pattern 3: function methodName() { ... } (except framework functions: defineIsland, defineCabin, etc.)
  while ((match = regex3.exec(script)) !== null) {
    const name = match[1]
    // Skip the framework functions
    if (!['defineIsland', 'defineCabin'].includes(name)) {
      methods.push({
        name,
        loc: {
          start: { line: 0, column: match.index, offset: match.index },
          end: { line: 0, column: match.index + match[0].length, offset: match.index + match[0].length },
          source: match[0]
        }
      })
    }
  }
}

/**
 * Extract dependencies from one expression
 * @param {string} expression - The expression to analyze
 * @returns {Array<string>} The dependency list
 */
function extractDepsFromExpression(expression: any) {
  if (!expression) return []
  
  // Looking for: state.xxx, props.xxx, bridge.xxx, computed.xxx
  const regex = /(state|props|bridge|computed)\.[\w.]+/g
  const matches = expression.match(regex)
  
  return matches ? [...new Set(matches)] : []
}

/**
 * Read an expression value from a prop
 * @param {Object|string} prop - A prop object or a string
 * @returns {string} expression
 */
function getExpressionValue(prop: any) {
  if (!prop) return ''
  
  // A string case
  if (typeof prop === 'string') return prop
  
  // An object with content
  if (prop.content !== undefined) return prop.content
  
  // An object with value
  if (prop.value !== undefined) {
    if (typeof prop.value === 'object' && prop.value.content !== undefined) {
      return prop.value.content
    }
    return String(prop.value)
  }
  
  return ''
}

/**
 * @typedef {Object} DependencyMetadata
 * @property {BindingMeta[]} bindings - The reactive bindings
 * @property {HandlerMeta[]} handlers - The event handlers
 * @property {EffectMeta[]} effects - The effects
 * @property {ComputedMeta[]} computed - The computed properties
 * @property {MethodMeta[]} methods - The methods
 */

/**
 * @typedef {Object} BindingMeta
 * @property {string} type - Binding kind: 'text' | 'attribute'
 * @property {string} expression - The source expression
 * @property {Array<string>} deps - The extracted dependencies
 * @property {string} [name] - attribute name (only for type='attribute')
 * @property {Object} loc - Source location
 */

/**
 * @typedef {Object} HandlerMeta
 * @property {string} event - event name (such as 'click', 'input')
 * @property {string} handler - The handler function name
 * @property {Object} loc - Source location
 */

/**
 * @typedef {Object} EffectMeta
 * @property {string} type - Effect kind: 'onMount' | 'onUpdate' | 'onDestroy'
 * @property {Object} loc - Source location
 */

/**
 * @typedef {Object} ComputedMeta
 * @property {string} name - The computed property name
 * @property {Object} loc - Source location
 */

/**
 * @typedef {Object} MethodMeta
 * @property {string} name - The method name
 * @property {Object} loc - Source location
 */
