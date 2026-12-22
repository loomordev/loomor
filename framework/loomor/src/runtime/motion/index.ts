// Motion runtime surface.
//
// The compiled client imports `initMotions` from `loomor/runtime/motion`, and that import
// is CONDITIONAL: `compiler/codegen-fine-grained` emits it only for an island that
// declares motion. This module re-exports the engine, so naming it is what pulls the
// executor in — the island runtime does NOT name it any more (it reaches teardown through
// `motion/registry.ts`, which the engine fills on evaluation — report R-07b, edge E3a).
// Everything else here is the executor contract (`applyMotion`, `cancelMotion`,
// `cancelAllMotions`, `cancelMotions`) plus a read-only view for tests/devtools.
export {
  applyMotion,
  initMotions,
  cancelMotion,
  cancelMotions,
  cancelAllMotions,
  getActiveMotions,
} from './MotionEngine.js'

export type {
  MotionIR,
  MotionStepIR,
  MotionTriggerIR,
  MotionContext,
  MotionApplyOptions,
} from './MotionEngine.js'
