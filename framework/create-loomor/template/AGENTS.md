# AGENTS.md — Loomor

This project uses Loomor, an HTML-base, SSR-first, island-architecture web framework.

Before you write or change code, read `ai-guide/README.md` in this folder, then the one chapter
your task needs. The guide is written for AI models. It states the rules, the recipes to copy
and the failure lookup for this framework.

- Where files go: `ai-guide/02-anatomy.md`
- Shapes to copy: `ai-guide/03-recipes.md`
- Symptom → cause → fix: `ai-guide/05-failures.md`
- Pre-flight checklist: `ai-guide/07-checklist.md`
- Refresh the guide in an existing project: `npx loomor ai-guide --write`
- Check the project without a browser: `npx loomor doctor .`

Rules that matter most:

- A page is HTML plus **empty** `data-loomor-island="Name"` markers. Never mount an island by hand.
- An island is a `*.island.loomor` file under `islands/` with a root `<Island name="Name">` tag and
  a `<Script>defineIsland({...})</Script>` block.
- Do not invent framework surface. If the guide does not name it, verify it with the compiler
  before you use it.
- Do not edit generated files under `.loomor/` or `dist/`.

For an island package, `package.json#loomor` declares `api`, `islands`, `cabins` and `requires`;
`preview/` is a Loomor app that mounts the package.
