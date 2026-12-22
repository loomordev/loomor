// Loomor Sandbox — Opaque Execution Capsule
// Governed by the sandbox spec in this repository
//
// Sandbox is an isolated execution environment for third-party libraries
// that cannot conform to Loomor's explicit reactivity model.
// It uses ShadowRoot for DOM isolation and SandboxIO for Bridge communication.
//
// Design Philosophy:
// - Opaque: Loomor does NOT know what happens inside
// - Isolated: No access to parent DOM, global selectors, or global listeners
// - IO-only: Communication ONLY through input(name, value) / output(name, value)
// - Explicit dispose: Mandatory teardown
// - Last resort: Not ergonomic, not convenient — use only when necessary

import { registerSandboxResolver } from './sandboxRegistry.js'

/**
 * Sandbox Profiles — predefined capability sets.
 * Enum is closed: chart | editor | game | animation | generic.
 */
export const SandboxProfile = {
  /** Chart libraries: Chart.js, D3.js, Leaflet */
  CHART: 'chart',
  /** Rich text / code editors: Monaco, ProseMirror, CodeMirror */
  EDITOR: 'editor',
  /** WASM games, WebGL renderers */
  GAME: 'game',
  /** Animation libraries: GSAP, Framer Motion, Anime.js */
  ANIMATION: 'animation',
  /** Generic — default, safest, most restricted */
  GENERIC: 'generic'
}

/**
 * Profile capability definitions
 */
const PROFILE_CAPABILITIES = {
  [SandboxProfile.GENERIC]: {
    shadowDOM: true,
    keyboard: false,
    clipboard: false,
    networking: false,
    fullscreen: false,
    pointerLock: false
  },
  [SandboxProfile.CHART]: {
    shadowDOM: true,
    keyboard: false,
    clipboard: false,
    networking: true,
    fullscreen: false,
    pointerLock: false
  },
  [SandboxProfile.EDITOR]: {
    shadowDOM: true,
    keyboard: true,
    clipboard: true,
    networking: true,
    fullscreen: false,
    pointerLock: false
  },
  [SandboxProfile.GAME]: {
    shadowDOM: false,  // Games need full canvas access
    keyboard: true,
    clipboard: false,
    networking: true,
    fullscreen: true,
    pointerLock: true
  },
  [SandboxProfile.ANIMATION]: {
    shadowDOM: true,
    keyboard: false,
    clipboard: false,
    networking: false,
    fullscreen: false,
    pointerLock: false
  }
}

/**
 * SandboxIO — Bidirectional communication channel between Island and Sandbox
 * Only dataflow, never control flow.
 */
class SandboxIO {
  _sandboxId: any
  _listeners: any
  _inputListeners: any
  _state: any

  constructor(sandboxId: any) {
    this._sandboxId = sandboxId
    /** @type {Map<string, Set<Function>>} */
    this._listeners = new Map<any, any>()
    /** @type {Map<string, Set<Function>>} */
    this._inputListeners = new Map<any, any>()
    /** @type {Map<string, any>} */
    this._state = new Map<any, any>()
  }

  /**
   * Send data INTO the sandbox (Island → Sandbox)
   *
   * The value is stored for `getInput` and every `onInput` listener is told about
   * it. This is the receiving half the live spelling (`:props`) needs:
   * without it a freshly pushed value would be readable but nobody would know it
   * arrived, so a canvas would only ever paint the first frame.
   *
   * @param {string} name
   * @param {any} value
   */
  input(name: any, value: any) {
    if (!name || typeof name !== 'string') {
      console.warn(`[SandboxIO] "${this._sandboxId}" — input name must be a string`)
      return
    }
    this._state.set(name, value)
    const listeners = this._inputListeners.get(name)
    if (listeners) {
      listeners.forEach((fn: any) => {
        try { fn(value) } catch (e: any) {
          console.error(`[SandboxIO] "${this._sandboxId}" — input listener error for "${name}":`, e)
        }
      })
    }
  }

