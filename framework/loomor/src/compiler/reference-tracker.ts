/**
 * Reference Tracker
 * Phase 1: Track element references and relationships
 * 
 * Assigns unique IDs to all reactive elements and tracks:
 * 1. Element identity (for stable references)
 * 2. Parent-child relationships
 * 3. Conditional branches
 * 4. Loop containers
 * 5. Regions — the catalogue tags that emit no element of their own but need a
 *    DOM boundary: `<Show>` (display toggle), `<Portal>` (DOM move),
 *    `<ClientOnly>` (built on the client) and `<Html>` (raw insertion). Each one is
 *    an ANCHOR PAIR in both emitters, so SSR, adoption and updates agree on where
 * the region's nodes live.
 * 
 * @module compiler/reference-tracker
 */

/**
 * Region kinds by tag — the tags that own an anchor pair instead of an element
 * `<Fragment>`/`<Slot>`/`<ErrorBoundary>` are plain groups (no
 * boundary is needed), and `<Await>`/`<Switch>` are lowered into `<If>`s before
 * this tracker ever runs.
 */
export const REGION_TAGS: Record<string, string> = { Show: 'show', Portal: 'portal', ClientOnly: 'clientonly', Html: 'html' }

/** A ref id without its kind prefix: `el_0_1` / `eb_0` → `0_1` / `0`. */
export function stripRefKind(refId: any) {
  // `eb` is the ErrorBoundary group's own ref: its path is what an
  // update op's target or a listener's element is compared against to find the
  // boundary that owns it.
  return String(refId).replace(/^(?:branch|loop|el|text|comment|show|portal|clientonly|html|eb)_/, '')
}

/**
 * The `<ErrorBoundary>` that OWNS a ref, or null for a ref outside every boundary.
 *
 * A boundary is a group (no element), so the only fact that ties a ref to it is its
 * path: the ref's path starts with the boundary's. Longest match wins — a nested
 * boundary reports its own failures, not its parent's.
 *
 * Lives beside the tracker (rather than in a code generator) because THREE emitters ask
 * the same question about the same map: updates guard an operation with it, and the
 * listeners the compiler emits name it so a handler throw can reach the region it
 * belongs to.
 */
export function boundaryForRef(refId: any, refMap: any) {
  if (!refMap?.boundaries || refMap.boundaries.size === 0) return null
  const path = stripRefKind(refId)
  let found: any = null
  for (const id of refMap.boundaries.keys()) {
    const boundaryPath = stripRefKind(id)
    if (path === boundaryPath || !path.startsWith(`${boundaryPath}_`)) continue
    if (!found || boundaryPath.length > stripRefKind(found).length) found = id
  }
  return found
}

/**
 * Track all element references in AST.
 * Assigns stable IDs for code generation.
 * 
 * @param {object} ast - Template AST
 * @param {object} bindingMetadata - From binding-analyzer
 * @returns {ReferenceMap} Complete reference tracking
 */
export function trackReferences(ast: any, bindingMetadata: any) {
  const tracker = {
    // Element ID → metadata
    elements: new Map<any, any>(),
    
    // Parent-child relationships
    hierarchy: new Map<any, any>(),
    
    // Conditional branches
    branches: new Map<any, any>(),
    
    // Loop containers
    loops: new Map<any, any>(),

    // Regions: anchored boundaries that are not elements
    regions: new Map<any, any>(),

    // Error-boundary groups: `<ErrorBoundary>` emits no element, but
    // its subtree needs an OWNER — the runtime boundary object the mount registers
    // on `refs` and every update step inside it runs through.
    boundaries: new Map<any, any>(),
    
    // Counter for unique IDs
    nextId: 0
  }
  
  // Traverse AST and assign IDs
  // IMPORTANT: Start from root children to match path indexing in parser-reactive and codegen-mount
  if (ast.type === 'root' && ast.children) {
    for (let i = 0; i < ast.children.length; i++) {
      traverseAndTrack(ast.children[i], tracker, bindingMetadata, null, [i], 'root')
    }
  } else {
    traverseAndTrack(ast, tracker, bindingMetadata, null, [], 'root')
  }
  
  return {
    elements: tracker.elements,
    hierarchy: tracker.hierarchy,
    branches: tracker.branches,
    loops: tracker.loops,
    regions: tracker.regions,
    boundaries: tracker.boundaries,
    stats: {
      totalElements: tracker.elements.size,
      branches: tracker.branches.size,
      loops: tracker.loops.size,
      regions: tracker.regions.size,
      boundaries: tracker.boundaries.size
    }
  }
}

