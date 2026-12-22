// Loomor Config — centralized configuration with defaults and merge support

/** A build target the compiler may hand to esbuild. */
export type BuildTarget = 'es2018' | 'es2020' | 'es2022' | 'esnext' | (string & {})

export interface BuildOptions {
  target?: BuildTarget
  minify?: boolean
  [option: string]: unknown
}

/**
 * How compiled island modules carry source maps (row 61).
 *
 * `auto` is the default: a map exists where a developer reads a stack (the dev
 * server), and not in production (`loomor serve`). `true` keeps maps on both;
 * `false` turns them off everywhere.
 */
export type SourcemapMode = 'auto' | boolean

/**
 * The path asking for a map. The contract is per consumer, not one global switch —
 * `loomor build` is deliberately absent: it writes static HTML and no JS module, so
 * there is no generated module to map (see `build.ts`). `dev` and `serve` are the
 * two consumers.
 */
export type SourcemapTarget = 'dev' | 'serve'

/**
 * Resolve the `sourcemaps` setting for one consumer.
 *
 * This function is the contract in one place: `auto` means dev-only, `true` means
 * every path that serves a compiled module, and `false` means none. A missing value
 * is `auto` — an unset key must behave like the documented default, not like `false`.
 */
export function resolveSourcemap(mode: SourcemapMode | undefined, target: SourcemapTarget): boolean {
  if (mode === true) return true
  if (mode === false) return false
  return target === 'dev'
}

export interface SsrOptions {
  streaming?: boolean
  prerender?: string[]
  [option: string]: unknown
}

export interface RoutingOptions {
  /**
   * The ONE feature mounted at the URL root: `home/pages/index.html`
   * is `/`, and every other feature keeps its own name as the prefix. It owns that
   * one page — a second HTML under its `pages/` is a route family of its own, and the
   * scan refuses it.
   */
  base?: string
  /**
   * Page-level URL exceptions, keyed `'<feature>/pages/<path>.html'` and valued
   * with the absolute route that page owns. The standard tree needs none.
   */
  routes?: Record<string, string>
  /**
   * One sample URL per route PATTERN, keyed by the manifest route
   * (`'/products/:id': '/products/p1'`). A pattern owns no URL, so a tool that must
   * make a request — `doctor`'s render pass — renders this one and reports under the
   * pattern. The scan refuses a sample for a static route, one whose route is not in
   * the manifest, and one that does not fit its pattern.
   */
  samples?: Record<string, string>
  trailingSlash?: 'auto' | 'always' | 'never'
  extensions?: boolean
  [option: string]: unknown
}

/** A plugin is anything with a readable name; the array order is the run order. */
export interface PluginLike {
  name?: string
  [member: string]: unknown
}

/**
 * Compiler extensions (compiler/extensions.ts).
 *
 * `compiler.extensions` is read by `dev`, `build` AND `serve` — three commands, one
 * declaration. It is a declared key, not a passthrough: `LoomorConfig` copies only
 * what it knows, so a key that three commands read and the type omits would stop
 * arriving the day the project config is normalized (which it now is).
 */
export interface CompilerOptions {
  /** Extension passes, in run order (an `ExtensionHost` is accepted too). */
  extensions?: unknown[]
  [option: string]: unknown
}

/**
 * The project's compiled stylesheet (`dev.tailwind`).
 *
 * `input` is the authored CSS entry, `out` the file the compiler writes (relative to
 * the project root) and `url` the path the dev server answers with it. All three are
 * read by `compileTailwind`; `url` is optional because a project may compile the sheet
 * only to serve it through its own asset root.
 *
 * `input` is OPTIONAL: unset means the front's own
 * `apps/<app>/shared/styles/tailwind.css`, the way a record folder derives from the
 * tree. A stylesheet is payload, and one project-wide sheet is one folder every server
 * copies.
 */
