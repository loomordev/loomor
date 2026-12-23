// loomor.config.js — the project's ONE configuration file.
// Every key here has a default; this file names the ones a new project actually
// cares about (its name, its dev port and where Tailwind lives). The tree itself
// — pages, islands, bridges, layouts — is discovered from apps/, never
// declared here: `apps/app/features/` holds the pages, `apps/app/shared/` the shell.
export default {
  name: '__PROJECT_NAME__',

  // Routing: a feature owns its URL prefix and `index.html` is the
  // route of its own folder — `docs/pages/index.html` → `/docs`,
  // `about/pages/team/index.html` → `/about/team`. The root is the one exception:
  // the `home` feature is the base, so its pages sit at `/` instead of `/home`.
  routing: {
    base: 'home',
  },

  // Nothing else to declare: `apps/app/shared/` is that tree's shell, so a new
  // project needs no `apps.ignore` list — a folder is an app when it has `features/`
  // or `shared/`. Static files live in the app tree's own folder, `apps/app/public/`,
  // served at `/`; a `public/` at the project root is a scan error.

  dev: {
    port: __PORT__,

    // Tailwind v4: the CSS file is the configuration. `dev` and `serve`
    // compile it at boot and serve the result at `url`, so an island edit that
    // introduces a new utility is reflected without a build step.
    tailwind: {
      input: './apps/app/shared/styles/tailwind.css',
      out: './.loomor/cache/tailwind.css',
      url: '/css/tailwind.css',
    },
  },
}
