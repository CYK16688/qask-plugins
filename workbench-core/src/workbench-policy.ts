import type { WorkbenchAdoptionCapabilities } from './host.js'

export interface WorkbenchPolicy {
  readonly worktrees: {
    readonly launch: 'required' | 'configurable'
    readonly readOnlyStandalone?: boolean
    readonly cleanup: 'direct' | 'managed' | 'legacy'
    readonly projectCheckouts: boolean
    readonly validateBeforeCreation: boolean
    readonly collectSnapshots: boolean
  }
  readonly adoption: Readonly<WorkbenchAdoptionCapabilities>
  readonly keepOtherWindowsOnAdoption: boolean
  readonly proactiveByDefault: boolean
  readonly directAgentLayout: boolean
  readonly agentModelFallback: boolean
  readonly archive: boolean
}

export function defineWorkbenchPolicy(options: Partial<Omit<WorkbenchPolicy, 'worktrees'>> & {
  worktrees?: Partial<WorkbenchPolicy['worktrees']>
} = {}): WorkbenchPolicy {
  return Object.freeze({
    worktrees: Object.freeze({
      launch: 'configurable', cleanup: 'legacy', projectCheckouts: false,
      validateBeforeCreation: false, collectSnapshots: false, ...options.worktrees,
    }),
    adoption: Object.freeze({...options.adoption}),
    keepOtherWindowsOnAdoption: options.keepOtherWindowsOnAdoption ?? false,
    proactiveByDefault: options.proactiveByDefault ?? false,
    directAgentLayout: options.directAgentLayout ?? false,
    agentModelFallback: options.agentModelFallback ?? false,
    archive: options.archive ?? true,
  })
}
