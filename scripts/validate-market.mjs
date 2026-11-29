// Validate market/index.json against the same validator DeepSeek Harness uses for Discover.
//
// Run with the host's Electron Node (the validator lives inside app.asar):
//   $env:ELECTRON_RUN_AS_NODE='1'
//   & '<DSH install>\DeepSeek Harness.exe' scripts/validate-market.mjs market/index.json
//
// On a source checkout, point DSH_INSTALL_DIR at <root>/apps/cli and run it with plain node.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const installDir = process.env.DSH_INSTALL_DIR
if (!installDir) {
  console.error('Set DSH_INSTALL_DIR to the @deepseek-ai/dsh package directory (or run under the host).')
  process.exit(2)
}

const require = createRequire(join(installDir, 'package.json'))
const { parseMarketIndex } = require('@deepseek-ai/dsh-plugin-market-index')

const file = process.argv[2] ?? 'market/index.json'
const indexUrl =
  process.argv[3] ??
  'https://raw.githubusercontent.com/HanneLEE/dsh-infinite-context/main/market/index.json'

try {
  const parsed = parseMarketIndex(JSON.parse(readFileSync(file, 'utf8')), indexUrl)
  console.log(`OK format=1 plugins=${parsed.plugins.length}`)
  for (const plugin of parsed.plugins) {
    const latest = plugin.versions[0]
    console.log(`  ${plugin.name}@${latest.version} source=${latest.source.type}`)
  }
} catch (error) {
  console.error(`FAIL ${error?.path ?? ''} ${error?.message ?? error}`)
  process.exit(1)
}
