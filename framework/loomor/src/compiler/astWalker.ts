// Loomor AST Walker
// Walks the AST while keeping the full parent chain (for precise validation).
// Per and (island isolation).

 /**
 * @callback WalkCallback
 * @param {Object} node - AST node (Vue-style)
 * @param {Array<Object>} parentStack - the parent stack with full info (tag, attribs, loc)
 */

/**
 * OBSERVE-ONLY pre-order walk — no transform, no return contract.
 *
 * `walkAST` is a TRANSFORMER: it descends only when the callback RETURNS a node
 * (`undefined` prunes the subtree). Validators are observers — they push errors
 * and return nothing — so under `walkAST` they only ever saw the ROOT node and
 * every rule they contained was dead code (the audit's "validator needs testing"
 * finding, root-caused: 0/11 rules fired). Use this walker for reading a tree.
 *
 * The name says what it does: `observeAST` reads, `walkAST` rewrites (report item
 * 15). Renamed from `visitAST` so the two walkers are distinguishable at a call
 * site without reading the docstring.
 *
 * @param {Object} ast - The AST root
 * @param {WalkCallback} callback - Return value is ignored
 */
export function observeAST(ast: any, callback: any) {
  function visit(node: any, parentStack: any[] = []) {
    if (!node || typeof node !== 'object') return

    callback(node, parentStack)

    let nextStack = parentStack
    if ((node.type === 1 || node.type === 'element') && node.tag) {
      nextStack = [...parentStack, {
        tag: node.tag,
        attribs: node.props || node.attrs || [],
        loc: node.loc
      }]
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, nextStack)
    }
  }

  visit(ast)
}

/**
 * Pre-order AST walk — standard mode.
 * The callback runs before the children.
 * @param {Object} ast - The AST root
 * @param {WalkCallback} callback
 * @returns {Object} Modified AST
 */
export function walkAST(ast: any, callback: any) {
  function visit(node: any, parentStack: any[] = []) {
    if (!node) return null;

    const result = callback(node, parentStack);
    if (result === null || result === undefined) return null;
    
    // Use the transformed node
    const transformedNode = result;

    // Build a new stack with the full info
    let nextStack = parentStack;
    // Support both numeric type (1) and string type ('element')
    if ((transformedNode.type === 1 || transformedNode.type === 'element') && transformedNode.tag) { // Element node
      nextStack = [...parentStack, {
        tag: transformedNode.tag,
        attribs: transformedNode.props || transformedNode.attrs || [],
        loc: transformedNode.loc
      }];
    }

    if (Array.isArray(transformedNode.children)) {
      transformedNode.children = transformedNode.children.map((child: any) => visit(child, nextStack)).filter((c: any) => c !== null);
    }
    
    return transformedNode;
  }

  return visit(ast);
}

/**
 * Post-order AST walk — for optimizer phases.
 * The callback runs after the children.
 * Useful for constant folding and dead branch elimination where children
 * should be processed before parents.
 * @param {Object} ast - The AST root
 * @param {WalkCallback} callback
 * @returns {Object} Modified AST
 */
export function walkASTPostOrder(ast: any, callback: any) {
  function visit(node: any, parentStack: any[] = []) {
    if (!node) return null;

    let nextStack = parentStack;
    // Support both numeric type (1) and string type ('element')
    if ((node.type === 1 || node.type === 'element') && node.tag) {
      nextStack = [...parentStack, {
        tag: node.tag,
        attribs: node.props || node.attrs || [],
        loc: node.loc
      }];
    }

    // Process children first (post-order)
    if (Array.isArray(node.children)) {
      node.children = node.children.map((child: any) => visit(child, nextStack)).filter((c: any) => c !== null);
    }

    // Callback AFTER children are processed
    const result = callback(node, parentStack);
    return result === null || result === undefined ? null : result;
  }

  return visit(ast);
}