  /**
   * Listen for data pushed INTO the sandbox (Sandbox side)
   *
   * Fires for FUTURE pushes only; the factory reads the value that is already there
   * with `getInput` when it starts. A listener is dataflow, not reactivity: the
   * capsule still owns its own render loop.
   *
   * @param {string} name
   * @param {Function} callback
   * @returns {Function} cleanup
   */
  onInput(name: any, callback: any) {
    if (!name || typeof name !== 'string' || typeof callback !== 'function') {
      console.warn(`[SandboxIO] "${this._sandboxId}" — onInput requires a name string and a callback`)
      return () => {}
    }
    if (!this._inputListeners.has(name)) {
      this._inputListeners.set(name, new Set<any>())
    }
    this._inputListeners.get(name).add(callback)
    return () => {
      const set = this._inputListeners.get(name)
      if (set) {
        set.delete(callback)
        if (set.size === 0) this._inputListeners.delete(name)
      }
    }
  }

  /**
   * Get the latest input value (called from inside Sandbox)
   * @param {string} name
   * @returns {any}
   */
  getInput(name: any) {
    return this._state.get(name)
  }

  /**
   * Send data OUT of the sandbox (Sandbox → Island)
   * @param {string} name
   * @param {any} value
   */
  output(name: any, value: any) {
    if (!name || typeof name !== 'string') {
      console.warn(`[SandboxIO] "${this._sandboxId}" — output name must be a string`)
      return
    }
    const listeners = this._listeners.get(name)
    if (listeners) {
      listeners.forEach((fn: any) => {
        try { fn(value) } catch (e: any) {
          console.error(`[SandboxIO] "${this._sandboxId}" — output listener error for "${name}":`, e)
        }
      })
    }
  }

  /**
   * Listen for output from the sandbox (Island side)
   * @param {string} name
   * @param {Function} callback
   * @returns {Function} cleanup
   */
  onOutput(name: any, callback: any) {
    if (!this._listeners.has(name)) {
      this._listeners.set(name, new Set<any>())
    }
    this._listeners.get(name).add(callback)
    return () => {
      const set = this._listeners.get(name)
      if (set) {
        set.delete(callback)
        if (set.size === 0) this._listeners.delete(name)
      }
    }
  }

  /**
   * Cleanup all listeners
   */
  destroy() {
    this._listeners.clear()
    this._inputListeners.clear()
    this._state.clear()
  }
}

/**
 * Sandbox — Opaque execution capsule with DOM isolation
 *
 * Two supported shapes:
 *   const box = createSandbox('chart', { profile: 'chart' })   // from a tag the
 *   box.mount((root, io) => ({ dispose() {} }))                // compiler built…
 *
 *   const box = createSandbox('chart', { profile: 'chart' })   // manual path:
 *   box.mount(host, (root, io) => ({ dispose() {} }))           // host + factory
 */
export class Sandbox {
  _disposeFn: any

  id: any
  profile: any
  capabilities: any
  _host: any
  _shadowRoot: any
  io: any
  _mounted: any
  _cleanupFns: any
  _lazy: any
  _pendingFactory: any
  _isolated: any
  _observer: any

  /**
   * @param {string} id — Unique sandbox identifier
   * @param {Object} [options]
   * @param {string} [options.profile='generic'] — SandboxProfile key
   * @param {boolean} [options.shadowDOM] — Override profile shadowDOM setting
   * @param {boolean} [options.lazy] — Defer activation until the host is visible
   */
  constructor(id: any, options: any = {}) {
    if (!id || typeof id !== 'string') {
      throw new Error('Sandbox requires a valid id')
    }

    this.id = id
    this.profile = options.profile || SandboxProfile.GENERIC
    if (!PROFILE_CAPABILITIES[this.profile]) {
      console.warn(`[Sandbox] "${id}" — unknown profile '${this.profile}'; falling back to 'generic' (enum: chart|editor|game|animation|generic)`)
      this.profile = SandboxProfile.GENERIC
    }
    this.capabilities = {
      ...PROFILE_CAPABILITIES[this.profile],
      ...(options.shadowDOM !== undefined ? { shadowDOM: options.shadowDOM } : {})
    }

    /** @type {HTMLElement|null} */
    this._host = null
    /** @type {ShadowRoot|null} */
    this._shadowRoot = null
    /** @type {Function|null} */
    this._disposeFn = null
    /** @type {SandboxIO} */
    this.io = new SandboxIO(id)
    /** @type {boolean} */
    this._mounted = false
    /** @type {Set<Function>} */
    this._cleanupFns = new Set<any>()
    /** @type {boolean} — activation waits for the host to be visible */
    this._lazy = options.lazy === true
    /** @type {Function|null} — a factory parked until activation */
    this._pendingFactory = null
    /** @type {boolean} — the isolated root exists and the content moved into it */
    this._isolated = false
    /** @type {Object|null} — the visibility trigger while activation is parked */
    this._observer = null
  }

