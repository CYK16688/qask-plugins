import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { dailyDesktopRunning, desktopLaunchers, prepareSnapshot, windowsDesktopInvocation } from '../scripts/install-desktop.mjs'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh install desktop-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packageRoot = join(root, 'source')
  const dshHome = join(root, 'isolated')
  const files = {
    'package.json': '{"name":"dsh-qask","type":"module"}',
    'cordis.patch.yml': 'plugins: []',
    'icon.svg': '<svg/>',
    'lib/index.js': 'export const name = "dsh-qask"',
    'lib/dsh-client.js': 'bundle one',
    'lib/nested/module.js': 'export {}',
    'lib/native/unpublished-helper': 'local helper',
    'lib/native/qask-darwin': 'helper fixture',
    'lib/native/qask-web-darwin': 'web window fixture',
    'lib/native/web-adapters.js': 'web adapter fixture',
    'lib/.dsh-client-123.js': 'partial build',
    'locale/en.json': '{}',
    'locale/scratch.txt': 'local data',
    'src/client.tsx': 'local source',
    'test/fixture.json': 'local test data',
    'node_modules/a/package.json': '{}',
    '.git/config': 'local git data',
  }
  for (const [name, contents] of Object.entries(files)) {
    const path = join(packageRoot, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, contents)
  }
  return { root, packageRoot, dshHome }
}

test('desktop installation preserves the native helper executable in an isolated profile', async t => {
  if (process.platform === 'win32') return t.skip('POSIX execute permissions')
  const options = await fixture(t)
  const relative = 'lib/native/qask-darwin'
  const snapshot = await prepareSnapshot(options)
  assert.ok((await stat(join(snapshot, relative))).mode & 0o100)
  assert.ok((await stat(join(snapshot, 'lib/native/qask-web-darwin'))).mode & 0o100)
  assert.equal((await stat(join(snapshot, 'lib/native/web-adapters.js'))).mode & 0o100, 0)
  assert.equal(await prepareSnapshot(options), snapshot)
})

test('prepares only published files and reuses a snapshot for identical bytes', async (t) => {
  const options = await fixture(t)
  const sourceBundle = join(options.packageRoot, 'lib', 'dsh-client.js')
  const [original, concurrent] = await Promise.all([prepareSnapshot(options), prepareSnapshot(options)])
  assert.equal(concurrent, original)
  assert.match(basename(original), /^[a-f0-9]{64}$/)
  assert.equal(dirname(original), join(options.dshHome, 'local-plugins', 'dsh-qask'))
  assert.deepEqual((await readdir(original)).sort(), ['cordis.patch.yml', 'icon.svg', 'lib', 'locale', 'package.json'])
  assert.deepEqual((await readdir(join(original, 'lib'))).sort(), ['dsh-client.js', 'index.js', 'native'])
  assert.deepEqual((await readdir(join(original, 'lib/native'))).sort(), ['qask-darwin', 'qask-web-darwin', 'web-adapters.js'])
  assert.deepEqual(await readdir(join(original, 'locale')), ['en.json'])

  const originalBundle = join(original, 'lib', 'dsh-client.js')
  const originalMtime = (await stat(originalBundle)).mtimeMs
  await utimes(sourceBundle, 1, 1)
  await writeFile(join(options.packageRoot, 'test', 'fixture.json'), 'updated test data')
  assert.equal(await prepareSnapshot(options), original)
  assert.equal((await stat(originalBundle)).mtimeMs, originalMtime)

  await writeFile(sourceBundle, 'bundle two')
  assert.equal(await readFile(originalBundle, 'utf8'), 'bundle one')
  const updated = await prepareSnapshot(options)
  assert.notEqual(updated, original)
  assert.equal(await readFile(join(updated, 'lib', 'dsh-client.js'), 'utf8'), 'bundle two')

  await rename(join(options.packageRoot, 'lib', 'nested', 'module.js'), join(options.packageRoot, 'lib', 'nested', 'renamed.js'))
  const renamed = await prepareSnapshot(options)
  assert.equal(renamed, updated)
  assert.deepEqual((await readdir(dirname(original))).sort(), [original, updated].map((path) => basename(path)).sort())
})

test('refuses to overwrite a damaged or empty snapshot', async (t) => {
  const options = await fixture(t)
  const snapshot = await prepareSnapshot(options)
  const bundle = join(snapshot, 'lib', 'dsh-client.js')
  await writeFile(bundle, 'damaged')
  await assert.rejects(prepareSnapshot(options), /Existing snapshot has unexpected contents/)
  assert.equal(await readFile(bundle, 'utf8'), 'damaged')

  await rename(snapshot, `${snapshot}.damaged`)
  await mkdir(snapshot)
  await assert.rejects(prepareSnapshot(options), /Existing snapshot has unexpected contents/)
  assert.deepEqual(await readdir(snapshot), [])
})

