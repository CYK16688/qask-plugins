const createdAt = '2025-01-01T00:00:00Z'

export function savedRoute(id, overrides = {}) {
  return {id, title: id, sessionId: id, instruction: '', attempt: 1, phase: 'idle', dispatches: [], ...overrides}
}
export function savedRun(id, overrides = {}) {
  return {id, taskId: id, sourceSessionId: id, sourceCwd: '/test-project', createdAt, updatedAt: createdAt,
    trigger: 'manual', phase: 'ready', question: '', mode: 'plan', attachments: [], includeUntracked: [], routes: [], ...overrides}
}
