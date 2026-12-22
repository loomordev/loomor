// Loomor Error Handler
// Formats and prints compiler errors.
// Requirement 6.

import { codedMessage } from './codedError.js'

/**
 * Format one validation error for the console.
 * @param {Object} error - A validation error
 * @param {string} sourceCode - Source text, used to print code context
 * @returns {string} The formatted error
 */
export function formatError(error: any, sourceCode = '') {
  const lines: any[] = []
  
  // Error heading, with its code
  lines.push(`\n❌ Error [${error.code}]: ${error.message}`)
  
  // File position
  if (error.file) {
    lines.push(`📁 File: ${error.file}`)
  }
  if (error.line > 0) {
    lines.push(`📍 Line ${error.line}, column ${error.column}`)
  }
  
  // Code context (2 lines before and after)
  if (sourceCode && error.line > 0) {
    const context = getCodeContext(sourceCode, error.line, 2)
    if (context) {
      lines.push('\n' + context)
    }
  }
  
  // Hint
  if (error.hint) {
    lines.push(`\n💡 Hint: ${error.hint}`)
  }
  
  // Documentation link
  if (error.docsUrl) {
    lines.push(`📖 Docs: ${error.docsUrl}`)
  }
  
  lines.push('') // Trailing blank line
  
  return lines.join('\n')
}

/**
 * Format several errors.
 * @param {Array<Object>} errors - The errors
 * @param {string} sourceCode - Source text
 * @returns {string} Every error, formatted
 */
export function formatErrors(errors: any, sourceCode = '') {
  if (!errors || errors.length === 0) {
    return ''
  }
  
  const lines: any[] = []
  
  // Header
  lines.push('\n╔══════════════════════════════════════════════════════════════╗')
  lines.push(`║  Compilation failed - ${errors.length} error(s) found`)
  lines.push('╚══════════════════════════════════════════════════════════════╝')
  
  // Format each error
  for (const error of errors) {
    lines.push(formatError(error, sourceCode))
  }
  
  return lines.join('\n')
}

/**
 * Was this failure the JavaScript engine running out of STACK?
 *
 * A stack overflow is a LIMIT, not a defect in the source's grammar — and the compiler
 * used to report it as whichever rule happened to catch it: `assertGeneratedModule`
 * blamed authored text for reaching a template literal unescaped, and the SSR module
 * reader told the author their `<Script>` was not JavaScript or TypeScript. Both sentences
 * are about the wrong cause, and a project that hit the limit (a 387-level `<For>` tree, a
 * 300-deep literal inside `<Script>`) had no address to look at — the reader was told to
 * hunt an escaping bug that did not exist (project F35).
 *
 * V8, JSC and SpiderMonkey all word it differently, so the predicate reads the message the
 * engines actually raise rather than the error's class alone: Babel wraps a `RangeError`
 * from its own parser in plain objects on some paths.
 *
 * @param error - The thrown value
 * @returns Whether the engine ran out of stack
 */
export function isStackOverflow(error: any): boolean {
  if (!error) return false
  const message = String(error.message ?? error)
  return /maximum call stack size exceeded/i.test(message)
    || /too much recursion/i.test(message)
    || /stack size exceeded/i.test(message)
    || (/RangeError/.test(String(error.name || '')) && /stack/i.test(message))
}

/** Elements the HTML parser never nests (so a `<br>` is not a level). @private */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
])

/**
 * The deepest element nesting a template reaches, counted iteratively.
 *
 * Iterative on purpose: this answers a question ABOUT a stack overflow, so it must not be
 * the thing that overflows. The tag pattern skips attributes (quoted runs are consumed
 * whole), a self-closing tag and a void element contribute no level, and a stray close tag
 * is clamped at zero — an approximate depth is all a diagnostic needs, and an exact one
 * would need the parser this failure could not run.
 * @private
 */
