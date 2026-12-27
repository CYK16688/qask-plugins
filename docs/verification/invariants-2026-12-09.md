# Qask invariant audit — 2026-12-09

The original audit examined an uncommitted working tree based on `ebb5396016ecbab4125b5bf5c1d13a52603abd29`. The inventory and counterexample traces describe that baseline. The repair table and executable checks below describe the subsequent implementation.

The inventory below contains **86 identified invariant families**. It is not a completeness theorem: arbitrary program behavior, all native code, every host SDK execution, power-loss durability, and all possible interleavings have not been formally verified. No tool here proves the TypeScript implementation equivalent to the SMT models. Every proof states its domain; every other claim remains explicitly classified.

The original inventory has **17 conditional source proofs, 3 finite-model claims, 46 claims with test/code evidence, 9 refuted claims across 8 families, 7 external assumptions, and 4 open obligations**. The updated Z3 runner checks 19 abstract lemmas, including backup retention and restore admission. The source proofs and model results have the scope stated below.

Evidence labels:

- **PROVED**: a conditional deductive argument about a named source expression/loop, given below. Some corresponding abstract lemmas were also checked by Z3. These are source-review proofs, not machine-checked TypeScript proofs.
- **MODEL**: exhaustive verification of a finite abstraction; a source refinement and environmental assumptions are still required.
- **EVIDENCE**: implementation guards and/or existing regression cases support the claim; universal correctness is not established.
- **ASSUMPTION**: a property required of the environment, identity scheme, or host.
- **OPEN**: an identified obligation without a complete proof or concrete implementation witness.
- **REFUTED**: an executable counterexample, qualified by the caller/input domain.

## Reproduce

Run from the repository root with the plugin development dependencies installed. The implementation runner supports the DSH minimum of Node 22.12.

```sh
node tools/invariants-2026-12-09/check.mjs
python3 tools/invariants-2026-12-09/models.py
```

The Python runner requires `z3-solver`. The runners use isolated temporary data, including real local Git repositories. A successful exit confirms the named regression assertions and bounded checks.

To check the loader and regression suite on the minimum supported DSH runtime:

```sh
npm exec --yes --package=node@22.12.0 -- node tools/invariants-2026-12-09/check.mjs
npm exec --yes --package=node@22.12.0 -- node --test workbench-core/test/bug-history-properties.mjs
```

Implementation check results include 986 valid queue traces, 4,096 matching-round configurations, 46,656 revision triples, 12 present-result cases, 10,920 window orders, 66,430 byte strings, 2,112 test-status combinations, 56 cancellation cases, and 256 paired-cleanup combinations. That is 131,524 bounded checks, plus concurrent-update/rollback and identity witnesses. Counts do not turn bounded checks into universal proofs. The paired-cleanup cases include two populated directory-selection cases and four branch-only cases; assertions require both counts to be nonzero.

## Repair verification

| Family | Implemented contract and regression |
| --- | --- |
| CE01 | Backups participate in snapshot reachability. Restore checks the manifest, Git tree and verified blob bytes before changing state. The Pi HTTP test restores and reads the run, undoes the restore, rotates checkpoints and observes release of the last pinned references. |
| CE02 | New backups live in a canonical-scope namespace and carry a matching owner. The historical profile inbox admits unbound backups only with an explicit source confirmation. Tests cover sibling directories, a copied foreign envelope and legacy restore. |
| CE03 | A shared persisted-state schema checks required shapes, key uniqueness and live references before publication. Invalid files remain available for offline recovery. Regression cases include nested malformed records and unknown-field preservation. |
| CE04 | The Node main thread owns filesystem leases. Worker-thread calls fail before announcing. The regression terminates an actual worker and acquires a lease from the surviving process. |
| CE05 | Progress and readiness use the same candidate partition for the requested adoption decision. Tests cover different decisions, different bindings for the same decision and empty candidate sets. |
| CE06 | The test loader selects hooks supported by the running Node version. The minimum-runtime regression covers DSH Node 22.12. The Pi package independently targets Node 22.19. |
| CE07 | Workbench and host-record transactions require synchronous callbacks. Runtime guards reject thenables before publishing writes. Type and runtime tests include delayed rejected callbacks. |
| CE08 | Test-evidence and cleanup properties require positive coverage. The web model drives the actual broadcast component. A child exits immediately before journal removal, and both active and retained routes recover before publishing the purge receipt. |

All processes sharing a profile and snapshot vault need the same backup-aware collector. A lease created by an older worker is reclaimed after its original process exits. The host still owns native transcripts, so restoring workbench metadata and snapshots cannot recreate a deleted native conversation. The Git and operating-system assumptions below continue to apply.

### File-backed recovery and host verification

On POSIX the file backend syncs Git objects and references before publishing a snapshot manifest. State and backup publication sync the new file and its directory entries. Restore persists the rollback backup before publishing restored state. Collection syncs the state and backup directories before removing payloads, and persists ref and pack-index removals before deleting the corresponding objects. Restart recovery tolerates missing roots only for already-released snapshots and still requires every retained root to be readable. A pack with an interrupted index removal is read through a temporary, checksum-verified index and reclaimed only when every object is exclusive to the released snapshots.

