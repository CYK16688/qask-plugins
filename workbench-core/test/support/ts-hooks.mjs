import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
let transformSync

export function initialize(esbuildEntry) {
  transformSync = require(esbuildEntry).transformSync
}

function typeScriptSpecifier(specifier, error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.endsWith('.js') ||
    (!specifier.startsWith('.') && !specifier.startsWith('/'))) throw error
  return specifier.slice(0, -3) + '.ts'
}

export function resolveSync(specifier, context, nextResolve) {
  try {
    return nextResolve(specifier, context)
  } catch (error) {
    return nextResolve(typeScriptSpecifier(specifier, error), context)
  }
}

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    return nextResolve(typeScriptSpecifier(specifier, error), context)
  }
}

export function load(url, context, nextLoad) {
  if (!url.startsWith('file:') || (!url.endsWith('.ts') && !url.endsWith('.tsx'))) {
    return nextLoad(url, context)
  }
  const file = fileURLToPath(url)
  const source = readFileSync(file, 'utf8')
  const { code } = transformSync(source, {
    loader: url.endsWith('.tsx') ? 'tsx' : 'ts',
    format: 'esm',
    target: 'node22',
    sourcefile: file,
  })
  return { format: 'module', source: code, shortCircuit: true }
}