/**
 * Traverse AST and assign stable IDs to reactive elements.
 * The hierarchy map records EVERY element (bound or not) via path-based ids —
 * it feeds document-order consumers, while tracker.elements stays bound-only so
 * codegen output is untouched.
 * @private
 */
function traverseAndTrack(node: any, tracker: any, bindingMetadata: any, parentId: any, path: any, hierParentId: any = null) {
  if (!node) return null
  
  let nodeId: any = null
  
  // Text node with reactive content
  if (node.type === 'text') {
    const hasBinding = hasBindingAtPath(bindingMetadata, path, 'text')
    
    if (hasBinding) {
      nodeId = `text_${pathToString(path)}`
      tracker.elements.set(nodeId, {
        type: 'textNode',
        originalNode: node,
        path: [...path],
        parent: parentId,
        bindings: getBindingsAtPath(bindingMetadata, path, 'text')
      })
      recordHierarchy(tracker, hierParentId, nodeId)
    }
  }
  
  // Element node
  if (node.type === 'element') {
    // Hierarchy id: recorded for EVERY element (bound or not) — see header note.
    const hierId = `el_${pathToString(path)}`
    recordHierarchy(tracker, hierParentId, hierId)
    const hasBinding = hasBindingAtPath(bindingMetadata, path)
    
    // Regular element with bindings
    if (hasBinding && node.tag !== 'If' && node.tag !== 'For') {
      nodeId = `el_${pathToString(path)}`
      tracker.elements.set(nodeId, {
        type: 'element',
        tag: node.tag,
        originalNode: node,
        path: [...path],
        parent: parentId,
        bindings: getBindingsAtPath(bindingMetadata, path),
        children: [] as any[]
      })
    }
    
    // Conditional branch: <If>
    if (node.tag === 'If') {
      nodeId = `branch_${pathToString(path)}`
      // Canonical spelling is `cond`; `is`/`:is` are the legacy form.
      const condition = node.attrs?.cond || node.attrs?.[':cond'] || node.attrs?.is || node.attrs?.[':is']
      
      tracker.branches.set(nodeId, {
        type: 'conditional',
        condition: typeof condition === 'object' ? condition.value : condition,
        originalNode: node,
        path: [...path],
        parent: parentId,
        mountPoint: `comment_${nodeId}`,
        bindings: getBindingsAtPath(bindingMetadata, path, 'conditional')
      })
    }
    
    // Region: <Show> / <Portal> / <ClientOnly> / <Html>
    if (REGION_TAGS[node.tag]) {
      const kind = REGION_TAGS[node.tag]
      nodeId = `${kind}_${pathToString(path)}`
      const raw = (key: any) => {
        const value = node.attrs?.[key] ?? node.attrs?.[`:${key}`]
        return value === undefined || value === null
          ? undefined
          : String(typeof value === 'object' ? (value.value ?? '') : value)
      }
      tracker.regions.set(nodeId, {
        type: 'region',
        kind,
        path: [...path],
        parent: parentId,
        originalNode: node,
        ...(kind === 'show' ? { condition: raw('when') } : {}),
        ...(kind === 'portal' ? { target: raw('to') } : {}),
        ...(kind === 'html' ? { value: raw('value') } : {}),
      })
    }

    // Error-boundary group: <ErrorBoundary>. No element and no
    // `nodeId` — only the record the update codegen needs to find the boundary a
    // given ref lives under, the name its reports carry, and the `#fallback` arm
    // both renderers build the same way (the mount sees it through
    // `generateBoundaryGroup`, hydration through the module-scope builder).
    if (node.tag === 'ErrorBoundary') {
      const rawName = node.attrs?.name
      const fallbackIndex = (node.children || []).findIndex((child: any) => child.type === 'element'
        && child.tag === 'Template'
        && Object.keys(child.attrs || {}).some((attr) => attr.startsWith('#')))
      tracker.boundaries.set(`eb_${pathToString(path)}`, {
        type: 'boundary',
        path: [...path],
        originalNode: node,
        fallbackIndex,
        name: typeof rawName === 'string'
          ? rawName
          : String((rawName as any)?.value ?? ''),
        fallback: fallbackIndex >= 0,
      })
    }

    // Loop container: <For>
    if (node.tag === 'For') {
      nodeId = `loop_${pathToString(path)}`
      const each = node.attrs?.each || node.attrs?.[':each']
      const itemName = node.attrs?.as
      const keyExpr = node.attrs?.key
      
      tracker.loops.set(nodeId, {
        type: 'loop',
        expression: typeof each === 'object' ? each.value : each,
        itemName,
        keyExpr,
        originalNode: node,
        path: [...path],
        parent: parentId,
        mountPoint: `comment_${nodeId}`,
        itemTemplate: node.children,
        bindings: getBindingsAtPath(bindingMetadata, path, 'loop')
      })
    }
    
    // Traverse children
    if (node.children && Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        const childId = traverseAndTrack(
          node.children[i],
          tracker,
          bindingMetadata,
          nodeId,
          [...path, i],
          hierId
        )
        
        // Store child reference
        if (nodeId && childId) {
          const element = tracker.elements.get(nodeId)
          if (element && element.children) {
            element.children.push(childId)
          }
        }
      }
    }
  }
  
  return nodeId
}

