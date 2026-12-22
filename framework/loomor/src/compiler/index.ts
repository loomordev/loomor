// Loomor Compiler — Unified Export
// Pipeline: parse → transform → optimize → generate → emit

import { parseTemplate, parseFileBlocks, parsePageMetadata } from './parser.js'
import { markerFailure, readIslandSettings } from './markerAttrs.js'
import { extractIslandConfig } from './codegen-script.js'
import { generateFineGrainedCode } from './codegen-fine-grained.js'
import { generateSSRFunction } from './codegen-ssr.js'
import { expandCabins } from './expand-cabins.js'
import { applyConstTags } from './const-tags.js'
import { awaitStateDefaults, lowerTags, withFormWriter, wrapLoopItemRoots } from './lower-tags.js'
import { analyzeBindings } from './binding-analyzer.js'
import { trackReferences } from './reference-tracker.js'
// import { validateASTStrict } from './validator.js' // Removed - replaced by new validators
import { createExtensionHost, defineExtension, ExtensionHost, EXTENSION_API_VERSION } from './extensions.js'
import { generateProjectTypes, islandDeclaration, bridgeDeclaration } from './typegen.js'
import { optimizeAST, eliminateDeadBranches, mergeAdjacentEffects } from './optimizer.js'
import { walkAST } from './astWalker.js'
import { emitIsland } from './emitter.js'
import { SourceMapBuilder, inlineSourceMapComment, verifyLineMap, type SourceMapV3 } from './sourceMap.js'
import { scanProject, readManifest, bridgeIdsInSource, bridgeDeclarationsInSource } from './scan.js'
import { routeSegmentsForPage, pageRoute, pagePattern, pageParams, routeRulesOf } from './route-map.js'
import { renderPageHTML, pageMarkers } from './ssrPage.js'
import { applyLayouts, layoutFile, LAYOUT_ATTRS, layoutDirsFor } from './layouts.js'
import { checkPageWiring, checkProjectWiring, loadEntryWiring, logWiringProblems } from './wiringCheck.js'
import {
  pageEntryRefs, declaredBridges, entrySpecsForProject, entrySpecForFeature, generateEntrySource,
} from './entryGenerator.js'

// New: Transformer and Validator (T1-T7)
import { extractComponents, analyzeDependencies } from './transformer.js'
import {
  checkIslandControlFlow, 
  checkDeclarationSiteNesting,
  checkLdtStructure,
  checkMotionStructure,
  checkTagCatalog,
  checkAttributeValues,
  checkFragmentUsage, 
  checkCabinBridgeAccess, 
  checkCabinIslandAccess,
  checkSandboxBridgeAccess,
  checkSandboxRules,
  checkIslandTargetAttrs,
  checkReservedAttrs,
  checkImageAttrs,
  checkFormAttrs,
  checkRecordlessBridgeReads,
  checkFormTagAttrs,
  ISLAND_TARGET_ATTR,
  checkDefineIsland,
  checkDualRoot
} from './validator.js'
import { AUTHOR_ATTRS, COMPILER_ATTRS, MARKER_ATTRS } from './markerAttrs.js'
import { buildMotionIR } from './motion.js'
import { buildImportMap, importMapScript, declaredPackages } from './importMap.js'
import { failureReport, formatErrors, logErrors, summarizeErrors, isStackOverflow, nestingDetail, nestingFailure } from './errorHandler.js'
import { codedMessage } from './codedError.js'
import { parse as parseModule } from '@babel/parser'

// Script extraction (the island's <Script> block → config + deps)
export { stripTypeScript } from './codegen-script.js'

