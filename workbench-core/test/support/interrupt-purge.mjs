import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { coreModule, installTsLoader } from './ts-loader.mjs'

const {paths, target, journal} = JSON.parse(process.argv[2])
await installTsLoader()
const {createWorkbenchDataScope} = await import(coreModule('data-home.ts'))
const {purgeManagedRoute} = await import(coreModule('comparison-cleanup.ts'))

const unlink = fs.unlinkSync
fs.unlinkSync = path => {
  if (path === journal) {
    assert.throws(() => fs.lstatSync(target.quarantinePath), {code: 'ENOENT'})
    process.exit(75)
  }
  return unlink(path)
}
syncBuiltinESMExports()
await createWorkbenchDataScope(paths).run(() => purgeManagedRoute({...target, beforeWrite: async () => {}}))
assert.fail('purge finished without reaching the journal unlink')
