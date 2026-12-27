import {realpath} from 'node:fs/promises'
import {isAbsolute, resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {inspectTestCheckout} from '../../workbench-core/src/merge-test-checkout.js'
import {testCommand} from '../../workbench-core/src/broadcast-results.js'
import type {TestCheckoutWitness} from '../../workbench-core/src/test-evidence.js'

/** Observe the DSH foreground shell dispatch inside its normal approval and sandbox policies. */
export function mergeTestExecution(
  eligible: (cwd: string, command: string) => Promise<boolean>,
  save: (witness: TestCheckoutWitness) => Promise<void>,
) {
  return async (exec: any, next: () => Promise<any>) => {
    const session = exec.agent?.session
    const sessionId = session?.header?.id
    const callId = exec.callId
    const args = exec.arguments
    if ((exec.name !== 'bash' && exec.name !== 'pwsh') || typeof sessionId !== 'string' || !sessionId ||
        typeof callId !== 'string' || !callId || !args || args.run_in_background ||
        typeof args.command !== 'string') return next()
    const command = args.command.trim()
    if (!testCommand({name: exec.name, arguments: args}, command)?.standalone) return next()
    const cwd = await (async () => {
      const current = exec.agent.ctx.get('workingDirectory')?.get(session)
      if (!current || !isAbsolute(current)) return
      const path = await realpath(resolve(current, args.workdir ?? '.'))
      return await eligible(path, command) ? path : undefined
    })().catch(() => undefined)
    const before = cwd && await inspectTestCheckout(cwd).catch(() => undefined)
    const result = await next()
    const value = result?.value
    if (!cwd || !before || result?.isError || value?.kind !== 'foreground' || value.timedOut || value.aborted ||
        value.signal || value.stopped || value.sandbox?.denied || value.sandbox?.runnerFailed ||
        !Number.isSafeInteger(value.exitCode) || value.exitCode < 0 || value.exitCode > 255) return result
    // Evidence collection must never change the tool's original result.
    try {
      if (typeof value.cwd === 'string' && await realpath(value.cwd) === cwd && isDeepStrictEqual(before, await inspectTestCheckout(cwd))) {
        await save({sessionId, callId, command,
          cwd: value.cwd, exitCode: value.exitCode, checkout: before.checkout})
      }
    } catch { /* Unavailable storage or an unreadable checkout leaves the receipt pending. */ }
    return result
  }
}
