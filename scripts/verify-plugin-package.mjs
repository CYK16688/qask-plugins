import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const name = process.argv[2]
assert.ok(name === 'dsh-plugin' || name === 'pi-plugin', 'Choose dsh-plugin or pi-plugin')
const source = fileURLToPath(new URL('../' + name + '/', import.meta.url))
const destination = process.argv[3] && resolve(process.argv[3])
if (name === 'pi-plugin') {
  const sharedTests = []
  for (const directory of ['../workbench-core/test/', '../workbench-ui/test/']) {
    const url = new URL(directory, import.meta.url)
    for (const file of (await readdir(url)).sort()) {
      if (file.endsWith('.mjs')) sharedTests.push(fileURLToPath(new URL(file, url)))
    }
  }
  execFileSync(process.execPath, ['--test', ...sharedTests], { stdio: 'inherit' })
}

const temporary = await mkdtemp(join(tmpdir(), 'qask-package-'))
try {
  const npm = process.env.npm_execpath
  function runNpm(args, {cwd = source, stdio = 'inherit'} = {}) {
    return execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
      cwd, encoding: 'utf8', stdio,
    })
  }
  if (name === 'dsh-plugin') {
    execFileSync(process.execPath, ['scripts/sync-metadata.mjs', '--check'], {cwd: source, stdio: 'inherit'})
    // The DSH prepack already runs the full suite and stages its corresponding source.
    runNpm(['run', 'prepack'])
  } else {
    // The development tree includes the reference Pi host and the browser build inputs.
    runNpm(['audit', '--include=dev', '--audit-level=info'])
    runNpm(['run', 'verify'])
    execFileSync(process.execPath, ['scripts/stage-source.mjs'], {cwd: source, stdio: 'inherit'})
  }
  const stdout = runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], {stdio: ['ignore', 'pipe', 'inherit']})
  const [{ filename }] = JSON.parse(stdout)
  execFileSync('tar', ['-xzf', join(temporary, filename), '-C', temporary])
  const extracted = join(temporary, 'package')
  const manifest = JSON.parse(await readFile(join(extracted, 'package.json'), 'utf8'))
  assert.equal(manifest.name, name === 'dsh-plugin' ? 'dsh-qask' : 'pi-qask')
  assert.equal(manifest.license, 'AGPL-3.0-or-later')
  for (const notice of ['LICENSE', 'NOTICE', 'COMMERCIAL-LICENSE.md']) {
    const upstream = await readFile(join(source, '..', notice))
    assert.deepEqual(await readFile(join(extracted, notice)), upstream)
    assert.deepEqual(await readFile(join(extracted, 'release-source', notice)), upstream)
  }
  for (const folder of [name + '/src', name + '/test', 'workbench-core/src', 'workbench-core/test', 'workbench-ui/src', 'workbench-ui/test']) {
    const original = (await readdir(join(source, '..', folder), {recursive: true})).sort()
    const bundled = (await readdir(join(extracted, 'release-source', folder), {recursive: true})).sort()
    assert.deepEqual(bundled, original, 'Incomplete corresponding source: ' + folder)
  }
  const bundledHosts = (await readdir(join(extracted, 'release-source'))).filter(dir => dir.endsWith('-plugin'))
  assert.deepEqual(bundledHosts, [name], 'Release must be independent of other host plugins')
  const nativeDir = join(extracted, name === 'dsh-plugin' ? 'lib/native' : 'dist/native')
  const sharedHelpers = ['qask-darwin', 'qask-web-darwin']
  const helpers = name === 'dsh-plugin' ? sharedHelpers : [
    ...sharedHelpers, 'qask-project-darwin', 'qask-sandbox-linux-x64', 'qask-sandbox-linux-arm64',
  ]
  for (const file of helpers) {
    const owner = sharedHelpers.includes(file) ? 'workbench-core' : name
    const path = join(nativeDir, file)
    const corresponding = await readFile(join(extracted, 'release-source', owner, 'src/native', file))
    assert.ok((await readFile(path)).equals(corresponding), file + ' differs between runtime and corresponding source')
    if (process.platform !== 'win32') assert.ok((await stat(path)).mode & 0o100, file + ' must be executable')
  }
  await stat(join(nativeDir, 'web-adapters.js'))
  if (name === 'pi-plugin') {
    await stat(join(nativeDir, 'GO-LICENSE'))
  }
  if (name === 'dsh-plugin') {
    execFileSync(process.execPath, [join(extracted, 'release-source/dsh-plugin/scripts/sync-metadata.mjs'), '--check-distribution', extracted], {stdio: 'inherit'})
    for (const name of ['dsh-plugin/package-lock.json', 'dsh-plugin/scripts/build.mjs', 'dsh-plugin/src/index.ts',
      'workbench-core/src/comparison.ts', 'workbench-ui/src/comparison-client.ts']) {
      assert.ok((await stat(join(extracted, 'release-source', name))).isFile())
    }
    const media = join(source, 'media')
    const bundledMedia = join(extracted, 'release-source', 'dsh-plugin', 'media')
    const images = (await readdir(media, {recursive: true})).sort()
    assert.deepEqual((await readdir(bundledMedia, {recursive: true})).sort(), images)
    for (const name of images) {
      if (!(await stat(join(media, name))).isFile()) continue
      const image = await readFile(join(media, name))
      assert.deepEqual(await readFile(join(bundledMedia, name)), image)
      assert.deepEqual(await readFile(join(extracted, 'media', name)), image)
    }
    const entry = join(extracted, manifest.exports['.'])
    const client = join(extracted, manifest.exports['./client'])
    await stat(join(extracted, manifest.dsh.bundle.patch))
    execFileSync(process.execPath, ['--check', client])
    const plugin = await import(pathToFileURL(entry))
    assert.equal(typeof plugin.apply, 'function', entry)
  } else {
    for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'build.mjs']) {
      assert.deepEqual(await readFile(join(extracted, 'release-source', 'pi-plugin', file)), await readFile(join(source, file)))
    }
    const notices = await readFile(join(extracted, 'THIRD-PARTY-NOTICES.txt'), 'utf8')
    for (const component of ['react', 'react-dom', 'scheduler']) assert.ok(notices.includes(component + ' '))
    const consumer = join(temporary, 'consumer')
    await mkdir(consumer)
    await writeFile(join(consumer, 'package.json'), '{"private":true}\n')
    runNpm(['install', '--ignore-scripts', '--engine-strict', '--omit=dev', '--no-audit', join(temporary, filename)], {cwd: consumer})
    runNpm(['audit', '--omit=dev', '--audit-level=info'], {cwd: consumer})
    // A Pi extension uses the host's modules. Check nested installations too.
    const lock = JSON.parse(await readFile(join(consumer, 'package-lock.json'), 'utf8'))
    assert.deepEqual(Object.keys(lock.packages).filter(path => path.includes('node_modules/@earendil-works/pi-')), [])
    const installed = join(consumer, 'node_modules', manifest.name)
    const pi = join(source, 'node_modules', '@earendil-works', 'pi-coding-agent')
    const { main, bin } = JSON.parse(await readFile(join(pi, 'package.json'), 'utf8'))
    const profile = join(temporary, 'pi-profile')
    await mkdir(profile)
    const { DefaultResourceLoader } = await import(pathToFileURL(join(pi, main)))
    const loader = new DefaultResourceLoader({
      cwd: consumer, agentDir: profile, additionalExtensionPaths: [installed],
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    })
    await loader.reload()
    const { extensions, errors } = loader.getExtensions()
    assert.deepEqual(errors, [])
    assert.ok(extensions.some(extension => extension.commands.has('qask')), 'Pi SDK did not register /qask')
    const reply = execFileSync(process.execPath, [join(pi, bin.pi),
      '--mode', 'rpc', '--offline', '--no-session', '--no-mcp', '--no-extensions',
      '--no-skills', '--no-prompt-templates', '--no-themes', '--extension', installed,
    ], {
      cwd: consumer, encoding: 'utf8', timeout: 20_000,
      env: {...process.env, HOME: profile, USERPROFILE: profile, PI_CODING_AGENT_DIR: profile,
        XDG_CONFIG_HOME: profile, QASK_WORKBENCH_DATA_DIR: join(profile, 'qask')},
      input: JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n',
    }).trim().split('\n').map(line => JSON.parse(line)).find(message => message.id === 'commands')
    assert.equal(reply?.success, true)
    assert.ok(reply.data.commands.some(command => command.name === 'qask'), 'Pi CLI did not register /qask')
    console.log('Pi SDK and CLI registered /qask from the clean consumer installation')
    for (const file of ['index.html', 'app.js', 'app.css', 'icon.svg']) await stat(join(extracted, 'dist', 'web', file))
  }
  if (destination) {
    await mkdir(destination, {recursive: true})
    await copyFile(join(temporary, filename), join(destination, filename))
  }
  console.log('Packed runtime entry points verified for ' + manifest.name)
} finally {
  await rm(temporary, { recursive: true, force: true })
}
