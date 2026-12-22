// site.bridge.js — a bridge is the ONE owner of a piece of shared state.
//
// The header's ThemeToggle island writes `theme` here, and any island on the page
// can read it as `{{ bridge.site.theme }}` without props or events passing through
// the page. The file declares its own id; the compiler discovers it in this folder.
import { createBridge } from 'loomor/runtime/Bridge'

export const siteBridge = createBridge('site', {
  scope: 'page',
  state: { theme: 'dark' },
})

export default siteBridge
