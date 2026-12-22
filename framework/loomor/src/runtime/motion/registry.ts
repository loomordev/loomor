/**
 * Motion teardown registry — the one edge `Island.ts` holds into motion (report R-07b, E3a).
 *
 * Teardown cancels an island's timelines in the same turn as the DOM clear, so it cannot
 * wait for a lazy import. The engine registers its canceller when its module is evaluated,
 * and a page that never evaluated it started no timeline: the no-op is the correct answer.
 */

/** The engine's island-boundary canceller, once its module has been evaluated. */
type MotionTeardown = (root: any) => void

let teardown: MotionTeardown | null = null

/** Called by `MotionEngine.ts` at module evaluation; never by app code. @internal */
export function registerMotionTeardown(fn: MotionTeardown): void {
  teardown = fn
}

/** Cancel every running timeline under one island boundary. */
export function cancelIslandMotions(root: any): void {
  if (teardown) teardown(root)
}