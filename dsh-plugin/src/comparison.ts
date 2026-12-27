/** DSH compatibility entry. Workflows live in the host-independent core. */
import { ComparisonService as SharedComparisonService } from '../../workbench-core/src/comparison.js'
import { ownsSession } from '../../workbench-core/src/comparison-helpers.js'
import { pendingCheckoutTest } from '../../workbench-core/src/merge-test-checkout.js'
import type { WorkbenchHostPort } from '../../workbench-core/src/host.js'
import { defineWorkbenchPolicy } from '../../workbench-core/src/workbench-policy.js'
import { localWorkbenchRuntime } from '../../workbench-core/src/local-workbench-runtime.js'
import { createComparisonNative, comparisonAdapterSetting } from './comparison-native.js'
import { optionalDshService } from './optional-host-service.js'
import { ComparisonStore } from './comparison-store.js'
import type { DshWorkbenchStorage } from './workbench-storage.js'
export { ComparisonError } from '../../workbench-core/src/comparison.js'

export const baseComparisonPolicy = defineWorkbenchPolicy({
  worktrees: {validateBeforeCreation: true, collectSnapshots: true},
})

export class ComparisonService extends SharedComparisonService<ComparisonStore> {
  declare readonly native: ReturnType<typeof createComparisonNative>
  readonly workbenchSessionDeletion: ReturnType<typeof createComparisonNative>['workbenchSessionDeletion']

  constructor(readonly ctx: any, options: Omit<ConstructorParameters<typeof SharedComparisonService<ComparisonStore>>[1], 'native' | 'store' | 'runtime'> & {
    native?: ReturnType<typeof createComparisonNative>
    store?: ComparisonStore
    storage?: DshWorkbenchStorage
  }) {
    const service = (name: string) => optionalDshService(ctx, name)
    const store = options.store ?? new ComparisonStore(undefined, { coordinateProcesses: true })
    const native = options.native ?? createComparisonNative(ctx, async ({sessionId, runId}) => {
      const run = await store.readRunMetadata(runId)
      if (!run) return
      const route = run.routes.find(item => ownsSession(item, sessionId))
      return route && {instruction: route.instruction, testCommand: run.testCommand}
    }, undefined, async (cwd, command) => pendingCheckoutTest(await store.readMergeTestTargets(), cwd, command), options.storage)
    const host: WorkbenchHostPort = {
      // DSH appends an empty replay marker when loading a saved session.
      // The inherited fork marker carries data and must stay in the history.
      isSessionResumeMarker: event => event.type === 'session/end-seed' && event.surfaceOp === undefined &&
        !!event.data && Object.keys(event.data).length === 0,
      subscribeSessionEvents: listener => ctx.on?.('session/event', (session: any, event: any) => {
        if (typeof session?.header?.id === 'string') store.data.run(() => listener(session.header.id, event))
      }),
      listProjects: () => service('workspaceRegistry')?.list?.() ?? [],
      archivedSessionIds: () => service('workspaceRegistry')?.archivedSessionIds,
      sessionTitle: id => {
        const session = service('sessions')?.get?.(id)
        return session && service('sessionTitle')?.get?.(session)?.title
      },
      get workspaceChanges() { return service('workspaceChanges') },
      get requiresTrialSandbox() { return comparisonAdapterSetting(ctx, 'comparisonNativeTrialSandbox') === true },
    }
    super(host, {...options, policy: options.policy ?? baseComparisonPolicy, store, native, runtime: localWorkbenchRuntime})
    this.workbenchSessionDeletion = native.workbenchSessionDeletion
  }
}
