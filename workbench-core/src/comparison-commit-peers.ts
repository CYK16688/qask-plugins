import { ComparisonError, sourceBusy } from './comparison-helpers.js'
import type { ComparisonNative } from './host.js'
import type { ComparisonRun } from './comparison-types.js'

/** Committing does not move the checkout. A separate review of this exact
 * window can keep reading it. Deletion and relocation still require exclusivity. */
export async function assertCommitPeersIdle(
  native: ComparisonNative,
  runs: ComparisonRun[],
  root: string,
  origin: { runId: string; sessionId: string; cwd: string },
  bound: string[],
  admitting: (sessionId: string) => boolean
) {
  const refs = await native.readSessionReferences(root)
  const peers = new Set([...bound, ...refs.filter((ref) => !ref.archived).map((ref) => ref.sessionId)])
  peers.delete(origin.sessionId)
  if (!peers.size) return

  const blocked = () => new ComparisonError('in-use', '其他会话仍在使用此工作树。', 409)
  if (!native.readActiveWorktreeReferences) throw blocked()
  const owners = new Set<string>()
  for (const run of runs) {
    for (const route of run.routes) {
      if (!peers.has(route.sessionId) || route.cleanedAt || route.purgedAt || route.releasedWorktree) continue
      if (
        owners.has(route.sessionId) ||
        run.reviewOrigin?.runId !== origin.runId ||
        run.reviewOrigin.sessionId !== origin.sessionId ||
        run.entry !== 'standalone' ||
        !run.nativeWorkbench ||
        !run.chatOnly ||
        run.sourceCwd !== origin.cwd ||
        route.cwd !== origin.cwd ||
        route.implementationEnabled ||
        route.workspaceTransition ||
        route.implementationPreparation ||
        route.detachedAt ||
        route.observedWorkspace
      )
        throw blocked()
      owners.add(route.sessionId)
    }
  }
  for (const id of peers) {
    if (!owners.has(id) || admitting(id)) throw blocked()
    const observed = await native.observe(id).catch(() => undefined)
    if (
      !observed ||
      observed.sessionId !== id ||
      observed.cwd !== origin.cwd ||
      observed.permissionMode !== 'read-only' ||
      observed.status !== 'idle' ||
      observed.childrenKnown !== true ||
      sourceBusy(observed)
    )
      throw blocked()
  }
  if ((await native.readActiveWorktreeReferences(root)).length || [...peers].some(admitting)) throw blocked()
}
