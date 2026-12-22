/**
 * @babel/plugin-transform-typescript ships no type declarations. It is used in
 * exactly one place (utils/typescript-stripper.ts) as a Babel plugin entry, so
 * the ambient module names that one shape instead of a full re-typing.
 */
declare module '@babel/plugin-transform-typescript' {
  import type { PluginItem } from '@babel/core'
  const plugin: PluginItem
  export default plugin
}