export interface TailwindOptions {
  /**
   * Authored CSS entry, relative to the project root. Unset means the front's own
   * `apps/<app>/shared/styles/tailwind.css`. Still required for a project with no
   * `fronts` — there is no tree to derive from.
   */
  input?: string
  /** Compiled output file, relative to the project root. */
  out: string
  /** Path the dev server serves the compiled sheet at (e.g. `/css/tailwind.css`). */
  url?: string
}

/**
 * The record-events fan-out, declared once per command that needs it.
 *
 * `relay` is the deployment's own pub/sub (see `createBusRelay`); `instanceId` names
 * this process so the hub drops the echo of its own publish. Both are validated at
 * boot by `bridgeEventOptions()`: a declared relay that cannot fan out fails the boot.
 */
export interface BridgeEventsOptions {
  /** `{ publish(message), subscribe(onMessage) }` — see `loomor/server/bridgeEvents`. */
  relay?: {
    publish(message: unknown): unknown
    subscribe(onMessage: (message: any) => void): unknown
  }
  /** This process's name on the relay. Default: a random id per process. */
  instanceId?: string
}

/** Where the app's backend lives — ONE declaration. */
export interface BackendOptions {
  /** Origin with no path, e.g. `https://api.example.com`. Omitted = same origin. */
  origin?: string
}

/**
 * The project-wide half of a bridge's read contract (F39).
 *
 * `read` is declared per bridge, because it is a property of the record. The CREDENTIAL
 * that an `owner` record demands cannot be: it is server-side, one per deployment, and
 * it must never travel in a `.bridge.js` file (that file runs in the browser). So it is a
 * project key, read from the environment like `session.secret`.
 */
export interface BridgeOptions {
  /**
   * The bearer token `read: 'owner'` records demand on `GET /api/bridges/<ns>` and
   * `GET /api/<id>`. From the environment, never the repository.
   */
  ownerToken?: string
}

/**
 * The app's offline shell: the worker source, and the two names it is served under.
 *
 * Declared rather than dropped into `public/`, because `public/` is copied verbatim:
 * nothing scans it, nothing stamps it, and a cache name written as a constant there is a
 * name no deploy ever changes. `build`, `dev` and `serve` emit this entry's bytes at
 * `url`, with `__LOOMOR_SW_VERSION__`/`__LOOMOR_SW_CACHE__`/`__LOOMOR_SW_SCOPE__`
 * replaced by the version derived from the entry and the front's static folder. An entry
 * that leaves neither token is refused — see `compiler/serviceWorker.ts`.
 */
export interface ServiceWorkerDeclaration {
  /**
   * The worker source, relative to the project root
   * (`apps/store/shared/workers/offline.worker.loomor`). A `.loomor` entry ships its
   * `<Script>` block and nothing around it (markup is refused — a worker has no
   * document); a plain `.js` script ships itself, the earlier shape.
   */
  entry: string
  /** Base cache name; the emitted worker receives `<cacheName>-<version>`. */
  cacheName?: string
  /** Registration scope (a URL path). Default `/`. */
  scope?: string
  /** The URL the worker is served at. Default `/sw.js`. */
  url?: string
}

/**
 * The project's session cookie — name, signing secret and scope.
 *
 * `cookieName` and `secret` are a PAIR: a cookie the framework SIGNS needs both, so a
 * project that declares one without the other refuses at boot rather than minting an
 * identity nobody can verify (`cli/cookies.ts :: resolveSessionOptions`). There is no
 * invented default name — an invented one silently creates a second identity beside the
 * one the app already issues.
 *
 * A front may override any of these keys through `fronts.<name>.session`.
 */
export interface SessionOptions {
  /** The session cookie's name. Required for `cookies.session`. */
  cookieName?: string
  /** The signing secret (from the environment, never the repository). */
  secret?: string
  /** Cookie path. Default `/`. */
  path?: string
  /** `Domain` — the opt-in SSO shape; absent keeps the cookie host-only. */
  domain?: string
  /** `SameSite`. Default `lax`; `none` needs `secure`. */
  sameSite?: 'lax' | 'strict' | 'none'
  /** `Secure`. Unset = on, except a loopback http request (so dev works). */
  secure?: boolean
  /** Session lifetime in seconds; absent = a session cookie that dies with the browser. */
  maxAge?: number
}