  /**
   * Attach the capsule to a host element without mounting it yet.
   *
   * This is the form the compiler uses: the tag already produced the
   * host element (with the capsule's placeholder DOM inside it), so the capsule only
   * has to own it. The library is started later, by the island's own `mount(factory)`.
   *
   * @param {HTMLElement} container — The host element the tag rendered
   * @returns {Sandbox} this
   */
  attach(container: any) {
    if (!container || !this._isElement(container)) {
      throw new Error(`Sandbox "${this.id}" — attach requires a valid HTMLElement`)
    }
    if (this._host && this._host !== container) {
      console.warn(`[Sandbox] "${this.id}" — re-attached to a different host, the previous one is abandoned`)
    }
    this._host = container
    this._markHost(this.id, this.profile)

    // The host is where the capsule becomes real. A factory the island handed over
    // before the host existed (the compiler's ordering: capsules are created for
    // `init`, the host arrives with the render) starts here too — or waits for
    // visibility when the capsule is `lazy`.
    if (this._lazy) this._awaitVisibility()
    else this._activate()
    return this
  }

  /**
   * Mount the sandbox.
   *
   * - `mount(factory)` — the host came from `attach()` (the compiler's form).
   * - `mount(container, factory)` — the manual form: one call, host included.
   *
   * With `lazy: true` the DOM isolation and the factory run only once the host is
   * near the viewport; inputs sent before then are kept and readable through
   * `io.getInput` when the factory finally runs.
   *
   * @param {HTMLElement|Function} containerOrFactory
   * @param {Function} [maybeFactory] — (root, io) => { dispose: () => void }
   */
  mount(containerOrFactory: any, maybeFactory?: any) {
    let factory = maybeFactory
    let container = containerOrFactory

    if (typeof containerOrFactory === 'function' && maybeFactory === undefined) {
      factory = containerOrFactory
      container = this._host
    } else if (containerOrFactory && this._isElement(containerOrFactory)) {
      this.attach(containerOrFactory)
    }

    if (typeof factory !== 'function') {
      throw new Error(`Sandbox "${this.id}" — mount requires a factory function`)
    }

    // No host yet: an island may wire the library from `init` (before the render
    // produced the element) — the factory is parked until `attach()` arrives.
    if (!container || !this._isElement(container)) {
      this._pendingFactory = factory
      return
    }
    if (this._mounted) {
      console.warn(`[Sandbox] "${this.id}" — already mounted, disposing previous instance`)
      this.dispose()
      this._host = container
      this._markHost(this.id, this.profile)
    }

    this._pendingFactory = factory
    if (this._lazy) {
      this._awaitVisibility()
      return
    }
    this._activate()
  }

