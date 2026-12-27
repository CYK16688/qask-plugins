import type {BrowserBridge} from '../../workbench-ui/src/web-chat.js'

interface DesktopRuntime {
  dshDesktop?: {browser?: Partial<BrowserBridge>}
}
interface WorkspaceHost {
  get(name: 'uiWorkspace'): {pickDirectory?(): Promise<string | null>} | undefined
}

/** DSH owns native dialogs and the browser guest on each target platform.
 * Look up both at use time: services can be detached while a panel survives. */
export function desktopCapabilities(host: WorkspaceHost, runtime: DesktopRuntime) {
  return {
    webBrowser(): BrowserBridge | undefined {
      const browser = runtime.dshDesktop?.browser
      if (typeof browser?.acquire !== 'function' || typeof browser.release !== 'function' ||
          typeof browser.onOpenRequested !== 'function') return
      return browser as BrowserBridge
    },
    directoryPicker(): (() => Promise<string | undefined>) | undefined {
      const workspace = host.get('uiWorkspace')
      const pick = workspace?.pickDirectory
      if (typeof pick !== 'function') return
      return async () => (await pick.call(workspace)) ?? undefined
    },
  }
}
