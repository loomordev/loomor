// Bridge Generator — creates bridge files from CLI
// No interactive prompts, pure CLI args

import { writeFile, mkdir } from 'fs/promises'
import { resolve } from 'path'
import { existsSync } from 'fs'

const BRIDGES_DIR = 'apps/app/shared/bridges'
/** The ONE bridge extension the tree allows (`.bridge.js` MUST NOT change). */
const BRIDGE_EXT = '.bridge.js'

/**
 * Generate a bridge file.
 *
 * The scaffold is written where the scanner looks — an APP's shared root
 * (`apps/app/shared/bridges/**`) with a
 * `.bridge.js` name — so `loomor dev`/`build` find the id inside the file on the
 * very next scan. A `.ts` scaffold sat in the tree invisible to
 * `scanProject` and needed a TypeScript runtime the framework does not require.
 *
 * @param {string} name - Bridge name (the id declared to `createBridge`)
 * @returns {Promise<{success: boolean, outputPath: string}>}
 */
export async function generateBridge(name: any) {
  if (!name) {
    console.error('❌ Error: Bridge name required')
    return { success: false, outputPath: '' }
  }

  // The id is spliced into a JS string literal; anything outside the id grammar
  // would generate code that does not parse (id is the entity name).
  if (!/^[A-Za-z][\w-]*$/.test(name)) {
    console.error(`❌ Error: invalid bridge id '${name}' (letters, digits, _ and - only, starting with a letter)`)
    return { success: false, outputPath: '' }
  }

  const projectRoot = resolve(process.cwd())
  const outputDir = resolve(projectRoot, BRIDGES_DIR)
  const outputPath = resolve(outputDir, `${name}${BRIDGE_EXT}`)

  if (!existsSync(outputDir)) {
    await mkdir(outputDir, { recursive: true })
  }

  if (existsSync(outputPath)) {
    console.error(`❌ Error: Bridge already exists: ${outputPath}`)
    return { success: false, outputPath }
  }

  const template = `// ${name}${BRIDGE_EXT} — Auto-generated bridge scaffold
// One entity, one home: this file owns the '${name}' record. Declare it in an island
// with \`bridges: ['${name}']\`; never import it from another feature.
import { createBridge } from 'loomor/runtime/Bridge'

export const ${name}Bridge = createBridge('${name}', {
  scope: 'page',        // 'session' | 'page' | 'ephemeral'
  durability: 'synced', // 'ephemeral' | 'synced' | 'snapshot'
  state: {
    // TODO: Define your bridge state here
    isLoading: false,
    data: null,
    error: null
  }
})

export default ${name}Bridge
`

  await writeFile(outputPath, template, 'utf-8')
  console.log(`✅ Bridge created: ${outputPath}`)

  return { success: true, outputPath }
}
