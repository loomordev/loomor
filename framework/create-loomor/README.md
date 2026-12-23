# create-loomor

Scaffold a runnable [Loomor](https://loomor.dev) project.

```sh
npx create-loomor my-app
cd my-app
npm install
npm run dev      # http://localhost:4400
```

> **The scaffold pins the published range** — `^0.6.0`, the current
> release. Loomor is at `0.6.0`, so a minor version can break you; pin the exact
> version when that matters. To run a new project against a build from the Loomor
> repository instead, pass `--loomor <path to a build or tarball>` (see below).
> A `file:` directory is linked, not copied, so the checkout needs its own
> dependencies installed (`npm install` in `framework/loomor`) and its `dist/`
> built.

## What you get

A complete, designed starter site — header, footer, landing page and the pages a
product site normally needs — built entirely out of Loomor pages, islands,
bridges and shared layouts. Nothing in it is a mock: the counter counts, the
mobile menu opens, the theme toggle writes the `site` bridge, and the Motion demos
run real timelines.

| Route | What it shows |
|---|---|
| `/` | landing page: hero, the three concepts, a live island, Motion teaser |
| `/features` | tabbed explorer over render, islands, bridges, Motion and tooling |
| `/motion` | three live Motion DSL demos plus the four-tag reference |
| `/sandbox` | a canvas chart library sealed in `<Sandbox>`, with a no-JS fallback table |
| `/docs` | quickstart: scaffold, install, dev, build, project tree, commands |
| `/about` | principles and the project's roadmap |
| `/system/not-found` | the 404 page `loomor dev` serves for unknown URLs |

```
my-app/
├── loomor.config.js
├── package.json                # dev / build / build:css / serve / doctor
├── AGENTS.md                   # entry file for AI models
├── ai-guide/                   # the Loomor model guide (README + chapters)
└── apps/
    └── app/                    # the one app the scaffold ships
        ├── public/favicon.svg  # the static folder is the front's, never the project's
        ├── features/
        │   ├── home/           # '/' + Counter and MotionHero islands
        │   ├── features/       # '/features' + FeatureExplorer island
        │   ├── motion/         # '/motion' + MotionPlayground island
        │   ├── sandbox/        # '/sandbox' + SandboxChart island
        │   ├── docs/           # '/docs'
        │   ├── about/          # '/about'
        │   └── system/         # '/system/not-found'
        └── shared/             # this tree's shell
            ├── bridges/site.bridge.js
            ├── islands/        # SiteNav, ThemeToggle, CopyButton
            ├── styles/tailwind.css        # Tailwind v4 entry and palette
            └── layout/
                ├── siteHead.island.loomor     # meta tags + stylesheet link
                ├── siteHeader.island.loomor
                └── siteFooter.island.loomor
```

Pages are server-rendered HTML. Islands hydrate on their own. There is no entry
file and no manifest to maintain: the compiler discovers pages, islands, bridges
and layouts from the tree, and `npm run build` prerenders the static routes.

The scaffold also ships a working **Sandbox** example: a canvas chart inside a
closed capsule, fed through `:props` and answering with `io.onOutput`, with a
server-rendered table underneath for the no-JS case.

Styling is Tailwind CSS v4. The scaffold installs `@tailwindcss/cli`,
`@tailwindcss/node`, `@tailwindcss/vite` and `tailwindcss` as devDependencies, and
`dev.tailwind` in `loomor.config.js` compiles `apps/app/shared/styles/tailwind.css`
on boot. There is no `tailwind.config.js`: the stylesheet is the configuration.
`npm run build` compiles it into `dist/css/tailwind.css` as well, so the static
output is styled.

## Options

```
npx create-loomor <dir> [--loomor <spec>] [--install]
```

In a terminal, the command asks four questions before it writes any file:

| Question | Default | What it sets |
|---|---|---|
| Project name | target folder name | `name` in `package.json`, `loomor.config.js` and `README.md` |
| App folder under `apps/` | `app` | the app tree, `apps/<folder>/features` and `apps/<folder>/shared` |
| Dev server port | `4400` | `dev.port` in `loomor.config.js` |
| Install dependencies now? | yes | runs `npm install` after writing the files |

Press Enter to accept a default. Without a terminal (CI or a pipe) the command
uses the defaults and does not install.

- `<dir>` is the target folder. Pass `.` to scaffold into the current empty folder.
- `--loomor <spec>` sets the framework dependency: a version or range, a tarball,
  or a directory. Paths become an absolute `file:` spec, so they are resolved from
  the directory you ran the command in, not from the new project. Without the flag,
  a target inside a Loomor checkout uses that checkout's built `framework/loomor`;
  elsewhere the dependency is the published range.
- `--install` runs `npm install` without asking (off by default).
- The command refuses a directory that already exists and is not empty.

## Testing a local build

A target created inside this repo (say `temp/my-app`) automatically depends on
`framework/loomor` as an absolute `file:` spec, so plain `npx` + `npm install`
works there. For a target outside the repo, point at a build or tarball:

`npx` needs no global install, and a packed tarball works the same way:

```sh
# in the Loomor repo — build and pack both packages
npm run build
npm pack ./framework/loomor --pack-destination ./temp/release
npm pack ./framework/create-loomor --pack-destination ./temp/release
```

Then scaffold from the tarballs (absolute paths, and `--` before the command so
npm does not consume the scaffolder's own flags):

```sh
npx --yes --package "$PWD/temp/release/create-loomor-0.7.0.tgz" -- \
  create-loomor my-app \
  --loomor "$PWD/temp/release/loomor-0.6.0.tgz" --install

cd my-app
npm run doctor
npm run dev
```

`$PWD` is bash. In cmd.exe use `%CD%` and backslashes (`"%CD%\temp\release\..."`,
`temp\my-app`); in PowerShell use `"$PWD\temp\release\..."`. Quoting a literal
`$PWD` in cmd hands npm a path that does not exist.

Nothing is installed globally; the tarballs only live in npx's cache and the new
project's `node_modules`.

The rules this command implements are internal design notes and are not part of this package.
