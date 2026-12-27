import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { ComparisonService } from './comparison.js'
import type { AgentFace, SessionFace, MultipaneHostContext } from './host-context.js'

function committedCwd(ctx: MultipaneHostContext, session: SessionFace | undefined, agent?: AgentFace): string | undefined {
  if (session === undefined) return undefined
  try {
    const directories = agent?.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
    const current: unknown = directories?.get?.(session)
    return typeof current === 'string' && isAbsolute(current) ? current : undefined
  } catch {
    return undefined
  }
}

export function installNativeWorktreeHooks(ctx: MultipaneHostContext, comparisons: ComparisonService) {
  async function prepareNativeWorktree(sessionId: string | undefined, cwd: string | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!cwd || (sessionId && ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(sessionId))) return false
    const directoryExists = () => stat(cwd).then(info => info.isDirectory(), () => false)
    if (await directoryExists()) return false
    return comparisons.store.data.run(() => comparisons.withWorktreeContinuation(cwd, async () => {
      signal?.throwIfAborted()
      return directoryExists()
    }, true))
  }
  // The client blocks unconfigured panes. A native submission can also come
  // from another DSH view, so check again before the first model call. If a
  // cleanup won the race while DSH was admitting a prompt, resolve its
  // persisted checkout release before any model or tool uses the directory.
  ctx.on('agent/pre-step', async ({agent, signal, step}, next) => {
    if (step !== 1) return next()
    signal.throwIfAborted()
    return comparisons.native.withNativeStep(agent.session, async () => {
      const cwd = committedCwd(ctx, agent.session, agent)
      if (cwd) await prepareNativeWorktree(agent.session.header.id, cwd, signal)
      signal.throwIfAborted()
      return next()
    })
  })
  ctx.on('working-directory/access', async ({ agent, path, signal }, next) => {
    if (path !== null) return next()
    const cwd = committedCwd(ctx, agent.session, agent)
    if (!cwd) return next()
    // The native skill catalog prewarms while opening history. Only a running
    // turn or an explicit composer request (including @ and /) can
    // recreate a checkout.
    const id = agent.session.header.id
    const archived = id && ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(id)
    const shouldRestore = !archived && agent.status === 'running'
    signal.throwIfAborted()
    return comparisons.store.data.run(() => comparisons.withWorktreeContinuation(cwd, () => {
      signal.throwIfAborted()
      return next()
    }, shouldRestore))
  })
  return prepareNativeWorktree
}
