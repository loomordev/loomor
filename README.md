# Loomor

**Loomor** is an HTML-base, SSR-first, island-architecture framework for the modern web. A page
is a plain HTML document and a template is HTML. The compiler discovers pages, islands and
bridges from the folder tree, renders the page on the server, and hydrates only the islands. There
is no JSX, no entry file and no route manifest.

Current release: **0.5.1**. Documentation: [loomor.dev](https://loomor.dev).

## Features

- **HTML-base** — a page is HTML and a template is HTML. There is no second markup language.
- **SSR-first** — the server renders the full page, and only the islands hydrate.
- **Island architecture** — interactive units stay isolated, so the rest of the page stays
  static.
- **Reactive bridges** — shared state between islands, declared where it is read.
- **Compiler-heavy, runtime-light** — the tree declares the app, and `loomor.config.js` answers
  only what a folder cannot.
- **Type-safe** — `loomor build` writes `.d.ts` declarations for every island and bridge.
- **AI-friendly** — a strict, small rule set and a model guide in every scaffolded project
  (`AGENTS.md` + `ai-guide/`), readable with `npx loomor ai-guide`.

## Quick start

Requires Node.js 20 or newer.

```bash
npx create-loomor my-app
cd my-app
npm install
npm run dev
```

A Loomor project is a tree, not a manifest. It also carries a model guide:
`AGENTS.md` and `ai-guide/`.

```text
my-app/
├── loomor.config.js
├── package.json
├── AGENTS.md
├── ai-guide/
└── apps/
    └── app/
        ├── features/      pages, islands, cabins, bridges, services, logic
        ├── shared/        layouts, styles, shared islands and bridges
        └── public/        static files served at /
```

Or install the framework in an existing project:

```bash
npm install loomor
npx loomor ai-guide --write
npx loomor doctor
npx loomor dev
npx loomor build . --out dist
```

`npx loomor ai-guide` prints the guide entry, `--list` lists the chapters, `--all`
prints the whole guide, and `--write` installs `AGENTS.md` + `ai-guide/` into an
existing project.

## Packages

| Package | Version | What it does |
|---|---|---|
| `loomor` | `0.5.1` | the framework: compiler, runtime and CLI |
| `create-loomor` | `0.5.1` | scaffolds a runnable project — `npx create-loomor my-app` |
| `create-loomor-package` | `0.5.2` | scaffolds a publishable island package — `npm create loomor-package my-island` |

All three packages are on npm. `create-loomor` writes a project that depends on
`loomor@^0.5.1`, and `create-loomor-package` writes a package that declares `api: 2`.

## Documentation

- [Learn](https://loomor.dev/learn/) — the tutorial, from the first page to the first island.
- [Docs](https://loomor.dev/docs/) — the reference.
- [AI guide](https://loomor.dev/docs/ai-guide/) — how to build Loomor projects with an AI model.
- [Status](https://loomor.dev/status/) — what release 0.5.1 ships, and what it does not.
- [Contracts](./docs/contracts/) — the error catalogue, type declarations and LDT grammar.

## Repository layout

```text
framework/loomor/                 the framework: compiler, runtime and CLI
framework/create-loomor/          project scaffolder
framework/create-loomor-package/  island package scaffolder
docs/contracts/                   errors.json, loomor.d.ts and the LDT grammar
```

## Build from source

```bash
cd framework/loomor
npm install
npm run build
npm run typecheck
node dist/cli/loomor-cli.js --help
```

## Issues

Report a bug or ask a question at
[github.com/loomordev/loomor/issues](https://github.com/loomordev/loomor/issues).

## License

MIT. See [LICENSE](./LICENSE).
