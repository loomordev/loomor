# Loomor compiler documentation

This document covers the pipeline entry points and the transformer, validator, error-handler,
extension, type-generation, optimizer and source-map APIs. The per-module detail lives in
[`docs/core/compiler`](../../../../docs/core/compiler/index.md); the rules the validators enforce
are the framework's normative specification, which lives in this repository beside these documents.

## Contents

1. [Entry points](#entry-points)
2. [Transformer API](#transformer-api)
3. [Validator API](#validator-api)
4. [Error handler API](#error-handler-api)
5. [Compiler extensions](#compiler-extensions)
6. [Generated types](#generated-types)
7. [Optimizer](#optimizer)
8. [Source maps](#source-maps)
9. [Error codes](#error-codes)

---

## Entry points

One pipeline, and the order is load-bearing
([`compiler/index.ts`](./index.ts) documents why each step sits where it does):

```text
parseTemplate                     LDT → AST
extractComponents                 islands, cabins
analyzeDependencies               bindings, handlers, effects, computed, methods
check* validators                 the author's tree
expandCabins                      <Cabin> is a compile-time include
check* validators                 the expanded tree: attributes, <Image>, <Form>
lowerTags / wrapLoopItemRoots     <Switch>/<Await>/<Image> → primitives
optimizeAST                       dead branches, adjacent text
buildMotionIR                     the Motion DSL → IR, stamped on its targets
generateFineGrainedCode | generateSSRFunction
assertGeneratedModule             the emitted module is parsed before it is returned
emitIsland                        when the caller asked for emit
```

### `compileIslandFile(source, options)`

Compiles a whole `.loomor` file, wrapper blocks included — the entry a server, the build and
`doctor` use. It splits the file itself (`parseFileBlocks`), reads the root tag's settings
([`markerAttrs.ts :: readIslandSettings`](./markerAttrs.ts), the closed table of
`name | priority | preload | lazy | ssr | preserve | host-of`), and hands the template to
`compilePipeline`. A `<Cabin>` file that declares settings is refused: a cabin is inlined into the
island that mounts it and is never hydrated on its own.

The island's name comes from `options.name` or from the root tag — never from the script. The name
is written in one place, so a script that repeats it in `defineIsland({ name })` is wrong.

### `compilePipeline(template, options)`

Compiles one authored template string.

**Options** (all optional):

| Option | Meaning |
|---|---|
| `mode` | `ssr` \| `ssg` \| `isr` \| `csr` (`PAGE_MODES`); the page's `<body data-loomor-mode>` when omitted, else `ssr` |
| `target` | `'ssr'` picks the server renderer; anything else generates the client module |
| `script` | the `<Script>` block source — validation and the island config read it |
| `name` | island name (required with `emit`) |
| `filePath` / `sourceFile` | the file every error and the source map name themselves with |
| `optimize` | run the optimizer (default `true`) |
| `skipValidation` | skip every validator (tests only) |
| `isCabin` | this file is a cabin: its own rules apply (`<Cabin>` scripts may not reach `ctx.bridge`) |
| `cabins` / `cabinResolver` | how `<Cabin>` uses expand during this compile |
| `extensions` | a `CompilerExtension[]` or an `ExtensionHost` (see below) |
| `sourcemap`, `templateLine`, `scriptLine`, `sourceText` | the source-map inputs a host passes |
| `emit` | emit artifacts instead of returning the compile result |

**Result:** `{ ast, code, mode, metadata, map, warnings }` — `metadata` carries the transformer's
`{ components, dependencies }`, `map` is a v3 source map or `null`, and `warnings` is an array (empty
when nothing was reported), so a host logs it without a guard. With `emit`, the call returns
artifacts instead.

```javascript
import { compileIslandFile, failureReport } from 'loomor/compiler'

try {
  const { code, mode, metadata, warnings } = compileIslandFile(source, {
    filePath: 'apps/shop/features/counter/islands/Counter.island.loomor',
  })
  console.log('mode:', mode, 'islands:', metadata.components.islands.length)
  for (const warning of warnings) console.warn(warning.code, warning.message)
} catch (error) {
  // One report for any host: the summary line plus the compiler's formatted block
  console.error(failureReport(error))
}
```

`compile ok` is not a claim that a browser can parse the output, so the pipeline parses its own
module (`assertGeneratedModule`) and throws `E_COMPILE_GENERATED_MODULE` — naming the island and the
generated line — when a generator defect produced something unparseable.

---

## Transformer API

### `extractComponents(ast)`

Collects the island and cabin declarations in a tree.

```typescript
{
  islands: IslandMeta[],   // { name, lazy, priority, preload, loc }
  cabins: CabinMeta[]      // { name, props, loc }
}
```

```javascript
import { extractComponents } from './transformer.js'
import { parseTemplate } from './parser.js'

const ast = parseTemplate(`
  <div>
    <Island name="ProductCard" priority="high">
      <h2>Product card</h2>
    </Island>
  </div>
`)

const metadata = extractComponents(ast)
console.log(metadata.islands[0].name) // 'ProductCard'
```

This is the transformer's own reading of the tags, not the effective settings: `readIslandSettings`
applies `MARKER_DEFAULTS`, and the root tag is the settings' only home — a page marker may not
repeat them (`E_COMPILE_ISLAND_ATTR`).

### `analyzeDependencies(ast, script)`

Reads the reactive shape of the tree and the script block.

```typescript
{
  bindings: BindingMeta[],   // {{ }} runs and :bound attributes in the template
  handlers: HandlerMeta[],   // @event usages in the template
  effects: EffectMeta[],     // effect declarations in the script
  computed: ComputedMeta[],  // computed names in the script
  methods: MethodMeta[]      // function names in the script
}
```

This is analysis metadata for tools and the pipeline's own use; the generators do their own binding
analysis ([`binding-analyzer.ts`](./binding-analyzer.ts), [`reference-tracker.ts`](./reference-tracker.ts)).

---

## Validator API

Every check is a pure function of the tree (and, where it needs one, the script): it returns an
array of error records and throws nothing. [`validator.ts`](./validator.ts) is the rule set Loomor
enforces for its architecture.

| Check | Refuses | Code(s) |
|---|---|---|
| `checkIslandControlFlow(ast)` | an `<Island>` inside a flow tag (`<For>`, `<If>`, an `<Await>` arm, a `<Switch>` case) | `E_COMPILE_ISLAND_IN_CONTROL_FLOW` |
| `checkDeclarationSiteNesting(ast)` | declaration-site nesting: one `<Island>` written inside another, or a declaration that is not the file's root | `E_COMPILE_NESTED_ISLAND` |
| `checkLdtStructure(ast, { isCabin, script })` | misplacement and the per-tag grammar: `<Default>` outside `<Switch>`, an `<Await>` arm outside `<Await>`, a `<Slot>` inside a `<Slot>`, the `<For>` attribute set and the names its `each`/`key` read, an expression slot that reads a name nothing at that site provides (a `<Script>` import is provided OUTSIDE a `<For>`, where the slot compiles inline, and refused INSIDE a row, where it becomes the row's own evaluator), a `<For>` ROW's own expression reading a `<Script>` import (the row's evaluator is a `new Function` built without the module scope, so the read would be a `ReferenceError` only the browser meets — a name the row's own alias or a `<Const>` the read is in scope for provides is not that read, but a `<Const>` whose own `expr` reads an import is, because the name is substituted with that expression), a boundary under a loop or a branch | `E_COMPILE_MISPLACED_TAG`, `E_COMPILE_FOR_*`, `E_COMPILE_SLOT_UNRESOLVED`, `E_COMPILE_BOUNDARY_*` |
| `checkMotionStructure(ast)` | the Motion DSL grammar (a missing `to`/`duration`, an orphan step, a bad time, an unanalyzable trigger) | `E_MOTION_*` |
| `checkTagCatalog(ast, { cabins, warnings })` | a PascalCase tag outside the closed catalog (`LDT_TAGS`), with a near-miss hint; a lowercase spelling of a real tag is a warning | `E_COMPILE_UNKNOWN_TAG`, `W_COMPILE_TAG_CASE` |
| `checkAttributeValues(ast)` | a `:`-binding or expression slot wrapped in `{{ ... }}` / `{ ... }`, or a plain attribute wrapped in `{ ... }` — a second spelling of the expression it already holds (a plain attribute's `{{ ... }}` is text interpolation and stays legal) | `E_COMPILE_JSX_ATTR` |
| `checkFragmentUsage(ast)` | an imported or exported `Fragment` (it is a compile-time device) | `E_COMPILE_MISPLACED_TAG` |
| `checkCabinBridgeAccess(ast, script, { isCabin })` | a **cabin** script reading or writing `ctx.bridge` (the flag must be an explicit `true`, so an island's own bridge call is left alone) | `E_COMPILE_CABIN_BRIDGE_ACCESS` |
| `checkCabinIslandAccess(ast)` | a cabin inside control flow that contains an `<Island>` | `E_COMPILE_NESTED_ISLAND` |
| `checkSandboxBridgeAccess(ast, script)` | a sandbox reading `ctx.bridge` directly: data reaches a capsule through props | `E_COMPILE_SANDBOX_BRIDGE_ACCESS` |
| `checkSandboxRules(ast)` | the capsule's own rules (its name, its profile, repetition, its props) | `E_COMPILE_SANDBOX_NAME`, `E_COMPILE_SANDBOX_PROFILE`, `E_COMPILE_SANDBOX_NESTED`, `E_COMPILE_SANDBOX_PROPS` |
| `checkIslandTargetAttrs(ast)` | `data-loomor-target` written in a shape the island's own selectors cannot use | `E_COMPILE_ISLAND_TARGET` |
| `checkReservedAttrs(ast)` | a compiler-written `data-loomor-*` attribute authored in a template (the compiler half of the namespace) | `E_COMPILE_RESERVED_ATTR` |
| `checkImageAttrs(ast, warnings)` | `<Image>` without the dimensions a layout needs; a decorative image without `alt` is a warning | `E_COMPILE_IMAGE_DIMENSIONS`, `W_COMPILE_IMAGE_ALT` |
| `checkFormAttrs(ast, warnings)` | a `<form method="post">` with no action — a Loomor page is a GET document | `W_COMPILE_FORM_POST` |
| `checkFormTagAttrs(ast, script)` | the `<Form>`/`<Field>` vocabulary (nesting, submit, a field that names nothing, a field written from a cabin) | `E_COMPILE_FORM_*`, `E_COMPILE_FIELD_*`, `E_COMPILE_CABIN_FIELD_ACCESS` |
| `checkRecordlessBridgeReads(template, homes, warnings)` | nothing fatal: it warns when a page paints a home declared `record: 'none'` whose default is not the empty paint | `W_COMPILE_RECORDLESS_DEFAULT` |
| `checkDefineIsland(script)` | an island script with no `defineIsland()` call | `E_COMPILE_MISSING_DEFINE_ISLAND` |
| `checkDualRoot({ rootConflict })` | a file that declares both `<Island>` and `<Cabin>` at its root | `E_COMPILE_DUAL_ROOT` |

Two things hold across the set:

- most run on the **author's tree**, before `<Cabin>` expansion, so a rule judges what was written;
  the attribute, `<Image>`, `<Form>` and recordless passes run after it, on the expanded tree, so a
  cabin body is judged too;
- a failure is fatal — `compilePipeline` collects the records and throws one error carrying
  `validationErrors` and the formatted `formattedOutput` block.

`createError(code, message, loc, extra)` builds the record a check returns:
`{ code, legacyCode, message, file, line, column, loc }` (`file` is filled by the pipeline, `line` and
`column` are read from either position shape a parser node carries).

```javascript
import { checkIslandControlFlow, checkDefineIsland } from './validator.js'

const errors = [
  ...checkIslandControlFlow(ast),
  ...checkDefineIsland(script),
]
if (errors.length > 0) {
  console.error(errors.map((error) => `${error.code}: ${error.message} (line ${error.line})`).join('\n'))
}
```

---

## Error handler API

| Export | Purpose |
|---|---|
| `formatError(error, sourceCode)` | one error, with its code, file, line/column, code frame and hint |
| `formatErrors(errors, sourceCode)` | the same block under a header, for a list |
| `getCodeContext(sourceCode, lineNumber, contextLines)` | the code frame alone (two lines either side by default) |
| `failureReport(error, { stack })` | **what a host prints for a thrown error**: its message plus the compiler's own block (`formattedOutput`, or `validationErrors` formatted) when it is a compiler failure |
| `groupErrorsByCode(errors)` | `{ E_COMPILE_...: ValidationError[] }` |
| `summarizeErrors(errors)` | a count per code (`• E_COMPILE_...: 2`) |
| `logError(error, sourceCode)` / `logErrors(errors, sourceCode)` | `formatError` / `formatErrors`, printed |

```javascript
import { failureReport } from './errorHandler.js'

try {
  compileIslandFile(source, { filePath: 'Counter.island.loomor' })
} catch (error) {
  // ╔══… Compilation failed - 1 error(s) found
  // ❌ Error [E_COMPILE_ISLAND_IN_CONTROL_FLOW]: Island cannot be placed inside <For>. …
  // 📁 File: Counter.island.loomor
  // 📍 Line 5, column 7
  console.error(failureReport(error))
}
```

The block is where a failed compile's code, file, line and code frame reach a reader, so
`failureReport` is the one call the CLI, the dev server and `doctor` share.

---

## Compiler extensions

[`extensions.ts`](./extensions.ts) is a versioned, read-only hook surface. An extension is an
object; `defineExtension` fills the ABI version and validates it, and `createExtensionHost` orders
the list (`pre`, registration order, `post`).

```javascript
import { defineExtension } from 'loomor/compiler'

export default defineExtension({
  name: 'acme/island-log',
  hooks: {
    onProjectScan({ rootDir, manifest }) { /* the tree was scanned */ },
    onIslandAnalyzed({ name, config, metadata }) { /* before lowering */ },
    onIslandCompiled({ name, code, ast }) { /* after codegen */ },
  },
})
```

| Hook | Fires |
|---|---|
| `onProjectScan` | the tree was scanned and the manifest exists, before it is written |
| `onIslandAnalyzed` | one island/cabin was parsed, its components and dependencies analyzed and its config read — before validation and cabin expansion, so the hook sees the author's tree |
| `onIslandCompiled` | one island/cabin was generated; a throw here fails the compile |

A host also emits `onPageRendered` and `onBuildComplete`, which sit outside a single compile.

`EXTENSION_API_VERSION` is the ABI the host checks; an extension whose `apiVersion` is not the
current one is refused rather than run against a surface it does not know.

---

## Generated types

[`typegen.ts`](./typegen.ts) derives TypeScript declarations from the tree the compiler already has:
the island's `props` schema, `state`, `computed` and `methods`, and each bridge's `state` and
derived surface. The manifest names the files; each island's or bridge's script is then parsed for
its shape.

| Export | Purpose |
|---|---|
| `generateProjectTypes({ rootDir, manifest, outDir?, dataDir? })` | write the declaration files for a whole project |
| `islandDeclaration(source, name, filePath?)` | the declaration for one `.loomor` source |
| `bridgeDeclaration(source, id, { dataSample })` | the declaration for one bridge, or `null` when the id is not created in that source |

```typescript
// ProjectTypegenResult
{
  outDir: string,
  islands: string[],
  bridges: string[],
  files: GeneratedTypeFile[],
  warnings: string[]
}
```

`loomor build` writes into `.loomor/types` unless the project sets `types.enabled: false` or
`types.outDir`; `loomor dev` generates only when `types.enabled: true`, so a dev boot never contends
with a concurrent build over that folder.

Details: [`docs/core/compiler/typegen.md`](../../../../docs/core/compiler/typegen.md).

---

## Optimizer

[`optimizer.ts`](./optimizer.ts) is deliberately small; `compilePipeline` runs it after lowering and
before codegen, and `options.optimize === false` turns it off:

1. **Dead-branch removal** — `<If is="false">` is dropped; `<If is="true">` is left alone.
2. **Adjacent-text merge** — neighbouring text runs become one node (one update point instead of
   several), keeping the first run's authored position for the source map.

What it is **not**: common-subexpression elimination, library tree-shaking, a chunk optimizer or a
bundle-size guarantee. Constant folding and static hoisting were removed on 2026-11-12: nothing in
the pipeline produced the markers they read.

The measured saving on the real corpus, and the capability check that keeps dead-branch removal
observable, live in
[`harness/probe/compiler-optimizer-bundle-probe.mjs`](../../../../harness/probe/compiler-optimizer-bundle-probe.mjs)
(`npm run test:probes`). The pass detail is
[`docs/core/compiler/optimizer.md`](../../../../docs/core/compiler/optimizer.md).

---

## Source maps

`options.sourcemap` makes the client generator record, per emitted line, the authored node it came
from; `buildSourceMap` turns those pairs into a v3 map (`SourceMapBuilder`,
`inlineSourceMapComment`). Two offsets make it point at the file rather than at the template string —
`templateLine` for template nodes and `scriptLine` for handler/method/computed bodies — and the map is
verified (`verifyLineMap`) against the authored text before it is serialized, so a mapping to the
wrong node fails the compile instead of opening the wrong line in an editor.

Details: [`docs/core/compiler/sourceMap.md`](../../../../docs/core/compiler/sourceMap.md).

---

## Error codes

Every code a reader can meet lives in [`docs/contracts/errors.json`](../../../../docs/contracts/errors.json)
— the compiler's contribution to the error contract — and is generated into
[`errorCatalog.generated.ts`](./errorCatalog.generated.ts) by `scripts/gen-errors.mjs` at build time.
A raise site that has graduated onto the catalogue does not hold its own sentence:
[`codedMessage(code, params)`](./codedError.ts) fills the entry's placeholders, so the message a user
sees and the message the contract states cannot drift apart.

- The compiler's codes are `E_COMPILE_*` (refusals) and the diagnostics it reports without failing a
  compile are `W_COMPILE_*` (`W_COMPILE_IMAGE_ALT`, `W_COMPILE_FORM_POST`, `W_COMPILE_TAG_CASE`,
  `W_COMPILE_RECORDLESS_DEFAULT`).
- Runtime and bridge codes (`E_BRIDGE_*`, `E_UPDATE_LOOP`, `E_RUNTIME_REMOVED_API`, …) are raised in
  `src/runtime/` and are in the same catalogue.
- `legacyCode` on an error record carries the pre-1.0 `LOO-*` name where the rule had one. It is a
  migration aid, not a second spelling: report the catalogue code.

A code that nothing raises is as much a defect as a rule with no code, so
`npm run check:contract-artifacts` compares the catalogue with the sources in both directions.

---

## Notes

1. **Validation is always on**, except when a test passes `skipValidation`.
2. **A validation error names the file, the line and the column**, and prints the code frame around it.
3. **Metadata is complete**: components and their dependencies travel with the result.
4. **One pipeline**: every host compiles through `compileIslandFile` or `compilePipeline`.
5. **No Vite plugin**: the Vite plugin subpaths were removed in the 2026-10 dead-code sweep
   ([`../index.ts`](../index.ts)); the CLI is the host of the pipeline.

---

## Useful links

- [`docs/core/compiler`](../../../../docs/core/compiler/index.md) — one document per module here
- [`docs/contracts/errors.json`](../../../../docs/contracts/errors.json) — the error catalogue
- the normative suite's grammar document — the LDT grammar and the closed tag catalog
- the normative suite's compiler document — compilation, SSR and the entries
- [`harness/conformance`](../../../../harness/conformance) — the compiler's tests
