import {constants} from 'node:fs'
import {open, stat} from 'node:fs/promises'
import {dirname} from 'node:path'

/** Node has no supported directory flush on Windows. POSIX failures must reach the publisher. */
export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { await directory.sync() }
  finally { await directory.close() }
}

/** Recursive mkdir (including a previous writer's lease acquisition) may have created any ancestor. */
export async function syncDirectoryChain(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const device = (await stat(path)).dev
  for (;;) {
    await syncDirectory(path)
    const parent = dirname(path)
    if (path === parent || (await stat(parent)).dev !== device) return
    path = parent
  }
}
