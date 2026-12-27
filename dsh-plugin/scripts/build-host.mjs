import { build } from 'esbuild'
import { cp, mkdir, readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = resolve(process.argv[2] ?? join(root, 'lib'))
// Build shared test imports directly, without forwarding modules in the plugin.
const entries = (await readdir(join(root, 'src')))
  .filter(name => name.endsWith('.ts') && name !== 'index.ts')
  .map(name => ({in: 'src/' + name, out: name.slice(0, -3)}))
for (const name of [
  'broadcast-results', 'comparison-apply', 'comparison-cleanup', 'comparison-git-merge',
  'comparison-git-status', 'comparison-snapshot', 'comparison-types', 'data-home',
  'layout', 'platform', 'test-evidence', 'worktree',
]) entries.push({in: `../workbench-core/src/${name}.ts`, out: name})
for (const name of [
  'adapters', 'broadcast-composer', 'broadcast-suggestions', 'comparison-client',
  'web-chat', 'web-chat-adapters', 'web-chat-settings', 'workbench-groups',
]) entries.push({in: `../workbench-ui/src/${name}.ts`, out: name})
const options = {
  absWorkingDir: root, bundle: true, format: 'esm', platform: 'node',
  target: 'node22',
}
const zodLicense = await readFile(join(root, 'node_modules', 'zod', 'LICENSE'), 'utf8')
await build({ ...options, entryPoints: ['src/index.ts'], outfile: join(outDir, 'index.js'), splitting: false,
  banner: {js: `/*! Bundled dependency: Zod\n${zodLicense.trim()}\n*/`},
})
// Test entry points share storage scopes and other singleton state.
await build({ ...options, entryPoints: entries, outdir: outDir, splitting: true, chunkNames: 'shared/[name]-[hash]' })

const native = join(outDir, 'native')
await mkdir(native, { recursive: true })
for (const name of ['qask-darwin', 'qask-web-darwin']) {
  await cp(new URL('../../workbench-core/src/native/' + name, import.meta.url), join(native, name))
}
await build({ absWorkingDir: root, entryPoints: ['../workbench-ui/src/web-chat-adapters.ts'],
  outfile: join(native, 'web-adapters.js'), bundle: true, format: 'iife',
  globalName: 'QaskWeb', platform: 'browser', target: 'safari17' })
