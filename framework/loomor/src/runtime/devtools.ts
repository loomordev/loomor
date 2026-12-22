// DevTools for Loomor — Development-Only
// PMR-compliant: dev hooks only, 0KB in production

import { IS_DEV, isDevChannel } from './errors.js'

const MAX_LOG_LINES = 50

/** What `inspectIsland` reads off a tracked island instance. */
interface IslandLike {
  name?: string
  state?: Record<string, unknown>
  props?: Record<string, unknown>
  isMounted?(): boolean
}

/** What `inspectBridge` reads off a tracked bridge API. */
interface BridgeLike {
  get(): unknown
}

/** Append one line to the overlay, trimming the oldest past the cap. */
function appendLine(container: HTMLElement, dev: LoomorDevOverlay, line: HTMLElement): void {
  container.appendChild(line)
  dev.lineCount = (dev.lineCount || 0) + 1
  if (dev.lineCount > MAX_LOG_LINES) {
    const firstLine = container.firstChild
    if (firstLine) { container.removeChild(firstLine); dev.lineCount-- }
  }
  container.scrollTop = container.scrollHeight
}

/**
 * Initialize Loomor DevTools overlay.
 * Injects: __LOOMOR_DEV__.tools for programmatic inspection
 *          __LOOMOR_DEV__.overlay for visual overlay
 *
 * allows exactly two dev globals — `__LOOMOR_DEV__` and
 * `__LOOMOR_BRIDGES__`. The old third global, `__LOOMOR_DEVTOOLS__`, is gone: the
 * inspection maps live under the one global the contract names.
 */
