import {persistedStateShapes} from './comparison-state-shapes.js'
import {isCommittedSnapshotId, parseComparisonSnapshot, validateComparisonStorageId} from './comparison-snapshot.js'
import type {ComparisonDatabase} from './comparison-store.js'

export type StateShape = string | {equal: string | number | boolean} | {array: StateShape} |
  {oneOf: StateShape[]} | {fields: Record<string, StateShape>} | {record: StateShape}
const shapes: Record<string, StateShape> = persistedStateShapes

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Report a path without printing user content. Additional fields survive round trips.
function invalidPath(shape: StateShape, value: unknown, path: string): string | undefined {
  if (typeof shape === 'string') {
    if (shape === 'unknown') return
    if (shape === 'snapshot') {
      if (!object(value)) return path
      if ('committedSnapshotRef' in value) return Object.keys(value).length === 1 && isCommittedSnapshotId(value.committedSnapshotRef) ? undefined : path
      if (typeof value.id !== 'string') return path
      try {
        validateComparisonStorageId(value.id)
        parseComparisonSnapshot(value.id, JSON.stringify(value))
      } catch { return path }
      return
    }
    if (shape === 'null') return value === null ? undefined : path
    if (shape === 'number') return Number.isFinite(value) ? undefined : path
    if (shape === 'string' || shape === 'boolean') return typeof value === shape ? undefined : path
    return invalidPath(shapes[shape], value, path)
  }
  if ('equal' in shape) return value === shape.equal ? undefined : path
  if ('oneOf' in shape) return shape.oneOf.some(candidate => !invalidPath(candidate, value, path)) ? undefined : path
  if ('array' in shape) {
    if (!Array.isArray(value)) return path
    for (let i = 0; i < value.length; i++) {
      const invalid = invalidPath(shape.array, value[i], path + '[' + i + ']')
      if (invalid) return invalid
    }
    return
  }
  if (!object(value)) return path
  if ('record' in shape) {
    for (const entry of Object.values(value)) {
      const invalid = invalidPath(shape.record, entry, path + '.*')
      if (invalid) return invalid
    }
    return
  }
  for (const [field, member] of Object.entries(shape.fields)) {
    const optional = field.endsWith('?')
    const key = optional ? field.slice(0, -1) : field
    if (!Object.hasOwn(value, key)) {
      if (optional) continue
      return path + '.' + key
    }
    if (key === 'id' && (typeof value[key] !== 'string' || !value[key].trim())) return path + '.' + key
    if (key === 'snapshotId') {
      if (typeof value[key] !== 'string') return path + '.' + key
      try { validateComparisonStorageId(value[key]) } catch { return path + '.' + key }
      const snapshot = value.snapshot
      if (object(snapshot) && (snapshot.committedSnapshotRef ?? snapshot.id) !== value[key]) return path + '.' + key
    }
    const invalid = invalidPath(member, value[key], path + '.' + key)
    if (invalid) return invalid
  }
  return
}

function uniqueIds(entries: readonly {id: string}[], kind: string): Set<string> {
  const ids = new Set<string>()
  for (const {id} of entries) {
    if (!id.trim() || ids.has(id)) throw new Error('工作台记录标识为空或重复 (' + kind + ')。')
    ids.add(id)
  }
  return ids
}

export function validateComparisonDatabase(value: unknown): asserts value is ComparisonDatabase {
  const error = invalidPath('ComparisonDatabase', value, 'state')
  if (error) throw new Error('方案对比记录格式无法读取 (' + error + ')，原文件已保留。')
  const db = value as ComparisonDatabase
  uniqueIds(db.runs, 'runs')
  uniqueIds(db.settings.presets, 'presets')
  uniqueIds(db.projectWorktrees ?? [], 'projectWorktrees')
  for (const id of db.releasedSnapshots ?? []) validateComparisonStorageId(id)
  const routesByRun = new Map<string, Set<string>>()
  for (const run of db.runs) {
    const routes = uniqueIds(run.routes, 'routes')
    // Older workbenches keep the mainline outside the routes array.
    if (run.mainline) routes.add('mainline')
    routesByRun.set(run.id, routes)
    if (run.selection && !routes.has(run.selection.routeId)) throw new Error('工作台采纳记录的窗口不存在。')
    uniqueIds(run.broadcasts ?? [], 'broadcasts')
    uniqueIds(run.retainedWorktrees ?? [], 'retainedWorktrees')
    uniqueIds(run.merges ?? [], 'merges')
    uniqueIds(run.integrations ?? [], 'integrations')
    uniqueIds(run.mainline?.results ?? [], 'mainline.results')
    for (const route of run.routes) {
      for (const attempt of [route, ...route.priorAttempts ?? []]) {
        const dispatches = attempt.dispatches ?? []
        uniqueIds(dispatches, 'dispatches')
        // Active/restored result fields can alias a dispatch's result. Two
        // distinct dispatches in one attempt cannot own the same result ID.
        uniqueIds(dispatches.flatMap(dispatch => dispatch.result ? [dispatch.result] : []), 'dispatches.result')
      }
    }
  }
  for (const continuation of Object.values(db.continuations)) {
    if (!routesByRun.get(continuation.runId)?.has(continuation.routeId)) throw new Error('工作台续接记录的窗口不存在。')
  }
}
