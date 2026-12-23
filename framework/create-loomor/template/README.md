# __PROJECT_NAME__

A complete, runnable Loomor site: a landing page, features, Motion DSL demos, a
Sandbox chart, quickstart docs, about and a 404 — with a shared header/footer and
Tailwind CSS already wired up.

Pages render on the server and only islands hydrate. There is no manifest,
registration list or hand-written entry file: the compiler discovers the tree and
generates the rest.

## Run it

```sh
npm install
npm run dev      # http://localhost:__PORT__
```

Other commands:

```sh
npm run build    # prerender static routes + compile Tailwind into dist/
npm run build:css  # compile only the stylesheet into dist/css/tailwind.css
npm run serve    # production process: SSR + ISR + feature API routes
npm run doctor   # scan, wiring, island compile and bridge checks
```

## Build with an AI model

This project carries its model guide in `ai-guide/` and an `AGENTS.md` entry file at
the root. Point any coding model at `AGENTS.md`; it reads `ai-guide/README.md` and
the chapter its task needs.

```sh
npx loomor ai-guide            # print the guide entry
npx loomor ai-guide --list     # list the chapters
npx loomor ai-guide --write    # install or refresh AGENTS.md and ai-guide/
```

## Routes

| Route | File |
|---|---|
| `/` | `apps/app/features/home/pages/index.html` |
| `/features` | `apps/app/features/features/pages/index.html` |
| `/motion` | `apps/app/features/motion/pages/index.html` |
| `/sandbox` | `apps/app/features/sandbox/pages/index.html` |
| `/docs` | `apps/app/features/docs/pages/index.html` |
| `/about` | `apps/app/features/about/pages/index.html` |
| `/system/not-found` | `apps/app/features/system/pages/not-found.html` |

The 404 page is the one `loomor dev` serves for an unknown URL (`dev.notFound`
defaults to that route).

## Structure

```
apps/
└── __APP_FOLDER__/                      # the audience app — pages live in its features/
    ├── features/             # one folder per URL family
    │   ├── home/             # `/` (routing.base) — and only this one page
    │   │   ├── pages/index.html            # /
    │   │   └── islands/
    │   │       ├── Counter.island.loomor      # local state
    │   │       └── MotionHero.island.loomor   # Motion DSL
    │   ├── features/         # /features — its own family, not a page of home
    │   │   ├── pages/index.html            # /features
    │   │   └── islands/FeatureExplorer.island.loomor
    │   ├── motion/           # /motion
    │   │   ├── pages/index.html
    │   │   └── islands/MotionPlayground.island.loomor
    │   ├── sandbox/          # /sandbox
    │   │   ├── pages/index.html
    │   │   └── islands/SandboxChart.island.loomor   # a canvas library in a capsule
    │   ├── docs/             # /docs
    │   │   └── pages/index.html
    │   ├── about/            # /about — a nested route is pages/<segment>/index.html
    │   │   └── pages/index.html          # /about
    │   └── system/           # /system/not-found
    │       └── pages/not-found.html
    └── shared/               # this tree's shell — no route family owns it
        ├── islands/
        │   ├── SiteNav.island.loomor
        │   ├── ThemeToggle.island.loomor
        │   └── CopyButton.island.loomor
        ├── bridges/site.bridge.js          # shared state (the theme)
        ├── styles/tailwind.css             # Tailwind entry + design tokens
        └── layout/
            ├── siteHead.island.loomor      # meta tags + stylesheet link
            ├── siteHeader.island.loomor
            └── siteFooter.island.loomor
```

- **Page** — every `.html` under `pages/` is a route, and the **feature folder is the
  URL prefix**: `about/pages/index.html` → `/about`,
  `about/pages/team/index.html` → `/about/team`. `index.html` is the route of its
  own folder, and a leaf page may simply be named after its route
  (`features/pages/pricing.html` → `/features/pricing`). One exception, declared in
  `loomor.config.js`: `routing.base: 'home'` mounts the `home` feature at `/` — and
  a base feature is **one page**, `pages/index.html`; anything else in its `pages/`
  is a route family of its own and belongs in its own feature. Features are one
  level deep; a nested `features/<a>/<b>/pages/` is a scan error.
