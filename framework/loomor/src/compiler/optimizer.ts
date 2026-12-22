// Loomor Compiler Optimizer — compile-time AST optimization
// Performs: dead branch elimination and text merging — and nothing else, on purpose.
//
// WHAT IT NO LONGER DOES (2026-11-12). Two passes were removed because they were markers
// nothing produced or read, and the audit had already measured their value as zero
// (the audit matrix: the reference corpus holds 419 interpolations and ZERO
// foldable ones):
//
//   - `foldConstantExpressions` folded a text node when `node._constValue` was present, and
//     NOTHING in the pipeline ever set `_constValue`. Its guard was also a trap for a future
//     producer: it skipped only `state.`/`props.` deps, so a `computed.<x>` or `bridge.*` dep
//     would have been folded into a constant.
//   - `hoistStaticExpressions` set `_hoisted` on static text, and no reader ever existed.
//
// Constant folding stays a FUTURE WORK item in the optimizer's profile document — an expression
// evaluator is what it needs — because a hook that folds nothing is worse than the absence: a
// report can cite it as a real saving. Precedent: the unused `compiler/optimizer/` folder was
// deleted the same way, after measuring it.

import { walkAST, walkASTPostOrder } from './astWalker.js'

/**
 * Main optimizer entry point.
 * @param {object} ast - AST node
 * @param {object} [options] - Options (`merge: false` skips text merging)
 * @returns {object} Optimized AST
 */
export function optimizeAST(ast: any, options: any = {}) {
  let result = ast
  result = eliminateDeadBranches(result)
  if (options.merge !== false) result = mergeAdjacentEffects(result)
  return result
}

/**
 * Eliminate dead branches (<If is="{{ false }}">, etc.).
 * Uses post-order traversal so children are processed before parents.
 * @param {object} ast - AST node
 * @returns {object} AST with dead branches removed
 */
export function eliminateDeadBranches(ast: any) {
  return walkASTPostOrder(ast, (node: any, _stack: any) => {
    if (node.tag === 'If' && node.attrs?.is === 'false') {
      return null
    }
    return node
  })
}

/**
 * Merge adjacent text nodes.
 * @param {object} ast - AST node
 * @returns {object} AST with merged text
 */
export function mergeAdjacentEffects(ast: any) {
  return walkAST(ast, (node: any, _stack: any) => {
    if (!node.children?.length) return node
    const merged: any[] = []
    let buffer = ''
    // The merged run is a NEW node, so it would lose the authored position of the
    // text it replaced — and with it the update/source-map origin (row 61). Keep the
    // position of the FIRST run merged, exactly the line the author wrote.
    let origin: any = null
    const flush = () => {
      if (!buffer) return
      const text: any = { type: 'text', value: buffer, deps: [] as any[], children: [] as any[] }
      if (origin && Number.isFinite(origin.line)) {
        text.line = origin.line
        text.column = Number.isFinite(origin.column) ? origin.column : 0
      }
      merged.push(text)
      buffer = ''
      origin = null
    }
    for (const child of node.children) {
      if (child.type === 'text') {
        if (!buffer) origin = child
        buffer += child.value || ''
      } else {
        flush()
        merged.push(child)
      }
    }
    flush()
    node.children = merged
    return node
  })
}