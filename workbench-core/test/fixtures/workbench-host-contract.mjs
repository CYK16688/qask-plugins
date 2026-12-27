import assert from 'node:assert/strict'

/** The package's authenticated HTTP surface, exercised by each host using its own transport. */
export async function assertWorkbenchHostContract(request, {recycle}) {
  for (const prefix of ['/qask/api', '/multipane/api']) {
    const call = (method, payload = {}) => request(prefix, 'comparison.' + method, payload)
    const {status, json} = await call('state.backups')
    assert.equal(status, 200, prefix)
    assert.equal(json.ok, true)
    assert.ok(Array.isArray(json.value.backups))
    assert.equal(typeof json.value.revision, 'string')

    for (const method of ['round.prepare', 'round.progress', 'workbench.archive', 'workbench.unarchive',
      'adoption.cleanup.preview', 'cleanup.project.delete.preview']) {
      const reply = await call(method)
      assert.equal(reply.status, 400, prefix + ' ' + method)
      assert.equal(reply.json.error.code, 'bad-request', method)
    }
    for (const method of ['cleanup.apply', 'cleanup.detached', 'cleanup.restore', 'cleanup.project.restore']) {
      const reply = await call(method)
      assert.equal(reply.status, recycle ? 400 : 404, prefix + ' ' + method)
      assert.equal(reply.json.error.code, recycle ? 'bad-request' : 'not-found', method)
    }
  }
}
