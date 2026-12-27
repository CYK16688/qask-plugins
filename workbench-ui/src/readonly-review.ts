import type { ComparisonModel, ComparisonPrepare, ComparisonRun } from '../../workbench-core/src/comparison-types.js'
import { modelKey, modelLabel, type ReactHost } from './comparison-client-helpers.js'

export function reviewModelPicker(h: ReactHost['createElement'], prepare: ComparisonPrepare | null | undefined,
  keys: string[], change: (keys: string[]) => void, disabled: boolean, className?: string) {
  const models = prepare?.models ?? []
  const values = [0, 1].map(i => {
    const saved = prepare?.settings.layoutModels?.dual?.[i]
    const key = keys[i] ?? (saved ? modelKey(saved) : '')
    return models.find(model => modelKey(model) === key)
  })
  const fields = values.map((model, index) => {
    const label = index ? '窗口 2 评审模型' : '窗口 1 评审模型'
    return h('label', {key: index}, label,
      h('select', {className, 'aria-label': label, disabled, value: model ? modelKey(model) : '',
        onChange: (event: any) => change(values.map((value, i) =>
          index === i ? event.currentTarget.value : value ? modelKey(value) : ''))},
      !model && h('option', {value: ''}, '请选择模型'),
      ...models.map(entry => h('option', {key: modelKey(entry), value: modelKey(entry)}, modelLabel(entry)))))
  })
  return {fields, selected: values.filter((entry): entry is ComparisonModel => Boolean(entry))}
}

export async function sendReadOnlyReview(call: <T>(operation: string, payload: object) => Promise<T>,
  active: () => boolean, requestId: string, cwd: string, models: ComparisonModel[], material: string,
  origin: {runId: string; sessionId: string} | undefined, confirm: () => Promise<void>) {
  if (models.length !== 2 || !material.trim()) throw new Error('请为两个只读窗口分别选择评审模型。')
  const created = await call<ComparisonRun & {createdReview?: true}>('standalone.open', {
    clientRequestId: requestId, cwd, nativeWorkbench: true, requireGitChoice: true,
    layout: 'dual', chatOnly: true, reviewModels: models,
    ...(origin && {reviewFromRunId: origin.runId, reviewFromSessionId: origin.sessionId}),
  })
  let run: ComparisonRun
  try {
    // A normal read waits for both native sessions to finish preparing.
    run = await call<ComparisonRun>('get', {runId: created.id, view: 'workbench'})
    if (!active() || !created.id || created.id !== run.id || !run.chatOnly || !run.nativeWorkbench ||
        run.sourceCwd !== cwd || run.entry !== 'standalone' || run.layout !== 'dual' || run.dismissedAt || run.archivedAt ||
        run.routes.length !== 2 || run.routes.some(route => route.cwd !== cwd || route.implementationEnabled ||
          route.releasedWorktree || route.cleanedAt || route.detachedAt) ||
        (origin && (run.reviewOrigin?.runId !== origin.runId || run.reviewOrigin.sessionId !== origin.sessionId))) {
      throw new Error('未能确认两个窗口的只读权限，未发送评审。')
    }
    await confirm()
    if (!active()) throw new Error('所选窗口已变化，请重新核对。')
  } catch (error) {
    if (created.createdReview) {
      // A failed close leaves a recoverable entry. Once followup starts, delivery may have succeeded.
      await call('workbench.close', {runId: created.id, sessionIds: created.routes.map(route => route.sessionId)})
        .catch(() => undefined)
    }
    throw error
  }
  const updated = await call<ComparisonRun>('followup', {runId: run.id, clientRequestId: requestId, text: material,
    routeIds: run.routes.map(route => route.id), mode: 'queue', attachments: [],
    reviewTargets: run.routes.map(({sessionId}, i) => ({sessionId, cwd, provider: models[i].provider, model: models[i].model})),
  })
  if (updated.id !== run.id || !run.routes.every(route => updated.routes.some(item => item.sessionId === route.sessionId &&
      item.dispatches.some(dispatch => dispatch.broadcastId === requestId)))) {
    throw new Error('未收到评审请求的投递记录，请重试核对。')
  }
  return updated
}