export function initDevTools(): void {
  if (!IS_DEV) return
  if (window.__LOOMOR_DEV__?.overlay) { reattachPanel(); return }

  // Global DevTools API — one namespace (`__LOOMOR_DEV__.tools`), not a third global.
  const tools = {
    islands: new Map<any, any>(),
    bridges: new Map<any, any>(),
    bindings: new Map<any, any>(),
    effects: new Map<any, any>(),
    warnings: [] as any[],

    trackIsland(name: string, instance: unknown) {
      this.islands.set(name, instance)
    },
    trackBridge(id: string, api: unknown) {
      this.bridges.set(id, api)
    },
    inspectIsland(id: string) {
      const island = this.islands.get(id) as IslandLike | undefined
      if (!island) return null
      return {
        name: island.name,
        state: island.state ? { ...island.state } : {},
        props: island.props ? { ...island.props } : {},
        mounted: island.isMounted?.() || false,
      }
    },
    inspectBridge(id: string) {
      const bridge = this.bridges.get(id) as BridgeLike | undefined
      if (!bridge) return null
      return {
        state: bridge.get(),
        subscribers: [] as any[],
      }
    },
  }

  // Visual overlay.
  //
  // Edge to edge across, only as tall as its lines, and pinned to LTR. All three are
  // deliberate:
  //   - WIDTH is the full viewport with no cap, because the panel is the page's error and
  //     warning log and a corner box truncated the message that mattered exactly when a
  //     page was failing (the newest line is at the bottom, and the log is capped at
  //     MAX_LOG_LINES);
  //   - HEIGHT is `auto` (plus a 4px bottom pad), so a page with one message gets a one-line
  //     strip instead of a black sheet over everything — but capped at `100vh`, the viewport
  //     itself and never a fraction of it. Past that cap the LOG scrolls inside the panel
  //     (`flex:1 1 auto` + `overflow:auto`) instead of the panel growing off the top of the
  //     screen, and it is scrolled to the bottom on every append, so the newest line stays in
  //     view. The panel is anchored to the bottom edge for the same reason.
  //   - the messages are English and the panel used to inherit the DOCUMENT's direction, so
  //     on an RTL page (`<html dir="rtl">`) every line was right-aligned and the punctuation
  //     moved — unreadable for what it says. `direction:ltr` plus `unicode-bidi:isolate`
  //     keeps the panel LTR no matter what the page declares.
  const overlay = document.createElement('div')
  overlay.style.cssText = [
    'position:fixed',
    'left:0',
    'right:0',
    'bottom:0',
    'top:auto',
    'width:100%',
    'max-width:none',
    'height:auto',
    'max-height:100vh',
    'display:flex',
    'flex-direction:column',
    'overflow:hidden',
    'background:rgba(0,0,0,0.9)',
    'color:#fff',
    'font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
    'direction:ltr',
    'text-align:left',
    'unicode-bidi:isolate',
    'padding:8px 12px 4px',
    'box-sizing:border-box',
    'z-index:999999',
  ].join(';')
  overlay.id = '__loomor_overlay__'
  // Closed by default: a healthy dev page shows the badge and nothing else. The log is
  // still collected (`log`/`warn`/`error` append to it), so opening the panel — by a click
  // or by the first error — shows the history that led there instead of one line.
  overlay.style.display = 'none'

  // Header
  const header = document.createElement('div')
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;padding-bottom:4px;border-bottom:1px solid #444;flex:0 0 auto;'
  header.innerHTML = '<strong>Loomor DevTools</strong>'

  // The idle face of the panel: a 15px-radius circle pinned to the left edge with the
  // framework's initial in it. It is the whole overlay while the page is healthy, so a
  // working dev page is not carrying a black strip across its bottom for the life of the
  // session; the footer appears when an error is logged, and closing it returns here.
  const badge = document.createElement('div')
  badge.id = '__loomor_badge__'
  badge.textContent = 'L'
  badge.title = 'Loomor DevTools — click to open the log'
  badge.setAttribute('role', 'button')
  badge.setAttribute('aria-label', 'Open Loomor DevTools')
  badge.style.cssText = [
    'position:fixed',
    'left:12px',
    'bottom:12px',
    'width:30px',
    'height:30px',
    'border-radius:15px',
    'background:rgba(0,0,0,0.9)',
    'color:#fff',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'font:12px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
    'cursor:pointer',
    'user-select:none',
    'box-shadow:0 1px 4px rgba(0,0,0,0.25)',
    'z-index:999999',
  ].join(';')

  const showPanel = () => { overlay.style.display = 'flex'; badge.style.display = 'none' }
  // Closing is a person saying "I have read it": the panel stops being open BECAUSE of a
  // failure, so the resolve rule below will not close it again on the next landed write.
  const hidePanel = () => {
    overlay.style.display = 'none'
    badge.style.display = 'flex'
    const live = (window as any).__LOOMOR_DEV__
    if (live) live.openedByError = false
  }
  // A badge click is the same act: a reader asking for the history, not an error.
  badge.onclick = () => {
    const live = (window as any).__LOOMOR_DEV__
    if (live) live.openedByError = false
    showPanel()
  }

  const actions = document.createElement('div')
  actions.style.cssText = 'display:flex;align-items:center;gap:2px;'

  // The escape hatch for a stale line: the log is HISTORY (that is the panel's rule), so
  // a developer who has fixed the cause needs a way to say "this is dealt with" — it
  // empties the lines and the collected warnings and returns to the badge; the registry
  // on `__LOOMOR_DEV__.tools` is untouched, which is why this is not a reset.
  const clearBtn = document.createElement('button')
  clearBtn.textContent = '⌫'
  clearBtn.title = 'Clear the log (the registry on __LOOMOR_DEV__.tools stays)'
  clearBtn.setAttribute('aria-label', 'Clear the Loomor DevTools log')
  clearBtn.style.cssText = 'background:none;border:none;color:#fff;cursor:pointer;font-size:14px;padding:0 4px;'
  clearBtn.onclick = () => clearLog()

  const closeBtn = document.createElement('button')
  closeBtn.textContent = '✕'
  closeBtn.title = 'Close the panel (the registry stays on __LOOMOR_DEV__.tools)'
  closeBtn.style.cssText = 'background:none;border:none;color:#fff;cursor:pointer;font-size:16px;padding:0 4px;'
  closeBtn.onclick = hidePanel
  actions.appendChild(clearBtn)
  actions.appendChild(closeBtn)
  header.appendChild(actions)

  const logContainer = document.createElement('div')
  logContainer.id = '__loomor_logs__'
  // The lines ARE the panel while they fit: the overlay is sized by its content, so the log
  // stretches nothing. It only becomes a scroll box once the panel hits `max-height:100vh`,
  // and it is the only one (the overlay itself never scrolls).
  logContainer.style.cssText = 'flex:1 1 auto;overflow:auto;text-align:left;'

  overlay.appendChild(header)
  overlay.appendChild(logContainer)
  document.body.appendChild(overlay)
  document.body.appendChild(badge)

  window.__LOOMOR_DEV__ = {
    overlay,
    badge,
    logContainer,
    lineCount: 0,
    tools,
    open: showPanel,
    close: hidePanel,
    clear: clearLog,
    // Error lines the panel still treats as LIVE, by the HOME that raised them: a write
    // that later lands on that same home is the page's own "this is healthy again".
    unresolvedErrors: new Map<string, HTMLElement[]>(),
    openedByError: false,
  }

  // The page boundary: a soft navigation REPLACES the body's children, the panel included.
  window.addEventListener('loomor:navigated', () => reattachPanel())

  // A write that LANDS is the signal a failed one cannot give itself: the
  // transport announces it on the document as `loomor:bridge-synced`, and the bridge write
  // failure that opened this panel carries the same home. So the earlier `[ERROR]` lines
  // of that home are marked resolved instead of staying red for the rest of the session —
  // the measured complaint "I fixed the error and devtools still shows it".
  if (typeof (document as any).addEventListener === 'function') {
    document.addEventListener('loomor:bridge-synced', (e) => {
      const namespace = (e as CustomEvent<{ namespace?: string }>).detail?.namespace
      if (typeof namespace === 'string' && namespace) resolveHome(namespace)
    })
  }

  // Listen for Island mount events
  window.addEventListener('loomor:island-mounted', (e) => {
    const detail = (e as CustomEvent<{ name?: string; id?: string }>).detail
    log(`🏝 Island mounted: ${detail?.name || detail?.id}`)
  })

  window.addEventListener('loomor:island-hydrated', (e) => {
    const detail = (e as CustomEvent<{ name?: string; id?: string }>).detail
    log(`💧 Island hydrated: ${detail?.name || detail?.id}`)
  })

  window.addEventListener('loomor:island-destroyed', (e) => {
    const detail = (e as CustomEvent<{ name?: string }>).detail
    log(`🗑 Island destroyed: ${detail?.name}`)
  })

  window.addEventListener('loomor:error', (e) => {
    const detail = (e as CustomEvent<{ phase?: string; islandId?: string; message?: string; home?: string }>).detail
    error(`[${detail?.phase || 'runtime'}] ${detail?.islandId || 'global'}: ${detail?.message || ''}`, detail?.home)
  })

  window.addEventListener('loomor:effect-error', (e) => {
    const detail = (e as CustomEvent<{ effect?: string; phase?: string; error?: unknown }>).detail
    warn(`⚡ Effect "${detail?.effect}" ${detail?.phase}: ${String(detail?.error)}`)
  })

  log('DevTools initialized (F12 → console)')
}

