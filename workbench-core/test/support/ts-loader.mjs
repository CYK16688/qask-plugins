import { existsSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { initialize, load, resolveSync } from './ts-hooks.mjs'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
let installed = false

function findEsbuildEntry() {
  for (const pkg of ['dsh-plugin', 'pi-plugin', 'workbench-adapters']) {
    const candidate = join(repoRoot, pkg, 'node_modules', 'esbuild', 'lib', 'main.js')
    if (existsSync(candidate)) return candidate
  }
  throw new Error('esbuild not found in workspace node_modules')
}

/** Register a TypeScript loader for workbench-core/ui tests without a build step. */
export async function installTsLoader() {
  if (installed) return
  const esbuildEntry = findEsbuildEntry()
  if (typeof nodeModule.registerHooks === 'function') {
    initialize(esbuildEntry)
    nodeModule.registerHooks({ resolve: resolveSync, load })
  } else {
    nodeModule.register(new URL('./ts-hooks.mjs', import.meta.url), { data: esbuildEntry })
  }
  installed = true
}

export function coreModule(relPath) {
  return pathToFileURL(join(repoRoot, 'workbench-core', 'src', relPath)).href
}

export function uiModule(relPath) {
  return pathToFileURL(join(repoRoot, 'workbench-ui', 'src', relPath)).href
}

export const workspaceRoot = repoRoot
