import { defineWorkbenchPolicy } from '../../workbench-core/src/workbench-policy.js'

export const dshWorkbenchPolicy = defineWorkbenchPolicy({
  proactiveByDefault: true,
  directAgentLayout: true,
  agentModelFallback: true,
  worktrees: {
    launch: 'required', readOnlyStandalone: true, cleanup: 'direct', projectCheckouts: true,
    validateBeforeCreation: true, collectSnapshots: true,
  },
  adoption: {
    versionedResults: true,
    continueInheritedResults: true,
    continueInIntegrationTarget: true,
    isolateNextRound: true,
  },
  keepOtherWindowsOnAdoption: true,
})