`workbench-core/test/comparison-persistence.mjs` exercises real process termination at 13 publication and collection points and injects three sync failures. The same interruption fixture recovered at all 13 points in a disposable Ubuntu 24.04 ARM64 guest with ext4. Each forced stop restarted the guest and replayed the filesystem journal. Two cases found implementation defects. Checkout reconstruction with `umask 0002` needed private Git metadata from initialization. An unflushed manifest removal could return the manifest after restart, when Git 2.43 already lacked its released root. The updated replay checks both recovery paths. These results cover the file backend on the tested filesystem and virtual disk, with host storage and physical hardware durability as external assumptions.

The clean `pi-qask` consumer installation gets the Pi SDK from the host. The release verifier reported zero advisories in the installed dependency tree and verified `/qask` registration independently through the SDK and official CLI on macOS and Ubuntu ARM64. The Linux runtime check exercised Pi's write sandbox. The `dsh-qask` package completed all 589 host tests on Ubuntu ARM64. On macOS, DSH 0.2.2-rc.5 installed the tarball in an isolated web profile, served its Web UI and returned successful settings and state-backup reads. CI includes a Pi Windows regression for rejection of writable launch and admission of read-only work. Windows execution of this revision was deferred.

The seven offline web fixtures exercise composer selection and delivery. A real ChatGPT page exposed a send-control transition beyond the original readiness window. The adapter now waits for an actionable control, preserving its checks on the route, composer ownership and exact draft. A follow-up WebKit run triggered one send action. No provider reply was verified. Authenticated site testing was deferred.

## Inventory

Rows record the original classification. The repair verification above records how each refuted family is exercised in the current implementation.

### Architecture, identity and data isolation

| ID | Invariant / implicit precondition | Status | Evidence or qualification |
| --- | --- | --- | --- |
| A01 | Core/UI do not import a host implementation or SDK. | EVIDENCE | `workbench-core/test/portability-guard.mjs`; AST import checks, not arbitrary runtime-code execution analysis. |
| A02 | A host package builds without another host package's source. | EVIDENCE | `workbench-core/test/architecture.mjs`, Pi override/vendor build tests. |
| A03 | Shared styles obtain appearance from neutral tokens; host themes own host styling. | EVIDENCE | `workbench-ui/test/theme-boundary.mjs`. |
| A04 | Accepted state, vault, deletion-job and managed-worktree directories do not overlap. | PROVED | P01; canonical paths at scope creation, stable filesystem namespace afterward. |
| A05 | All asynchronous work remains in the intended host data scope. | ASSUMPTION | Node AsyncLocalStorage semantics plus every composition root/callback using its scope; no whole-program callback proof. |
| A06 | Different state directories have different backup namespaces. | REFUTED | CE02: sibling directories share their parent's `state-backups`. |
| A07 | A state accepted by its parser is safe for downstream readers. | REFUTED | CE03: null run accepted; a run missing `routes` can be offered as a backup and then throws. |
| A08 | Persisted run IDs are unique and references identify one run. | REFUTED | CE03: duplicate IDs accepted by `readComparisonState`. Generation by UUID is not validation of imported data. |
| A09 | Lexical path containment is a partial order on canonical same-root paths. | PROVED | P02; not on arbitrary spellings or physical symlink targets. |
| A10 | A fingerprint/UUID identifies the intended object without collisions or ambiguous serialization. | ASSUMPTION | Collision resistance, UUID uniqueness, canonical field selection; not mathematical injectivity of SHA-256 over arbitrary inputs. |

### Storage, concurrency and recovery

