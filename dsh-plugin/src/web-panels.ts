import { browserStorage } from '../../workbench-ui/src/browser-storage.js'
import type { WebChatSite } from '../../workbench-ui/src/web-chat-settings.js'
import { hasWebDraft, webBroadcastKey, webNavigationKey, type createWebChatWorkbench } from '../../workbench-ui/src/web-chat.js'

type WebPanel = ReturnType<typeof createWebChatWorkbench>

export function createWebPanels(create: (scope: string) => WebPanel) {
  const panels = new Map<string, WebPanel>([['', create('')]])
  function get(scope = '') {
    let panel = panels.get(scope)
    if (!panel) {
      panel = create(scope)
      panels.set(scope, panel)
    }
    return panel
  }

  function forget(runId: string) {
    if (!runId) return
    panels.get(runId)?.dispose()
    panels.delete(runId)
    try {
      const storage = browserStorage()
      storage?.removeItem?.(webBroadcastKey(runId))
      storage?.removeItem?.(webNavigationKey(runId))
    }
    catch { /* Local storage can be unavailable. */ }
  }

  function updateSites(sites: readonly WebChatSite[]) {
    for (const panel of panels.values()) panel.updateSites(sites)
  }

  function hasDraft(runId: string) {
    return Boolean(runId && (panels.get(runId)?.hasDraft() || hasWebDraft(runId)))
  }

  return { get, forget, updateSites, hasDraft }
}
