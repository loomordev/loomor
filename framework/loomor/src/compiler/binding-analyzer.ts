/**
 * Binding Analyzer
 * Phase 1: Analyze reactive bindings and build update strategy
 * 
 * Takes AST + parsed reactive expressions and produces:
 * 1. Update strategy per state key
 * 2. Element reference requirements
 * 3. Validation warnings/errors
 * 
 * @module compiler/binding-analyzer
 */

import { buildDependencyGraph, checkLoopKeyRequirement } from './parser-reactive.js'

/**
 * Analyze bindings from AST and script.
 * Produces complete binding metadata for code generation.
 * 
 * @param {object} ast - Template AST
 * @param {string} script - Script content
 * @param {object} options - Options
 * @returns {BindingMetadata} Complete binding analysis
 */
export function analyzeBindings(ast: any, script = '', options: any = {}) {
  // Build dependency graph
  const graph = buildDependencyGraph(ast, script, { validate: true, ...options })
  
  // Generate update strategy for each state key
  const updateStrategy = generateUpdateStrategy(graph)
  
  // Identify required element references
  const references = identifyRequiredReferences(graph)
  
  // Validate loops for key requirements
  const loopValidation = validateLoops(ast)
  
  // Detect optimization opportunities
  const optimizations = detectOptimizations(graph)
  
  return {
    graph,
    updateStrategy,
    references,
    loopValidation,
    optimizations,
    stats: {
      stateKeys: updateStrategy.size,
      totalReferences: references.size,
      loopsRequiringKeys: loopValidation.filter(v => v.required).length
    }
  }
}

/**
 * Generate update strategy for each state key.
 * Maps: state.key → [update operations]
 * 
 * @param {object} graph - Dependency graph
 * @returns {Map<string, UpdateOp[]>} Update strategy
 */
function generateUpdateStrategy(graph: any) {
  const strategy = new Map<any, any>()
  
  for (const [dep, bindings] of Object.entries<any>(graph.dependencies)) {
    // state.* keys are driven by the reactive state proxy; bridge.* keys are
    // driven by declarative bridge subscriptions the generator emits
    //. props.* are read-once at mount.
    if (!dep.startsWith('state.') && !dep.startsWith('bridge.')) continue
    
    const operations: any[] = []
    
    for (const binding of bindings) {
      switch (binding.type) {
        case 'text':
          operations.push({
            type: 'updateTextContent',
            target: `text_${pathToId(binding.path)}`,
            expression: findExpressionForBinding(graph.bindings, binding)
          })
          break
          
        case 'property':
          operations.push({
            type: 'updateProperty',
            target: `el_${pathToId(binding.path)}`,
            property: binding.prop,
            expression: findExpressionForBinding(graph.bindings, binding),
            // A FOREIGN element's names are all attributes (compiler/dom-props).
            foreign: binding.foreign === true,
            preserveCursor: binding.prop === 'value' // Special handling for inputs
          })
          break
          
        case 'class':
          operations.push({
            type: 'updateClass',
            target: `el_${pathToId(binding.path)}`,
            expression: findExpressionForBinding(graph.bindings, binding),
            // The static sibling the mount wrote is part of the value the update
            // must write back (compiler/classStyle), or the first write drops it.
            staticValue: findStaticValueForBinding(graph.bindings, binding)
          })
          break
          
        case 'style':
          operations.push({
            type: 'updateStyle',
            target: `el_${pathToId(binding.path)}`,
            expression: findExpressionForBinding(graph.bindings, binding),
            staticValue: findStaticValueForBinding(graph.bindings, binding)
          })
          break
          
        case 'conditional':
          operations.push({
            type: 'updateConditional',
            target: `branch_${pathToId(binding.path)}`,
            condition: findExpressionForBinding(graph.bindings, binding)
          })
          break
          
        case 'loop':
          operations.push({
            type: 'updateLoop',
            target: `loop_${pathToId(binding.path)}`,
            expression: findExpressionForBinding(graph.bindings, binding)
          })
          break

        case 'show':
          // <Show when> — a display toggle on the anchored region.
          operations.push({
            type: 'show',
            target: `show_${pathToId(binding.path)}`,
            expression: findExpressionForBinding(graph.bindings, binding)
          })
          break

        case 'html':
          // <Html value> — re-materialize the region's raw content.
          operations.push({
            type: 'html',
            target: `html_${pathToId(binding.path)}`,
            expression: findExpressionForBinding(graph.bindings, binding)
          })
          break
      }
    }
    
    strategy.set(dep, operations)
  }
  
  return strategy
}

/**
 * Identify all DOM element references needed.
 * These will be stored in refs map during mount.
 * 
 * @param {object} graph - Dependency graph
 * @returns {Map<string, RefInfo>} Reference map
 */
function identifyRequiredReferences(graph: any) {
  const refs = new Map<any, any>()
  
  for (const binding of graph.bindings) {
    let refId
    let refType
    
    switch (binding.type) {
      case 'text':
        refId = `text_${pathToId(binding.path)}`
        refType = 'textNode'
        break
        
      case 'property':
      case 'class':
      case 'style':
        refId = `el_${pathToId(binding.path)}`
        refType = 'element'
        break
        
      case 'conditional':
        refId = `branch_${pathToId(binding.path)}`
        refType = 'branch'
        break
        
      case 'loop':
        refId = `loop_${pathToId(binding.path)}`
        refType = 'loop'
        break
        
      case 'event':
        // Events don't need refs in update functions
        continue
    }
    
    if (refId && !refs.has(refId)) {
      refs.set(refId, {
        type: refType,
        bindings: [binding],
        path: binding.path
      })
    } else if (refId) {
      // Multiple bindings on same element
      refs.get(refId).bindings.push(binding)
    }
  }
  
  return refs
}