test('refuses to follow a symbolic link in the publish tree', async (t) => {
  const options = await fixture(t)
  await symlink(join(options.packageRoot, 'test', 'fixture.json'), join(options.packageRoot, 'locale', 'fixture.json'))
  await assert.rejects(prepareSnapshot(options), /Expected a regular file/)
  await assert.rejects(stat(options.dshHome), { code: 'ENOENT' })
})

async function cliFixture(t) {
  const options = await fixture(t)
  const script = join(options.packageRoot, 'scripts', 'install-desktop.mjs')
  await mkdir(dirname(script))
  await copyFile(new URL('../scripts/install-desktop.mjs', import.meta.url), script)

  const bin = join(options.root, 'bin')
  const capture = join(options.root, 'cli-args.json')
  const cli = join(bin, 'dsh stub')
  await mkdir(bin)
  await writeFile(cli, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const home = process.env.DSH_HOME
const capture = process.env.DSH_TEST_CAPTURE
const calls = fs.existsSync(capture) ? JSON.parse(fs.readFileSync(capture)) : []
calls.push({ args, home })
fs.writeFileSync(capture, JSON.stringify(calls))
const [, , , action, target] = args
if (target === process.env.DSH_TEST_FAIL_TARGET) process.exit(1)
const manifest = path.join(home, 'profiles', 'desktop', 'package.json')
  const directory = path.dirname(manifest)
  const modules = path.join(directory, 'node_modules')
  const profile = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest)) :
    {dependencies: {}, dsh: {profile: {bundles: []}}}
