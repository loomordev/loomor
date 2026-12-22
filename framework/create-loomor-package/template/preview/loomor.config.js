// The preview project's ONE configuration file.
//
// There is no `thirdParty` line on purpose: this package is a direct dependency of
// the preview (`"__PACKAGE_NAME__": "file:.."`), and a dependency that declares a
// `loomor` section is mounted by the install itself. That is the
// same path a consumer takes after `npm install __PACKAGE_NAME__` — a preview that
// needed extra wiring would be proving the wrong thing.
export default {
  name: '__PACKAGE_NAME__-preview',

  routing: {
    base: 'preview',
  },

  dev: {
    port: 4455,

    // Tailwind v4: the CSS file is the configuration. The framework adds
    // this package's own `loomor` folder to the scanner, so its classes compile
    // without an `@source` line.
    tailwind: {
      input: './apps/shared/styles/tailwind.css',
      out: './.loomor/cache/tailwind.css',
      url: '/css/tailwind.css',
    },
  },
}
