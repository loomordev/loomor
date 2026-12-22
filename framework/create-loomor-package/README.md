# create-loomor-package

Scaffold a publishable Loomor island package — the contract, one island, one cabin,
one sibling module, and a runnable preview project that mounts your island.

```bash
npm create loomor-package my-island
cd my-island
npm run preview        # installs preview/ and runs loomor dev on :4455
```

## What you get

```
my-island/
  package.json            ← the `loomor` contract (api / islands / cabins / requires)
  AGENTS.md               ← entry file for AI models
  ai-guide/               ← the Loomor model guide (README + chapters)
  loomor/
    islands/MyIsland.island.loomor
    cabins/MyIslandFrame/MyIslandFrame.cabin.loomor
    lib/count.js          ← a sibling module the island imports
  preview/                ← a real Loomor project: depends on the package from `file:..`
    loomor.config.js
    apps/app/features/preview/pages/index.html
  README.md  LICENSE  .gitignore
```

Names come from the directory: `my-island` → package `my-island`, island `MyIsland`,
cabin `MyIslandFrame`. Rename the files and the `loomor` section together if you want
different ones — the manifest is the inventory, and the scan checks every path it
names.

## The preview is a contract check, not a mockup

`npm run preview` installs `preview/`, whose `package.json` depends on the package by
`file:..`. That gives you the same path a consumer takes after `npm install`:

- the package is scanned out of `node_modules` by its own `package.json#loomor`;
- **no `thirdParty` line** is involved — a direct dependency that declares `loomor`
  is mounted by the install itself;
- the page renders on the server first, so a broken island fails at boot instead of
  looking fine until someone opens devtools.

A mock page could not fail that way, which is why this is a Loomor project.

## Options

| Flag | Meaning |
|---|---|
| `--loomor <spec>` | The framework the PREVIEW depends on: a range, a tarball, or a directory (written as an absolute `file:` spec). Default: the enclosing Loomor checkout when the package is created inside one, otherwise `^0.5.1`. |
| `--install` | Install the preview project right away (otherwise `npm run preview` does it). |
| `--help`, `--version` | The usual. |

The scaffold refuses a directory that exists and is not empty, and writes nothing
before that check — a refused run leaves no half-package behind. It has no
dependencies and never prompts, so `npx create-loomor-package` works on a machine
that has never installed Loomor.

## After the scaffold

```bash
npm run preview                     # look at the island
npm --prefix preview run doctor     # the boot verdict, no server
npm publish                         # ships loomor/, README.md, LICENSE
```

The publishing contract, and what a package may not bring with it, is documented at
<https://loomor.dev/docs/packaging>.