/**
 * Record a parent→child edge in the hierarchy map.
 * @private
 */
function recordHierarchy(tracker: any, parentId: any, childId: any) {
  if (!parentId || !childId) return
  if (!tracker.hierarchy.has(parentId)) tracker.hierarchy.set(parentId, [])
  tracker.hierarchy.get(parentId).push(childId)
}

/**
 * Check if path has any bindings.
 * @private
 */
function hasBindingAtPath(bindingMetadata: any, path: any, type: any = null) {
  const pathStr = pathToString(path)
  
  for (const binding of bindingMetadata.graph.bindings) {
    const bindingPath = pathToString(binding.path)
    if (bindingPath === pathStr) {
      if (!type || binding.type === type) {
        return true
      }
    }
  }
  
  return false
}

/**
 * Get all bindings at path.
 * @private
 */
function getBindingsAtPath(bindingMetadata: any, path: any, type: any = null) {
  const pathStr = pathToString(path)
  const bindings: any[] = []
  
  for (const binding of bindingMetadata.graph.bindings) {
    const bindingPath = pathToString(binding.path)
    if (bindingPath === pathStr) {
      if (!type || binding.type === type) {
        bindings.push(binding)
      }
    }
  }
  
  return bindings
}

/**
 * Convert path array to string.
 * @private
 */
function pathToString(path: any) {
  return path.join('_')
}

/**
 * Check if element is inside loop.
 * @param {ReferenceMap} refMap - Reference map
 * @param {string} elementId - Element ID
 * @returns {boolean} True if inside loop
 */
export function isInsideLoop(refMap: any, elementId: any) {
  const element = refMap.elements.get(elementId)
  if (!element) return false
  
  // Check if any ancestor is a loop
  let current = element.parent
  while (current) {
    if (current.startsWith('loop_')) return true
    
    const parent = refMap.elements.get(current)
    if (!parent) break
    current = parent.parent
  }
  
  return false
}