/** One deployable front of a multi-front project. */
export interface FrontDeclaration {
  /**
   * The app tree this front's UI comes from, relative to the project root and spelled
   * `apps/<app>` (`apps/admin`). It is a BASE selection: the app's own pages, which
   * `routes`/`features` add to. Validated at boot by `fronts.ts` — a root that names no
   * app tree is a build error, and `fronts.<name>.root` is the declared answer when two
   * apps ship an island with the same name.
   */
  root?: string
  /** Route patterns from the manifest (`'/products/:id'`). */
  routes?: string[]
  /** Feature names; their pages are selected too (union with `routes`). */
  features?: string[]
  /** Public origin of this front (sitemap/canonical/link checks). */
  origin?: string
  /** Port for dev/serve when no flag or LOOMOR_PORT is given. */
  port?: number
  /** `build` output directory, relative to the project root. */
  outDir?: string
  // `data` and `mocks` are NOT front keys: a record folder is derived from
  // the app tree — `apps/<app>/__data` and `apps/<app>/__mocks` — so one front cannot
  // shadow another's path and a project-wide folder cannot serve several fronts.
  /**
   * This front's OWN development fixtures, relative to the project root. Unset means
   * "use the derived folder", `apps/<app>/__mocks`.
   *
   * The same shape as `data` and the same replacement rule, because a fixture IS a
   * record with a shorter life: `<bridgeId>.mock.js` beside `<bridgeId>.json`. It is
   * only ever read by `dev` — `build`/`serve` do not open the folder — so a per-front
   * copy costs nothing at deploy time and removes the alternative: one shared folder
   * whose fixtures for a sibling front's bridge made a single-front dev process fail.
   */
  mocks?: string
  /**
   * This front's OWN static folder, relative to the project root — what the front
   * serves at `/` (favicon, fonts, images). Unset means "use the project's `./public`".
   *
   * A per-front folder is the deployment-safe shape: a favicon or a font a front never
   * references is payload a sibling's server should not have to carry, and the folder
   * is part of what a build copies verbatim.
   */
  public?: string
  /**
   * This front's own session cookie scope. Unset means "whatever `session`
   * says"; a front on its own subdomain may set `domain`/`maxAge` and keep the rest.
   */
  session?: SessionOptions
  /**
   * This front's own offline shell. Unset means "whatever `serviceWorker` says" — and a
   * project with no front to hang it on declares the top-level key instead.
   */
  serviceWorker?: ServiceWorkerDeclaration
}

/**
 * The `fronts` declaration: one entry per deployable front, plus `default`.
 *
 * `default` is a SIBLING of the front keys, not a front. TypeScript cannot express
 * "every key is a `FrontDeclaration` except this one": an index signature has no way to
 * exclude a literal key, so `{ default?: string } & Record<string, FrontDeclaration>`
 * rejects `default` itself, while `[front: string]: FrontDeclaration | string` accepts
 * `store: 'apps/store'`. This interface therefore keeps the permissive union — the only
 * shape that lets a config declare both keys — and the STRICT check lives one level up,
 * on `defineConfig`, which sees the literal keys (see `FrontsCheck`). A project that
 * annotates `LoomorUserConfig` by hand gets the permissive form, which is why
 * `compiler/fronts.ts` rejects the same shapes at boot.
 */
export interface FrontsOptions {
  /** The front a bare command serves (a sibling of the front keys, not a front). */
  default?: string
  /**
   * One deployable front per key. Typed `string` only because `default` is a sibling;
   * `defineConfig` rejects a string here, and so does the boot-time validator.
   */
  [front: string]: FrontDeclaration | string | undefined
}

/**
 * The type a wrong `fronts` entry collapses to. A template literal on purpose: it is
 * the error TEXT the author reads, since TypeScript prints a type's name only when the
 * name is short enough to quote.
 */
