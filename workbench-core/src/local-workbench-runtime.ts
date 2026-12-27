import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { pathExists } from './path-utils.js'
import { assertReservedNamedWorktree, createNamedWorktree, ensureReservedNamedWorktree, gitWorktreeBranch,
  gitWorktreeHead, gitWorktreeRoot, listLocalBranches, listWorktrees, recreateReleasedWorktree,
  registeredWorktrees, reserveNamedWorktree, switchLocalBranch } from './worktree.js'
import { durableWorktreeDirectoryIdentity, readWorktreeRepositoryEvidence } from './worktree-identity.js'
import { createGitWorktreeRemovalLookup, gitWorktreeChooserEntries, inspectGitWorktreeRemoval, removeGitWorktree
  } from './git-worktree-removal.js'
import { assertCommittedWorkbenchCompatibility, assertCommittedWorkbenchDirectory,
  captureCommittedComparisonSnapshot, captureComparisonSnapshot, captureResultSnapshot, compareSnapshots,
  comparisonStorageGit, comparisonStorageRoot, inspectSnapshotSource, materializeComparisonSnapshot,
  readComparisonRepositoryIdentity, comparisonRouteLayoutPath, comparisonRouteLocation } from './comparison-snapshot.js'
import { readSnapshotReference } from './comparison-store.js'
import { inspectManagedRoute, inspectQuarantinedRoute, cleanupManagedRoute, restoreManagedRoute, purgeManagedRoute,
  finishMissingManagedPurge, findQuarantinedRoute, findManagedRouteProvenance, assertManagedRouteUnused } from './comparison-cleanup.js'
import { inspectLinkedRoute, findQuarantinedLinkedRoute, cleanupLinkedRoute, restoreLinkedRoute,
  purgeLinkedRoute, removeLinkedRoute, inspectLinkedBranch, inspectLinkedWorktreeBranch,
  inspectUnattachedLinkedBranch, inspectMergedWorktreeBranch, deleteMergedWorktreeBranch,
  createDismissBranchCheckoutCheck, inspectDismissBranch, deleteDismissBranch
  } from './comparison-linked-cleanup.js'
import { runGitText } from './safe-git.js'
import { applyLaunchCommit, applyWindowCommit, commitLaunchChanges, previewLaunchCommit, previewWindowCommit
  } from './comparison-window-commit.js'
import { comparisonGitStatus, readGitStatus, readReviewChanges } from './comparison-git-status.js'
import { inspectWorkbenchGit, previewInitialGitCommit, createInitialGitCommit } from './comparison-git-setup.js'
import { applyIntegration, integrationBranchContains, isExactMergeTarget, readMergedCheckoutHead,
  previewIntegration } from './comparison-git-merge.js'
import { previewComparisonApplication, applyComparisonApplication, checkComparisonApplication,
  withTargetWorktreeLock } from './comparison-apply.js'
import { launchCommitFailure, launchPreviewFailure } from './comparison-launch-failure.js'
import { forgetPanesSession, panesSessionRemovalImpact } from './store.js'
import { ComparisonProcessCoordination } from './comparison-store-lock.js'
import type { WorkbenchRuntime } from './workbench-runtime.js'

/** Composition for backends that run Git and own local workbench data on disk. */
export const localWorkbenchRuntime: WorkbenchRuntime = {
  filesystem: {
    lstat, mkdir, realpath, stat, pathExists,
  },
  worktrees: {
    assertReservedNamedWorktree, createNamedWorktree, ensureReservedNamedWorktree, gitWorktreeBranch,
    gitWorktreeHead, gitWorktreeRoot, listLocalBranches, listWorktrees, recreateReleasedWorktree,
    registeredWorktrees, reserveNamedWorktree, switchLocalBranch, durableWorktreeDirectoryIdentity, readWorktreeRepositoryEvidence,
    createGitWorktreeRemovalLookup, gitWorktreeChooserEntries, inspectGitWorktreeRemoval, removeGitWorktree,
  },
  snapshots: {
    assertCommittedWorkbenchCompatibility, assertCommittedWorkbenchDirectory, captureCommittedComparisonSnapshot,
    captureComparisonSnapshot, captureResultSnapshot, compareSnapshots, comparisonStorageGit,
    comparisonStorageRoot, inspectSnapshotSource, materializeComparisonSnapshot,
    readComparisonRepositoryIdentity, readSnapshotReference, comparisonRouteLayoutPath, comparisonRouteLocation,
  },
  cleanup: {
    inspectManagedRoute, inspectQuarantinedRoute, cleanupManagedRoute, restoreManagedRoute, purgeManagedRoute, finishMissingManagedPurge,
    findQuarantinedRoute, findManagedRouteProvenance, assertManagedRouteUnused, inspectLinkedRoute,
    findQuarantinedLinkedRoute, cleanupLinkedRoute, restoreLinkedRoute, purgeLinkedRoute, removeLinkedRoute,
    inspectLinkedBranch, inspectLinkedWorktreeBranch, inspectUnattachedLinkedBranch,
    inspectMergedWorktreeBranch, deleteMergedWorktreeBranch, createDismissBranchCheckoutCheck,
    inspectDismissBranch, deleteDismissBranch,
  },
  git: {
    runGitText, applyLaunchCommit, applyWindowCommit, commitLaunchChanges, previewLaunchCommit, previewWindowCommit,
    comparisonGitStatus, readGitStatus, readReviewChanges, inspectWorkbenchGit, previewInitialGitCommit, createInitialGitCommit,
    applyIntegration, integrationBranchContains, isExactMergeTarget, readMergedCheckoutHead, previewIntegration,
    previewComparisonApplication, applyComparisonApplication, checkComparisonApplication,
    withTargetWorktreeLock,
  },
  diagnostics: {
    launchCommitFailure, launchPreviewFailure,
  },
  legacy: {
    forgetPanesSession, panesSessionRemovalImpact,
  },
  withExclusiveOperation: (directory, key, action) => new ComparisonProcessCoordination(directory, key).withOperation('write', action),
}