/**
 * The dev server's own page marker — `<html data-loomor-dev="1">`.
 *
 * A marker, not a third global: `loomor serve` and `loomor build`
 * never write it, so the overlay plus the tracking hooks stay inert there even
 * though `IS_DEV` is true in any browser without a bundler. The reader is shared with
 * `runtime/devtrack.ts`, which uses the same fact to decide whether this MODULE is
 * imported at all — one predicate, so "inert here" and "not downloaded here" cannot
 * disagree.
 */
function devServerPage(): boolean {
  return isDevChannel()
}

/**
 * Boot the overlay/tools on a `loomor dev` page, once, on first use.
 *
 * Called from the tracking hooks below and from the hydration boot, so the
 * panel-side registry is live before the first island mounts — even though the
 * dev-only client module that also boots it loads asynchronously.
 */
export function ensureDevTools(): void {
  if (!devServerPage()) return
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if ((window as any).__LOOMOR_DEV__?.tools) { reattachPanel(); return }
  initDevTools()
}

/**
 * Put the panel back when the document replaced it.
 *
 * A soft navigation swaps `document.body`'s children WHOLESALE (`navigation.ts :: swapBody`
 * removes every body child before moving the destination's in, and `morph` assigns
 * `body.innerHTML`), and the overlay and the badge ARE body children — so the page move takes
 * them out of the document while `window.__LOOMOR_DEV__` keeps pointing at those same, now
 * detached nodes. Both entry points used to answer "already initialised" from that stale
 * namespace, so nothing re-attached them: after the first in-app link the badge was gone for
 * the rest of the session, `__LOOMOR_DEV__.open()` styled a node nobody could see, and every
 * later `log`/`warn`/`error` — an error raised by the NEW page included — was appended into a
 * detached container. That is the report this function answers: an error stays on screen, or a
 * panel stops tracking, after a soft navigation.
 *
 * Re-attaching is the whole fix. The namespace, the collected log lines, the badge's own
 * open/close handlers and the tracking maps are the SAME objects, so a page change costs two
 * `appendChild` calls and the panel keeps its history. It touches no page content: the panel
 * owns exactly these two nodes.
 * @private
 */