function markupNesting(template: string): number {
  let depth = 0
  let deepest = 0
  for (const match of template.matchAll(/<(\/?)([A-Za-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)) {
    const closing = match[1] === '/'
    const name = match[2].toLowerCase()
    const selfClosing = /\/\s*$/.test(match[3] || '')
    if (closing) {
      if (depth > 0) depth -= 1
      continue
    }
    if (selfClosing || VOID_ELEMENTS.has(name)) continue
    depth += 1
    if (depth > deepest) deepest = depth
  }
  return deepest
}

/**
 * The deepest bracket run one expression of a script reaches, counted iteratively.
 *
 * Comments are dropped and every string body (quotes or backticks) is blanked in place, so
 * a `{` in prose is not a level. Blanking a template literal WHOLE is the conservative half
 * of the trade: an `${...}` inside it is not counted, and the measurement only has to be
 * good enough to name an address — never to be the exact depth the parser reached.
 * @private
 */
function expressionNesting(script: string): number {
  const text = script
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, ' ')
  let depth = 0
  let deepest = 0
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
      if (depth > deepest) deepest = depth
    } else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) {
      depth -= 1
    }
  }
  return deepest
}

/**
 * Say HOW deep the source that could not be read is, in the unit that was measured.
 *
 * The wording is the point: "the template nests 412 element levels deep" is an address an
 * author can act on; "Maximum call stack size exceeded" is not. Neither number is a
 * framework LIMIT — the ceiling belongs to the engine and the machine — so the sentence
 * reports what was measured and never promises a budget.
 *
 * @param template - The template text
 * @param script - The `<Script>` text, when the caller has it
 * @returns One sentence naming the measured depth
 */
export function nestingDetail(template: any, script: any): string {
  const markup = markupNesting(String(template || ''))
  const expression = expressionNesting(String(script || ''))
  if (markup === 0 && expression === 0) return 'the source nests too deeply to measure'
  const levels = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'} deep`
  if (markup >= expression) return `the template nests ${levels(markup, 'element level')}`
  return `one <Script> expression nests ${levels(expression, 'bracket')}`
}

/**
 * Refuse a compile the engine could not finish, as the nesting limit it is.
 *
 * This is the ONE conversion every raise site shares, so the sentence, the code and the
 * formatted block cannot drift between the generated-module reader, the SSR module reader
 * and the pipeline's own guard.
 *
 * @param error - The stack overflow that was caught
 * @param [context.file] - The file to name (and the block's `File:` line)
 * @param [context.island] - The island to name when there is no file
 * @param [context.detail] - The measured depth sentence (`nestingDetail`)
 * @returns The error to throw: `.code`, `.cause`, `.validationErrors` and `.formattedOutput`
 */
export function nestingFailure(
  error: any,
  context: { file?: string; island?: string; detail?: string } = {},
): Error {
  const where = context.file || (context.island ? `island '${context.island}'` : 'the island')
  const detail = context.detail || 'the source nests too deeply to measure'
  const message = codedMessage('E_COMPILE_NESTING_DEPTH', { where, detail })
  const record = { code: 'E_COMPILE_NESTING_DEPTH', message, file: context.file }
  const thrown = new Error(message) as Error & {
    code?: string
    cause?: unknown
    validationErrors?: unknown[]
    formattedOutput?: string
  }
  thrown.code = 'E_COMPILE_NESTING_DEPTH'
  thrown.cause = error
  thrown.validationErrors = [record]
  thrown.formattedOutput = formatErrors([record])
  return thrown
}

