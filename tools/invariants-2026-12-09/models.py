"""SMT lemmas and a finite lock model for the invariant audit.

Run with Python 3 + z3-solver: python3 tools/invariants-2026-12-09/models.py
These are explicit abstractions, not an automatic translation or proof of all TypeScript.
The source-level refinement arguments and external assumptions are in the report.
"""
import json
from collections import deque
from itertools import product
import z3

proved = []


def prove(name, bad, *assumptions):
    solver = z3.Solver()
    solver.set(timeout=5000)
    solver.add(*assumptions, bad)
    outcome = solver.check()
    if outcome != z3.unsat:
        raise AssertionError(f"{name}: expected UNSAT, got {outcome}; {solver.model() if outcome == z3.sat else solver.reason_unknown()}")
    proved.append(name)
    print(json.dumps({"lemma": name, "negation": "UNSAT"}))


# Canonical same-root paths are modeled as finite sequences of path segments.
path_sort = z3.SeqSort(z3.IntSort())
a, b, c = [z3.Const(n, path_sort) for n in ["path_a", "path_b", "path_c"]]
prove("P02 containment reflexive", z3.Not(z3.PrefixOf(a, a)))
prove("P02 containment antisymmetric on canonical segments", z3.And(z3.PrefixOf(a, b), z3.PrefixOf(b, a), a != b))
prove("P02 containment transitive", z3.And(z3.PrefixOf(a, b), z3.PrefixOf(b, c), z3.Not(z3.PrefixOf(a, c))))


def revision(name):
    return z3.Int(name + "_time"), z3.Int(name + "_session"), z3.Int(name + "_seq")


def newer(x, y):
    return z3.Or(x[0] > y[0], z3.And(x[0] == y[0], x[1] == y[1], x[2] > y[2]))


x, y, zz = revision("x"), revision("y"), revision("z")
prove("P11 revision irreflexive", newer(x, x))
prove("P11 revision asymmetric", z3.And(newer(x, y), newer(y, x)))
prove("P11 revision transitive", z3.And(newer(x, y), newer(y, zz), z3.Not(newer(x, zz))))

standalone, valid_integer = z3.Bools("standalone valid_integer")
exit_code = z3.Int("exit_code")
retained_pass = z3.And(standalone, valid_integer, exit_code == 0)
retained_fail = z3.And(standalone, valid_integer, exit_code > 0, exit_code <= 255)
prove("P12 retained pass needs standalone and zero exit", z3.And(retained_pass, z3.Or(z3.Not(standalone), exit_code != 0)))
prove("P12 retained fail needs standalone and process exit range", z3.And(retained_fail, z3.Or(z3.Not(standalone), exit_code <= 0, exit_code > 255)))

native, has_result, running, eligible_phase = z3.Bools("native has_result running eligible_phase")
cancel = z3.And(z3.Not(native), z3.Not(has_result), z3.Not(running), eligible_phase)
prove("P07 cancellation never claims a running/native/completed-result dispatch", z3.And(cancel, z3.Or(native, has_result, running)))

# A per-candidate pointwise partition yields the general cardinality identity by summation.
candidate, bound = z3.Bools("candidate bound")
ready_item = z3.And(candidate, bound)
pending_item = z3.And(candidate, z3.Not(bound))
prove("P09 ready/pending disjoint", z3.And(ready_item, pending_item))
prove("P09 ready/pending exhaustive over candidates", z3.Xor(z3.Or(ready_item, pending_item), candidate))

selected, can_remove, can_branch, removed, branch_deleted, fingerprint, branch_fp, error = z3.Bools(
    "selected can_remove can_branch removed branch_deleted fingerprint branch_fp error")
paired_directory = z3.And(z3.Not(error), selected, z3.Not(removed), can_remove, fingerprint,
                          z3.Not(branch_deleted), can_branch, branch_fp)
prove("P16 paired directory choice requires both authorizations", z3.And(paired_directory, z3.Or(z3.Not(can_remove), z3.Not(can_branch), z3.Not(branch_fp))))
prove("P16 failed preview creates no paired directory choice", z3.And(error, paired_directory))

has_durable, durable_equal, legacy_equal = z3.Bools("has_durable durable_equal legacy_equal")
matches = z3.If(has_durable, durable_equal, legacy_equal)
prove("P15 stored durable mismatch never falls back to legacy identity", z3.And(has_durable, z3.Not(durable_equal), legacy_equal, matches))