/**
 * Validate all loops in AST for key requirements.
 * @param {object} ast - Template AST
 * @returns {LoopValidation[]} Validation results
 */
function validateLoops(ast: any) {
  const results: any[] = []
  
  function traverse(node: any, path: any[] = []) {
    if (!node) return
    
    if (node.type === 'element' && node.tag === 'For') {
      const validation = checkLoopKeyRequirement(node)
      results.push({
        ...validation,
        path: [...path],
        node
      })
      
      // If key required but missing, add warning
      if ((validation as any).required && !node.attrs?.key) {
        results[results.length - 1].warning = true
      }
    }
    
    if (node.children && Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        traverse(node.children[i], [...path, i])
      }
    }
  }
  
  traverse(ast)
  return results
}

/**
 * Detect optimization opportunities.
 * @param {object} graph - Dependency graph
 * @returns {object} Optimization hints
 */
function detectOptimizations(graph: any) {
  const opts = {
    // Keys with single binding (can inline)
    singleBindings: [] as any[],
    
    // Keys with multiple bindings (batch update)
    multiBindings: [] as any[],
    
    // Static expressions (can pre-compute)
    staticExpressions: [] as any[],
    
    // Computed properties (can memoize)
    computedProperties: Object.keys(graph.computed)
  }
  
  for (const [key, bindings] of Object.entries<any>(graph.dependencies)) {
    if (!key.startsWith('state.')) continue
    
    if (bindings.length === 1) {
      opts.singleBindings.push(key)
    } else if (bindings.length > 1) {
      opts.multiBindings.push(key)
    }
  }
  
  return opts
}

/**
 * Helper: Convert path array to unique ID string.
 * @param {number[]} path - AST path
 * @returns {string} Unique ID
 */
function pathToId(path: any) {
  return path.join('_')
}

/**
 * Helper: Find full expression for binding.
 * @param {object[]} allBindings - All bindings
 * @param {object} targetBinding - Target binding
 * @returns {string} Expression
 */
function findExpressionForBinding(allBindings: any, targetBinding: any) {
  for (const binding of allBindings) {
    if (binding.path.join('_') !== targetBinding.path.join('_')) continue
    if (binding.type !== targetBinding.type) continue
    // Two bindings of the SAME type can share one element (`:aria-expanded` and
    // `:data-count` on the same <button>): the bound property is part of the
    // binding's identity, or both update writers re-evaluate the FIRST one and
    // each writes the other's value into its own property.
    if (targetBinding.type === 'property' && binding.prop !== targetBinding.prop) continue
    return binding.expr
  }
  return ''
}

/**
 * The static `class`/`style` sibling of a binding, from the binding that carries
 * the expression — the dependency entries only name the element.
 * @private
 */
function findStaticValueForBinding(allBindings: any, targetBinding: any) {
  for (const binding of allBindings) {
    if (binding.path.join('_') !== targetBinding.path.join('_')) continue
    if (binding.type !== targetBinding.type) continue
    return binding.staticValue ?? null
  }
  return null
}

/**
 * Pretty-print binding analysis for debugging.
 * @param {BindingMetadata} metadata - Binding metadata
 * @returns {string} Formatted output
 */
export function printBindingAnalysis(metadata: any) {
  let output = '\n=== Binding Analysis ===\n\n'
  
  output += `State Keys: ${metadata.stats.stateKeys}\n`
  output += `References: ${metadata.stats.totalReferences}\n`
  output += `Loops Requiring Keys: ${metadata.stats.loopsRequiringKeys}\n\n`
  
  output += '--- Update Strategy ---\n'
  for (const [key, ops] of metadata.updateStrategy.entries()) {
    output += `${key}: ${ops.length} operation(s)\n`
    for (const op of ops) {
      output += `  - ${op.type} on ${op.target}\n`
    }
  }
  
  if (metadata.loopValidation.some((v: any) => v.warning)) {
    output += '\n--- Warnings ---\n'
    for (const validation of metadata.loopValidation) {
      if (validation.warning) {
        output += `⚠️  Loop at path [${validation.path.join(', ')}] requires key attribute\n`
        output += `   Reason: ${validation.reason}\n`
      }
    }
  }
  
  if (metadata.optimizations.computedProperties.length > 0) {
    output += '\n--- Computed Properties ---\n'
    for (const prop of metadata.optimizations.computedProperties) {
      output += `  - ${prop}\n`
    }
  }
  
  return output
}

/**
 * @typedef {object} BindingMetadata
 * @property {object} graph - Complete dependency graph
 * @property {Map<string, UpdateOp[]>} updateStrategy - Update operations per state key
 * @property {Map<string, RefInfo>} references - Required element references
 * @property {LoopValidation[]} loopValidation - Loop validation results
 * @property {object} optimizations - Optimization hints
 * @property {object} stats - Statistics
 */

/**
 * @typedef {object} UpdateOp
 * @property {'updateTextContent'|'updateProperty'|'updateClass'|'updateStyle'|'updateConditional'|'updateLoop'} type
 * @property {string} target - Target reference ID
 * @property {string} expression - Expression to evaluate
 * @property {string} [property] - Property name (for updateProperty)
 * @property {boolean} [preserveCursor] - Preserve cursor position (for inputs)
 */

/**
 * @typedef {object} RefInfo
 * @property {'textNode'|'element'|'branch'|'loop'} type
 * @property {object[]} bindings - Bindings using this reference
 * @property {number[]} path - AST path
 */

/**
 * @typedef {object} LoopValidation
 * @property {boolean} required - Whether key is required
 * @property {string} [reason] - Reason why key is required
 * @property {number[]} path - AST path
 * @property {object} node - Loop node
 * @property {boolean} [warning] - Whether this is a warning
 */