  /**
   * Make the capsule real: isolate the host's DOM and start the factory if the island
   * handed one over. Both halves are idempotent, and the factory is optional — a `<Sandbox>`
   * whose library the island never mounts is still an isolated capsule.
   * @private
   */
  _activate() {
    const container = this._host
    this._disconnectObserver()
    if (!container) return

    if (!this._isolated) {
      // Create isolated DOM root
      let sandboxRoot
      if (this.capabilities.shadowDOM) {
        try {
          if (!container.shadowRoot) this._shadowRoot = container.attachShadow({ mode: 'closed' })
          sandboxRoot = this._shadowRoot || container
        } catch (e: any) {
          console.warn(`[Sandbox] "${this.id}" — ShadowRoot failed (${e.message}), falling back to container`)
          sandboxRoot = container
        }
      } else {
        sandboxRoot = container
      }

      // The capsule's own DOM (the tag's children, or a hand-written placeholder) is
      // the mount surface the factory sees: `root.querySelector('canvas')`. Moving the
      // nodes — never cloning — keeps every binding the island already wired onto them.
      this._adoptContent(sandboxRoot)
      this._isolated = true
    }

    const factory = this._pendingFactory
    this._pendingFactory = null
    if (!factory) return

    // Call factory with isolated root + IO
    let result
    try {
      result = factory(this._shadowRoot || container, this.io)
    } catch (error: any) {
      console.error(`[Sandbox] "${this.id}" — factory failed:`, error)
      this._showError(container, error)
      return
    }

    // Store dispose function
    if (result && typeof result.dispose === 'function') {
      this._disposeFn = result.dispose
    }

    this._mounted = true
    // NOTE: __LOOMOR_DEVTOOLS__ is deprecated — the only dev globals are
    // __LOOMOR_DEV__ and __LOOMOR_BRIDGES__.
  }

  /**
   * Wait for the host to be visible before isolating it and running the factory (or
   * activate immediately when this environment has no IntersectionObserver — mounting
   * eagerly is the safe default).
   * @private
   */
  _awaitVisibility() {
    const container = this._host
    // Already waiting: one observer per capsule, however many times the island
    // attaches or hands a factory over while the host is still off screen.
    if (this._observer) return
    const scope: any = typeof window !== 'undefined' ? window : null
    if (!container || !scope || typeof scope.IntersectionObserver !== 'function') {
      this._activate()
      return
    }
    this._observer = new scope.IntersectionObserver((entries: any, observer: any) => {
      for (const entry of entries) {
        if (!entry.isIntersecting && !(entry.intersectionRatio > 0)) continue
        observer.disconnect()
        this._observer = null
        this._activate()
        break
      }
    }, { rootMargin: '200px' })
    this._observer.observe(container)
  }

  /**
   * Move every light-DOM child of the host into the capsule's root.
   *
   * With the `game` profile (no ShadowRoot) the root IS the host, so the content is
   * already in place and nothing moves.
   * @private
   */
  _adoptContent(root: any) {
    if (!this._host || root === this._host) return
    const children = Array.from<any>(this._host.childNodes || [])
    for (const child of children) {
      try { root.appendChild(child) } catch (e: any) { /* a node that refuses to move stays put */ }
    }
  }

  /** @private */
  _isElement(value: any) {
    if (!value || typeof value !== 'object') return false
    if (typeof HTMLElement === 'undefined') return true // non-browser: shaped double
    return value instanceof HTMLElement
  }

  /** @private */
  _markHost(id: any, profile: any) {
    if (!this._host || typeof this._host.setAttribute !== 'function') return
    this._host.setAttribute('data-loomor-sandbox', id)
    this._host.setAttribute('data-loomor-sandbox-profile', profile)
  }

  /** @private */
  _disconnectObserver() {
    if (this._observer) {
      try { this._observer.disconnect() } catch (e: any) { /* already gone */ }
      this._observer = null
    }
  }

  /**
   * Register a cleanup function (runs on dispose)
   * @param {Function} fn
   */
  onCleanup(fn: any) {
    if (typeof fn === 'function') {
      this._cleanupFns.add(fn)
    }
  }

