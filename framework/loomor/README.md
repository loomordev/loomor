# Loomor

> An HTML-base, SSR-first, island-architecture framework for the modern web.

**Loomor** is a framework for web applications built on island architecture with a
compiler-heavy approach with runtime-light. It is **HTML-base**: a page is a plain HTML
document, a template is HTML, and the build writes HTML back. Loomor adds no second markup
language of its own — there is no JSX. A project is its folders: the scan discovers routes,
islands and bridges from where they sit, and one CLI is the only host of the pipeline —
there is no Vite plugin, no router file and no `app.js`.

## 🔗 Links

- [Website](https://loomor.dev)
- [GitHub repository](https://github.com/loomordev/loomor)

## 🌟 Features

- 🌐 **HTML-base**: a page is a plain HTML document, and a template is HTML — no JSX
- ⚡ **SSR-first**: the server renders the page, and only its islands hydrate
- 🏝️ **Island architecture**: interactive units stay isolated, so the rest of the page stays static
- 🔄 **Reactive bridges**: shared state between islands, declared where it is read
- 🎯 **Compiler-heavy, runtime-light**: the work happens at compile time
- 🧩 **Feature-first structure**: pages, islands and bridges live in one feature folder
- ✅ **Type-safe**: `loomor build` writes `.d.ts` declarations for every island and bridge
- 📦 **Discoverable**: the tree declares the app, so `loomor.config.js` answers only what a folder cannot
- 🤖 **AI-friendly**: strict rules, self-naming failures and a model guide in the package (`loomor ai-guide`)

## 📦 Install

```bash
npm install loomor
```

## 🤖 AI guide

The package ships a model guide in `ai-guide/` (entry: `README.md`). Read or install it from the CLI:

```bash
npx loomor ai-guide            # print the entry chapter
npx loomor ai-guide --list     # list the chapters
npx loomor ai-guide --write    # install AGENTS.md + ai-guide/ into a project
```

## 🚀 Quick start

### 1. A project is a tree

A Loomor project is discovered, not registered: the folder a file sits in **is** its route,
its id and its owner. A page stays a plain HTML document — the scan never parses it as a
template, so its `data-loomor-*` markers are its whole contact with the framework.

```text
your-project/                 loomor.config.js + package.json live here
├── apps/
│   └── shop/                 one app = one audience = one front
│       ├── features/
│       │   └── counter/      one folder per URL family
│       │       ├── pages/    every .html here is a route
│       │       ├── islands/  *.island.loomor — interactive, hydrated
│       │       ├── cabins/   <Name>/<Name>.cabin.loomor — inlined at compile time
│       │       ├── bridges/  a record only this feature reads
│       │       ├── services/ the folder `fetch` lives in
│       │       ├── logic/    sibling modules an island imports
│       │       └── assets/   private files → /features/counter/assets/...
│       ├── shared/           THIS tree's shell (no project-wide shell)
│       │   ├── islands/      → /islands/shop/<Name>.mjs
│       │   ├── cabins/       shared markup, one folder per cabin
│       │   ├── bridges/      one entity, one home
│       │   ├── layout/       head / header / footer, stated once
│       │   └── styles/       the CSS entry and its tokens
│       ├── __data/           this app's records (the snapshot every mode boots)
│       ├── __mocks/          this app's dev-only fixtures
│       └── public/           the only static folder: served at / and copied by build
└── .loomor/                  generated — never edit
```

### 2. Write your first island

```html
<!-- apps/shop/features/counter/islands/Counter.island.loomor -->
<Island name="Counter" priority="medium">
  <Template>
    <section data-testid="counter">
      <h2>Counter</h2>
      <p data-testid="counter-value">{{ state.count }}</p>
      <button @click="handlers.increment()">Increment</button>
      <button @click="handlers.decrement()">Decrement</button>
    </section>
  </Template>

  <Script>
  defineIsland({
    state: { count: 0 },
    computed: {
      label(c) { return c.state.count + ' items' },
    },
    handlers: {
      increment(c) { c.state.count++ },
      decrement(c) { c.state.count-- },
    },
  })
  </Script>
</Island>
```

- The **name lives on the root tag alone** (`<Island name="Counter">`); the script never
  repeats it, so a rename has one home. File name, `name=` and the page marker must agree.
- `<Script>` holds a **bare `defineIsland({...})`** — no import, no `export default`; the compiler
  reads that call and generates the module.
- Authored code reads the island's context as its **first parameter**: `c.state`, `c.props`,
  `c.computed`, `c.methods`, `c.bridge('cart')`. `init(c)` runs first, and
  `effects: { name: { deps: [...], onMount(c), onUpdate(c), onDestroy(c) } }` is where
  mount/update/teardown work goes.

### 3. Mount it from a page

```html
<!-- apps/shop/features/counter/pages/index.html -->
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Counter — Loomor</title>
</head>
<body data-loomor-mode="ssr">
  <main>
    <div data-loomor-island="Counter"></div>
  </main>
  <!-- named by the page, GENERATED by the compiler — do not create this file -->
  <script type="module" src="/features/counter/counter.entry.js"></script>
</body>
</html>
```

- A page marker **names** its island and hands it data (`data-loomor-props='{"pageSize":20}'`).
  It never configures it: hydration settings are declared on the island's own root tag, and a
  marker that repeats one is refused with `E_COMPILE_ISLAND_ATTR`.
- The entry file is a framework convention: it is produced from the manifest, and a
  hand-written `apps/<app>/features/<f>/<f>.entry.js` overrides it.

### 4. Start the development server

```bash
npx loomor dev .
```

## 📚 Core concepts

### HTML-base

HTML is the authoring language, and the output is the same HTML. Loomor adds no second
language on top of it:

- **A page is a plain HTML document.** `pages/index.html` under a feature **is** that
  feature's URL. Nothing registers it, and no router file names it.
- **A template is HTML.** Templates are HTML documents, and the closed tag catalogue lowers
  to HTML elements and anchors. An attribute is a plain string or a `:` binding; JSX does not
  exist.
- **The build writes HTML.** `loomor build` writes one HTML file per route
  (`dist/<route>/index.html` by default), so the browser paints markup first; JavaScript
  arrives for the islands alone.

The platform keeps its own job: the browser's `<form>`, `<a>` and `<img>` stay the elements
the browser already knows.

### Island architecture

Islands are interactive units that:

- are discovered at compile time,
- are rendered on the server,
- hydrate selectively on the client,
- can coordinate state through bridges.

### Bridge system

Bridges are Loomor's state-coordination layer. A bridge is created in its own file — never
inside an island — and each island that reads it **declares** that consumption:

```js
// apps/shop/shared/bridges/cart/cart.bridge.js
import { createBridge } from 'loomor/runtime/Bridge'

export const cartBridge = createBridge('cart', {
  scope: 'session',      // 'session' | 'page' | 'ephemeral'
  durability: 'synced',  // 'ephemeral' | 'synced' | 'snapshot'
  state: { items: [], count: 0 },
  projection: (record) => ({ ...record, count: (record.items || []).length }),
})
```

```js
defineIsland({
  bridges: ['cart'],                                  // declaration of consumption
  handlers: { add(c, id) { c.bridge('cart').set('count', c.bridge('cart').get('count') + 1) } },
})
// in the template: {{ bridge.cart.count }}
```

### Cabins

Cabins are markup reused by name inside an island's template — and the only interactive unit
allowed inside `<For>` / `<If>` — inlined at compile time from the tree that uses them:

- they have **no `<Script>`** — no state, no lifecycle and no props schema,
- props are the attributes at the call site and are read **bare** inside (`{{ title }}`, not `{{ props.title }}`),
- a cabin never imports a bridge; interaction reaches the **hosting island's** handler.

## 🗂️ Project structure

See the tree above. The npm package ships only the compiled code and types.

## 🧪 Tests

In this folder:

```bash
# Build, then run the whole conformance suite
npm test

# Run the suite against the current build
npm run test:conformance
```

## 📖 Documentation

The npm package ships the compiled code and types (`dist/`) only. The reference documents
are on [loomor.dev](https://loomor.dev/docs/) and in the source repository:

- [Compiler API reference](https://github.com/loomordev/loomor/blob/main/framework/loomor/src/compiler/README.md)
- [Framework graph and pipeline notes](https://github.com/loomordev/loomor/blob/main/framework/loomor/src/cli/frameworkGraph.ts)
- [Contracts](https://github.com/loomordev/loomor/tree/main/docs/contracts)

## 🎯 Render modes and hydration

The render mode is a declaration on the page's `<body>`; the hydration settings are
declarations on the island's root tag.

```html
<!-- the page: which mode this route is served in -->
<body data-loomor-mode="ssr">                              <!-- per request -->
<body data-loomor-mode="ssg">                              <!-- prerendered at build -->
<body data-loomor-mode="isr" data-loomor-ttl="3600">        <!-- stored, revalidated -->
<body data-loomor-mode="csr">                              <!-- client-rendered -->
```

The mode enum is closed (`ssr | ssg | isr | csr`), and a TTL belongs to `isr` alone
(`E_COMPILE_PAGE_MODE`, `E_COMPILE_PAGE_TTL`).

```html
<!-- the island: when its module is fetched and how it hydrates -->
<Island name="HeavyComponent"
        priority="high"          <!-- high | medium | low -->
        preload="visible"        <!-- immediate | visible | interaction | idle | manual -->
        lazy="true"              <!-- split the module; the trigger is `preload` -->
        ssr="true"               <!-- paint server-side markup -->
        preserve="false">        <!-- keep this island across a soft navigation -->
```

## 🤝 Contributing

Contributions are welcome.

To get started:

1. Fork the repository.
2. Create a branch (`git checkout -b feature/amazing-feature`).
3. Commit your changes (`git commit -m 'feat: add amazing feature'`).
4. Push the branch (`git push origin feature/amazing-feature`).
5. Open a pull request.

## 📄 License

Released under the MIT license. See [LICENSE.md](https://github.com/loomordev/loomor/blob/main/framework/loomor/LICENSE.md) for the details.

---

**Built with ❤️ for the Loomor community.**