type NotAFrontDeclaration = `fronts entries must be FrontDeclaration objects; only 'default' takes a string`

/**
 * One literal `fronts` object, checked key by key: `default` is a name, every other key
 * is a declaration. `string extends keyof F` means `F` is not a literal (an annotated
 * `LoomorUserConfig`, a `Record<string, FrontDeclaration>` variable, the merged config),
 * and a widened map has no keys to inspect — passthrough rather than a false rejection.
 */
type CheckedFronts<F> = string extends keyof F
  ? F
  : {
      [K in keyof F]: K extends 'default'
        ? string | undefined
        : F[K] extends FrontDeclaration | undefined
          ? F[K]
          : NotAFrontDeclaration
    }

/** The same check applied to the config literal `defineConfig` receives. */
type FrontsCheck<C> = C extends { fronts?: infer F }
  ? Omit<C, 'fronts'> & { fronts?: CheckedFronts<F> }
  : C

/**
 * `loomor serve` — the production process: where it listens, where it
 * caches, and how a deployment with more than one instance keeps every replica's pages
 * current.
 */
export interface ServeOptions {
  /** Port; a `--port` flag and `LOOMOR_PORT` win over it. */
  port?: number
  /** Bind address. Default `127.0.0.1` — being reachable is the deployment's decision. */
  host?: string
  /** ISR cache directory, relative to the project root (default `.loomor/cache/<front>`). */
  cacheDir?: string
  /**
   * The record-events stream.
   *
   * `relay` is the fan-out: the hub holds its subscriptions in one process, so with more
   * than one instance behind a load balancer a write on replica A never reaches a page
   * connected to B. Every replica passes the same relay, built from the deployment's own
   * pub/sub (`createBusRelay` from `loomor/server/bridgeEvents`); omitting it is the
   * single-instance default, where there is nobody to fan out to. A relay that cannot
   * fan out fails the boot, because a server that started is a server nobody re-checks.
   */
  bridgeEvents?: BridgeEventsOptions
}

/**
 * The sitemap `/sitemap.xml` — the front's URL list, from one definition.
 *
 * `exclude` is the only knob: routes the tree serves but a search engine should not
 * index (`/checkout`, a preview route). Three readers agree on it: `loomor dev` answers
 * the URL, `loomor build` writes the same document into the artifact, and `loomor serve`
 * answers it — a preview, a build and a served origin that disagree about the site's own
 * URLs are two sitemaps with one name.
 */
export interface SitemapOptions {
  /** Routes to leave out, written as served (`'/checkout'`). */
  exclude?: string[]
}

/**
 * The dev-server knobs — what a folder cannot express (a port, a not-found route, the
 * asset directory, the Tailwind build) plus the hydration scheduling budget.
 *
 * `hydrationBudget` is the one key here that is NOT dev-only at runtime: the scheduler
 * spends the same weight in every mode, and only the over-budget REPORT is dev-gated
 * It lives under `dev` because that is the group a project edits, and
 * the number is carried to the browser verbatim — never re-derived from a template.
 */
