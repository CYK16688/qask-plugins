import type { PersistedEvent } from '../../workbench-core/src/broadcast-results.js'

export interface SessionFace {
  header: { cwd?: string; id?: string }
}

export interface AgentFace {
  session: SessionFace
  status?: string
  ctx?: { get?(service: string): any }
}

type AgentResolution = { agent?: AgentFace; error?: { message?: string } } | undefined

/** DSH supplies the admitted caller as the third WebRoute argument. */
interface WebPeer {
  readonly principal: { readonly kind: string }
  readonly signal: AbortSignal
}

export interface MultipaneHostContext {
  inject?(services: string[], callback: (scope: any) => unknown): unknown
  webServer: {
    register(route: {
      kind: 'exact' | 'prefix'
      path: string
      auth: 'required'
      handler: (req: any, res: any, peer: WebPeer) => void | Promise<void>
    }): () => void
  }
  sessions: {
    get?(id: string): SessionFace | undefined
    flush(session: unknown): Promise<unknown> | unknown
  }
  modelController: { catalog(): Promise<ModelCatalog> }
  sessionController?: SessionControllerService
  sessionData?: { create(id: string, meta: unknown, options: unknown): Promise<unknown> }
  agents?: { createFromData(data: unknown, options: unknown): Promise<{ agent: AgentFace; dispose(): Promise<void> }> }
  effect(callback: () => void | (() => void), label?: string): unknown
  on(name: 'session/event', callback: (session: SessionFace, event: PersistedEvent) => void | Promise<void>): unknown
  on(name: 'workspace/session-unarchiving', callback: (request: { sessionId: string }) => void | Promise<void>): unknown
  on(name: 'agent/pre-step', callback: (request: {agent: AgentFace; step: number; signal: AbortSignal},
    next: () => Promise<unknown>) => Promise<unknown>): unknown
  on(name: 'working-directory/access', callback: (request: { agent: AgentFace; path: string | null; signal: AbortSignal },
    next: () => Promise<string>) => Promise<string>): unknown
  get?(service: string): any
}

export interface ModelCatalog {
  readonly groups: readonly { id: string; models: readonly { id: string; name?: string }[] }[]
}

interface SessionControllerService {
  resolveAgent(sessionId: string): Promise<AgentResolution>
}