function reattachPanel(): void {
  const dev = (window as any).__LOOMOR_DEV__
  if (!dev?.overlay) return
  if (typeof document === 'undefined' || !document.body) return
  if (dev.overlay.parentNode !== document.body) document.body.appendChild(dev.overlay)
  if (dev.badge && dev.badge.parentNode !== document.body) document.body.appendChild(dev.badge)
}

/**
 * Mark a home's earlier error lines RESOLVED, and step back to the badge when nothing is
 * left live (report F16).
 *
 * The log is history and stays history: the line is not deleted, it is struck through grey
 * and prefixed `[RESOLVED]`, so a reader can still see what failed and that the failure is
 * over. One line about the recovery is appended, because a panel that silently rewrote its
 * own history would hide the transition. The panel only closes when it was open BECAUSE of
 * an error (`openedByError`) — a panel a person opened to read is not closed under them.
 * @private
 */
function resolveHome(home: string): void {
  const dev = (window as any).__LOOMOR_DEV__
  const live: Map<string, HTMLElement[]> | undefined = dev?.unresolvedErrors
  const lines = live?.get(home)
  if (!live || !lines || lines.length === 0) return
  live.delete(home)
  for (const line of lines) {
    line.textContent = String(line.textContent).replace('[ERROR]', '[RESOLVED]')
    line.style.cssText = 'padding:2px 0;color:#9ca3af;text-decoration:line-through;'
  }
  log(`✔ ${home} settled — ${lines.length} earlier error line${lines.length === 1 ? '' : 's'} marked resolved`)
  if (live.size === 0 && dev.openedByError) dev.close?.()
}

/**
 * Empty the log — the escape hatch for a line nothing will resolve (report F16).
 *
 * A history the panel can only grow is indistinguishable from a live failure once its cause
 * is gone, and an error whose home never writes again has no success to clear it. This drops
 * every line and the collected `tools.warnings`, returns to the badge, and leaves the
 * registry (`islands`/`bridges`/`bindings`/`effects`) alone: clearing a message is not
 * forgetting what is mounted.
 * @private
 */
function clearLog(): void {
  const dev = (window as any).__LOOMOR_DEV__
  if (!dev?.logContainer) return
  while (dev.logContainer.firstChild) dev.logContainer.removeChild(dev.logContainer.firstChild)
  dev.lineCount = 0
  dev.unresolvedErrors?.clear()
  const warnings = dev.tools?.warnings
  if (warnings) warnings.length = 0
  dev.close?.()
}

/** Record a mounted island for the panel (dev-only; a no-op without a browser or the marker). */
export function devTrackIsland(instance: { name?: string } | null | undefined): void {
  if (!instance?.name) return
  if (typeof window === 'undefined') return
  ensureDevTools()
  ;(window as any).__LOOMOR_DEV__?.tools?.islands.set(instance.name, instance)
}

/**
 * Drop a destroyed island from the panel's registry.
 *
 * Only when the slot still points at THIS instance: a replacement mount of the
 * same island name may already own it (coexisting instances).
 */