// Re-export all public APIs
export {
  parseTemplate, parseFileBlocks, parsePageMetadata,
  scanProject, readManifest, bridgeIdsInSource, bridgeDeclarationsInSource,
  // The page→URL rule — one answer for the scan and the router
  routeSegmentsForPage, pageRoute, pagePattern, pageParams, routeRulesOf,
  renderPageHTML, pageMarkers,
  // Shared layout: the head/header/footer a project states once (LAYOUT_ATTRS)
  applyLayouts, layoutFile, LAYOUT_ATTRS, layoutDirsFor,
  // Dead-page detection: the manifest is the expected wiring, the entry the actual one
  checkPageWiring, checkProjectWiring, loadEntryWiring, logWiringProblems,
  // The compiler-written default entry (Remix model; hand-written file overrides)
  pageEntryRefs, declaredBridges, entrySpecsForProject, entrySpecForFeature, generateEntrySource,
  extractIslandConfig,
  generateFineGrainedCode,
  // validateASTStrict, // Removed - replaced by new validators
  // Public compiler extensions (row 59): a versioned, read-only hook surface.
  defineExtension, createExtensionHost, ExtensionHost, EXTENSION_API_VERSION,
  generateProjectTypes, islandDeclaration, bridgeDeclaration,
  // Source maps (row 61): the v3 generator and the inline comment the dev server uses.
  SourceMapBuilder, inlineSourceMapComment,
  optimizeAST, eliminateDeadBranches, mergeAdjacentEffects,
  walkAST,
  emitIsland,
  // New: Transformer and Validator (T1-T7)
  extractComponents, analyzeDependencies,
  checkIslandControlFlow, checkFragmentUsage, checkCabinBridgeAccess, checkCabinIslandAccess,
  checkSandboxBridgeAccess, checkSandboxRules, checkIslandTargetAttrs, ISLAND_TARGET_ATTR,
  checkReservedAttrs, checkImageAttrs, checkFormAttrs, checkFormTagAttrs,
  checkRecordlessBridgeReads,
  MARKER_ATTRS, COMPILER_ATTRS, AUTHOR_ATTRS,
  checkDefineIsland, checkDualRoot, checkMotionStructure,
  // Motion DSL: the IR builder the SSR marker reads from
  buildMotionIR,
  // Bare npm specifiers an island imports → the page's import map
  buildImportMap, importMapScript, declaredPackages,
  formatErrors, logErrors, summarizeErrors,
  // The ONE report a caller prints for a thrown error: its message, plus the compiler's
  // own formatted block when the failure is a compiler failure (project 09 F3).
  failureReport
}

/**
 * Turn a list of validation-shaped records into the error the pipeline throws.
 * Both the grammar pass and the Motion IR pass (which reports target/id errors)
 * surface through this one shape, so a caller reads `validationErrors` the same way
 * no matter which pass refused the file.
 * @private
 */
function validationFailure(errors: any[], template: any, options: any = {}) {
  // Node lines are counted from the start of the TEMPLATE string, while the number a
  // reader needs is the one their editor shows. `templateLine` is the file line the
  // template's first authored character sits on — the same offset `buildSourceMap` uses,
  // and for the same reason. Without it a report said `Line 3` for a tag written on line
  // 12, and the code frame under it was drawn from the template text rather than the file,
  // so the caret pointed at the wrong line of the wrong text.
  const offset = Number.isFinite(options.templateLine) ? options.templateLine - 1 : 0
  for (const error of errors) {
    if (offset > 0 && Number.isFinite(error.line) && error.line > 0) error.line += offset
    if (options.filePath && !error.file) error.file = options.filePath
  }
  const formattedOutput = formatErrors(errors, options.sourceText || template)
  const error = new Error(`Validation failed with ${errors.length} error(s)`) as Error & {
    validationErrors?: unknown[]
    formattedOutput?: unknown
  }
  error.validationErrors = errors
  error.formattedOutput = formattedOutput
  return error
}

/**
 * Prove the module the compiler just generated is JAVASCRIPT, before a host ships it.
 *
 * `compile ok` and `render ok` both pass over a module the browser cannot parse: the
 * compile pass builds the string, the render pass runs the SSR module, and nothing in the
 * tree asks a parser about the CLIENT module — so the tree is green and the page answers
 * 500 the moment a browser fetches `/islands/bundles/<x>.mjs` (`SyntaxError` in a console
 * nobody reads in CI). A project measured exactly that: one backtick in the text around an
 * interpolation ended the template literal `compileExpression` built (loomor-katibeh F17).
 *
 * The literal chunks are escaped now (`mustache.ts :: templateLiteralOf`), and this check is
 * what makes the NEXT defect of that family a compile failure that names the island and the
 * line — an output-shape bug must never be reported by a browser.
 *
 * The parse is one `@babel/parser` pass over one module, and every host compiles once per
 * file (build once, `doctor` once, `serve`/`dev` behind `renderCache`'s mtime key), so it
 * costs a few milliseconds per island rather than per request.
 *
 * Exported for its own lock: the day a generator defect reappears, the code, the island
 * name and the parse position have to be right BEFORE a project meets them, and a test
 * can only assert that through this entry point.
 *
 * @param code - the module text the generator produced
 * @param [options.name] - the island the failure names
 * @throws {Error} `E_COMPILE_GENERATED_MODULE`, carrying `.code` and the parser error as `cause`
 */