| ID | Invariant / implicit precondition | Status | Evidence or qualification |
| --- | --- | --- | --- |
| S01 | Updates sharing one canonical directory and one `writes` registry do not overlap. | PROVED | P03; all relevant work must be awaited by the queued operation. |
| S02 | A synchronously throwing update callback does not publish its cloned database. | PROVED | P04; state publication only, not arbitrary callback side effects. |
| S03 | Any rejected update callback leaves persistent state unchanged. | REFUTED | CE07 for Promise-returning callbacks; current inspected production call sites use synchronous callbacks. |
| S04 | Two conflicting live process leases cannot both be held. | MODEL | M01; coherent scans, same resource, stable namespace, correct liveness classification. |
| S05 | Maintenance excludes active snapshot operations and writes. | MODEL | M01 with `maintenance` versus both other kinds. |
| S06 | Activity can coexist with a writer, while two writers conflict. | MODEL | M01; this is intentional and does not make an arbitrary activity a transaction. |
| S07 | Every terminated lease owner is eventually reclaimable. | REFUTED | CE04: worker exits while its containing process remains alive. |
| S08 | A waiter eventually acquires a contended lease. | ASSUMPTION | Requires progress/fair scheduling. M02 exhibits a rejection cycle; retries can time out. |
| S09 | A resolved write survives arbitrary sudden power loss. | OPEN | File sync/rename behavior is not a power-loss proof; file-backed state publication does not sync its parent directory here. |
| S10 | Metadata caches invalidate on every relevant durable state change. | EVIDENCE | Revision checks and cross-store regression cases; host revision and filesystem timestamp guarantees remain external. |
| S11 | Restore rejects changed live revision or changed selected backup. | EVIDENCE | `comparison-store.mjs` stale revision/digest cases; collision and external-write assumptions apply. |
| S12 | A successfully restored backup has all required snapshot dependencies. | REFUTED | CE01: backups are not roots in snapshot collection and restore does not preflight dependencies. |
| S13 | Backup rotation retains at most eight completed backup files. | EVIDENCE | Rotation regression; crashes, failed unlinks and concurrent non-cooperating writers are outside that result. |
| S14 | Host state and ownership records publish atomically. | ASSUMPTION | DSH `storageDomain.global.set` must implement the promised durable boundary; mocked failure tests are not a proof of its implementation. |
| S15 | Once migrated, a missing host domain never silently reloads retired JSON. | EVIDENCE | Marker/recovery branches and `workbench-storage.mjs`. |
| S16 | The snapshot visitor finds its defined references in an acyclic stored object. | PROVED | P05; only supplied roots and recognized fields, not all external backup files. |
| S17 | Snapshot collection cannot invalidate an active operation. | EVIDENCE | Activity gates, maintenance leases and shared-snapshot/peer tests; all readers must hold the proper lease. |
| S18 | An ambiguous DSH host write reloads durable state before subsequent authorization. | EVIDENCE | `workbench-storage.ts` publish/reopen and corresponding mocked outcomes. |

### Sessions, dispatch, adoption and evidence

| ID | Invariant / implicit precondition | Status | Evidence or qualification |
| --- | --- | --- | --- |
| D01 | A selected inherited prefix has balanced turns/steps and no uncompleted recorded tool calls. | EVIDENCE | `native-events.ts`, shared event-contract tests; unique logical call identities and faithful host events are required. |
| D02 | A validated inheritance boundary has empty normalized queues. | PROVED | P06; well-formed event payloads and full prefix, not proof of the host's real queue. |
| D03 | A candidate differs from its source and has durable, matching ownership. | EVIDENCE | DSH/Pi candidate checks, reservation/reconciliation tests. |
| D04 | Retrying a native dispatch reuses the right request identity and does not duplicate accepted work. | EVIDENCE | Native delivery and interrupted dispatch tests; ultimate deduplication is host-dependent. |
| D05 | External recipients observe exactly one delivery despite arbitrary lost responses/restarts. | ASSUMPTION | Cannot be guaranteed without recipient-side idempotency/acknowledgment. `uncertain` is an evidence boundary, not success. |
| D06 | Timeout/unknown outcomes are not silently equated to rejected or delivered requests. | EVIDENCE | Dispatch phases, native receipt checks, web retry tests. |
| D07 | Cancellation eligibility excludes native-origin, running and result-bearing dispatches. | PROVED | P07; eligibility does not prove host cancellation succeeded. |
| D08 | Workbench deliveries to the same session retain intended order. | EVIDENCE | Broadcast per-session ordering and Pi concurrency tests; no universal scheduler proof. |
| D09 | A present result marked eligible is current, completed, nonempty and, after a prior selection, causally fresh. | PROVED | P08 for the pure predicate and valid timestamps; the inherited-reply/no-result path is a separate case. |
| D10 | Progress marked ready belongs to the requested decision and has no pending candidate. | REFUTED | CE05: explicit `undefined` activates a default argument for the wrong round. |
| D11 | For a matching round, candidate progress partitions into ready and pending. | PROVED | P09; matching-round precondition is essential. |
| D12 | Window order is a permutation of unique live window IDs. | PROVED | P10; uniqueness of input IDs is required. |
| D13 | The layout revision relation is a strict partial order. | PROVED | P11 for finite numeric timestamps and normalized sequence defaults; it is not a total order. |
| D14 | Retained passed/failed evidence has a standalone command and matching valid exit code. | PROVED | P12 for `verifiedTestStatus`; no claim that a caller-supplied provenance field is authentic. |
| D15 | A green merge verification belongs to the exact tested checkout version. | EVIDENCE | Checkout witnesses, normalization of old receipts and merge-verification regressions; provider/native event authenticity remains assumed. |
| D16 | Failure to collect a checkout witness cannot change the original native tool result. | EVIDENCE | `merge-test-execution.ts` guarded collection; no proof against arbitrary host exceptions. |
| D17 | Unknown child/queue/busy state cannot authorize unsafe continuation or cleanup. | EVIDENCE | Host observations and corresponding guards/tests; complete host observability is unproved. |

### Git, worktrees and cleanup