- **Island** — every `*.island.loomor` under `islands/`; the file name is the island name.
- **Bridge** — every `.bridge.js` under `shared/bridges/`; it declares its own id.
  A bridge only one feature reads may live in that feature (`features/<f>/bridges/`)
  instead: same id rules, same data file, but its islands are the only ones allowed
  to declare it. Move it to `shared/bridges/` when a second feature needs it.
- **Layout** — every `*.island.loomor` under `shared/layout/`; a page names the
  region with `data-loomor-header="siteHeader"` (and `-head`, `-footer`).

Artifacts (`.loomor/manifest.json`, `.loomor/bridges.json`, `.loomor/types/`,
`.loomor/cache/` and `dist/`) are generated and gitignored.

## Sandbox

The `/sandbox` page shows a third-party-style canvas chart behind `<Sandbox>`:

```html
<Sandbox name="bar-chart" profile="chart" :props="computed.chartInput">
  <canvas width="720" height="300"></canvas>
</Sandbox>
```

The library receives a closed shadow root, reads its input with `io.getInput` and
`io.onInput`, returns semantic events with `io.output`, and must return
`{ dispose }`. The island reaches it with `ctx.sandbox('bar-chart')` in `init`.
The data is also in a server-rendered table, so the page works without JS.

Use a **Cabin** when the library renders HTML the server can send and reacts
through plain callbacks; Sandbox is for the opaque case only (canvas engines,
editors, WASM).

## Page declarations

A page may declare its own delivery on `<body>`; the scanner validates it and the
build and server both honour it:

```html
<body data-loomor-mode="ssg">                 <!-- ssr | ssg | csr -->
<body data-loomor-mode="isr" data-loomor-ttl="60">
```

Omitting both keeps today's default (a hybrid page: SSR markup, islands hydrate).

## Tailwind

Tailwind v4 needs no `tailwind.config.js` here — `apps/app/shared/styles/tailwind.css`
is the configuration:

```css
@import "tailwindcss";
@source "../../features";
@source "../layout";

@theme inline {
  --color-page: var(--site-page);
  /* … */
}
```

`dev.tailwind` in `loomor.config.js` tells `dev`/`serve` where to compile from and
which URL to answer. The pages link `/css/tailwind.css`; `npm run build` writes the
same file to `dist/css/tailwind.css` so the static output is styled too.

The palette (`--site-page`, `--site-ink`, `--site-accent`, …) lives in the same
file. The header's ThemeToggle writes the `site` bridge and sets `data-theme` on
`<html>`; the utilities follow because they read those variables through
`@theme inline`.

## First edits

- **Landing copy:** `apps/app/features/home/pages/index.html`.
- **Counter:** `apps/app/features/home/islands/Counter.island.loomor`.
- **A new page:** add `apps/app/features/blog/pages/index.html` → route `/blog`;
  load its entry with `/features/blog/blog.entry.js` (the compiler generates it).
- **A nested page:** add `apps/app/features/blog/pages/archive/index.html` →
  `/blog/archive`; it stays in `blog/` and reuses that feature's islands and entry.
- **A page outside its feature's prefix:** declare it under `routing.routes` in
  `loomor.config.js` (`'blog/pages/notes.html': '/notes'`) instead of renaming the
  feature.
- **A new Motion demo:** add a `<Motion>` with a `target`, and a `when` wired to state.
- **Palette:** edit the `--site-*` variables in `shared/styles/tailwind.css`.

## Documentation

- Site: <https://loomor.dev>
- The normative design notes for project structure, Tailwind and the Motion DSL are not
  copied into a scaffolded project.
