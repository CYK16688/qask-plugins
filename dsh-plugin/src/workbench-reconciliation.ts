import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ComparisonError } from '../../workbench-core/src/comparison-helpers.js'
import type { ComparisonStore } from '../../workbench-core/src/comparison-store.js'
import type { CandidateIdentity } from '../../workbench-core/src/host.js'
import { optionalDshService } from './optional-host-service.js'

import { CANDIDATE_RECORD_PREFIX, type DshCandidateOwnership, retiredCandidateKey, retiredRunKey } from './workbench-records.js'
export { CANDIDATE_RECORD_PREFIX } from './workbench-records.js'

const observationConcurrency = 8

interface ReconciliationStorage {
  store: Pick<ComparisonStore, 'readRunIds'>
  readRecord<T>(key: string): T | undefined
  listRecords<T>(prefix: string): Array<[string, T]>
}

interface ReconciliationNative {
  readOwnedCandidate(sessionId: string): Promise<CandidateIdentity | undefined>
}

interface CandidateHeader {
  id?: string
  cwd?: string
  createdAt?: number
  isSeeded?: boolean
  origin?: string
  parentSession?: string
}

interface RecoveredWorkbenchMember {
  sessionId: string
  createdAt: number
  archived?: boolean
}

export interface RecoveredWorkbench {
  id: string
  sourceCwd?: string
  members: RecoveredWorkbenchMember[]
}

const catalogueUnavailable = () => new ComparisonError('unavailable', 'DSH 会话列表不可用，请稍后重新核对工作台。', 503)

/** Project orphaned, verified sessions as read-only workbenches without recreating workflow state. */
export async function listRecoveredWorkbenches(ctx: {get?(key: string): unknown}, storage: ReconciliationStorage,
  native: ReconciliationNative): Promise<RecoveredWorkbench[]> {
  const retired = (record: DshCandidateOwnership) =>
    storage.readRecord<boolean>(retiredRunKey(record.identity.runId)) === true ||
    storage.readRecord<boolean>(retiredCandidateKey(record.identity.sessionId)) === true
  const existingRuns = await storage.store.readRunIds()
  const candidates = storage.listRecords<DshCandidateOwnership>(CANDIDATE_RECORD_PREFIX).filter(([key, record]) => {
    const identity = record?.identity
    return identity?.nativeWorkbench === true && key === CANDIDATE_RECORD_PREFIX + identity.sessionId &&
      typeof identity.runId === 'string' && Boolean(identity.runId) && !existingRuns.has(identity.runId) &&
      typeof record.headerCreatedAt === 'number' && Number.isSafeInteger(record.headerCreatedAt) &&
      record.headerCreatedAt >= 0 && !retired(record)
  })
  if (!candidates.length) return []

  const persistence = optionalDshService(ctx, 'sessionPersistence')
  if (typeof persistence?.list !== 'function') throw catalogueUnavailable()
  const catalogue: Array<{header?: CandidateHeader}> = await persistence.list()
  if (!Array.isArray(catalogue)) throw catalogueUnavailable()
  const headers = new Map<string, CandidateHeader | undefined>()
  for (const row of catalogue) {
    const header = row?.header
    if (typeof header?.id === 'string') headers.set(header.id, headers.has(header.id) ? undefined : header)
  }

  const eligible = candidates.filter(([, {identity, headerCreatedAt}]) => {
    const header = headers.get(identity.sessionId)
    return header?.isSeeded === true && header.createdAt === headerCreatedAt && header.cwd === identity.repoRoot &&
      header.origin !== 'subagent' && header.parentSession === undefined
  })
  const confirmed: typeof eligible = []
  for (let start = 0; start < eligible.length; start += observationConcurrency) {
    const batch = await Promise.all(eligible.slice(start, start + observationConcurrency).map(async entry => {
      const {identity} = entry[1]
      const observed = await native.readOwnedCandidate(identity.sessionId)
      if (isDeepStrictEqual(observed, identity)) return entry
    }))
    for (const entry of batch) if (entry) confirmed.push(entry)
  }
  if (!confirmed.length) return []

  // The host reads above can overlap a restore or deletion. Recheck canonical data before publishing the view.
  const currentRuns = await storage.store.readRunIds()
  const archivedIds = optionalDshService(ctx, 'workspaceRegistry')?.archivedSessionIds
  const archived = Array.isArray(archivedIds) ? new Set<string>(archivedIds) : undefined
  const groups = new Map<string, {sourceDirectories: Set<string>; members: RecoveredWorkbenchMember[]}>()
  for (const [key, record] of confirmed) {
    const {identity, headerCreatedAt} = record
    if (headerCreatedAt === undefined || currentRuns.has(identity.runId) || retired(record) ||
      !isDeepStrictEqual(storage.readRecord(key), record)) continue
    let group = groups.get(identity.runId)
    if (!group) groups.set(identity.runId, group = {sourceDirectories: new Set(), members: []})
    group.sourceDirectories.add(identity.sourceCwd)
    group.members.push({sessionId: identity.sessionId, createdAt: headerCreatedAt,
      ...(archived && {archived: archived.has(identity.sessionId)})})
  }
  return Array.from(groups, ([id, {sourceDirectories, members}]) => {
    const sourceCwd = sourceDirectories.size === 1 ? sourceDirectories.values().next().value : undefined
    members.sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId))
    return {id, ...(typeof sourceCwd === 'string' && isAbsolute(sourceCwd) && {sourceCwd}), members}
  }).sort((a, b) => b.members.at(-1)!.createdAt - a.members.at(-1)!.createdAt || a.id.localeCompare(b.id))
}
