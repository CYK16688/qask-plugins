import { assertSyncMutation, type SyncMutation } from '../../workbench-core/src/sync-mutation.js'
import { randomUUID } from 'node:crypto'
import { pathExists } from '../../workbench-core/src/path-utils.js'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod/mini'
import type { WorkbenchDataScope } from '../../workbench-core/src/data-home.js'
import { ComparisonStore, emptyComparisons, readComparisonState } from '../../workbench-core/src/comparison-store.js'
import { ComparisonError } from '../../workbench-core/src/comparison-helpers.js'
import type { ComparisonRun } from '../../workbench-core/src/comparison-types.js'
import { ComparisonProcessCoordination } from '../../workbench-core/src/comparison-store-lock.js'
import { optionalDshService } from './optional-host-service.js'
import { recordRetirements, restoredRecords, validHostRecords } from './workbench-records.js'

const envelopeSchema = z.object({
  revision: z.uuid(), raw: z.string(), records: z.record(z.string(), z.unknown()),
})
type Envelope = z.infer<typeof envelopeSchema>

interface OpenDomain {
  global: {get(): Envelope; set(value: Envelope): Promise<void>}
  close(): Promise<void>
}

interface RecordUpdate {
  get<T>(key: string): T | undefined
  set(key: string, value: unknown): void
}

export interface DshWorkbenchStorage {
  readonly store: ComparisonStore
  readonly recovery: 'missing' | 'damaged' | 'restart' | undefined
  readRecord<T>(key: string): T | undefined
  listRecords<T>(prefix: string): Array<[string, T]>
  updateRecords<T>(change: SyncMutation<RecordUpdate, T>): Promise<T>
  close(): Promise<void>
}

async function readLegacyState(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
}

