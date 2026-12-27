// A transaction holds its lease only across its synchronous mutation callback.
// Explicit generics, JavaScript and thenable objects still need the runtime check.
export type SyncMutation<Input, Result> = (input: Input) => Result &
  (Extract<Result, PromiseLike<unknown>> extends never ? unknown : never)

export function assertSyncMutation(value: unknown): void {
  if (value != null && (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as {then?: unknown}).then === 'function') {
    void Promise.resolve(value).catch(() => undefined)
    throw new TypeError('工作台存储事务必须同步完成 (synchronous callback required)。')
  }
}
