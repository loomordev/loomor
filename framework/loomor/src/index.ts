/**
 * Loomor - Modern SSR-first Island Architecture Framework
 * 
 * Entry point for npm package
 * 
 * @packageDocumentation
 */

// Runtime exports (Bridge, Island, etc.)
export { createBridge } from './runtime/Bridge.js'
export { defineIsland, registerIsland } from './runtime/Island.js'
export { hydrateIslands, setManifest } from './runtime/hydration.js'

// Compiler exports
export { parseFileBlocks, parseTemplate } from './compiler/parser.js'
export { compileIslandFile, compilePipeline } from './compiler/index.js'
export { defineExtension, createExtensionHost, ExtensionHost, EXTENSION_API_VERSION } from './compiler/extensions.js'
export { generateProjectTypes, islandDeclaration, bridgeDeclaration } from './compiler/typegen.js'

// Transformer exports
export { 
  extractComponents, 
  analyzeDependencies 
} from './compiler/transformer.js'

// Validator exports
export { 
  checkIslandControlFlow,
  checkFragmentUsage,
  checkCabinBridgeAccess,
  checkSandboxBridgeAccess,
  checkDefineIsland,
  checkCabinIslandAccess,
  checkDualRoot
} from './compiler/validator.js'

// Error Handler exports
export { 
  formatError, 
  formatErrors,
  getCodeContext,
  groupErrorsByCode,
  summarizeErrors,
  logError, 
  logErrors 
} from './compiler/errorHandler.js'

// NOTE: the Vite plugin subpaths were removed in the 2026-10 dead-code sweep —
// the CLI (`loomor dev` / `loomor build`) is the only host of the pipeline.

// Version
export const VERSION = '0.6.0'
