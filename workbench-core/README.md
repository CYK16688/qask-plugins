# Shared workbench core

This package owns workbench state, layout/model preferences, broadcast batches and
retry identity, Git snapshots/diffs/application, test evidence, and safe worktree
recovery. It does not import either plugin, their UI components, or their themes.

`ComparisonService(host, options)` accepts an explicit native adapter and host
port from `src/host.ts`, a `WorkbenchStore` and `WorkbenchRuntime` from
`src/workbench-runtime.ts`, and the host's `WorkbenchPolicy`. Each plugin supplies
one policy to the service, API and renderer. The DSH and Pi adapters compose the
local Git runtime at their entry points. They retain native session handles and
normalize host events before passing them to the service.

The event vocabulary is a compatibility contract for previously stored results,
including `dsh-turn` provenance. Its spelling does not imply a runtime dependency
on DSH. New adapters must preserve sequence/turn boundaries and distinguish an
accepted delivery from a completed turn. A capability must reflect actual host
enforcement, especially read-only execution and queue cancellation.

## Host storage and existing histories

The host selects its own data paths with `workbenchProfileData(profileHome)` or
`createWorkbenchDataScope(paths)`. Run request and event callbacks in that scope
with `scope.run(callback)`. Shared code reads the active scope and requires the
host to provide one.

New profiles use `plugin-data/qask/` for workbench files, with separate directories
for state, snapshots, session-deletion jobs and managed worktrees. Existing
profiles reuse the state, snapshots and deletion paths under
`plugin-data/dsh-multipane/` when legacy data is present. If both sets contain
data, the host asks the user to resolve the conflict. Stored worktree paths,
run/session/request IDs and continuation references retain their original values.

Pi keeps workbench state in `state.json` under its own data root. DSH stores
workbench state and host ownership records together in its `qask_workbench`
storage domain. On first use DSH imports any existing version 1 `state.json` into
the domain and retains snapshots and other file-backed artifacts at their
profile-scoped paths.

New backups use a namespace bound to their canonical data scope. Retained backups
pin the snapshots they reference. Restore verifies the state and the stored Git
objects before creating a rollback point and publishing the restored state. A
legacy backup found in the original profile's inbox requires source confirmation.
All processes sharing a profile and vault need the same backup-aware collector.

The DSH `src/*.ts` compatibility entry points re-export this implementation. Those
wrappers are intentional: existing packaged imports and consumers can continue
to address the same module filenames while all domain changes happen here.