export function assertGeneratedModule(code: any, options: any = {}) {
  const text = String(code ?? '')
  if (!text) return
  try {
    parseModule(text, { sourceType: 'module', plugins: ['jsx'] })
  } catch (error: any) {
    // A STACK OVERFLOW is not evidence about escaping: the parser ran out of stack on a
    // module nested past what it can read, and blaming authored text sent the author
    // hunting a bug that is not there (project F35 — a 387-level `<For>` tree). It is the
    // nesting limit, and it has its own code (E_COMPILE_NESTING_DEPTH).
    if (isStackOverflow(error)) {
      throw nestingFailure(error, {
        file: options.filePath,
        island: options.name,
        // Measured HERE, not on every compile: a healthy build pays nothing for it.
        detail: options.nesting
          || (options.template === undefined ? undefined : nestingDetail(options.template, options.script)),
      })
    }
    // The parser's own message ends with `(line:column)`, which the catalogue sentence
    // already spells out — keep the reason and drop the double position.
    const reason = String(error?.message || error).replace(/\s*\(\d+:\d+\)\s*$/, '')
    const where = error?.loc
      ? ` (generated line ${error.loc.line}, column ${error.loc.column + 1})`
      : ''
    const message = codedMessage('E_COMPILE_GENERATED_MODULE', {
      island: options.name || 'Island',
      where,
      reason,
    })
    const thrown = new Error(message) as Error & {
      code?: string
      cause?: unknown
      formattedOutput?: string
    }
    thrown.code = 'E_COMPILE_GENERATED_MODULE'
    thrown.cause = error
    // The code has to reach the reader in EVERY host (`loomor build` prints the failure
    // through `failureReport`, which prefers this block), not only where a caller happens
    // to prefix `error.code` — a catalogued code nobody can quote is not a code.
    thrown.formattedOutput = formatErrors([{
      code: 'E_COMPILE_GENERATED_MODULE',
      message,
      file: options.filePath,
    }])
    throw thrown
  }
}

/**
 * Compile Pipeline — one-stop compilation from LDT template to output.
 * Pipeline: Parse → Transform → Validate → Optimize → Generate → Emit
 * @param {string} template - Template HTML (not full .loomor file)
 * @param {object} [options]
 * @param {boolean} [options.optimize=true] - Enable compile-time optimization
 * @param {string} [options.mode='ssr'] - Rendering mode
 * @param {string} [options.name] - Island name (required if emit=true)
 * @param {boolean} [options.emit=false] - Emit compiled file
 * @param {object} [options.code] - Code generator options
 * @param {string} [options.script] - Script content for validation
 * @param {string} [options.filePath] - File path for error reporting
 * @param {boolean} [options.skipValidation=false] - Skip validation (for testing)
 * @param {boolean} [options.fineGrained=true] - Use fine-grained reactivity (NEW!)
 * @returns {object|string} AST with metadata, or emitted output
 */
/** What `compilePipeline` hands back: the walked AST plus the generated code. */
export interface CompileResult {
  ast: any
  /** The generated render source (island body, not a module). */
  code: any
  /** Page mode the pipeline settled on (`ssr` | `csr` | `ssg` | ...). */
  mode: string
  metadata: { components: any; dependencies: any }
  /**
   * Standard v3 source map for `code` (row 61), or null when the caller did not ask
   * (`options.sourcemap`) or no emitted line had an authored origin.
   */
  map?: SourceMapV3 | null
  /**
   * Non-fatal findings from the compile (e.g. `<Image>` without `alt`), each shaped
   * like a validation error. The host logs them; nothing here failed the compile.
   */
  warnings?: any[]
}