| ID | Invariant / implicit precondition | Status | Evidence or qualification |
| --- | --- | --- | --- |
| G01 | Preview does not mutate the target checkout/index/branch. | EVIDENCE | Git preview integration tests; unreachable Git object creation is an allowed preview side effect. |
| G02 | Applying a stale review cannot silently apply a different change. | EVIDENCE | Binding/fingerprint rechecks and race fixtures; non-cooperating filesystem changes still require environmental assumptions. |
| G03 | Selected-path commit preserves unselected staged files and unstaged halves. | EVIDENCE | `comparison-window-commit.ts`, commit integration cases. |
| G04 | CRLF conversion is exact on its accepted byte grammar and otherwise refuses conversion. | PROVED | P13; not a general text-encoding/binary-content detector. |
| G05 | Successful integration receipts describe included source commits in the verified target. | EVIDENCE | Ancestry/recheck logic and multi-source Git tests; Git object integrity and locking semantics are external. |
| G06 | Cleanup preserves local changes unless the exact reviewed discard was authorized. | EVIDENCE | Dirty/ignored-file protection and explicit-discard tests; exhaustive races not proved. |
| G07 | Destructive cleanup rechecks directory/repository/branch identity. | EVIDENCE | Identity and changed-checkout tests; no proof against arbitrary simultaneous namespace replacement. |
| G08 | Removing a directory does not implicitly authorize deleting its branch. | EVIDENCE | Separate branch proofs and opt-in tests. |
| G09 | Computed workbench-deletion sessions exclude recognized shared/borrowed sessions. | PROVED | P14 relative to the reference fields enumerated by the ownership predicates. |
| G10 | Session removal removes all actionable references to the removed session. | EVIDENCE | Existing cleanup/property tests cover known fields; historical evidence deliberately retains some IDs, and field completeness is not proved. |
| G11 | Cleanup authorization binds the selected run, route, retained tree and decision. | EVIDENCE | Scoped fingerprints, exact-target and branch-only retry regressions. |
| G12 | Every crash point in every cleanup/merge/adoption state machine has a safe, terminating recovery. | OPEN | Existing fault tests cover selected points. No complete multi-store crash-transition enumeration exists. |
| G13 | Shared Git integration does not publish remotely without an explicit user action. | EVIDENCE | Current integration calls and copyable push helper; this does not constrain arbitrary host tools. |
| G14 | A stored durable repository mismatch never falls back to a matching legacy identity. | PROVED | P15; equality of identities is not proof of physical-object uniqueness. |

### Web, UI and packaging

| ID | Invariant / implicit precondition | Status | Evidence or qualification |
| --- | --- | --- | --- |
| W01 | A delivered/filled site is not automatically selected for retry in the same restored batch. | EVIDENCE | Actual component tests in `dsh-plugin/test/web-chat.mjs`; standalone reference-model PBT is insufficient. |
| W02 | If write-ahead broadcast state cannot be saved, zero website dispatches occur. | EVIDENCE | Actual component storage-failure regression; storage backend's durability is external. |
| W03 | A retry uses immutable original text, not later editor changes. | EVIDENCE | Actual component tests; CE08 identifies a separate model-only verification gap. |
| W04 | Reloading interrupted web delivery restores uncertainty without automatically resending. | EVIDENCE | Component reload tests and native WebKit fixture tests. |
| W05 | A web dispatch remains bound to the intended top-level page/navigation/editor. | EVIDENCE | Dispatch checks and fixture tests; no universal proof of changing third-party page behavior. |
| W06 | A guest releases only its own lease, once, including late acquisition after unmount. | EVIDENCE | `web-chat.mjs` guest lifecycle tests; bridge release behavior is external. |
| W07 | Paired cleanup UI selection is a subset of both directory and branch authorizations. | PROVED | P16 for unique selection keys and valid review records. |
| W08 | Every stale asynchronous UI result is rejected after navigation/unmount. | OPEN | Many reads have generation/abort guards, but all asynchronous UI paths have not been proved. |
| B01 | Every verification/packaging entry point works on the declared minimum Node version. | REFUTED | CE06: shared test loader fails on Node 22.12, used by DSH CI. |
| B02 | Installed artifacts contain every runtime entry/dependency needed by that host. | EVIDENCE | Packaging verifier and existing build tests; this audit does not claim a new complete tarball validation. |
| B03 | Native binaries and host APIs actually implement the declared OS/SDK capabilities. | ASSUMPTION | Real OS/SDK acceptance is required per platform/version; mocks cannot establish it. |
| B04 | The existing property suite establishes all properties advertised by its titles. | REFUTED | CE08: empty evidence branch, malformed cleanup fixture, model-only web trace, and missing crash injection. |
| B05 | Existing persisted protocol IDs and references remain readable across naming changes. | EVIDENCE | Legacy API/storage paths and compatibility regressions; future schema evolution still needs explicit migration review. |

### Transport, attachments and host execution

