# Loomor

**Loomor** is an AI-friendly web framework for server-rendered sites. A page is a
plain HTML document, the server renders the full page, and only the interactive
islands hydrate in the browser. There is no JSX, no entry file and no route
manifest.

Current release: **0.6.0**. Documentation: [loomor.dev](https://loomor.dev).

## Why AI-friendly

Loomor is built for two readers at once: a person and a coding model.

- **Few, strict rules.** A page is HTML plus `data-loomor-*` markers, an island is
  one `*.island.loomor` file, and a bridge is one `.bridge.js` file. There is no
  second way to do the same thing.
- **Failures that name themselves.** The compiler, the validator and `loomor doctor`
  report an error code, the file, the line and the rule.
- **A model guide in every scaffolded project.** `npx create-loomor my-app` writes
  `AGENTS.md` and `ai-guide/` beside the starter site. Point any assistant at
  `AGENTS.md`.
- **The same guide in the terminal and on the web.** `npx loomor ai-guide` prints
  the entry chapter, `--list` lists the chapters, `--all` prints the whole guide,
  and `--write` installs `AGENTS.md` and `ai-guide/` into an existing project.

## Quick start

Requires Node.js 20 or newer.

```bash
npx create-loomor my-app
cd my-app
npm install
npm run dev
```

In a terminal, `create-loomor` asks for the project name, the app folder under
`apps/` (default `app`), the dev port (default `4400`) and whether to run
`npm install`. Pass `.` as the target to scaffold into the current empty folder.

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

Or add the framework to an existing project:

```bash
npm install loomor
npx loomor ai-guide --write
npx loomor doctor
npx loomor dev
npx loomor build . --out dist
```

## Features

- **HTML-first** — a page is HTML and a template is HTML. There is no second markup
  language.
- **SSR-first** — the server renders the full page, and only the islands hydrate.
- **Island architecture** — interactive units stay isolated, so the rest of the page
  stays static.
- **Reactive bridges** — shared state between islands, declared where it is read.
- **Compiler-heavy, runtime-light** — the tree declares the app, and
  `loomor.config.js` answers only what a folder cannot.
- **Type-safe** — `loomor build` writes `.d.ts` declarations for every island and
  bridge.

## Documentation

- [Learn](https://loomor.dev/learn/) — the tutorial, from the first page to the
  first island.
- [Docs](https://loomor.dev/docs/) — the reference.
- [AI guide](https://loomor.dev/docs/ai-guide/) — how to build Loomor projects with
  an AI model.
- [Status](https://loomor.dev/status/) — what release 0.6.0 ships, and what it does
  not.
- [Contracts](./docs/contracts/) — the error catalogue, type declarations and LDT
  grammar.

For a model without a browser, read the raw files:
[Guide entry](https://loomor.dev/ai-guide/README.md),
[machine-readable index](https://loomor.dev/llms.txt) and
[full guide](https://loomor.dev/llms-full.txt).

## Packages

| Package | Version | What it does |
|---|---|---|
| `loomor` | `0.6.0` | the framework: compiler, runtime and CLI |
| `create-loomor` | `0.6.1` | scaffolds a runnable project — `npx create-loomor my-app` |
| `create-loomor-package` | `0.6.0` | scaffolds a publishable island package — `npm create loomor-package my-island` |

All three packages are on npm. `create-loomor` writes a project that depends on
`loomor@^0.6.0`, and `create-loomor-package` writes a package that declares `api: 2`.

## Repository layout

```text
framework/loomor/                 the framework: compiler, runtime and CLI
framework/create-loomor/          project scaffolder
framework/create-loomor-package/  island package scaffolder
docs/contracts/                   errors.json, loomor.d.ts and the LDT grammar
docs/ai-guide/                    the model guide, in the repository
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
