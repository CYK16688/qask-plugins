import { unknownSession } from './native-conversation.js'
import type { BroadcastCatalogs } from '../../workbench-ui/src/broadcast-suggestions.js'
import { installNativeWorktreeSkills, installNativeWorktreeReferences } from './native-worktree-input.js'
import { createNativeSidebarLink } from './native-sidebar-link.js'

const G: any = globalThis

/** Read the host's Chat preference at the time a Markdown link is activated. */
export function nativeSidebarLinkOpening(ctx: any): boolean {
  try {
    const settings = ctx.get?.('configForms')?.get?.('ui-chat')
    const tabs = ctx.get?.('sidebarRightTabs')
    return settings?.getSnapshot?.()?.value?.linkOpening !== 'new-tab' && (!tabs || tabs.get('browser') !== undefined)
  } catch { return true }
}

/** Resolve broadcast catalogs and register native skill lookups for restored worktrees. */
export function installNativeWorkbenchInput(ctx: any, prepare: (sessionId: string, signal: AbortSignal) => Promise<boolean>,
  rankByName?: Parameters<typeof installNativeWorktreeSkills>[4]): BroadcastCatalogs {
  const catalogs: BroadcastCatalogs = {}
  ctx.inject?.(['inputTriggers'], (scope: any) => {
    const bindingOf = (id: string) => ctx.sessions.binding(id)
    scope.effect(() => installNativeWorktreeReferences(scope.inputTriggers, bindingOf, prepare),
      'multipane: resume worktree for native file references')
    scope.effect(() => installNativeWorktreeSkills(scope.inputTriggers, bindingOf, prepare, catalogs, rankByName),
    'multipane: resume worktree for the native skill menu')
  })
  for (const key of ['skills', 'fileReferences'] as const) {
    ctx.inject?.(['remote', 'remote.' + key], (scope: any) => {
      scope.effect(() => {
        if (key === 'skills') {
          catalogs.skills = { list: ({sessionId}, signal) => scope.remote.skills.list({sessionId}, signal) }
        } else {
          catalogs.fileReferences = {async list(sessionId, query, signal) {
            await prepare(sessionId, signal)
            signal.throwIfAborted()
            return scope.remote.fileReferences.list(sessionId, query, signal)
          }}
        }
        return () => { delete catalogs[key] }
      }, 'multipane: broadcast ' + key)
    })
  }
  return catalogs
}

/** DSH project, session and changes-pane actions used by the workbench. */
export function createNativeWorkspaceClient(ctx: any) {
  let openDirectory: ((path: string) => Promise<boolean>) | undefined
  ctx.inject?.(['remote', 'remote.desktopFiles'], (scope: any) => {
    scope.effect(() => {
      const files = scope.remote?.desktopFiles
      if (typeof files?.open !== 'function' || typeof files.canOpen !== 'function') return
      let live = true
      void Promise.resolve().then(() => live && files.canOpen()).then(reply => {
        if (!live || reply?.ok !== true || reply.value !== true) return
        openDirectory = async path => {
          try {
            const result = await files.open({path}, G.AbortSignal.timeout(10_000))
            return result?.ok === true && result.value?.opened === true
          } catch { return false }
        }
      }, () => {})
      return () => {
        live = false
        openDirectory = undefined
      }
    }, 'multipane: open workspace path')
  })

  async function registerProjectDirectory(path: string): Promise<string> {
    const workspaces = ctx.get?.('workspaces')
    if (typeof workspaces?.create !== 'function') throw new Error('当前 DSH 无法添加项目。')
    const workspace = await workspaces.create({path})
    if (typeof workspace?.path !== 'string' || !workspace.path) throw new Error('DSH 未返回项目目录，请重试。')
    return workspace.path
  }

  function canOpenSession(): boolean {
    return typeof ctx.get?.('uiWorkspace')?.openSession === 'function'
  }
  function openNativeSession(sessionId: string): boolean {
    const workspace = ctx.get?.('uiWorkspace')
    if (!sessionId || typeof workspace?.openSession !== 'function') return false
    try {
      workspace.openSession(sessionId)
      return true
    } catch {
      return false
    }
  }

  const changesSidebar = createNativeSidebarLink(ctx, openNativeSession)
  ctx.effect?.(() => changesSidebar.cancel, 'multipane: workspace changes sidebar')

  function canReviewWorkspaceChanges(): boolean {
    return canOpenSession() && typeof ctx.get?.('forgeChanges')?.open === 'function' &&
      typeof ctx.get?.('sidebarRight')?.mounted?.getSnapshot === 'function'
  }

  function reviewWorkspaceChanges(sessionId: string): boolean {
    if (!canReviewWorkspaceChanges()) return false
    return changesSidebar.afterSelection(sessionId,
      () => ctx.get('forgeChanges').open({sessionId, source: {kind: 'local'}}), true)
  }

  return {
    registerProjectDirectory, canOpenSession, openNativeSession,
    openRetestDraft: typeof ctx.sessions?.create === 'function' && typeof ctx.sessions?.retain === 'function'
      ? async (cwd: string, existing: string | undefined, prompt: string, active: () => boolean) => {
        if (!canOpenSession()) throw new Error('暂时无法打开目标会话。')
        const id = existing || await ctx.sessions.create({cwd})
        if (typeof id !== 'string' || !id) throw new Error('未能创建目标会话，请核对目标目录。')
        const retain = () => ctx.sessions.retain(id, {source: 'multipane'})
        let ref
        try { ref = retain() }
        catch (failure) {
          if (!unknownSession(failure, id) || typeof ctx.sessions.refresh !== 'function') throw failure
          await ctx.sessions.refresh()
          if (!active()) return
          ref = retain()
        }
        try {
          await ref.ready
          if (!active()) return
          const binding = ctx.sessions.binding(id)
          const input = ctx.get?.('conversation')?.input
          if (!binding || input?.requestDraftInitialization?.(binding, {prompt, whenDraftExists:'append'}) !== 'applied') {
            throw new Error('目标会话暂时无法填入草稿，请复制复测请求。')
          }
          input.for?.(binding.ctx)?.actions?.persistDraft?.()
          if (!openNativeSession(id)) throw new Error('复测请求已填入，请手动打开目标会话。')
        } finally { ref.release() }
      } : undefined,
    canOpenWorkspaceDirectory: () => Boolean(openDirectory),
    openWorkspaceDirectory: (path: string) => openDirectory?.(path) ?? Promise.resolve(false),
    canReviewWorkspaceChanges, reviewWorkspaceChanges,
  }
}