export function devUntrackIsland(instance: { name?: string } | null | undefined): void {
  if (!instance?.name) return
  if (typeof window === 'undefined') return
  const islands = (window as any).__LOOMOR_DEV__?.tools?.islands
  if (!islands || typeof islands.get !== 'function') return
  if (islands.get(instance.name) === instance) islands.delete(instance.name)
}

/** Record a resolved bridge API for the panel (dev-only; a no-op without a browser or the marker). */
export function devTrackBridge(id: string, api: unknown): void {
  if (!id) return
  if (typeof window === 'undefined') return
  ensureDevTools()
  ;(window as any).__LOOMOR_DEV__?.tools?.bridges.set(id, api)
}

/**
 * One adoption expectation the compiler emits for an `ssr` island:
 * the ref handle the SSR emitter stamped, the kind of node it is, the attribute name
 * (for `attr`) and a THUNK that returns the value this module would write at mount.
 *
 * The thunk shape is the point: it is only called when this report runs, so a page
 * that never reaches the dev gate never evaluates the expressions either.
 */
export type AdoptionCheck = [ref: string, kind: 'text' | 'attr', name: string | null, expected: () => unknown]

/**
 * Collapse layout whitespace before comparing an adopted TEXT run.
 *
 * The emitter puts every chunk on its own line (`html.join('\n')`) and indents a
 * nested run, so a run that shares a block element with elements arrives as
 * `"\n  Hi\n  "`. Whitespace is layout, the value is content; comparing the
 * collapsed text keeps a real tamper visible and does not report the framework's
 * own newlines. Attribute values are compared exactly — they carry no layout.
 * @private
 */
function collapseAdoptedText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/** One report per (island, ref, attribute) per page load, however many hydrations run. */
const reportedAdoption = new Set<string>()

/** A value as a reader can compare it: quoted, and short enough for one console line. */
function previewAdopted(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value)
  return text.length > 80 ? text.slice(0, 77) + '…' : text
}

/**
 * Report the refs whose SERVER markup disagrees with what this module would write —
 * and write nothing (09 row 102).
 *
 * Adoption's job is identity, not repair: one value has one writer (mount, update, a
 * `<For>` row), a write happens when a value MOVES, and the boot payload can be OLDER
 * than the markup it hydrates (a served `isr` page renders its `__data` snapshot), so
 * a "repair" here could repaint fresh HTML with a stale value. This function is the
 * sanctioned way to SEE such a difference: it reads the adopted node, compares, and
 * names the ref. It never assigns, never removes an attribute and never re-renders.
 *
 * The call site is gated (`if (isSSR && __isDev())` in the generated `hydrate`), so only
 * an SSR island in a dev realm builds the table; the `IS_DEV` gate is NOT repeated
 * here, because a test must be able to flip the generated gate alone. "No table" means
 * a build that FOLDED the gate, not every served page: a browser handed a module with
 * no bundler-defined `import.meta.env` is a dev realm by `IS_DEV`'s own rule (a
 * production `loomor serve` page included) — see dev-gate.test.js.
 *
 * Only ATTRIBUTE-form bindings are compared (`bindingIsAttribute`: SVG geometry, any
 * hyphenated `data-*`/`aria-*`) plus text runs — the two halves a transform between
 * the server and the client actually breaks. A property binding (`:value`,
 * `:tabindex`) and `:class`/`:style` (a grammar of their own) are out of scope.
 *
 * @param island - Island name, for the report line
 * @param refs - The handle map `hydrateSSR` returned
 * @param checks - Emitted expectations, one per adoptable static binding
 * @returns How many refs disagreed (also recorded, capped by the once-per-ref rule)
 */