/**
 * Turn recorded `generated line → authored node` pairs into a v3 map.
 *
 * `templateLine` is the file line of the template's first authored character: the
 * parser counts nodes from the start of the TEMPLATE string, while the map must
 * point into the `.loomor` file the editor has open.
 * @private
 */
function buildSourceMap(entries: any[], options: any): SourceMapV3 | null {
  if (!entries || entries.length === 0) return null
  const offset = Number.isFinite(options.templateLine) ? options.templateLine - 1 : 0
  const builder = new SourceMapBuilder({
    sourceName: options.sourceFile || options.filePath || 'template.loomor',
    sourceText: options.sourceText ?? options.template ?? null,
    file: options.fileName,
  })
  for (const entry of entries) {
    builder.addMapping(entry.line, entry.sourceLine + offset, entry.sourceColumn)
  }
  return builder.size > 0 ? builder.toJSON() : null
}

/**
 * The pipeline itself. `compilePipeline` below is its guarded door — the split exists so
 * one `try` can name a stack overflow as the nesting limit without indenting every pass.
 * @private
 */
function compilePipelineInner(template: any, options: any = {}): CompileResult {
  const extensions = createExtensionHost(options.extensions)
  const pageMeta = parsePageMetadata(template)
  // Non-fatal compile findings land here and travel with the result: a warning that
  // only reached `console` could not be asserted, and one that threw would make a
  // decorative image unbuildable. The host (dev, build) logs them once per compile.
  const warnings: any[] = []

  // Parse LDT → AST. The file travels into the parse so a template the parser cannot
  // read is refused with the file, the line and the offending text, instead of a render
  // error later (`parser.ts :: parseTemplate` — a syntax error is a compile failure).
  let ast: any = parseTemplate(template, { file: options.sourceFile || options.filePath })

  // Inject page mode
  ast._pageMode = options.mode || pageMeta.mode || 'ssr'
  ast._pageTTL = pageMeta.ttl

  // NEW: Transform — Extract components and analyze dependencies
  const componentMetadata = extractComponents(ast)
  const dependencyMetadata = analyzeDependencies(ast, options.script || '')
  
  // Attach metadata to AST
  ast._components = componentMetadata
  ast._dependencies = dependencyMetadata

  // One analysis event per island/cabin. It runs after the compiler's own
  // analysis and before lowering, so a tool sees the author's tree (the same
  // boundary the validators use) and the components/dependencies the compiler
  // actually derived — not a second, approximate analysis.
  const analyzedConfig = extractIslandConfig(options.script || '')
  extensions.run('onIslandAnalyzed', {
    name: options.name || 'Island',
    source: template,
    script: options.script || '',
    config: analyzedConfig.config,
    metadata: { components: componentMetadata, dependencies: dependencyMetadata },
    filePath: options.filePath,
  })

  // NEW: Validate — Run all validation rules
  if (!options.skipValidation) {
    const validationErrors: any[] = []
    
    // Run all validators
    validationErrors.push(...checkIslandControlFlow(ast))
    // the rules that need the AUTHOR's tree: declaration-site
    // nesting, misplaced flow/arm tags, and the closed tag catalog. They run before
    // expandCabins so a Cabin-using island is judged on what it wrote, not on what
    // the pre-pass flattened ("the validators must see the author's own template").
    validationErrors.push(...checkDeclarationSiteNesting(ast))
    // `isCabin` is the one context a rule needs and cannot see in the tree: a cabin's
    // bare template names are its CALL SITE's props (substituted after validation), so the key rule's "nothing declares this" reading does not hold there.
    // The script travels in for one rule only: a `<For>` row's expression is compiled to the
    // row's own `new Function` evaluator, so a `<Script>` import read inside a row is refused
    // here rather than left to a `ReferenceError` the browser swallows (validator ::
    // `rowImportReads`).
    validationErrors.push(...checkLdtStructure(ast, { isCabin: options.isCabin === true, script: options.script || '' }))
    // the Motion DSL grammar. Target RESOLUTION is not here: it needs
    // the expanded/lowered tree and runs in compiler/motion.ts.
    validationErrors.push(...checkMotionStructure(ast))
    // The cabin names in scope, so an unknown PascalCase tag that IS one of them can say
    // so and name the call shape (project 09 F6). A resolver-resolved cabin is not here —
    // the hint then stays generic rather than wrong.
    // The case-only near-miss is a WARNING for a lowercase spelling (author HTML under the
    // catalogue's rule, F19) and an error for a mixed/uppercase one — both name the tag.
    validationErrors.push(...checkTagCatalog(ast, { cabins: Object.keys(options.cabins || {}), warnings }))
    validationErrors.push(...checkFragmentUsage(ast))
    validationErrors.push(...checkDualRoot({ rootConflict: options.rootConflict }))
    
    if (options.script) {
      // The file kind comes from the parsed root block (Island vs Cabin) — a
      // template that merely USES <Cabin> is still an island.
      validationErrors.push(...checkCabinBridgeAccess(ast, options.script, { isCabin: options.isCabin }))
      validationErrors.push(...checkSandboxBridgeAccess(ast, options.script))
      validationErrors.push(...checkDefineIsland(options.script))
    }
    
    validationErrors.push(...checkCabinIslandAccess(ast))
    // the capsule's own rules, run on the AUTHOR's tree (before
    // lowering turns <Sandbox> into its host element).
    validationErrors.push(...checkSandboxRules(ast))
    
    // Add file path to errors
    if (options.filePath) {
      for (const error of validationErrors) {
        error.file = options.filePath
      }
    }
    
    // If validation errors exist, throw
    if (validationErrors.length > 0) {
      throw validationFailure(validationErrors, template, options)
    }
  }

  // Cabin inlining: `<Cabin>` is a compile-time include, indirectly
  // of a runtime registry. It runs AFTER validation (the validators must see the
  // author's own template) and BEFORE analysis/codegen, so SSR and the client walk
  // one flat tree and their ref handles / loop anchors / item stamps line up.
  ast = expandCabins(ast, { cabins: options.cabins, cabinResolver: options.cabinResolver })

  // Attribute spelling runs HERE, on the EXPANDED tree and only here: a cabin body is
  // inlined by the line above, i.e. AFTER the author's-tree pass, so it was the one
  // region no validator ever saw — which is how `data-cabin-card="{{ product.id }}"`
  // shipped while the same shape was refused in an island. One pass over the flattened
  // tree covers both, exactly once, and leaves every lowering path free
  // of the `stripMustache` copies that used to paper over the gap.
  if (!options.skipValidation) {
    // An island's own observ name is judged here for the same reason:
    // a cabin body carries them too, and the value lands inside a CSS attribute
    // selector, so a binding, an empty value or a quote must fail loudly.
    // The namespace has two owners: a template may name a target, not an element handle
    // the reconciler writes and reads back.
    const reservedErrors = checkReservedAttrs(ast)
    if (reservedErrors.length > 0) {
      if (options.filePath) {
        for (const error of reservedErrors) error.file = options.filePath
      }
      throw validationFailure(reservedErrors, template, options)
    }

    const observErrors = checkIslandTargetAttrs(ast)
    if (observErrors.length > 0) {
      if (options.filePath) {
        for (const error of observErrors) error.file = options.filePath
      }
      throw validationFailure(observErrors, template, options)
    }

    const attributeErrors = checkAttributeValues(ast)
    if (attributeErrors.length > 0) {
      if (options.filePath) {
        for (const error of attributeErrors) error.file = options.filePath
      }
      throw validationFailure(attributeErrors, template, options)
    }

    // `<Image>` before lowering: the tag is gone afterwards, and its two required
    // facts are about the tag, not about the `<img>` it becomes.
    // A form that posts to a page route has no route to reach: the compiler says it
    // once instead of letting the author discover a 404 at submit time.
    checkFormAttrs(ast, warnings)

    // A template that reads a home declared `record: 'none'` paints one arm on the
    // server (no snapshot exists) and another in the browser (its declared `state`
    // does) unless the default IS the empty paint. Only a host that knows the project's
    // homes can answer (`options.recordlessHomes` — the dev server passes them from the
    // live bridges' own `defaults()`), so a compile with no map warns about nothing.
    checkRecordlessBridgeReads(template, options.recordlessHomes, warnings)

    // `<Form>`/`<Field>` have their own vocabulary, and lowering is
    // what turns them into a `<form>`/`<input>` — so their rules run here, on the tags
    // the author wrote, exactly like `<Image>`'s dimensions do.
    const formTagErrors = checkFormTagAttrs(ast, options.script || '')
    if (formTagErrors.length > 0) {
      if (options.filePath) {
        for (const error of formTagErrors) error.file = options.filePath
      }
      throw validationFailure(formTagErrors, template, options)
    }

    const imageErrors = checkImageAttrs(ast, warnings)
    if (imageErrors.length > 0) {
      if (options.filePath) {
        for (const error of imageErrors) error.file = options.filePath
      }
      throw validationFailure(imageErrors, template, options)
    }
    if (options.filePath) {
      for (const warning of warnings) warning.file = options.filePath
    }
  }

  // `<Const>`: a name for an expression at its point of use. It runs
  // HERE — after `<Cabin>` expansion (so a declaration inside a cabin body is judged in
  // the tree that renders) and before lowering/codegen, which then never see the tag:
  // no node, no anchor, no state key, nothing to serialize. Every read inside the
  // declaration's scope is replaced by the expression, so SSR, mount, the update
  // registry and the item applier inherit one mechanism instead of a second one.
  const constTags = applyConstTags(ast)
  if (constTags.errors.length > 0 && !options.skipValidation) {
    if (options.filePath) {
      for (const error of constTags.errors) error.file = options.filePath
    }
    throw validationFailure(constTags.errors, template, options)
  }

  // Tag lowering: `<Switch>` → an `<If>` chain, `<Await>` → the arm
  // branches over a status key, `<Text>` → a text run, `<Image>` → a planned
  // `<img>`. The platform owns ONE conditional primitive and ONE text run, so a
  // declarative tag that means "a different shape of the same thing" lowers onto
  // them instead of teaching SSR, mount, hydration and the update registry a
  // second implementation. It runs after expandCabins (the lowered arms are then
  // flat) and after validation (the validators see the author's own tags).
  const lowering = lowerTags(ast, { name: options.name })
  // Multi-root <For> items get ONE synthetic root (display: contents) so the
  // client's single-element reconciler can render everything SSR renders —
  // without it, every root sibling after the first silently vanished on
  // hydration (the Breadcrumb separator; caught by the parity guard).
  ast = wrapLoopItemRoots(ast)
  ast._awaits = lowering.awaits
  ast._awaitState = awaitStateDefaults(lowering.awaits)

  // Optimize
  if (options.optimize !== false) {
    ast = optimizeAST(ast, options.optimizerOptions)
  }
  // Lowering metadata is not part of the tree the optimizer rewrites: re-attach it
  // (the `<Await>` sources and their synthetic status defaults drive codegen).
  ast._awaits = lowering.awaits
  ast._awaitState = awaitStateDefaults(lowering.awaits)

  // SSG optimization: strip runtime code
  if (ast && ast._pageMode && ast._pageMode === 'ssg' && options.ssgOptimize !== false) {
    ast = stripRuntime(ast)
  }

  // Motion DSL (steps 4–5): resolve each <Motion> target against the
  // tree that will actually render, embed the MotionIR on the target element and
  // remove the four compile-time markers. Running it HERE — after cabin expansion,
  // lowering and optimization, before both generators — means no later rewrite can
  // drop or clone a stamped element, and SSR + the client walk one tree (the src-3 divergence this phase exists to prevent). Phase 1 embeds the
  // IR only; nothing executes it.
  const motion = buildMotionIR(ast)
  // The generated client needs to know whether to import/init the runtime at all;
  // the IRs themselves travel in the markup (data-motion), not in this list.
  ast._motionIRs = motion.motions
  if (motion.errors.length > 0) {
    if (options.filePath) {
      for (const error of motion.errors) error.file = options.filePath
    }
    throw validationFailure(motion.errors, template, options)
  }

  // Validate (old validator removed - now using new validators above)
  // validateASTStrict(ast)

  // Generate code - NEW: Use fine-grained if enabled
  let result
  let sourceMap: SourceMapV3 | null = null
  const pageMode = ast._pageMode || 'ssr' // Default to 'ssr' if not set
  
  /** A non-static prop schema is an authoring error, never silently dropped. @private */
  const assertPropsSchema = (config: any) => {
    const errors = config?.propsSchemaErrors || []
    if (errors.length > 0) {
      throw new Error(`[Loomor] island '${options.name || 'unnamed'}': ${errors.join('; ')}`)
    }
  }

  if (options.target === 'ssr' && options.fineGrained !== false) {
    // Fine-grained SSR (NEW!).
    const config = extractIslandConfig(options.script || '')
    assertPropsSchema(config.config)
    // `<Field>` binds its writer by name, so the config the generator prints must
    // carry it — on BOTH targets, or a server-rendered field and a client-rendered
    // one would come from two different handler tables.
    const islandConfig = withFormWriter(config.config, lowering.fields)
    const bindingMetadata = analyzeBindings(ast, options.script || '', { validate: true })
    const refMap = trackReferences(ast, bindingMetadata)

    result = generateSSRFunction(ast, refMap, bindingMetadata, islandConfig, {
      name: options.name,
      staticShell: options.staticShell,
    })
  } else if (options.fineGrained !== false) {
    // Fine-grained CSR (CURRENT DEFAULT)
    const config = extractIslandConfig(options.script || '')
    assertPropsSchema(config.config)
    const islandConfig = withFormWriter(config.config, lowering.fields)
    // `lineMap` is filled only when a map was requested: recording positions costs
    // work on every line, and a compile that will not ship a map has no use for it.
    const lineMap: any[] = []
    result = generateFineGrainedCode(
      ast,
      options.script || '',
      islandConfig,
      options.name || 'Island',
      {
        staticShell: options.staticShell,
        lineMap: options.sourcemap ? lineMap : null,
        // Script bodies: the authored lines of every printed handler/method/computed,
        // and the two offsets that turn a script-relative line into a map entry.
        fnLines: config.fnLines,
        scriptLine: options.scriptLine,
        templateLine: options.templateLine,
      }
    )
    // Self-check BEFORE the map is serialized: every recorded entry is compared
    // against the real authored file text it claims to describe, so a mapping
    // derived from the wrong node fails HERE instead of opening the wrong line in
    // an editor (row 61). It runs only when a map was requested — a compile that
    // ships no map has no claim to verify.
    if (options.sourcemap) {
      const problems = verifyLineMap(lineMap, {
        code: String(result),
        authoredText: options.sourceText ?? template,
        offset: Number.isFinite(options.templateLine) ? options.templateLine - 1 : 0,
      })
      if (problems.length > 0) {
        const where = options.sourceFile || options.filePath || options.name || 'island'
        throw new Error(
          `[loomor] source map self-check failed for ${where} (row 61):\n  - ${problems.join('\n  - ')}`
        )
      }
    }
    sourceMap = buildSourceMap(lineMap, { ...options, template: template })
  } else {
    // The coarse-grained generator was REMOVED (docs/reviews/11 §5.3): the
    // fine-grained path is the only one. A caller that explicitly asks for the old
    // generator gets a named error instead of a silent downgrade — an artifact
    // nobody else compiles is how a build and a dev server drift apart.
    throw new Error('[loomor] the coarse-grained code generator was removed; the fine-grained generator is the only path (docs/reviews/11)')
  }

  // A module that does not parse is not a page that is slow or wrong: it is a page that
  // answers 500 on its first island request while every gate in the tree says healthy
  // (loomor-katibeh F17). One parse here is what turns that silence into a compile
  // failure naming the island.
  assertGeneratedModule(result, {
    name: options.name || 'Island',
    filePath: options.filePath || options.sourceFile,
    // The source travels with the check, so a stack overflow can say HOW DEEP it is:
    // "Maximum call stack size exceeded" names no address (project F35).
    template,
    script: options.script,
  })

  // One compile event per island/cabin, after codegen. The hook sees the same
  // result the caller is about to consume; a failure here fails the compile.
  extensions.run('onIslandCompiled', {
    name: options.name || 'Island',
    source: template,
    script: options.script || '',
    ast,
    code: result,
    mode: pageMode,
    filePath: options.filePath,
  })

  // Emit
  if (options.emit && options.name) {
    // The emit path returns build artifacts ({ renderCode, types } or { html }),
    // not a compile result — callers that ask for emit consume those instead.
    return emitIsland({ name: options.name, code: result, mode: pageMode }) as unknown as CompileResult
  }

  // Return result (ast with code)
  return {
    ast,
    code: result,
    mode: pageMode,
    metadata: { components: componentMetadata, dependencies: dependencyMetadata },
    map: sourceMap,
    warnings,
  }
}