export interface DevOptions {
  /** Port `loomor dev` listens on (a `--port` flag and `LOOMOR_PORT` win). */
  port?: number
  /** Bind address. Default `127.0.0.1`; `--host` wins over it. */
  host?: string
  /**
   * The route whose rendered body is served with status 404 for an unknown URL.
   * Default `/system/not-found`; `loomor serve` reads the same key and falls back to
   * `/404` when the project declares none.
   */
  notFound?: string
  /** The project's stylesheet, compiled at boot and on every rebuild. */
  tailwind?: TailwindOptions
  /**
   * Whether `loomor dev` boots `apps/<app>/__mocks` over `apps/<app>/__data`.
   *
   * Default `true` — a fixture is what a front develops against before a backend
   * exists. Set it to `false` once the backend is live: the dev server then boots the
   * model production boots, records come from `__data`, and an edit to a fixture no
   * longer changes what a page paints. It is a PROJECT declaration, not a per-run flag,
   * because the fixture layer is not a build mode: `dev.mocks === false` must mean the
   * same thing on every machine that runs the command.
   *
   * `__mocks` stays on disk and stays out of every artifact; only the layer that reads
   * it is off, so switching back is one word.
   */
  mocks?: boolean
  /** Watch the served trees and rebuild. Default `true`; `false` disables watching. */
  reload?: boolean
  /** Milliseconds a save storm is collapsed into. Default `60`; a rebuild is deferred, never dropped. */
  reloadDebounce?: number
  /** The record stream's fan-out for a development process. */
  bridgeEvents?: BridgeEventsOptions
  /**
   * Hydration budget in DOM-NODE weight per frame. Default 400.
   *
   * The scheduler yields to the next frame once a frame has spent this much, and an
   * island always hydrates in one piece even when it alone is heavier. One number per
   * project, published on the page and applied by the runtime's scheduler.
   */
  hydrationBudget?: number
  [option: string]: unknown
}

/**
 * Generated declarations (`.loomor/types`).
 *
 * Read by `dev` (when `enabled` is exactly `true`) and by `build` (unless its caller
 * passes `types: false` — `loomor build` itself has no flag for it). Declared, not
 * passed through: `LoomorConfig` copies only what it knows, and a key three commands
 * read must survive that copy.
 */
export interface TypesOptions {
  /** Generate `.d.ts` declarations. Opt-in in dev; on in `build` unless disabled. */
  enabled?: boolean
  /** Output directory, relative to the project root. Default `.loomor/types`. */
  outDir?: string
  [option: string]: unknown
}

/**
 * The folders a project keeps under `apps/` that are NOT app trees.
 *
 * The framework reserves no name of its own: a folder under `apps/` is read by its
 * SHAPE (it needs `features/` or `shared/`), so a folder a frontend merely SERVES —
 * `apps/public` (favicon, fonts, og images) — needs no entry unless it grows a folder
 * that looks like a tree. Declaring one here says it outright, before the shape is
 * read. The bridge RECORDS are not such a folder either: they are derived from the app
 * tree (`apps/<app>/__data`, `apps/<app>/__mocks`), so there is no path to
 * declare and no name to legalize.
 *
 * The removed project-wide shell (`apps/__shared`) is not a folder this key can legalize:
 * the scan refuses it.
 */
export interface AppFolderOptions {
  /** Folder names directly under `apps/` never to read as a tree. */
  ignore?: string[]
}

/**
 * What a project may write in `loomor.config.ts` — every field optional.
 *
 * Every key here is READ by a command; a key that is not declared here is ignored
 * (`LoomorConfig` copies only what it knows). The surface is deliberately small: the
 * tree declares the app, so config answers only what a folder cannot (a path, a port,
 * a host exception).
 */