# The three configured directories must be pairwise non-overlapping after canonicalization.
overlaps = z3.Bools("state_vault state_jobs vault_jobs")
accepted_scope = z3.Not(z3.Or(*overlaps))
prove("P01 accepted scope has no configured overlap", z3.And(accepted_scope, z3.Or(*overlaps)))


def conflict(k1, k2):
    return "maintenance" in (k1, k2) or k1 == k2 == "write"


def next_state(state, actor, kinds):
    other = 1 - actor
    pc = state[actor]
    if pc == 0:
        next_pc = 1
    elif pc == 1:
        next_pc = 4 if state[other] != 0 and conflict(kinds[actor], kinds[other]) else 2
    elif pc == 2:
        next_pc = 3
    else:
        next_pc = 0
    return tuple(next_pc if k == actor else state[k] for k in (0, 1))


# pc: 0 absent, 1 announced, 2 clean scan, 3 returned/held, 4 rejected (cleanup pending).
# Scan is a coherent atomic directory snapshot; live owners are never misclassified as stale.
checked_states = 0
checked_edges = 0
for kinds in product(["activity", "write", "maintenance"], repeat=2):
    queue = deque([(0, 0)])
    seen = {(0, 0)}
    while queue:
        state = queue.popleft()
        assert not (state == (3, 3) and conflict(*kinds)), (kinds, state)
        for i in (0, 1):
            nxt = next_state(state, i, kinds)
            checked_edges += 1
            if nxt not in seen:
                seen.add(nxt)
                queue.append(nxt)
    checked_states += len(seen)
print(json.dumps({"model": "M01 two-actor lease exclusion", "result": "all reachable states satisfy pairwise safety",
                  "kindPairs": 9, "states": checked_states, "edges": checked_edges,
                  "assumptions": ["coherent scan", "live lease persists", "correct owner liveness classification"]}))

# This reachable repeating schedule refutes unconditional successful-acquisition liveness.
livelock = [(0, 0), (1, 0), (1, 1), (4, 1), (4, 4), (0, 4), (0, 0)]
assert all(3 not in state for state in livelock)
for before, after in zip(livelock, livelock[1:]):
    assert after in [next_state(before, i, ("write", "write")) for i in (0, 1)]
print(json.dumps({"model": "M02 liveness needs fairness", "noHolderCycle": livelock,
                  "qualification": "randomized retries reduce collision probability; they do not prove eventual success"}))

# A restorable backup is a GC root only if the implementation includes it in the live set.
live, in_backup, released = z3.Bools("live in_backup released")
deleted = z3.And(released, z3.Not(live))
solver = z3.Solver()
solver.add(in_backup, deleted)
assert solver.check() == z3.sat
print(json.dumps({"model": "CE01 missing backup root", "result": "SAT", "witness": str(solver.model())}))

# The sweep roots now include retained backup references. Actual filesystem
# enumeration and Git reachability are assumptions of this abstraction.
deleted_with_backup_roots = z3.And(released, z3.Not(z3.Or(live, in_backup)))
prove("CE01 retained backup reference prevents deletion", z3.And(in_backup, deleted_with_backup_roots))
prove("CE01 published live reference prevents deletion", z3.And(live, deleted_with_backup_roots))

# Scoped envelopes and the unbound legacy inbox are separate admission paths.
present, scoped, owner_matches, in_legacy_inbox, explicitly_confirmed = z3.Bools(
    "present scoped owner_matches in_legacy_inbox explicitly_confirmed"
)
accepted = z3.And(present, z3.Or(
    z3.And(scoped, owner_matches, z3.Not(in_legacy_inbox)),
    z3.And(z3.Not(scoped), in_legacy_inbox, explicitly_confirmed),
))
prove("CE02 foreign scoped envelope cannot restore", z3.And(scoped, z3.Not(owner_matches), accepted))
prove("CE02 unbound backup needs legacy inbox and explicit confirmation", z3.And(
    z3.Not(scoped), accepted, z3.Not(z3.And(in_legacy_inbox, explicitly_confirmed))
))

print(json.dumps({"summary": {"z3": z3.get_version_string(), "unsatLemmas": len(proved),
                              "lockStates": checked_states, "lockEdges": checked_edges},
                  "limit": "Abstract proofs plus source reasoning; no full-program verification or machine-checked TypeScript refinement."}))
