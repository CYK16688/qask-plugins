import assert from 'node:assert/strict'
import {test} from 'node:test'
import {nativeAgentCapabilities} from '../lib/native-agent-capabilities.js'

test('Cordis replacement and incompatible agent composition cannot silently skip native setup or serialization', async () => {
  const host = {sessionController: {}}
  const adapter = nativeAgentCapabilities(host, new AbortController().signal)
  assert.equal(adapter.canCompose(), false)
  assert.equal(adapter.canSerialize(), false)
  await assert.rejects(adapter.compose(), /更新 DSH/)
  const agent = {}
  let selected = false
  const select = async () => { selected = true; return 42 }
  await assert.rejects(adapter.serializeSelection(agent, select), /更新 DSH/)
  assert.equal(selected, false)
  host.sessionController.agents = {async composeAgent() {return {agentPreset: 'a'}}}
  await assert.rejects(adapter.compose(), /更新 DSH/)
  const current = host.sessionController.agents = {
    async composeAgent(agentPreset) {assert.equal(this, current); return {agentPreset, setup() {}}},
    async serializeImageAdmission(target, next) {
      assert.equal(this, current)
      assert.equal(target, agent)
      return next()
    },
  }
  assert.equal((await adapter.compose('b')).agentPreset, 'b')
  assert.equal(await adapter.serializeSelection(agent, select), 42)
  assert.equal(selected, true)
  delete host.sessionController
  assert.equal(adapter.canCompose(), false)
  assert.equal(adapter.canSerialize(), false)
})

test('a missing workspace-write preset cannot override a read-only task or authorize a trial', () => {
  const host = {permissionPresets: {
    names: ['full'], defaultPreset: 'full', resolve: () => ({sandbox: 'danger-full-access', approval: 'never'}),
  }}
  const adapter = nativeAgentCapabilities(host, new AbortController().signal)
  const base = {nativeWorkbench: true, inherited: false, requireNativeTrialSandbox: false, mode: 'plan'}
  assert.deepEqual(adapter.seedPermissions({...base, taskMode: 'plan'}),
    {preset: 'custom', sandbox: 'read-only', approval: 'never'})
  assert.throws(() => adapter.seedPermissions({...base, taskMode: 'trial'}), /写入预设/)
  assert.equal(adapter.seedPermissions({...base, inherited: true}), undefined)
  host.permissionPresets = {}
  assert.throws(() => adapter.seedPermissions({...base, taskMode: 'trial'}), /更新 DSH/)
})