/** Open the host-owned state and ownership records behind one durable write boundary. */
export async function openDshWorkbenchStorage(ctx: {get?(key: string): unknown}, data: WorkbenchDataScope): Promise<DshWorkbenchStorage> {
  // An exact JSON match has already passed the core validator. A different
  // payload from disk (including after a failed write) always goes through it.
  let validatedRaw: string | undefined
  const schema = envelopeSchema.check(z.refine(({raw}) => {
    if (raw === validatedRaw) return true
    try { readComparisonState(raw); validatedRaw = raw; return true } catch { return false }
  }))
  const domainSpec = {
    name: 'qask_workbench', version: 1, layout: 'single', tables: {},
    global: {schema, initial: {revision: '', raw: '', records: {}}},
  } as const
  const facility = optionalDshService(ctx, 'storageDomain') as {open(spec: typeof domainSpec): Promise<OpenDomain>} | undefined
  if (typeof facility?.open !== 'function') throw new Error('DSH 未启用工作台所需的 storageDomain 服务。')
  const openDomain = async () => {
    const handle = await facility.open(domainSpec)
    if (typeof handle?.close !== 'function' || typeof handle.global?.get !== 'function' ||
        typeof handle.global?.set !== 'function') {
      if (typeof handle?.close === 'function') await handle.close()
      throw new Error('DSH 工作台存储接口不兼容，已停止读写。')
    }
    return handle
  }
  const directory = data.paths.stateDirectory
  const coordination = new ComparisonProcessCoordination(directory)
  const release = await new ComparisonProcessCoordination(directory, domainSpec.name).tryExclusive()
  if (!release) throw new Error('此 DSH 数据目录已有正在运行的 Qask 工作台。关闭另一个 DSH 实例后重试。')

  let domain: OpenDomain | undefined
  let closing: Promise<void> | undefined
  let recovery: DshWorkbenchStorage['recovery']
  const recoveryRevision = 'recovery:' + randomUUID()
  const active = () => {
    if (!domain) throw new Error('工作台存储不可用，请重新启动 DSH。')
    return domain
  }
  const envelope = () => {
    const value = active().global.get()
    if (!value.revision) throw new Error('找不到已迁移的 Qask 工作台数据。')
    return value
  }
  const checkOpen = () => {
    if (closing) throw new Error('工作台存储已关闭。')
    if (recovery) throw new ComparisonError('state-recovery-required', '请先恢复工作台存储。', 503)
  }

  // A rejected host write can have published the file before fsync failed.
  // Discard the open domain and reload durable state before serving another read.
  const publish = async (value: Envelope, initializing = false) => {
    const handle = active()
    try {
      await handle.global.set(value)
    } catch (error) {
      domain = undefined
      try {
        await handle.close()
        const reopened = await openDomain()
        try {
          const durable = reopened.global.get()
          if (!durable.revision && !initializing) throw new Error('找不到已迁移的 Qask 工作台数据。')
          domain = reopened
          if (durable.revision === value.revision) return
        } catch (recoveryError) {
          await reopened.close()
          throw recoveryError
        }
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], '工作台写入后无法重新核对存储。')
      }
      throw error
    }
  }

  try {
    await coordination.withOperation('write', async () => {
      // This marker prevents a deleted or redirected host domain from silently
      // restarting on the retired JSON file. It carries no workbench state.
      const migrated = join(directory, '.qask-storage-domain-migrated')
      const previouslyMigrated = await pathExists(migrated)
      try { domain = await openDomain() }
      catch (error) {
        const code = (error as {code?: string} | undefined)?.code
        if (!previouslyMigrated || (code !== 'malformed-medium' && code !== 'invalid-record')) throw error
        recovery = 'damaged'
        return
      }
      const loaded = domain.global.get()
      // A changed read contract (e.g. a Promise) must never look like a new profile.
      if (loaded instanceof Promise) await loaded.catch(() => {})
      if (typeof loaded?.revision !== 'string' || typeof loaded.raw !== 'string' ||
          (!loaded.revision && !isDeepStrictEqual(loaded, domainSpec.global.initial))) {
        throw new Error('DSH 工作台存储返回格式不兼容，未初始化或覆盖数据。')
      }
      if (loaded.revision && !validHostRecords(loaded.records)) {
        recovery = 'damaged'
        return
      }
      if (!loaded.revision) {
        if (previouslyMigrated) {
          recovery = 'missing'
          return
        }
        const initial = emptyComparisons()
        initial.settings.automatic = 'proactive'
        const raw = await readLegacyState(join(directory, 'state.json')) ?? JSON.stringify(initial) + '\n'
        readComparisonState(raw)
        validatedRaw = raw
        await publish({revision: randomUUID(), raw, records: {}}, true)
      }
      await mkdir(migrated, {recursive: true, mode: 0o700})
    })
  } catch (error) {
    try { await domain?.close() } finally { await release() }
    throw error
  }

  function recordsForRestore(runs: readonly ComparisonRun[], backup: Envelope['records'] | undefined) {
    if (recovery === 'damaged' || recovery === 'restart') {
      throw new ComparisonError('state-recovery-required', '请先恢复工作台存储。', 503)
    }
    return restoredRecords(recovery === 'missing' ? undefined : envelope().records, runs, backup)
  }

  const store = new ComparisonStore(data, {
    coordinateProcesses: true,
    stateBackend: {
      read: () => recovery === 'missing' || recovery === 'damaged' ? {revision: recoveryRevision} : envelope(),
      checkRestore(state, backup) { recordsForRestore(state.runs, backup) },
      async write(raw, runs, change) {
        if (change.reason === 'update' && recovery) {
          throw new ComparisonError('state-recovery-required', '请先恢复工作台存储。', 503)
        }
        const initializing = recovery === 'missing'
        const records = change.reason === 'restore' ? recordsForRestore(runs, change.records)
          : recordRetirements(envelope().records, change.previous, runs)
        const revision = randomUUID()
        validatedRaw = raw
        await publish({revision, raw, records}, initializing)
        if (initializing) recovery = 'restart'
        return revision
      },
    },
  })

  return {
    store,
    get recovery() { return recovery },
    readRecord<T>(key: string): T | undefined {
      checkOpen()
      const {records} = envelope()
      return Object.hasOwn(records, key) ? structuredClone(records[key]) as T : undefined
    },
    listRecords<T>(prefix: string): Array<[string, T]> {
      checkOpen()
      return Object.entries(envelope().records).filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key, structuredClone(value) as T])
    },
    updateRecords<T>(change: SyncMutation<RecordUpdate, T>): Promise<T> {
      return coordination.withOperation('write', async () => {
        checkOpen()
        const current = envelope()
        const records = new Map(Object.entries(current.records))
        const result = change({
          get<U>(key: string): U | undefined { return structuredClone(records.get(key)) as U | undefined },
          set(key, value) {
            if (value === undefined) records.delete(key)
            else records.set(key, JSON.parse(JSON.stringify(value)))
          },
        })
        assertSyncMutation(result)
        const next = Object.fromEntries(records)
        if (!isDeepStrictEqual(next, current.records)) await publish({...current, revision: randomUUID(), records: next})
        return result
      })
    },
    close() {
      return closing ??= coordination.withOperation('write', async () => {
        try { await domain?.close() }
        finally {
          domain = undefined
          await release()
        }
      })
    },
  }
}