if (action === 'add') {
    if (process.env.DSH_TEST_ADD_MODE === 'noop') process.exit(0)
    profile.dependencies['dsh-qask'] = 'link:' +
      (process.env.DSH_TEST_ADD_MODE === 'relative' ? path.relative(directory, target) : target)
  if (!profile.dsh.profile.bundles.includes('dsh-qask')) profile.dsh.profile.bundles.push('dsh-qask')
    fs.mkdirSync(modules, {recursive: true})
    if (process.env.DSH_TEST_ADD_MODE !== 'stale-module') {
      const installed = path.join(modules, 'dsh-qask')
      fs.rmSync(installed, {force: true})
      fs.symlinkSync(target, installed, 'junction')
    }
} else if (action === 'remove') {
  delete profile.dependencies[target]
  profile.dsh.profile.bundles = profile.dsh.profile.bundles.filter(name => name !== target)
    fs.rmSync(path.join(modules, target), {force: true})
}
fs.writeFileSync(manifest, JSON.stringify(profile))
`, { mode: 0o755 })
  return {
    ...options,
    capture,
    script,
    env: {
      ...process.env,
      DSH_CLI: cli,
      DSH_TEST_CAPTURE: capture,
    },
  }
}

test('latest resolves a concrete registry version and rejects stale installs, links and failed lookups', async t => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture')
  const { script, root, env, dshHome, capture } = await cliFixture(t)
  const registry = join(root, 'registry.mjs')
  await writeFile(registry, `globalThis.fetch = async url => {
    if (url !== 'https://registry.npmjs.org/dsh-qask/latest') throw new Error('unexpected registry URL')
    return Response.json({name:'dsh-qask', version:'1.2.3'}, {status:Number(process.env.HTTP_STATUS)})
  }`)
  const profile = join(dshHome, 'profiles', 'desktop')
  const module = join(profile, 'node_modules', 'dsh-qask')
  await mkdir(module, {recursive:true})
  const run = async (spec, version, status = 200) => {
    await Promise.all([
      writeFile(join(profile, 'package.json'), JSON.stringify({
        dependencies:{'dsh-qask':spec}, dsh:{profile:{bundles:['dsh-qask']}},
      })),
      writeFile(join(module, 'package.json'), JSON.stringify({name:'dsh-qask',version})),
    ])
    return spawnSync(process.execPath, ['--import', registry, script, '--latest'], {
      env:{...env, DSH_HOME:dshHome, DSH_TEST_ADD_MODE:'noop', HTTP_STATUS:String(status)}, encoding:'utf8',
    })
  }
  const offline = await run('1.2.2','1.2.2',503)
  assert.equal(offline.status, 1)
  await assert.rejects(stat(capture), {code:'ENOENT'})
  for (const [spec, version] of [['1.2.3','1.2.2'], ['link:dev','1.2.3']]) {
    const result = await run(spec, version)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Expected dsh-qask@1.2.3/)
  }
  const result = await run('1.2.3','1.2.3')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Verified dsh-qask@1.2.3/)
  const calls = JSON.parse(await readFile(capture, 'utf8'))
  assert.equal(calls.length, 3)
  for (const {args} of calls) assert.deepEqual(args, ['plugin','--profile','desktop','add','dsh-qask@1.2.3'])
})

test('prepares without calling the CLI and installs into a custom home via the desktop profile', async (t) => {
  const { capture, dshHome, env, root, script } = await cliFixture(t)
  const isolatedEnv = { ...env, DSH_HOME: 'isolated' }
  const prepared = spawnSync(process.execPath, [script, '--prepare-only'], { cwd: root, env: isolatedEnv, encoding: 'utf8' })
  assert.equal(prepared.status, 0, prepared.stderr)
  const snapshot = prepared.stdout.trim()
  assert.equal(dirname(snapshot), join(dshHome, 'local-plugins', 'dsh-qask'))
  assert.equal(await readFile(join(snapshot, 'lib', 'dsh-client.js'), 'utf8'), 'bundle one')
  await assert.rejects(stat(capture), { code: 'ENOENT' })

  const installed = spawnSync(process.execPath, [script], { cwd: root, env: isolatedEnv, encoding: 'utf8' })
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(installed.stdout.trim(), snapshot)
  assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')), [{
    args: ['plugin', '--profile', 'desktop', 'add', snapshot],
    home: dshHome,
  }])
  assert.equal(await realpath(join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-qask')), snapshot)
})

test('verifies the newly registered snapshot on fresh install and upgrade', async t => {
  const { dshHome, env, packageRoot, script } = await cliFixture(t)
  const profile = join(dshHome, 'profiles', 'desktop')
  const installed = join(profile, 'node_modules', 'dsh-qask')
  const run = mode => spawnSync(process.execPath, [script], {
    env: { ...env, DSH_HOME: dshHome, DSH_TEST_ADD_MODE: mode }, encoding: 'utf8',
  })
  const noRegistration = run('noop')
  assert.equal(noRegistration.status, 1)
  assert.match(noRegistration.stderr, /did not register dsh-qask from the requested snapshot/)
  await assert.rejects(stat(join(profile, 'package.json')), { code: 'ENOENT' })

  const initial = run('relative')
  assert.equal(initial.status, 0, initial.stderr)
  assert.equal(await realpath(installed), initial.stdout.trim())
  await writeFile(join(packageRoot, 'lib', 'dsh-client.js'), 'bundle two')

  const unchanged = run('noop')
  assert.equal(unchanged.status, 1)
  assert.match(unchanged.stderr, /did not register dsh-qask from the requested snapshot/)
  const staleModule = run('stale-module')
  assert.equal(staleModule.status, 1)
  assert.match(staleModule.stderr, /did not register dsh-qask from the requested snapshot/)
  assert.equal(await realpath(installed), initial.stdout.trim())

  const updated = run('relative')
  assert.equal(updated.status, 0, updated.stderr)
  assert.notEqual(updated.stdout.trim(), initial.stdout.trim())
  assert.equal(await realpath(installed), updated.stdout.trim())
  assert.equal(await readFile(join(installed, 'lib', 'dsh-client.js'), 'utf8'), 'bundle two')
})

async function legacyProfile(t) {
  const options = await cliFixture(t)
  const profile = join(options.dshHome, 'profiles', 'desktop', 'package.json')
  const history = join(options.dshHome, 'plugin-data', 'dsh-multipane', 'comparisons', 'state.json')
  const original = {
    dependencies: { 'dsh-multipane': 'link:/old', 'another-plugin': '1.0.0' },
    dsh: { profile: { bundles: ['dsh-multipane', 'another-plugin'] } },
  }
  await mkdir(dirname(profile), { recursive: true })
  await mkdir(dirname(history), { recursive: true })
  await writeFile(profile, JSON.stringify(original))
  await writeFile(history, 'existing workbench')
  return { ...options, original, profile, history }
}

test('replaces the old desktop package after adding the new snapshot and keeps workbench data', async (t) => {
  const { capture, dshHome, env, script, profile, history } = await legacyProfile(t)
  const install = spawnSync(process.execPath, [script], { env: { ...env, DSH_HOME: dshHome }, encoding: 'utf8' })
  assert.equal(install.status, 0, install.stderr)
  const snapshot = install.stdout.trim()
  const state = JSON.parse(await readFile(profile, 'utf8'))
  assert.deepEqual(state.dependencies, { 'dsh-qask': 'link:' + snapshot, 'another-plugin': '1.0.0' })
  assert.deepEqual(state.dsh.profile.bundles, ['another-plugin', 'dsh-qask'])
  assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')).map(call => call.args.slice(-2)), [
    ['add', snapshot], ['remove', 'dsh-multipane'],
  ])
  assert.equal(await readFile(history, 'utf8'), 'existing workbench')
})

test('a failed legacy removal rolls back only the newly registered package', async (t) => {
  const { capture, dshHome, env, script, original, profile, history } = await legacyProfile(t)
  const install = spawnSync(process.execPath, [script], {
    env: { ...env, DSH_HOME: dshHome, DSH_TEST_FAIL_TARGET: 'dsh-multipane' },
    encoding: 'utf8',
  })
  assert.equal(install.status, 1)
  assert.match(install.stderr, /DSH CLI remove exited with status 1/)
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), original)
  assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')).map(call => call.args.slice(-2)), [
    ['add', install.stdout.trim()], ['remove', 'dsh-multipane'], ['remove', 'dsh-qask'],
  ])
  assert.equal(await readFile(history, 'utf8'), 'existing workbench')
})

test('rolls back a partial new registration without removing the legacy package', async t => {
  const { capture, dshHome, env, script, original, profile, history } = await legacyProfile(t)
  const install = spawnSync(process.execPath, [script], {
    env: { ...env, DSH_HOME: dshHome, DSH_TEST_ADD_MODE: 'stale-module' }, encoding: 'utf8',
  })
  assert.equal(install.status, 1)
  assert.match(install.stderr, /did not register dsh-qask from the requested snapshot/)
  assert.deepEqual(JSON.parse(await readFile(profile, 'utf8')), original)
  assert.deepEqual(JSON.parse(await readFile(capture, 'utf8')).map(call => call.args.slice(-2)), [
    ['add', install.stdout.trim()], ['remove', 'dsh-qask'],
  ])
  assert.equal(await readFile(history, 'utf8'), 'existing workbench')
})

test('distinguishes the daily Desktop main process from isolated instances and workers', () => {
  const desktop = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
  const isolatedProcesses = [
    `${desktop} --user-data-dir=/tmp/isolated`,
    `${desktop} --user-data-dir /tmp/isolated`,
    `${desktop} --expose-internals /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/host.js`,
    `${desktop} --max-old-space-size=512 /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/worker.js`,
  ].join('\n')
  assert.equal(dailyDesktopRunning(isolatedProcesses), false)
  assert.equal(dailyDesktopRunning(`${isolatedProcesses}\n${desktop}`), true)
})

test('resolves the Windows bundled CLI and checks native tasklist output', () => {
  const desktop = String.raw`C:\Users\name\Apps & Games\%Private%\DeepSeek Harness`
  const resources = desktop + String.raw`\resources`
  const archive = resources + String.raw`\app.asar`
  const launcher = resources + String.raw`\runtime\cli\bin\dsh.cmd`
  assert.deepEqual(windowsDesktopInvocation(launcher), {
    file: desktop + String.raw`\DeepSeek Harness.exe`,
    args: ['--expose-internals', archive + String.raw`\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js`],
    env: { ELECTRON_RUN_AS_NODE: '1' }, archive,
  })
  assert.equal(windowsDesktopInvocation(String.raw`C:\Users\name\bin\dsh.cmd`), undefined)
  assert.equal(dailyDesktopRunning('"DeepSeek Harness.exe","2418","Console","1","267,000 K"\r\n', 'win32'), true)
  assert.equal(dailyDesktopRunning('"not DeepSeek Harness.exe","24","Console","1","16 K"\r\n', 'win32'), false)
})

test('desktop discovery separates native launchers and Linux process detection', () => {
  const paths = desktopLaunchers('darwin', '/Users/Dev', {})
  assert.equal(paths.length, 2)
  assert.equal(paths[1], join('/Users/Dev/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'))
  const windows = desktopLaunchers('win32', '', {LOCALAPPDATA: 'C:\\Users\\Test User', ProgramFiles: 'D:\\Programs'})
  assert.equal(windows.length, 2)
  assert.ok(windows.every(launcher => windowsDesktopInvocation(launcher)))
  assert.deepEqual(desktopLaunchers('linux', '/home/dev', {}), [])
  assert.equal(dailyDesktopRunning('/opt/DeepSeek Harness/deepseek-harness --no-sandbox', 'linux'), true)
  assert.equal(dailyDesktopRunning('/opt/dsh/deepseek-harness --user-data-dir=/tmp/test', 'linux'), false)
  assert.equal(dailyDesktopRunning('node /tmp/deepseek-harness', 'linux'), false)
})