  /**
   * Dispose the sandbox — mandatory teardown
   */
  dispose() {
    this._disconnectObserver()
    this._pendingFactory = null

    // Call factory dispose
    if (this._disposeFn) {
      try { this._disposeFn() } catch (e: any) {
        console.error(`[Sandbox] "${this.id}" — dispose error:`, e)
      }
      this._disposeFn = null
    }

    // Call registered cleanup functions
    this._cleanupFns.forEach((fn: any) => {
      try { fn() } catch (e: any) { /* silent */ }
    })
    this._cleanupFns.clear()

    // Destroy IO listeners
    if (this.io) {
      this.io.destroy()
    }

    // Clear host
    if (this._host) {
      this._host.removeAttribute('data-loomor-sandbox')
      this._host.removeAttribute('data-loomor-sandbox-profile')
      this._host = null
    }

    this._shadowRoot = null
    this._isolated = false
    this._mounted = false
  }

  /**
   * Get a direct reference to the sandbox root (for advanced use only)
   * @returns {HTMLElement|ShadowRoot|null}
   */
  getRoot() {
    return this._shadowRoot || this._host
  }

  /**
   * Show error state in the container
   * @private
   */
  _showError(container: any, error: any) {
    container.innerHTML = `
      <div data-loomor-sandbox-error style="
        padding: 1rem;
        border: 2px solid #e74c3c;
        border-radius: 8px;
        background: #fdf0ef;
        color: #c0392b;
        font-family: monospace;
      ">
        <strong>Sandbox Error — "${this.id}"</strong>
        <p>${error?.message || 'Unknown error'}</p>
      </div>
    `
  }
}

/**
 * Create a Sandbox instance
 * @param {string} id
 * @param {Object} [options]
 * @returns {Sandbox}
 */
/**
 * Create a Sandbox capsule.
 * @param id - Capsule id (`<Sandbox name>` or a runtime-built one)
 * @param options - Profile, root/host elements, props
 * @returns The Sandbox instance
 */
export function createSandbox(id: any, options: any = {}): Sandbox {
  return new Sandbox(id, options)
}

/**
 * Resolve the capsule a `<Sandbox name>` tag declared, for an island built by the
 * RUNTIME (no compiled template).
 *
 * The compiled path creates its capsules from the template's tag records; this is the
 * same rule for the runtime path: the island element is the lookup scope, one host maps
 * to one capsule (created on first use), and the capsule is disposed with the island.
 * A name the markup never carried resolves to `undefined` — the contract's answer for a
 * capsule that does not exist.
 *
 * Reached through `sandboxRegistry.ts`, so a page that declares no capsule never loads
 * this module at all; the function itself is unchanged (report R-07b, edge E3b).
 *
 * @param {HTMLElement} root — The island element
 * @param {Object} registry — The per-island capsule map (kept by the caller)
 * @param {Function} onCleanup — The island's cleanup registry
 * @returns {(name: string) => Sandbox|undefined}
 */
export function sandboxFromHosts(root: any, registry: any, onCleanup: any) {
  return (name: any) => {
    if (!name || typeof name !== 'string') return undefined
    if (registry[name]) return registry[name]
    if (!root || typeof root.querySelectorAll !== 'function') return undefined

    let host = null
    for (const candidate of root.querySelectorAll('[data-loomor-sandbox]')) {
      if (candidate.getAttribute('data-loomor-sandbox') === name) { host = candidate; break }
    }
    if (!host) return undefined

    const capsule = createSandbox(name, {
      profile: (typeof host.getAttribute === 'function' ? host.getAttribute('data-loomor-sandbox-profile') : null) || undefined,
      lazy: typeof host.hasAttribute === 'function' && host.hasAttribute('data-loomor-sandbox-lazy')
    })
    registry[name] = capsule
    capsule.attach(host)
    if (typeof onCleanup === 'function') onCleanup(() => capsule.dispose())
    return capsule
  }
}

// The mount paths reach capsule resolution through `sandboxRegistry.ts`, which keeps this
// module off a page that declares no capsule (report R-07b, E3b). Registering here, at
// module evaluation, is what makes that indirection transparent: the compiled island that
// owns a `<Sandbox>` host also imports `createSandbox` from this module, so the resolver
// is in place before its mount asks for it — and the call stays synchronous.
registerSandboxResolver(sandboxFromHosts)

export default { Sandbox, SandboxIO, SandboxProfile, createSandbox, sandboxFromHosts }