| ID | Invariant / implicit precondition | Status | Evidence or qualification |
| --- | --- | --- | --- |
| H01 | Mutating workbench HTTP routes pass the host's authorization boundary on both API mounts. | EVIDENCE | DSH `registerWorkbenchApi`, Pi server mount/host/token/origin checks; host authorization truth is external. |
| H02 | An invoked shared HTTP operation has POST method, an object-root payload and accepted body length <=1 MiB. | PROVED | P17 for the shared transport; does not cover Pi's separately bounded attachment routes. |
| H03 | Legacy/canonical operation aliases reach the intended handlers without bypassing the shared host gate. | EVIDENCE | `api-path.ts`, `api-transport.ts`, host route tests; not proof of arbitrary external routing configuration. |
| H04 | Unexpected operation-handler errors do not expose their raw local paths through the shared HTTP error body. | EVIDENCE | Generic-error branch and existing error-redaction test; callback errors outside that try boundary are not included. |
| H05 | Every nested incoming operation argument is runtime-validated before any effect. | OPEN | There are runtime guards and casts, but no complete schema-to-handler proof. TypeScript types do not establish this for JSON. |
| H06 | An accepted attachment wire envelope has unique IDs, valid sizes and an exact declared byte total. | EVIDENCE | `browser-storage-wire.ts` checks; encoding/Blob and stored-media behavior remain runtime obligations. |
| H07 | Attachments delivered to each recipient use that session's ordered receipts; partial upload failure does not send a partial set. | EVIDENCE | `broadcast-composer.mjs` ordered/session-specific and failed-upload cases. |
| H08 | Attachment cache retention follows its age, count and total-size policy without reading outside the scoped cache. | EVIDENCE | Pi/browser cache guards and age/count/size regressions; filesystem race completeness is not proved. |
| R01 | Approval decisions resolve once, for the intended pending request/session, and cancellation invalidates them. | EVIDENCE | `createWorkspaceApprovalBroker`, `pi-sandbox.mjs`; native/tool effects after authorization are separate. |
| R02 | A declared write sandbox really confines execution, filesystem access, network and credential access on that OS. | ASSUMPTION | Capability probing and local tests are evidence only; native/kernel behavior is not formally verified. |
| R03 | Worktree continuation/migration preserves the native session's intended permissions. | EVIDENCE | DSH candidate continuation checks and Pi worktree/sandbox tests; no universal host-upgrade proof. |
| R04 | Session deletion uses an unexpired exact preview/revision, and resume executes only a recorded authorized job. | EVIDENCE | Shared deletion jobs plus DSH/Pi stale/busy/ownership/resume tests; all crash points remain G12. |
| R05 | Draft transfer targets the bound replacement session, preserves newer edits and does not resurrect discarded drafts. | EVIDENCE | DSH native draft and Pi conversation-draft regressions; all client/storage races are not proved. |
| R06 | Delivery uses a validated selected model; missing/invalid models remain actionable without implicit sending. | EVIDENCE | Model catalog validation, missing-model and partial-preparation service tests. |

## Original counterexamples and repair criteria

### CE01 — backup restore can succeed with an unreadable snapshot

Trace: capture a committed snapshot; persist a run referencing it; back up the state; remove the last live run with snapshot release enabled; collect snapshots; restore the backup; read that run. Restore returns one recovered run, but `readRun` throws `ComparisonSnapshotUnavailableError`. The earlier audit also reproduced this through the real Pi HTTP interface: restore succeeds and opening the workbench returns 500.

Root cause: `ComparisonStore.maintainSnapshots` supplies only `snapshotReferences(db)` to collection (`comparison-store.ts:313`). `restoreStateBackup` checks the JSON/digest/revision and writes the state (`:569-578`) without checking the restored snapshot graph. Backup manifests are not GC roots.

Required repair: retained, restorable backups must pin their dependencies, or contain a recoverable copy. Restore must verify completeness before replacing live state. A metadata-only backup must disclose and represent its missing dependencies rather than report normal restoration.

### CE02 — sibling stores share backups and can restore each other's state

Use two valid scopes with state directories `root/a` and `root/b`, distinct vaults/jobs, and runs A and B. Each creates a backup. `a.stateBackups()` lists B's backup, and `a.restoreStateBackup(B)` replaces A's run with B's run.

Root cause: the backup directory is always `join(dirname(this.directory), 'state-backups')` (`comparison-store.ts:271`), and backups carry no checked store identity. Separate state locks do not isolate this shared directory.

Qualification: normal DSH/Pi profile layouts use separate parent directories, so this is not a claim that those default profiles currently leak into one another. It refutes the generic store's isolation contract for otherwise accepted custom scopes and is relevant to future adapters.

Required repair: derive backup namespaces from the canonical store identity; embed and verify owner/scope identity; retain a deliberate, explicit legacy-backup import path.

### CE03 — parser acceptance does not establish the state schema

