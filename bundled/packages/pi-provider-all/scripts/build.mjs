import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'

// One bundle per extension, mirroring each former standalone package's
// `esbuild src/index.ts --bundle --format=esm` output. Runtime never uses
// dist (pi loads the TS sources via jiti); this exists for npm publishing.
const ENTRIES = [
  ['workbuddy', 'providers/workbuddy/src/index.ts'],
  ['kimi', 'providers/kimi/src/index.ts'],
  ['deepseek', 'providers/deepseek/src/index.ts'],
  ['qwen', 'providers/qwen/src/index.ts'],
  ['doubao', 'providers/doubao/src/index.ts'],
]

const EXTERNAL = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-ai/compat',
  '@earendil-works/pi-coding-agent',
  'playwright',
  'playwright-core',
]

mkdirSync('dist', { recursive: true })
for (const [name, entry] of ENTRIES) {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: `dist/${name}.js`,
    external: EXTERNAL,
  })
  console.log(`built dist/${name}.js`)
}
