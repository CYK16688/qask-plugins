// Match the executable payload across macOS Desktop and the Linux npm build.
// Package timestamps, tar order and documentation do not affect the result.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const receipt = new URL('../docs/desktop-validation.json', import.meta.url)
const read = async path => JSON.parse(await readFile(path, 'utf8'))
async function payload(root) {
  const pkg = await read(join(root, 'package.json'))
  assert.equal(pkg.name, 'dsh-qask')
  const hash = createHash('sha256')
  for (const file of ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/dsh-client.js',
    'lib/native/qask-darwin', 'lib/native/qask-web-darwin', 'lib/native/web-adapters.js', 'locale/en.json', 'locale/zh.json']) {
    const data = await readFile(join(root, file))
    hash.update(file + ':' + data.length + ':').update(data)
  }
  return {plugin: pkg.version, sha256: hash.digest('hex')}
}

export async function recordValidation(root, target) {
  const current = await payload(root)
  assert.match(target, /^[a-z0-9]+-[a-z0-9]+@\d+\.\d+\.\d+[-+.\w]*$/)
  const previous = await read(receipt).catch(() => null)
  const targets = previous?.sha256 === current.sha256 ? previous.targets : []
  await writeFile(receipt, JSON.stringify({...current, targets: [...new Set([...targets, target])].sort()}, null, 2) + '\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const current = await payload(process.argv[2])
  const {targets, ...validated} = await read(receipt)
  assert.ok(Array.isArray(targets) && targets.length, 'Desktop validation is missing')
  assert.deepEqual(validated, current, 'Desktop validation does not match the package. Run the release smoke test.')
}