`readComparisonState` accepts `runs: [null]` and duplicate run IDs. A different example, `runs: [{id: 'broken', phase: 'ready'}]`, is accepted and offered as a backup, but `readWorkbenchView('broken')` throws because `routes` is absent.

Root cause: `comparison-store.ts:145-155` checks the envelope but casts nested data to `ComparisonDatabase`. The DSH storage envelope's raw-state refinement relies on this same parser. An invalid-record recovery path therefore cannot be assumed to catch all semantically malformed states.

Required repair: validate the nested persisted schema and uniqueness/reference constraints while preserving supported unknown historical fields. Reject or quarantine malformed records without discarding unrelated good history. Revalidate before restore.

### CE04 — a terminated worker leaves a live-process lease forever

A worker acquires an activity lease. Terminate the worker while the parent process stays alive. The parent cannot acquire maintenance, and the lease remains. The lease names contain a thread ID, but `isActive` checks only process existence/generation for other threads (`comparison-store-lock.ts:52-65`). There is no expiry or proof that the owning worker still exists.

Qualification: this is an extension/runtime constraint, not evidence that today's DSH/Pi composition roots use worker-owned stores. Either prohibit and enforce this ownership pattern, or add a lifecycle mechanism that can safely prove a worker lease abandoned. Do not replace conservative ownership checks with a timer that could delete a busy checkout.

### CE05 — wrong-decision round progress can be ready with zero ready candidates

For one prepared route in round `new`, call `comparisonAdoptionRoundProgress(run, 'old')`. Actual result:

```json
{"runId":"run","decisionId":"old","total":1,"readyCount":0,"ready":true}
```

Root cause: the helper sets `round = undefined` on mismatch, then calls `adoptionRoundReady(run, round)`. That function's default argument substitutes `run.adoptionRound` (`comparison-types.ts:383, 410`). It evaluates another round. This refutes `ready => readyCount == total > 0`.

Qualification: the service endpoint and some UI paths add selection/round guards, reducing reachability. This is a helper-level correctness defect, not evidence of an observed wrong Git merge or wrong recipient send.

Required repair: preserve the mismatch explicitly, e.g. require a matched round before computing `ready`, and add negative decision-ID tests.

### CE06 — the declared runtime baseline cannot load the verification suite

On Node 22.12 the shared test suite fails while importing `registerHooks` from `node:module` (`test/support/ts-loader.mjs:2`). DSH's manifest declares Node >=22.12, and its CI selects 22.12. Its packaging gate runs all shared tests. This was directly reproduced; the failure occurs before assertions execute.

Required repair: use a loader/precompilation path compatible with the supported baseline, or deliberately change and validate the complete runtime/tooling support contract. Testing only on this machine's Node 26 does not discharge this obligation.

### CE07 — rejected async update callbacks can already have published state

Start at count 2. Call `store.update(async db => { db.lastTaskWindowCount = 4; await gate; throw error })`. Wait until the state file contains 4, then release the gate. The operation rejects, but persistent count is 4.

Root cause: `const result = change(db)` is followed by `writeCurrent(db)` without awaiting or rejecting a Promise-returning callback. Returning `result` later assimilates its rejection after publication. The generic TypeScript signature permits `T` to be a Promise (`comparison-store.ts:676-692`).

Qualification: all inspected current production `store.update` call sites are synchronous. P04 still holds in that restricted domain. This is an unenforced API precondition and a risk for new adapters.

Required repair: explicitly enforce synchronous callbacks in the type and at runtime, or await callbacks while preserving the store's locking/side-effect contract. Apply the same callback-contract review to host `updateRecords`.

### CE08 — several existing verification claims are vacuous or over-broad

- The exit-conflict PBT at `bug-history-properties.mjs:394` creates `tool/call.data.input`; production parsing reads `arguments`. It also places result metadata under `message.meta`, supplies the unused `witnessedTests` option, and checks only `if (t0?.status === 'passed')`. The exact fixture produces **zero test records**. Its guarded assertions never run.
- The paired-cleanup PBT builds `canDelete`/`key` fields and omits actual `canRemove`, fingerprints, and selections. The real paired selection is empty, so the loop asserting selected-item safety has no positive coverage. The new audit checks all 256 combinations with populated, correctly shaped records.
- The final stateful web-broadcast PBT mutates only a local reference model. It never drives or compares `createWebChatWorkbench`; a defect in that component need not fail it. Actual component tests elsewhere remain useful evidence.
- The test titled crash recovery for purge (`:913`) calls normal cleanup and normal purge. It does not inject the advertised crash between removing the quarantine directory and unlinking its journal. A successful normal purge is not proof of that recovery edge.

Required repair: assert nonzero observation/branch counts, use current contract-shaped fixtures, compare generated commands against the implementation, and inject the precise crash point before replaying recovery. Keep titles and evidence classifications accurate.

## Conditional source proofs

The deductions below refer to the current expressions and loops, ordinary ECMAScript semantics, well-formed typed objects, finite terminating iteration, and no intervening mutation of input arrays/objects. They do not prove host authenticity or arbitrary I/O behavior.

