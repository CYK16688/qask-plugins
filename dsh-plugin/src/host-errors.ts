import { ComparisonError } from '../../workbench-core/src/comparison-helpers.js'

export function unavailableModel(): ComparisonError {
  return new ComparisonError('model-unavailable', '请选择可用的模型。', 400)
}

export function dshModelConfigError(error: unknown): ComparisonError | undefined {
  if (!(error instanceof Error) || error.name !== 'LlmError') return
  switch ((error as {code?: unknown}).code) {
    case 'UNSUPPORTED_REASONING_EFFORT':
      return new ComparisonError('model-unavailable', '当前模型不支持此推理强度，请重新选择推理强度或模型。')
    case 'NO_ADAPTER':
    case 'UNKNOWN_MODEL': return unavailableModel()
  }
}

export function missingSession(): ComparisonError {
  return new ComparisonError('not-found', '找不到此 DSH 会话。', 404)
}

/** DSH diagnostics and RemoteError details can contain paths or provider data. */
function knownDshError(error: unknown): ComparisonError | undefined {
  const modelError = dshModelConfigError(error)
  if (modelError) return modelError
  if (!error || typeof error !== 'object') return
  const host = error as { name?: unknown; code?: unknown; isDSHRemoteError?: unknown }
  if (host.name === 'SessionQueryError' && host.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return missingSession()
  if (host.isDSHRemoteError !== true) return
  switch (host.code) {
    case 'session/model-unavailable': return unavailableModel()
    case 'session/not-found':
    case 'subagent/not-found': return missingSession()
    case 'session/agent-busy':
    case 'session/writer-held': return new ComparisonError('session-busy', '此会话正在使用中，请稍后重试。', 409)
  }
}

export function mapDshHostError(error: unknown): ComparisonError {
  const known = knownDshError(error)
  if (known) return known
  console.warn('[请外援] unexpected host error:', error instanceof Error ? error.message : String(error))
  return new ComparisonError('internal', '请外援在本机处理请求时出错。请重试，若仍失败，请重新打开工作台。', 500)
}
