import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Publish complete host and client bundles together. A clean generation also
// ensures that packing and desktop installation cannot copy obsolete chunks.
const root = fileURLToPath(new URL('../', import.meta.url))
const staging = mkdtempSync(join(root, '.build-'))
const output = join(staging, 'lib')
const previous = join(staging, 'previous')
const lib = join(root, 'lib')
try {
  mkdirSync(output)
  // Wait for both writers before publishing or removing staging, even on failure.
  const failures = await Promise.all(['build-host.mjs', 'build-client.mjs'].map(script => new Promise(resolve => {
    const child = execFile(process.execPath, [join(root, 'scripts', script), output], error => resolve(error))
    child.stdout.pipe(process.stdout)
    child.stderr.pipe(process.stderr)
  })))
  const errors = failures.filter(Boolean)
  if (errors.length) throw new AggregateError(errors, 'Plugin build failed')
  try {
    renameSync(lib, previous)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    renameSync(output, lib)
  } catch (error) {
    if (!existsSync(lib) && existsSync(previous)) renameSync(previous, lib)
    throw error
  }
} finally {
  if (existsSync(lib) || !existsSync(previous)) rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
}
