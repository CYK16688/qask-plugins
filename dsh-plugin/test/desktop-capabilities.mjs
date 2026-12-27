import assert from 'node:assert/strict'
import test from 'node:test'
import {desktopCapabilities} from '../lib/desktop-capabilities.js'

test('native project picker keeps host paths intact and propagates cancel and failure', async () => {
  const services = new Map()
  const caps = desktopCapabilities(services, {})
  assert.equal(caps.directoryPicker(), undefined)
  const workspace = {async pickDirectory() { return this.path }}
  services.set('uiWorkspace', workspace)
  for (const path of [String.raw`C:\Users\me\项目 A`, String.raw`\\files\share\项目`, '/Users/me/A B', '/home/me/project', null]) {
    workspace.path = path
    assert.equal(await caps.directoryPicker()(), path ?? undefined)
  }
  workspace.pickDirectory = async () => { throw new Error('dialog failed') }
  await assert.rejects(caps.directoryPicker()(), /dialog failed/)
  services.delete('uiWorkspace')
  assert.equal(caps.directoryPicker(), undefined)
})

test('web panels require a live full Desktop guest capability on any platform', () => {
  const runtime = {}
  const caps = desktopCapabilities(new Map(), runtime)
  assert.equal(caps.webBrowser(), undefined)
  const browser = {acquire() {}, release() {}}
  runtime.dshDesktop = {browser}
  assert.equal(caps.webBrowser(), undefined)
  browser.onOpenRequested = () => {}
  assert.equal(caps.webBrowser(), browser)
  delete runtime.dshDesktop
  assert.equal(caps.webBrowser(), undefined)
})