export interface LoomorUserConfig {
  /**
   * A label for humans — metadata, not a lookup.
   *
   * Optional and NEVER read by the framework: the tree does not depend on it (a folder
   * is found by its shape), so a project without a `name` is not a project with a
   * defect. Kept in the schema because every project writes one and "what does it do?"
   * deserves a checked answer: nothing.
   */
  name?: string
  // `data` and `mocks` are NOT project keys. The record and fixture folders
  // are derived per app tree (`apps/<app>/__data`, `apps/<app>/__mocks`), so no config
  // key can point two fronts at one folder. Keep this comment where the key used to be:
  // a project that still declares one is refused by the constructor, not ignored.
  /**
   * Folders under `apps/` that are not app trees (`apps/public`). The
   * scan reads every other folder by its shape, so this key is the only list.
   */
  apps?: AppFolderOptions
  /** `/sitemap.xml` (loomor dev). Absent = every route. */
  sitemap?: SitemapOptions
  /** The app's backend origin; its one reader is the page manifest. */
  backend?: BackendOptions
  /** Fronts of this project; absent = one front with every page (today's behaviour). */
  fronts?: FrontsOptions
  /**
   * The project-wide half of a bridge's `read` contract (F39): the token an `owner`
   * record demands. Read by `dev` and `serve`; never by a page.
   */
  bridges?: BridgeOptions
  /**
   * The project's session cookie: the name the framework signs, the secret it
   * signs with, and the scope it writes. Read by `cli/cookies.ts` and resolved per front;
   * `doctor` prints the effective name and scope and never the secret.
   */
  session?: SessionOptions
  /**
   * The project's offline shell, for a tree with no `fronts` to declare one per front.
   * A front's own `serviceWorker` wins over this.
   */
  serviceWorker?: ServiceWorkerDeclaration
  /**
   * Compiler extensions for `dev`, `build` and `serve` (`compiler.extensions`).
   */
  compiler?: CompilerOptions
  /**
   * Extra Loomor PACKAGES this project mounts, beyond its `dependencies`
   * the explicit form, and the only way to mount one that is not a
   * direct dependency — a linked workspace, a hoisted transitive, a tarball.
   */
  thirdParty?: string[]
  /** Generated declarations: `dev` and `build`. */
  types?: TypesOptions
  build?: BuildOptions
  /** Source maps for compiled island modules. Default `'auto'` (dev-only). */
  sourcemaps?: SourcemapMode
  ssr?: SsrOptions
  routing?: RoutingOptions
  dev?: DevOptions
  /** The production process: `loomor serve`. */
  serve?: ServeOptions
  plugins?: PluginLike[]
}

/** The fully-resolved config every framework module reads. */
export class LoomorConfig {
  name: string | undefined
  apps: AppFolderOptions
  sitemap: SitemapOptions
  backend: BackendOptions
  fronts: FrontsOptions | undefined
  bridges: BridgeOptions
  serviceWorker: ServiceWorkerDeclaration | undefined
  session: SessionOptions | undefined
  compiler: CompilerOptions
  thirdParty: string[]
  types: TypesOptions
  build: BuildOptions
  sourcemaps: SourcemapMode
  ssr: SsrOptions
  routing: RoutingOptions
  dev: DevOptions
  serve: ServeOptions
  plugins: PluginLike[]

