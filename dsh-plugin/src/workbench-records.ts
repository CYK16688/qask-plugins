import { z } from 'zod/mini'
import { ComparisonError } from '../../workbench-core/src/comparison-helpers.js'
import type { ComparisonRun } from '../../workbench-core/src/comparison-types.js'
import type { AdoptionContextInput, CandidateIdentity } from '../../workbench-core/src/host.js'
import type { TestCheckoutWitness } from '../../workbench-core/src/test-evidence.js'
import type { DshWorkbenchStorage } from './workbench-storage.js'

type Records = Record<string, unknown>
export const CANDIDATE_RECORD_PREFIX = 'candidate:'
export const RETIRED_RUN_RECORD_PREFIX = 'retired-run:'
const RETIRED_CANDIDATE_RECORD_PREFIX = 'retired-candidate:'


export interface DshCandidateOwnership {
  identity: CandidateIdentity
  headerCreatedAt?: number
  seedEnd: number
  seedDigest: string
  inheritedAdoptions?: AdoptionContextInput[]
}

export type DshAdoptionRecord = AdoptionContextInput & {headerCreatedAt: number; seq: number}
export type DshTestWitness = TestCheckoutWitness & {headerCreatedAt: number}
export const candidateKey = (sessionId: string) => CANDIDATE_RECORD_PREFIX + sessionId
export const adoptionKey = (sessionId: string) => 'adoption:' + sessionId
export const testWitnessKey = (sessionId: string) => 'test-witnesses:' + sessionId

export const retiredCandidateKey = (sessionId: string) => RETIRED_CANDIDATE_RECORD_PREFIX + sessionId
export const retiredRunKey = (runId: string) => RETIRED_RUN_RECORD_PREFIX + runId

const nonempty = z.string().check(z.minLength(1))
const adoption = {sessionId: nonempty, requestId: nonempty, cwd: nonempty, text: nonempty}
const savedAdoptions = z.array(z.object({...adoption, headerCreatedAt: z.int(), seq: z.int()}))
const candidate = z.object({
  identity: z.object({sessionId: nonempty, runId: nonempty, sourceSessionId: nonempty,
    version: z.union([z.literal(1), z.literal(2)]), cwd: nonempty, repoRoot: nonempty,
    atSeq: z.int(), mode: z.enum(['plan', 'trial'])}),
  headerCreatedAt: z.optional(z.int()), seedEnd: z.int(), seedDigest: nonempty,
  inheritedAdoptions: z.optional(z.array(z.object(adoption))),
})
const witnesses = z.array(z.object({
  sessionId: nonempty, headerCreatedAt: z.int(), callId: nonempty, command: z.string(),
  cwd: nonempty, exitCode: z.int(), checkout: z.object({root: nonempty, repositoryIdentity: nonempty,
    branch: z.string(), head: z.string(), contentFingerprint: nonempty}),
}))

export function validHostRecords(records: Records): boolean {
  for (const [key, value] of Object.entries(records)) {
    if (key.startsWith(CANDIDATE_RECORD_PREFIX)) {
      const parsed = candidate.safeParse(value)
      if (!parsed.success || candidateKey(parsed.data.identity.sessionId) !== key) return false
    } else if (key.startsWith('adoption:')) {
      const parsed = savedAdoptions.safeParse(value)
      if (!parsed.success || parsed.data.some(item => adoptionKey(item.sessionId) !== key)) return false
    } else if (key.startsWith('test-witnesses:')) {
      const parsed = witnesses.safeParse(value)
      if (!parsed.success || parsed.data.some(item => testWitnessKey(item.sessionId) !== key)) return false
    } else if (key.startsWith(RETIRED_CANDIDATE_RECORD_PREFIX) || key.startsWith(RETIRED_RUN_RECORD_PREFIX) ||
      key === 'legacy-candidates-imported' || key === 'workspace-blank-membership-migrated') {
      if (value !== true) return false
    }
  }
  return true
}

export function removeSessionRecords(storage: DshWorkbenchStorage, sessionId: string) {
  return storage.updateRecords(records => {
    records.set(adoptionKey(sessionId), undefined)
    records.set(testWitnessKey(sessionId), undefined)
    records.set(candidateKey(sessionId), undefined)
    records.set(retiredCandidateKey(sessionId), true)
  })
}

function routeMembership(run: ComparisonRun): Map<string, boolean> {
  const members = new Map<string, boolean>()
  for (const route of run.routes ?? []) {
    for (const {sessionId} of [route, ...route.priorAttempts ?? []]) {
      members.set(sessionId, !route.detachedAt || members.get(sessionId) === true)
    }
  }
  return members
}

/** Keep past ownership as evidence, without letting recovery undo an explicit removal. */
export function recordRetirements(current: Records, before: readonly ComparisonRun[], runs: readonly ComparisonRun[]): Records {
  const after = new Map(runs.map(run => [run.id, run]))
  const records = {...current}
  for (const old of before) {
    const run = after.get(old.id)
    if (!run) {
      records[retiredRunKey(old.id)] = true
      continue
    }
    // The common edit keeps every previous session attached. Detached routes and
    // retries still need the full membership check, including earlier attempts.
    if (old.routes.every((route, index) => !route.detachedAt && !route.priorAttempts?.length &&
        run.routes[index]?.sessionId === route.sessionId && !run.routes[index].detachedAt)) continue
    let currentMembers: Map<string, boolean> | undefined
    for (const [sessionId, wasAttached] of routeMembership(old)) {
      const record = records[candidateKey(sessionId)] as DshCandidateOwnership | undefined
      if (record?.identity?.runId !== run.id || record.identity.sessionId !== sessionId) continue
      currentMembers ??= routeMembership(run)
      if (!currentMembers.get(sessionId)) records[retiredCandidateKey(sessionId)] = true
      else if (!wasAttached) delete records[retiredCandidateKey(sessionId)]
    }
  }
  return records
}

export function restoredRecords(current: Records | undefined, runs: readonly ComparisonRun[], backup: Records | undefined) {
  if (backup && !validHostRecords(backup)) {
    throw new ComparisonError('incomplete-backup', '备份中的宿主记录已损坏。', 409)
  }
  if (!current && backup === undefined) {
    throw new ComparisonError('incomplete-backup', '存储域缺失时需要包含宿主记录的备份。', 409)
  }
  // Active storage owns explicit retirements and newer evidence about native sessions.
  // A healthy domain can fill missing candidate evidence from the backup.
  const hasCurrent = Boolean(current && Object.keys(current).length)
  const records = {...(hasCurrent ? current : backup)}
  for (const run of runs) {
    const attached = [...routeMembership(run)].filter(([, member]) => member).map(([sessionId]) => sessionId)
    if (records[retiredRunKey(run.id)] === true ||
        attached.some(sessionId => records[retiredCandidateKey(sessionId)] === true)) {
      throw new ComparisonError('retired-workbench', '备份包含后来移除的工作台或窗口，请选择其他备份。', 409)
    }
    if (!hasCurrent || !backup || backup[retiredRunKey(run.id)] === true) continue
    for (const sessionId of attached) {
      const key = candidateKey(sessionId)
      const candidate = backup[key] as DshCandidateOwnership | undefined
      if (!Object.hasOwn(records, key) && backup[retiredCandidateKey(sessionId)] !== true &&
          candidate?.identity?.runId === run.id && candidate.identity.sessionId === sessionId) records[key] = candidate
    }
  }
  return records
}