### P01 — scope separation

Let the canonical configured store list be S. For every index i, the nested `some` checks every j != i and throws if `containsPath(S[i], S[j])`. If construction returns, that predicate is false for every ordered pair. Equality is containment, so equal paths also reject. Combined with P02 this proves pairwise lexical non-overlap at creation. It says nothing about the unlisted backup path (CE02) or later namespace changes.

### P02 — canonical containment

For normalized absolute POSIX paths on one root, represent each path as a finite sequence of path segments. `relative(root, path)` has no upward prefix exactly when the root's segment sequence is a prefix of the path's sequence. Prefix is reflexive; mutually prefixing finite sequences are equal; and prefix concatenation is transitive. Z3 confirms the negations UNSAT over unbounded finite sequences. The representation mapping is a reviewed assumption, not automatically proved against Node's path implementation.

Counterexample to a stronger string claim: `/repo` and `/repo/.` differ as strings yet mutually contain each other. Symlink containment and Windows case/drive semantics require their own canonicalization model.

### P03 — in-process queue serialization

`enqueue` reads the preceding promise p for a directory, constructs q = `p.catch(...).then(fn)`, and installs q before yielding. By promise sequencing, fn cannot start before p settles. Induction over calls gives a total start order for one registry/key. A previous rejection does not prevent the next fn. This does not serialize separate registries/processes without coordination, and cannot cover work the operation starts but does not return/await.

### P04 — synchronous callback failure preserves the live database

`update` clones the current database, optionally hydrates that clone, invokes `change`, and only then calls `writeCurrent`. A synchronous throw exits before that publication call. All changes to the clone are unreachable from the live parsed state due to `structuredClone`. This proves no publication by that failed callback. It excludes I/O performed by the callback, publication errors after rename, and Promise-returning callbacks (CE07).

### P05 — reference visitor completeness within its supplied tree

Define R over a finite acyclic JSON tree as the union of syntactically valid IDs at recognized `snapshotId`/`committedSnapshotRef` fields, IDs on recognized snapshot objects, and R of each non-excluded child; exclude file inventories by definition. Structural induction: primitives contribute nothing; arrays union the induction hypotheses of their elements; object iteration adds exactly its recognized local IDs and recursively unions children. The visitor's Set therefore equals R. Backups are outside the input tree, so this theorem cannot establish S12.

### P06 — inheritance boundary rejects represented pending input

Induct over accepted inbox splice events. The fold's arrays represent each normalized queue after that prefix: bounds ensure the splice is defined; removed entries leave the pending-ID set; duplicate insertions reject. At the end, `hasPendingNativeInput` is true iff either array is nonempty. `validateBoundary` throws on that value. Consequently, successful validation has no **represented** pending input. Unrecorded native queues are an adapter obligation.

### P07 — cancellation eligibility

`canCancelComparisonDispatch` is a conjunction of `origin !== native`, absent result, phase not running, and membership in an eligible phase set. A true conjunction implies each conjunct. Z3 confirms no true result can coincide with any of the first three forbidden conditions. This proves a local eligibility filter, not cancellation effects in the host.

### P08 — result eligibility

Restrict the theorem to a present result argument and the `eligible` return, not `adopted`. The rejection branches establish: status is completed; at least one nonblank reply exists; the result ID is the current/restored result. With a prior selection, the remaining branches additionally require a non-inherited safe request sequence and an appropriate time/sequence cutoff. Exhausting the return cases proves those conditions necessary under valid timestamp and source-evidence assumptions. The no-result path can intentionally return `eligible` for an inherited workspace reply; it is outside this theorem. This does not prove the truth of a host-provided request record.

### P09 — matching-round progress partition

For a matched round, let C be the filtered candidate list and P = {r in C | !bound(r)}. Ready candidates are C minus P. Hence 0 <= readyCount = |C| - |P| <= |C| and `ready` iff |C| > 0 and |P| = 0. The pointwise disjoint/exhaustive identities checked by Z3 lift to cardinalities by finite summation. The unmatched-round case is excluded and refuted by CE05.

### P10 — ordering preserves unique live IDs

Initialize `remaining` to unique IDs U. During the preferred-order scan, append an ID only when deleting it from `remaining` succeeds. Thus every emitted preferred ID belongs to U and is emitted once. Append exactly the remaining U afterward. The two subsequences are disjoint and their union is U; therefore the output is a permutation. The implementation runner exhausts 10,920 combinations of up to three unique IDs and preferred orders of length <=5. Duplicate `windowIds` make a list-permutation claim false because Set removes multiplicity.

### P11 — layout revisions form a strict partial order

For present prior revisions with finite timestamps, define x > y iff x.time > y.time, or equal times plus equal session IDs and x.seq > y.seq, with missing seq normalized to -1. Irreflexivity follows from > on numbers; asymmetry follows because reversed strict inequalities cannot both hold. For transitivity, either timestamp increases (dominating any seq) or all timestamps and sessions coincide and seq transitivity applies. Z3 establishes all three. Equal time and different sessions can be incomparable; replay convergence under arbitrary clocks is not proved.