/**
 * Compile a template through the whole pipeline — the guarded door to `compilePipelineInner`.
 *
 * A stack overflow can surface from ANY pass: the template parser, a validator's recursion,
 * the config extractor, a code generator or the parse of the module they generated. Each of
 * those used to report it as whatever rule caught it — a module-format problem, an escaping
 * bug — or let it reach `loomor build` as one bare sentence with no code, no file and no line
 * (project F35). One guard names them all as the nesting limit they are, with the measured
 * depth and the compiler's own formatted block.
 *
 * A failure that already HAS a catalogue code passes through untouched: the conversion is
 * for an engine limit, never a second opinion about a refusal the pipeline decided itself.
 *
 * @param template - Template HTML (not a full `.loomor` file)
 * @param [options] - Same options as before; `filePath`/`name` name the failure
 * @returns The walked AST plus the generated code
 */
export function compilePipeline(template: any, options: any = {}): CompileResult {
  try {
    return compilePipelineInner(template, options)
  } catch (error: any) {
    if (isStackOverflow(error) && !error?.code) {
      throw nestingFailure(error, {
        file: options.filePath || options.sourceFile,
        island: options.name,
        detail: nestingDetail(template, options.script),
      })
    }
    throw error
  }
}

/**
 * Compile a full .loomor source file (with <Island>/<Template>/<Script>
 * wrapper blocks) — the pipeline entry for servers and build tools.
 * Closes the audit-matrix gap: the compiler parses file blocks
 * itself (parseFileBlocks); callers no longer hand-split wrappers.
 * @param {string} source - Full .island.loomor / .cabin.loomor file content
 * @param {object} [options] - Same options as compilePipeline (mode, fineGrained, ...)
 * @returns {object} compilePipeline result ({ ast, code, mode, ... })
 */