export function verifyAdoption(island: string, refs: Record<string, any>, checks: AdoptionCheck[]): number {
  if (!refs || !Array.isArray(checks)) return 0
  let mismatches = 0
  for (const [ref, kind, name, expected] of checks) {
    const node = refs[ref]
    if (!node || typeof node !== 'object') continue
    let want: unknown
    try {
      want = expected()
    } catch {
      // An expression that throws while being read is the island's own failure and
      // has its own report (RuntimeAPI): a mismatch line would only mislabel it.
      continue
    }
    let have: string | null
    if (kind === 'text') {
      if (typeof (node as any).textContent !== 'string') continue
      have = (node as any).textContent
      want = want == null ? '' : String(want)
      // The SSR emitter's LAYOUT whitespace is not a disagreement (F-12,
      // loomor-permit): a text run that shares a block element with element
      // siblings sits on its own emitted line, so the server's node carries the
      // join newline and the indent around it while the client writes the value
      // alone. Comparing the collapsed text keeps the report about CONTENT — a
      // tampered word is still named — without a line on every healthy page.
      if (collapseAdoptedText(have) === collapseAdoptedText(want)) continue
    } else {
      if (!name || typeof (node as any).getAttribute !== 'function') continue
      have = (node as any).getAttribute(name)
      want = want == null ? null : String(want)
    }
    if (have === want) continue

    const key = `${island}\u0000${ref}\u0000${name || ''}`
    if (reportedAdoption.has(key)) continue
    reportedAdoption.add(key)
    mismatches++

    const where = kind === 'text' ? `text ${ref}` : `attribute "${name}" on ${ref}`
    const shown = (value: string | null) => (value === null ? 'absent' : JSON.stringify(previewAdopted(value)))
    console.warn(
      `[Loomor] hydration mismatch in "${island}": ${where} is ${shown(have)} on the server and ` +
      `${shown(want as string | null)} in the client — the server markup is kept (adoption writes nothing)`,
    )
    if (typeof window !== 'undefined') {
      const dev = (window as any).__LOOMOR_DEV__
      if (dev) {
        const list = (dev.hydrationMismatches ||= [])
        list.push({ island, ref, kind, name, server: have, client: want })
      }
    }
  }
  return mismatches
}

/** Log a message to the DevTools overlay. */
export function log(msg: string): void {
  if (!IS_DEV) return
  const dev = window.__LOOMOR_DEV__
  if (!dev?.logContainer) return

  const line = document.createElement('div')
  line.textContent = String(msg)
  line.style.cssText = 'padding:2px 0;'
  appendLine(dev.logContainer, dev, line)
}

/** Log a warning to the DevTools overlay. */
export function warn(msg: string): void {
  if (!IS_DEV) return
  const dev = window.__LOOMOR_DEV__
  if (!dev?.logContainer) return

  const lines = window.__LOOMOR_DEV__?.tools?.warnings
  if (lines) lines.push(msg)

  const line = document.createElement('div')
  line.textContent = '[WARN] ' + String(msg)
  line.style.cssText = 'padding:2px 0;color:#fbbf24;'
  appendLine(dev.logContainer, dev, line)
}

/**
 * Log an error to the DevTools overlay.
 *
 * `home` names the durable thing the failure is ABOUT — a bridge namespace, today — and it
 * is what lets a later success retire the line: the transport announces a landed write as
 * `loomor:bridge-synced` with the same namespace, and the panel marks this home's lines
 * resolved instead of leaving a recovered failure red for the rest of the session (report
 * F16). Without a home the line is history only, which is why the header carries a clear
 * button.
 */
export function error(msg: string, home?: string): void {
  if (!IS_DEV) return
  const dev = window.__LOOMOR_DEV__
  if (!dev?.logContainer) return

  const line = document.createElement('div')
  line.textContent = '[ERROR] ' + String(msg)
  line.style.cssText = 'padding:2px 0;color:#ef4444;font-weight:bold;'
  appendLine(dev.logContainer, dev, line)
  const key = home || ''
  const live = (dev.unresolvedErrors ||= new Map<string, HTMLElement[]>())
  const lines = live.get(key)
  if (lines) lines.push(line)
  else live.set(key, [line])
  // An error is when the log has to be seen: the footer opens itself, badge or not.
  // Warnings and plain log lines only fill the log.
  dev.open?.()
  // After `open` (a badge click clears it): the panel is on screen BECAUSE of this line.
  dev.openedByError = true
}
