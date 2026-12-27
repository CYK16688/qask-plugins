import { createNativeWindow, supportsNativeWindow } from '../../workbench-core/src/native-web-window.js'

export interface ProjectWindowLocation { cwd?: string; sessionId?: string; runId?: string }

export function createNativeProjectWindows(baseURL: string) {
  const windows = new Map<string, ReturnType<typeof createNativeWindow>>()
  let closed = false
  return {
    open(location: ProjectWindowLocation = {}) {
      if (closed) throw new Error('工作台已关闭。')
      if (!supportsNativeWindow()) throw new Error('Pi 图形工作台需要 macOS 14 或更高版本。')
      const url = new URL(baseURL)
      if (location.cwd) url.searchParams.set('cwd', location.cwd)
      if (location.sessionId) url.searchParams.set('session', location.sessionId)
      if (location.runId) url.searchParams.set('run', location.runId)
      const key = url.href
      let window = windows.get(key)
      if (!window) {
        // Keep an existing run (including its unsent files) alive when opening a different one.
        window = createNativeWindow('Pi 图形工作台', {executable: 'qask-project-darwin', args: [], input: key + '\n'},
          () => { windows.delete(key) })
        windows.set(key, window)
      }
      return window.open()
    },
    async close() {
      closed = true
      await Promise.all([...windows.values()].map(window => window.close()))
    },
  }
}
