import type {AdoptionCleanupJob, ComparisonRun} from './comparison-types.js'

const retryWindowMs = 300_000

interface CleanupOperations {
  exclusive(id: string, work: () => Promise<void>): Promise<void>
  read(id: string): Promise<ComparisonRun>
  remove(id: string, integrationId: string): Promise<{
    removed: string[]; kept: {reason: string}[]; branchesDeleted?: string[]
  }>
  remaining(id: string, integrationId: string): Promise<'tree' | 'branch' | 'none'>
  save(id: string, job: AdoptionCleanupJob): Promise<void>
}

export class AdoptionCleanupQueue {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private disposed = false

  constructor(private readonly operations: CleanupOperations) {}

  dispose() {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  cancel(token: string) {
    clearTimeout(this.timers.get(token))
    this.timers.delete(token)
  }

  resume(runs: ComparisonRun[]) {
    for (const run of runs) {
      for (const job of run.adoptionCleanups ?? []) this.schedule(run.id, job)
    }
  }

  schedule(id: string, job: AdoptionCleanupJob, result?: AdoptionCleanupJob) {
    if (this.disposed || job.state !== 'waiting' || this.timers.has(job.token)) return
    const timer = setTimeout(() => {
      this.timers.delete(job.token)
      if (this.disposed) return
      void this.operations.exclusive(id, async () => {
        const run = await this.operations.read(id)
        const live = run.adoptionCleanups?.find(value => value.integrationId === job.integrationId)
        if (this.disposed || live?.token !== job.token || live.state !== 'waiting') return
        if (result) await this.operations.save(id, result)
        else await this.finish(id, live)
      }).catch(error => {
        // A delayed read can still reconcile an expired job, but cannot restart deletion.
        if (error?.code !== 'not-found') this.schedule(id, {...job, next:Date.now() + 10000}, result)
      })
    }, Math.max(0, (job.next ?? 0) - Date.now()))
    timer.unref?.()
    this.timers.set(job.token, timer)
  }

  async finish(id: string, live: AdoptionCleanupJob): Promise<AdoptionCleanupJob> {
    const attempts = live.attempts + 1
    let reason: string | undefined
    let branchOnly = live.branchOnly
    try {
      // Don't replay old deletion intent after a long shutdown.
      const age = Date.now() - live.started
      if (!(age >= 0 && age < retryWindowMs)) throw new Error('已暂停自动清理，请重新核对。')
      const result = await this.operations.remove(id, live.integrationId)
      reason = result.kept[0]?.reason
      branchOnly = branchOnly || result.removed.length > 0
      if (!reason && result.branchesDeleted?.length !== 1) reason = '未确认原分支已删除。'
    } catch (error) { reason = (error instanceof Error ? error.message : String(error)) || '请重新核对清理状态。' }
    if (reason) {
      const remaining = await this.operations.remaining(id, live.integrationId).catch(() => undefined)
      if (remaining) branchOnly = remaining !== 'tree'
      if (remaining === 'none') reason = undefined
    }
    const updated: AdoptionCleanupJob = {...live, attempts, reason, branchOnly,
      state: reason ? 'blocked' : 'done', next: undefined}
    try {
      await this.operations.save(id, updated)
    } catch (error) {
      // Retry persistence only. A blocked attempt is not permission to try deletion again.
      this.cancel(live.token)
      this.schedule(id, {...live, next:Date.now() + 1000}, updated)
      throw error
    }
    return updated
  }
}