/**
 * What any reader of a thrown error prints for it: the error's own message, and the
 * formatted block when the failure came from the compiler.
 *
 * The block is the whole point. `validationFailure` (compiler/index.ts) and the scan's
 * own throws put a summary message on the error — `Validation failed with 1 error(s)`,
 * which names no code, no file and no line — and the block `formatErrors` built beside
 * it is the only thing that says WHICH rule broke and WHERE. `loomor build` spent it;
 * `doctor`'s render pass and `loomor dev` did not, so one project saw the file, the line
 * and the caret in one command and a bare summary in the other two (project 09 F3).
 *
 * A non-compiler error keeps what its caller prefers: its `message` by default, its full
 * `stack` when `stack: true` (the dev server, whose reader has a terminal and wants the
 * frame list; a CLI command wants one line).
 *
 * @param error - The thrown value
 * @param [options.stack=false] - Fall back to `error.stack` for a non-compiler error
 * @returns The text to print
 */
export function failureReport(error: any, options: { stack?: boolean } = {}): string {
  const formatted = typeof error?.formattedOutput === 'string' ? error.formattedOutput.trim() : ''
  const block = formatted
    || (Array.isArray(error?.validationErrors) && error.validationErrors.length > 0
      ? formatErrors(error.validationErrors).trim()
      : '')
  if (block) return `${error?.message ? `${error.message}\n\n` : ''}${block}`
  if (options.stack) return String(error?.stack || error?.message || error)
  return String(error?.message ?? error)
}

/**
 * The code context around one line.
 * @param {string} sourceCode - Full source text
 * @param {number} lineNumber - Line number (1-indexed)
 * @param {number} contextLines - Lines before and after
 * @returns {string} The formatted context
 */
export function getCodeContext(sourceCode: any, lineNumber: any, contextLines = 2) {
  const lines = sourceCode.split('\n')
  
  // Compute the range
  const start = Math.max(0, lineNumber - contextLines - 1)
  const end = Math.min(lines.length, lineNumber + contextLines)
  
  const contextParts: any[] = []
  
  for (let i = start; i < end; i++) {
    const currentLineNum = i + 1
    const isErrorLine = currentLineNum === lineNumber
    
    // Prefix
    const prefix = isErrorLine ? '→ ' : '  '
    const lineNumStr = String(currentLineNum).padStart(4, ' ')
    
    // Line
    const lineContent = lines[i] || ''
    
    contextParts.push(`${prefix}${lineNumStr} | ${lineContent}`)
  }
  
  return contextParts.join('\n')
}

/**
 * Print one error to the console.
 * @param {Object} error - The error
 * @param {string} sourceCode - Source text
 */
export function logError(error: any, sourceCode = '') {
  console.error(formatError(error, sourceCode))
}

/**
 * Print several errors to the console.
 * @param {Array<Object>} errors - The errors
 * @param {string} sourceCode - Source text
 */
export function logErrors(errors: any, sourceCode = '') {
  if (!errors || errors.length === 0) return
  
  console.error(formatErrors(errors, sourceCode))
}

/**
 * Group errors by their code.
 * @param {Array<Object>} errors - The errors
 * @returns {Object} Errors grouped by code
 */
export function groupErrorsByCode(errors: any) {
  const groups: Record<string, any> = {}
  
  for (const error of errors) {
    const code = error.code || 'UNKNOWN'
    if (!groups[code]) {
      groups[code] = []
    }
    groups[code].push(error)
  }
  
  return groups
}

/**
 * Build a summary of the errors.
 * @param {Array<Object>} errors - The errors
 * @returns {string} The summary
 */
export function summarizeErrors(errors: any) {
  if (!errors || errors.length === 0) {
    return '✅ No errors found'
  }
  
  const groups = groupErrorsByCode(errors)
  const lines: any[] = []
  
  lines.push(`\n📊 Error summary (${errors.length}):`)
  
  for (const [code, codeErrors] of Object.entries<any>(groups)) {
    lines.push(`  • ${code}: ${codeErrors.length}`)
  }
  
  return lines.join('\n')
}

/**
 * @typedef {Object} FormattedError
 * @property {string} code - Error code
 * @property {string} message - Error message
 * @property {string} hint - Hint
 * @property {string|null} file - File path
 * @property {number} line - Line number
 * @property {number} column - Column number
 * @property {string} [docsUrl] - Documentation link
 */
