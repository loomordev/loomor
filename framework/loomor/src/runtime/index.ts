// Loomor Runtime — Unified API Surface
// PMR-compliant: only exposes functions defined in the frozen API surface
//
// TWO TIERS (contract drift guard, audit 10-review-chat-final-02 CRITICAL-1):
//   • NORMATIVE (`LoomorRuntime`): exactly
//     the 16 frozen methods an author or generated entry may rely on. Pinned by
//     the pmr-contract suite — removing one fails the suite.
//   • UTILITIES: everything else here (loaders, hydration page-passes, ISR,
//     DevTools, perf) is internal surface the compiler/CLI/tests may import, not
//     part of the frozen authoring API. Do not document them as public API and do
//     not grow the normative list without a contract review.

// Core DOM
export { createNode, mount, unmount, createIsland, effect } from './RuntimeAPI.js'

// State Management
export { reactive, hasChanged, batchUpdate } from './state.js'

// Bindings (5 functions)
export { bindAttr, bindText, bindList, bindIf, bindEvent, applyPageBridgeSnapshots } from './RuntimeAPI.js'

// Effects
export { createEffect, flushEffects, clearEffects, EffectScheduler } from './Effect.js'

// Error Boundaries
export { createErrorBoundary, getErrorBoundary, reportToBoundary, createErrorReport, ErrorBoundary, ssrFallback, clearBoundaries } from './ErrorBoundary.js'

// Islands
export { registerIsland, defineIsland, getIsland, mountIsland, destroyIsland, getMountedIsland, getAllMountedIslands } from './Island.js'

// Island Lazy Loading
export { loadIsland, hydrateAllIslands, hydrateManual, scheduleFromMarkers, HydrationPriority, PreloadTrigger } from './IslandLoader.js'

// Bridges
export { createBridge, getBridge, deleteBridge, listBridges, destroyAllBridges, clearScope, MergeStrategy, flushBridgeFrame, setIslandBridgeMap, setDerivedBridgeIds, syncPageBridgeScope, classifyPageBridgeScope, adoptPageBridgeScope } from './Bridge.js'

export { registerBinding, unregisterBinding, createTextBinding, hasBindings, clearAllBindings } from './bindings.js'

// Derived Bridges
export { createDerivedBridge, getDerivedBridge, deriveSimple } from './DerivedBridge.js'

// Hydration
export { 
  hydrateIsland, 
  hydrateExistingIsland, 
  hydrateManual as hydrateManualIsland,
  hydrateIslands,
  setIslandManifest
} from './hydration.js'

// ISR, SSG, Page Mode
export { revalidatePage, isStaticPage, getPageMode } from './RuntimeAPI.js'

// Error Reporting
export { reportError } from './RuntimeAPI.js'

// Bridge attach/detach (called via ctx.bridge.attach/detach)
export { attachBridge, detachBridge } from './Bridge.js'

// DevTools is deliberately NOT re-exported here: this barrel is what an
// author's `import { useBridge } from 'loomor/runtime'` loads, and a static re-export
// put the dev-only overlay module on every page that names the barrel — 6 KB gzip the
// page cannot use (`IS_DEV` is true in any browser without a bundler, so nothing pruned
// it; report R-07). Import the module by its own path when you need it (the package
// exports map resolves `<package>/runtime/devtools`), and it stays off every page that
// never names it.

// Props: there is exactly ONE rule set — `utils/props.ts` (defaults + validation)
// plus `propsTransport.ts` (the page's id→props carrier). The old
// `runtime/PropsSystem.ts` was a second, unwired implementation of the same rules;
// the authored `PropTypes.*` / `PropType.x()` spellings are COMPILE-TIME syntax
// (compiler/codegen-script `propRule`) that lowers to the plain schema object the
// compiler embeds, so removing the module changes no island that declares props.

// Props transport (page-level id→props script)
export { readIslandProps, readPagePropsMap, resetPagePropsCache } from './propsTransport.js'

// Performance
export { IslandRegistry, LazyModuleLoader, MemoryManager, BundleSplitter, PerformanceManager, performanceManager } from './PerformanceOptimizer.js'

// Navigation (kept as-is, outside the core runtime spec)
export { setupNavigation, navigate, NavigationLevel } from './navigation.js'

// Sandbox (kept as-is, outside the core runtime spec)
export { Sandbox, createSandbox } from './Sandbox.js'

// Server transport for durability:'synced' bridges is deliberately NOT
// re-exported here, for the same reason DevTools is not: `bridgeTransport` is 4.50 KB
// gzip, and this barrel is what an author's `import { ... } from 'loomor/runtime'`
// loads. It is a BUILD-TIME import (a `.bridge.js` file), not something a page calls,
// so import it by its own path — `loomor/runtime/bridgeTransport` — which every recipe,
// the CLI and all three store fronts already do (report R-07's rule; see
// `BARREL-SLIMMING.md`). A page that imports the barrel for a symbol it can use no
// longer pays this module for it.

// Sugar — PUBLIC opt-in helpers for APP code. Every one expands to
// get/set/commit on the core, keeps no state of its own, and is documented on the
// reference site (/docs/sugar); no framework module calls them, which is the point.
export {
  useBridge, mutate, bindForm, action, debounce, throttle,
  computed, compose, optimistic, optimisticList, retry,
} from './sugar.js'