/**
 * Check if element is inside conditional.
 * @param {ReferenceMap} refMap - Reference map
 * @param {string} elementId - Element ID
 * @returns {boolean} True if inside conditional
 */
export function isInsideConditional(refMap: any, elementId: any) {
  const element = refMap.elements.get(elementId)
  if (!element) return false
  
  // Check if any ancestor is a branch
  let current = element.parent
  while (current) {
    if (current.startsWith('branch_')) return true
    
    const parent = refMap.elements.get(current)
    if (!parent) break
    current = parent.parent
  }
  
  return false
}

/**
 * Pretty-print reference map for debugging.
 * @param {ReferenceMap} refMap - Reference map
 * @returns {string} Formatted output
 */
export function printReferenceMap(refMap: any) {
  let output = '\n=== Reference Map ===\n\n'
  
  output += `Total Elements: ${refMap.stats.totalElements}\n`
  output += `Branches: ${refMap.stats.branches}\n`
  output += `Loops: ${refMap.stats.loops}\n\n`
  
  output += '--- Elements ---\n'
  for (const [id, element] of refMap.elements.entries()) {
    output += `${id} (${element.type})`
    if (element.tag) output += ` <${element.tag}>`
    output += `\n  Path: [${element.path.join(', ')}]\n`
    if (element.parent) output += `  Parent: ${element.parent}\n`
    if (element.bindings.length > 0) {
      output += `  Bindings: ${element.bindings.map((b: any) => b.type).join(', ')}\n`
    }
  }
  
  if (refMap.branches.size > 0) {
    output += '\n--- Conditionals ---\n'
    for (const [id, branch] of refMap.branches.entries()) {
      output += `${id}\n`
      output += `  Condition: ${branch.condition}\n`
      output += `  Mount Point: ${branch.mountPoint}\n`
    }
  }
  
  if (refMap.loops.size > 0) {
    output += '\n--- Loops ---\n'
    for (const [id, loop] of refMap.loops.entries()) {
      output += `${id}\n`
      output += `  Expression: ${loop.expression}\n`
      output += `  Item Name: ${loop.itemName}\n`
      if (loop.keyExpr) output += `  Key: ${loop.keyExpr}\n`
      output += `  Mount Point: ${loop.mountPoint}\n`
    }
  }
  
  return output
}

/**
 * @typedef {object} ReferenceMap
 * @property {Map<string, ElementMetadata>} elements - All tracked elements
 * @property {Map<string, string[]>} hierarchy - Parent → children mapping
 * @property {Map<string, BranchMetadata>} branches - Conditional branches
 * @property {Map<string, LoopMetadata>} loops - Loop containers
 * @property {object} stats - Statistics
 */

/**
 * @typedef {object} ElementMetadata
 * @property {'element'|'textNode'} type
 * @property {string} [tag] - Element tag name
 * @property {object} originalNode - Original AST node
 * @property {number[]} path - AST path
 * @property {string|null} parent - Parent element ID
 * @property {object[]} bindings - Bindings on this element
 * @property {string[]} [children] - Child element IDs
 */

/**
 * @typedef {object} BranchMetadata
 * @property {'conditional'} type
 * @property {string} condition - Condition expression
 * @property {object} originalNode - Original AST node
 * @property {number[]} path - AST path
 * @property {string|null} parent - Parent element ID
 * @property {string} mountPoint - Comment node ID for mounting
 * @property {object[]} bindings - Bindings for this branch
 */

/**
 * @typedef {object} LoopMetadata
 * @property {'loop'} type
 * @property {string} expression - Array expression
 * @property {string} itemName - Loop variable name
 * @property {string} [keyExpr] - Key expression
 * @property {object} originalNode - Original AST node
 * @property {number[]} path - AST path
 * @property {string|null} parent - Parent element ID
 * @property {string} mountPoint - Comment node ID for mounting
 * @property {object[]} itemTemplate - Template for each item
 * @property {object[]} bindings - Bindings for this loop
 */
