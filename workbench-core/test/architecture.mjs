import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { relative } from 'node:path'
import { test } from 'node:test'
import { core, hostImportAllowed, hostModuleFiles, hostPlugins, moduleReferences, root, sourceFiles, typescriptForBoundaryTests } from './support/module-boundaries.mjs'
import { coreModule, installTsLoader } from './support/ts-loader.mjs'

test('shared core receives host operations explicitly', async () => {
  for (const file of await sourceFiles(core)) {
    assert.doesNotMatch(await readFile(file, 'utf8'), /\b(?:ctx|scope)\.get(?:\?\.)?\s*\(/, relative(root, file))
  }
})

test('workflow Git inspection and worktree launch policy apply through a supplied backend', async () => {
  await installTsLoader()
  const {ComparisonService} = await import(coreModule('comparison.ts'))
  const {defineWorkbenchPolicy} = await import(coreModule('workbench-policy.ts'))
  const {localWorkbenchRuntime} = await import(coreModule('local-workbench-runtime.ts'))
  const {createComparisonHandlers} = await import(coreModule('api.ts'))
  const inspected = []
  const runtime = {
    ...localWorkbenchRuntime,
    filesystem: {
      ...localWorkbenchRuntime.filesystem,
      async realpath(path) { assert.equal(path, '/virtual/workspace'); return '/virtual/resolved' },
      async stat(path) { assert.equal(path, '/virtual/resolved'); return {isDirectory: () => true} },
    },
    git: {
      ...localWorkbenchRuntime.git,
      async inspectWorkbenchGit(path) { inspected.push(path); return {status: 'missing'} },
    },
  }
  const service = new ComparisonService({}, {
    store: {}, native: {}, runtime, validateModel: async () => {},
    policy: defineWorkbenchPolicy({worktrees: {launch: 'required'}, archive: false}),
  })
  const handlers = createComparisonHandlers(service)
  assert.equal(handlers.has('comparison.workbench.archive'), false)
  assert.deepEqual(await handlers.get('comparison.git.inspect')({cwd: '/virtual/workspace'}), {status: 'missing'})
  assert.deepEqual(inspected, ['/virtual/resolved'])

  const nativeLaunch = {clientRequestId: 'chat-only', nativeWorkbench: true, chatOnly: true}
  for (const launch of [() => service.openStandalone(nativeLaunch), () => service.start(nativeLaunch),
    () => handlers.get('comparison.standalone.open')(nativeLaunch), () => service.resumeGitLaunch('missing', true)]) {
    await assert.rejects(launch(), {code: 'git-setup-required'})
  }
})

test('each plugin owns its source and build independently of other host adapters', async () => {
  const ts = await typescriptForBoundaryTests()
  const hosts = await hostPlugins()
  assert.ok(hosts.length, 'No host plugin found')
  const problems = []
  for (const host of hosts) {
    const siblings = hosts.filter(candidate => candidate !== host)
    for (const file of await hostModuleFiles(host.directory)) {
      const source = await readFile(file, 'utf8')
      for (const { specifier, line } of moduleReferences(ts, file, source)) {
        if (!hostImportAllowed(file, specifier, host, siblings)) {
          problems.push(relative(root, file) + ':' + line + ' cannot import ' + specifier)
        }
      }
    }
  }
  assert.deepEqual(problems, [], 'cross-host dependencies:\n' + problems.join('\n'))
})

test('the DSH and Pi manifests declare their installed entry points', async () => {
  for (const { manifest } of await hostPlugins()) {
    if (manifest.dsh) assert.equal(manifest.main, 'lib/index.js')
    if (manifest.pi) assert.deepEqual(manifest.pi.extensions, ['./extension.mjs'])
  }
})