### P12 — displayed test-status filter

The only path retaining `passed` requires standalone provenance, a safe integer code, and code = 0. The only path retaining `failed` instead requires 0 < code <=255. Otherwise that input status becomes `reported`; other statuses pass through. Exhausting the source cases proves these necessary conditions. Z3 checks the numerical implications; the implementation runner checks 2,112 representative runtime combinations, including wrong types, fractional values, NaN and Infinity. Authentic provenance/checkout identity is a different invariant.

### P13 — precise CRLF byte transform

The first loop accepts a concatenation of allowed single bytes (TAB or bytes >=32 except DEL, excluding standalone CR/LF) and CRLF pairs, with at least one pair. It counts each pair once. Each second-loop iteration copies either one accepted single byte or the LF of a pair. By loop induction, the written prefix is exactly the input prefix with CR removed from every CRLF pair. Length is input length minus pair count. The output has no CR/LF pair; another call refuses conversion. This is idempotence only for the lifted normalization N(x) = result-or-x, not for the partial function's raw return value. The runner exhausts 66,430 strings over nine representative byte classes of length <=5.

### P14 — computed deletion-set exclusion

The ownership pass populates exclusive E and preserved P. The subsequent loop removes every id in E satisfying `preserved.has(id) || referencedByOtherWorkbench(...)` and adds it to P. Neither predicate's inputs nor other databases are mutated in this pass. Therefore the returned exclusive set is disjoint from recognized shared/preserved IDs. Whether the reference predicate enumerates every future schema field remains G10, not part of this theorem.

### P15 — durable identity takes precedence

The first branch of `matchesReleasedWorktreeRepository` returns equality against the stored durable identity whenever that field is present. No subsequent legacy branch executes. Thus a durable mismatch returns false even when legacy identity matches. Z3 confirms this boolean implication. Collision resistance and physical identity are separate assumptions.

### P16 — paired cleanup choices

With no preview error, a directory key enters the paired selection only through `canSelectAdoptionCleanup(item) && review.selections.has(key)`. That predicate conjoins directory and branch selection checks, including both fingerprints. The same branch inserts the key into branchSelections. The alternative branch permits only an already removed directory's authorized branch. An error clears both sets immediately. Induction over items establishes the subset/pairing property for unique selection keys. The audit exhausts all 256 combinations of the relevant flags and real fixture fields.

### P17 — shared HTTP transport preconditions

Consider an actual invocation of an operation handler by `createWorkbenchHttpHandler`, with the host's authorization callback returning normally. The preceding method guard would throw unless the method is POST. The awaited `readPayload` increments the byte count for each consumed chunk and throws before accepting a count above 1 MiB. It parses the complete accepted body (empty body is deliberately treated as `{}`), then throws unless the root is a non-null, non-array object. The handler call is sequenced after all those guards, so invocation implies the three preconditions. This proves accepted length, not a global memory bound for a stream producer that allocates an arbitrarily large individual chunk, and not the schemas of nested arguments (H05).

## Lock model, trust boundary and proof gaps

`models.py` checks **174 reachable states and 348 transitions** across all nine pairs of activity/write/maintenance kinds for two actors. States distinguish announcement, successful scan, returned holder, rejected-but-not-yet-removed lease, and absence. With coherent scans, the earlier announcement remains visible to a conflicting later scan until release. The model assumes correct process death and generation evidence. The repaired implementation restricts leases to their modeled process lifecycle by rejecting worker threads before announcement.

Liveness needs more than exclusion. Both actors can announce, each see the other, both reject and remove their leases, then repeat. Random retry delays reduce repeated collision probability but do not establish unconditional successful acquisition. The implementation also has a 60-second retry deadline; error termination is not successful progress.

External obligations still required for a complete proof:

1. Git object/ref/index atomicity and the behavior of installed Git/configuration; no hash collision assumption can be upgraded to exact injectivity.
2. Stable canonical namespaces, coherent directory observations, filesystem failure semantics and actual power-loss persistence.
3. Truthful, ordered, durable host events, real busy/queue state, stable session identity, and recipient request deduplication.
4. OS sandbox and process-inspection behavior on each supported OS; native C/Objective-C/Go code has not been formally verified here.
5. Every workflow reader/writer holding the right operation lease and every schema reference field being enumerated. Imports/AST guards do not establish this semantic property.
6. Complete fault injection between every durable intent, Git/host side effect and receipt across merge, adoption, archive and cleanup. Current tests cover selected transitions only.
7. UI generation/abort checks for every asynchronous continuation and storage backend durability before relying on a saved web draft.

For platform expansion, preserve these obligations explicitly in adapter contracts. Passing the existing suites or the SMT abstraction does not establish a new platform's session, permission, queue, filesystem or recovery semantics.