export function compileIslandFile(source: any, options: any = {}) {
  const blocks = parseFileBlocks(source, options.filePath)
  // The root tag's settings are grammar, so one file compiled on its own
  // is held to the same table the scan applies to a whole tree. A cabin declares none:
  // it is inlined into the island that mounts it and is never hydrated on its own.
  const declaration = readIslandSettings(blocks.island!.opening)
  if (declaration.errors.length > 0) throw markerFailure(declaration.errors)
  if (blocks.isCabin && declaration.declared.length > 0) {
    throw new Error(
      `[Loomor] cabin declares ${declaration.declared.join(', ')} on its root tag; settings belong ` +
      `to the island that mounts it.`,
    )
  }
  // The name comes from the caller (the scan/dev server know the file) or from the root
  // tag. It is NOT read out of `defineIsland`: the script is refused a `name` at all
  // (scan.ts assertDeclaredName), so a fallback here would resurrect the second home
  // the rule removed — and it answered from any `name:` in the script, including one
  // inside an object literal.
  const name = options.name || blocks.islandName || 'Island'
  const template = options.template || blocks.template!.content
  const script = options.script ?? (blocks.script?.content || '')
  return compilePipeline(template, {
    ...options,
    name,
    script,
    isCabin: blocks.isCabin,
    rootConflict: blocks.rootConflict,
    // Source map inputs (row 61): node lines are template-relative, so the map needs
    // the file line the template content starts at, the file's own text, and the
    // name it should be reported under.
    templateLine: blocks.template!.contentLine,
    // The first authored line inside `<Script>`: handler/method/computed bodies are
    // mapped through it, the same way template nodes go through `templateLine`.
    scriptLine: blocks.script?.contentLine,
    sourceText: source,
    sourceFile: options.sourceFile || options.filePath,
    fileName: options.fileName,
  })
}

/**
 * Strip runtime-dependent code for SSG output.
 * @param {object} ast
 * @returns {object}
 */
function stripRuntime(ast: any) {
  if (!ast || typeof ast !== 'object') return ast

  if (ast.effects) ast.effects = {}
  if (ast.props?.filter) ast.props = ast.props.filter((p: any) => p.type !== 7) // Remove directives
  ast._isSSG = true

  if (ast.children?.length) ast.children = ast.children.map(stripRuntime)
  return ast
}