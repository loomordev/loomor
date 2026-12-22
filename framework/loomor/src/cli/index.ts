// The CLI barrel: the three processes Loomor runs, and nothing that invents a
// second registry. Bridge discovery belongs to `scanProject`, so an
// older `bridges.init.js` generator that walked `features/*/bridges` by a different
// rule is gone rather than kept as a second opinion.

// The framework dev server: manifest routes, per-request SSR,
// on-demand island compile, runtime/source URLs, generated entries, sitemap.
export { createDevServer, startDevServer, loadProjectConfig, matchRoute } from './dev-server.js'

// The production process: the same renderer, the app's service API
// routes, and filesystem-backed ISR for pages that declare a TTL.
export { createServeServer, startServe, parseServeArgs } from './serve.js'
export { IsrStore, isrKey } from './isrStore.js'
