import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

/** True when `path` is equal to or strictly inside `root` (lexical, no symlink resolution). */
export function containsPath(root: string, path: string): boolean {
  const offset = relative(root, path)
  return offset === '' || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep))
}

export function isAbsentError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

export async function pathExists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, error => {
    if (isEnoent(error)) return false
    throw error
  })
}

export async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if (!isEnoent(error)) throw error
  }
}

export function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