  constructor(userConfig: LoomorUserConfig = {}) {
    // The single-tree layout is GONE: `features` and `cabins` pointed into a
    // `packages/` tree that no longer exists, and a key that is quietly ignored would
    // scan an empty project and report "no pages" — naming the wrong defect. A project
    // that still declares one is told which folder to move and where.
    const removed = ['features', 'cabins'].filter((key) => key in (userConfig as any))
    if (removed.length > 0) {
      throw new Error(
        `[loomor config] \`${removed.join('`, `')}\` named the \`packages/\` tree, which no longer ` +
        `exists: every tree lives under \`apps/\` now — an audience app at \`apps/<app>/features/\` ` +
        `with its OWN shell at \`apps/<app>/shared/\` (islands, cabins, bridges, layout). There is ` +
        `no project-wide shell — \`apps/__shared/\` is refused by the scan. Move the folders and ` +
        `delete the key(s).`,
      )
    }
    // A project-wide record folder cannot serve several fronts: every reader would have
    // to guess whose record it is. The path is derived from the app tree now, so a key
    // that names it is refused with the destination rather than silently ignored.
    const recordKeys = ['data', 'mocks'].filter((key) => key in (userConfig as any))
    if (recordKeys.length > 0) {
      throw new Error(
        `[loomor config] \`${recordKeys.join('`, `')}\` is not a project key any more: a record folder ` +
        `belongs to ONE front, so it is derived from the app tree — \`apps/<app>/__data\` and ` +
        `\`apps/<app>/__mocks\`. Move the folder under each app and delete the key.`,
      )
    }
    this.name = userConfig.name
    // Read by the scan (`appTrees`) on every command: a folder a project keeps beside
    // its apps without a tree behind it would otherwise be discovered the day someone
    // adds a `shared/` in it.
    this.apps = { ignore: userConfig.apps?.ignore || [] }
    this.sitemap = userConfig.sitemap || {}
    this.backend = userConfig.backend || {}
    this.fronts = userConfig.fronts
    // Carried whole, like `dev`: the two servers read `ownerToken` and nothing else, so a
    // future read knob needs no class change.
    this.bridges = userConfig.bridges || {}
    // Carried whole: `build`, `dev`, `serve` and `doctor` all resolve it through
    // `compiler/serviceWorker.ts`, so a knob added there needs no change here.
    this.serviceWorker = userConfig.serviceWorker
    // Carried whole, like `dev`: the cookie reader resolves the per-front override and
    // validates the scope at boot (`cli/cookies.ts :: resolveSessionOptions`), so a new
    // session knob needs no change here.
    this.session = userConfig.session
    // Carried whole, like `dev`: the extension host reads `compiler.extensions`, and a
    // future compiler option must not need a class change to keep arriving.
    this.compiler = userConfig.compiler || {}
    // the explicit package list, carried through untouched — the scan
    // unions it with the project's own dependency list.
    this.thirdParty = userConfig.thirdParty || []
    // Carried whole: `dev` reads `enabled` and `outDir`, `build` reads both. Kept as
    // one object so a future declaration knob needs no class change.
    this.types = userConfig.types || {}
    this.build = {
      target: userConfig.build?.target || 'es2020',
      minify: userConfig.build?.minify !== false,
      ...userConfig.build,
    }
    // Top-level on purpose (row 61): a `build.sourcemap` key implied that
    // `loomor build` read it. This one is about COMPILED ISLAND MODULES and its
    // readers are named by `SourcemapTarget`.
    this.sourcemaps = userConfig.sourcemaps ?? 'auto'
    this.ssr = {
      streaming: userConfig.ssr?.streaming !== false,
      prerender: userConfig.ssr?.prerender || [],
      ...userConfig.ssr,
    }
    this.routing = {
      base: userConfig.routing?.base || '',
      routes: userConfig.routing?.routes || {},
      samples: userConfig.routing?.samples || {},
      trailingSlash: userConfig.routing?.trailingSlash || 'auto',
      extensions: userConfig.routing?.extensions !== false,
      ...userConfig.routing,
    }
    this.dev = userConfig.dev || {}
    // Read straight off the project's own object by `cli/serve.ts` (`config.serve?.port`),
    // so the typed surface has to carry it through untouched: a `defineConfig` project that
    // declared a relay would otherwise boot a hub without one and fan out to nobody.
    this.serve = userConfig.serve || {}
    this.plugins = userConfig.plugins || []
  }

  merge(userConfig: LoomorUserConfig): LoomorConfig {
    return new LoomorConfig({
      name: userConfig.name ?? this.name,
      apps: { ignore: userConfig.apps?.ignore || this.apps.ignore },
      sitemap: { ...this.sitemap, ...userConfig.sitemap },
      backend: { ...this.backend, ...userConfig.backend },
      fronts: userConfig.fronts ?? this.fronts,
      bridges: { ...this.bridges, ...userConfig.bridges },
      serviceWorker: userConfig.serviceWorker ?? this.serviceWorker,
      session: userConfig.session ?? this.session,
      compiler: { ...this.compiler, ...userConfig.compiler },
      thirdParty: userConfig.thirdParty ?? this.thirdParty,
      types: { ...this.types, ...userConfig.types },
      build: { ...this.build, ...userConfig.build },
      sourcemaps: userConfig.sourcemaps ?? this.sourcemaps,
      ssr: { ...this.ssr, ...userConfig.ssr },
      routing: { ...this.routing, ...userConfig.routing },
      dev: { ...this.dev, ...userConfig.dev },
      serve: { ...this.serve, ...userConfig.serve },
      plugins: [...(this.plugins || []), ...(userConfig.plugins || [])],
    })
  }

}

export default function defineConfig<C extends LoomorUserConfig>(
  config: C & FrontsCheck<C>,
): LoomorConfig {
  return new LoomorConfig(config)
}
