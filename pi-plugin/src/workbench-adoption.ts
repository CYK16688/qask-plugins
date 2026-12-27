import { defineWorkbenchPolicy } from '../../workbench-core/src/workbench-policy.js'

export const piWorkbenchPolicy = defineWorkbenchPolicy({
  worktrees: {
    launch: 'configurable', cleanup: 'managed', projectCheckouts: true,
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
