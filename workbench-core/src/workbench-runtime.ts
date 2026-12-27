import type { ComparisonStore } from './comparison-store.js'

/** State transactions, metadata projections and maintenance used by the workflows. */
export type WorkbenchStore = Pick<ComparisonStore,
  'data' | 'directory' | 'backupState' | 'forgetOrphans' | 'maintainSnapshots' | 'maintenance' |
  'readContinuation' | 'readProjectWorktree' | 'readLayoutRevisions' | 'readModelRun' | 'readOriginalRun' | 'readRestoration' |
  'readMetadata' | 'readNotification' | 'readRun' | 'readRunMetadata' | 'readSettings' | 'readToolSettings' | 'readWorkbenchView' |
  'readReleasedCheckout' | 'readWorktreeReleases' | 'restoreStateBackup' | 'stateBackups' | 'stateHealth' | 'update' | 'withSnapshotActivity'>

/** Operations supplied by the workbench backend. Host sessions and data live in separate ports. */
export interface WorkbenchRuntime {
  readonly filesystem: Pick<typeof import('node:fs/promises'),
    'lstat' | 'mkdir' | 'realpath' | 'stat'> &
    Pick<typeof import('./path-utils.js'), 'pathExists'>
  readonly worktrees: Pick<typeof import('./worktree.js'),
    'assertReservedNamedWorktree' | 'createNamedWorktree' | 'ensureReservedNamedWorktree' | 'gitWorktreeBranch'
    | 'gitWorktreeHead' | 'gitWorktreeRoot' | 'listLocalBranches' | 'listWorktrees' | 'recreateReleasedWorktree'
    | 'registeredWorktrees' | 'reserveNamedWorktree' | 'switchLocalBranch'> &
    Pick<typeof import('./worktree-identity.js'), 'durableWorktreeDirectoryIdentity' | 'readWorktreeRepositoryEvidence'> &
    Pick<typeof import('./git-worktree-removal.js'),
    'createGitWorktreeRemovalLookup' | 'gitWorktreeChooserEntries' | 'inspectGitWorktreeRemoval'
    | 'removeGitWorktree'>
  readonly snapshots: Pick<typeof import('./comparison-snapshot.js'),
    'assertCommittedWorkbenchCompatibility' | 'assertCommittedWorkbenchDirectory'
    | 'captureCommittedComparisonSnapshot' | 'captureComparisonSnapshot' | 'captureResultSnapshot'
    | 'compareSnapshots' | 'comparisonStorageGit' | 'comparisonStorageRoot' | 'inspectSnapshotSource'
    | 'materializeComparisonSnapshot' | 'readComparisonRepositoryIdentity'
    | 'comparisonRouteLayoutPath' | 'comparisonRouteLocation'> &
    Pick<typeof import('./comparison-store.js'), 'readSnapshotReference'>
  readonly cleanup: Pick<typeof import('./comparison-cleanup.js'),
    'inspectManagedRoute' | 'inspectQuarantinedRoute' | 'cleanupManagedRoute' | 'restoreManagedRoute'
    | 'purgeManagedRoute' | 'finishMissingManagedPurge' | 'findQuarantinedRoute' | 'findManagedRouteProvenance'
    | 'assertManagedRouteUnused'> &
    Pick<typeof import('./comparison-linked-cleanup.js'),
    'inspectLinkedRoute' | 'findQuarantinedLinkedRoute' | 'cleanupLinkedRoute' | 'restoreLinkedRoute'
    | 'purgeLinkedRoute' | 'removeLinkedRoute' | 'inspectLinkedBranch' | 'inspectLinkedWorktreeBranch'
    | 'inspectUnattachedLinkedBranch' | 'inspectMergedWorktreeBranch' | 'deleteMergedWorktreeBranch'
    | 'createDismissBranchCheckoutCheck' | 'inspectDismissBranch' | 'deleteDismissBranch'>
  readonly git: Pick<typeof import('./safe-git.js'), 'runGitText'> &
    Pick<typeof import('./comparison-window-commit.js'),
    'applyLaunchCommit' | 'applyWindowCommit' | 'commitLaunchChanges' | 'previewLaunchCommit'
    | 'previewWindowCommit'> &
    Pick<typeof import('./comparison-git-status.js'), 'comparisonGitStatus' | 'readGitStatus' | 'readReviewChanges'> &
    Pick<typeof import('./comparison-git-setup.js'),
    'inspectWorkbenchGit' | 'previewInitialGitCommit' | 'createInitialGitCommit'> &
    Pick<typeof import('./comparison-git-merge.js'),
    'applyIntegration' | 'integrationBranchContains' | 'isExactMergeTarget' | 'readMergedCheckoutHead'
    | 'previewIntegration'> &
    Pick<typeof import('./comparison-apply.js'),
    'previewComparisonApplication' | 'applyComparisonApplication' | 'checkComparisonApplication'
    | 'withTargetWorktreeLock'>
  readonly diagnostics: Pick<typeof import('./comparison-launch-failure.js'), 'launchCommitFailure' | 'launchPreviewFailure'>
  readonly legacy: Pick<typeof import('./store.js'), 'forgetPanesSession' | 'panesSessionRemovalImpact'>
  withExclusiveOperation<T>(directory: string, key: string, action: () => Promise<T>): Promise<T>
}
