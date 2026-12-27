import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ComparisonError } from './comparison-helpers.js'

/**
 * The launch commit only runs after a review accepted the same inventory, so an
 * unexpected failure there is a defect rather than a user mistake. The reply names
 * the cause without this machine's paths, and the full stack goes to the host's own
 * log directory so the next occurrence can still be diagnosed.
 */
const logDirectory = 'logs'

/** Local absolute paths mean nothing to the user and can leak the checkout layout. */
export function withoutLocalPaths(message: string): string {
  return message
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"\\/:]+[\\/:])*[^\s'"\\/:]*/g, '（路径已省略）')
    .slice(0, 300)
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function report(operation: string, error: Error, cwd: string | undefined): string {
  return [
    'time: ' + new Date().toISOString(),
    'operation: ' + operation,
    ...(cwd ? ['cwd: ' + cwd] : []),
    'error: ' + error.name + ': ' + error.message,
    '',
    error.stack ?? '(no stack)',
    '',
  ].join('\n')
}

/** Writing the report must never replace the failure the caller has to report. */
async function record(directory: string, operation: string, error: unknown, cwd: string | undefined): Promise<Error> {
  const failure = error instanceof Error ? error : new Error(String(error))
  const logs = join(directory, logDirectory)
  await mkdir(logs, { recursive: true, mode: 0o700 })
    .then(() => writeFile(join(logs, `launch-commit-${stamp()}.log`), report(operation, failure, cwd), { mode: 0o600 }))
    .catch(() => undefined)
  return failure
}

export async function launchPreviewFailure(directory: string, error: unknown, cwd: string): Promise<ComparisonError> {
  const failure = await record(directory, 'preview', error, cwd)
  return new ComparisonError('launch-commit-failed', '预览原目录改动失败：' + withoutLocalPaths(failure.message), 500)
}

export async function launchCommitFailure(directory: string, error: unknown, cwd: string): Promise<ComparisonError> {
  const failure = await record(directory, 'commit', error, cwd)
  return new ComparisonError('launch-commit-failed', '提交原目录改动失败：' + withoutLocalPaths(failure.message), 500)
}
