import { workspaceRow, sessionRow, treeSelector, workspaceHeader } from './workspace-tree.js'
import type { WorkbenchGroup } from '../../workbench-core/src/comparison-types.js'
import { translateMessage } from './locale.js'
import { bindWorkbenchSidebarNavigation } from './project-workbench-sidebar-navigation.js'

type MenuPoint = { x: number; y: number }
export const waitingLabels = { 'plan-review': '计划待审', question: '待回答', approval: '待审批' } as const
export type PendingSessionInteraction = keyof typeof waitingLabels
const timeUnits = [
  ['years', 365 * 86_400_000], ['months', 30 * 86_400_000], ['days', 86_400_000],
  ['hours', 3_600_000], ['minutes', 60_000],
] as const
const timeUnitLabels: Record<'years' | 'months' | 'days' | 'hours' | 'minutes', string> = {
  years: '年', months: '个月', days: '天', hours: '小时', minutes: '分钟',
}
type RelativeTimeUnit = 'now' | typeof timeUnits[number][0]
export type SessionActivity = {
  running?: boolean
  completionUnread?: boolean
  completionFailed?: boolean
  pendingInteraction?: PendingSessionInteraction
  runningSubagentIds?: readonly string[]
}

interface SidebarActions {
  onGroupsLoaded?(): void
  loadGroups(signal: AbortSignal): Promise<WorkbenchGroup[]>
  openGroup(group: WorkbenchGroup): void
  openSession(sessionId: string): boolean | void
  canOpenSession?(): boolean
  openSessionMenu?(sessionId: string, title: string, point: MenuPoint): boolean
  canOpenSessionMenu?(): boolean
  openGroupMenu?(group: WorkbenchGroup, point: MenuPoint): boolean
  canOpenGroupMenu?(): boolean
  pinnedSessionIds?(): readonly string[]
  workbenchVisible?(): boolean
  activeRunId?(): string | undefined
  activeSessionId?(): string | undefined
  sessionPresentation?(sessionId: string, runId?: string): ({ title?: string; updatedAt?: number | string } & SessionActivity) | undefined
  relativeTime?(updatedAt: number, now: number): { unit: RelativeTimeUnit; n: number }
  translateWorkspace?(key: string, values: { n: number }): string
  renderStatusDots?(slots: HTMLElement[]): void
  language?(): string | undefined
  deleteSession?(sessionId: string): void
  deleteGroup?(runId: string): void
  dissolveGroup?(group: WorkbenchGroup): void
  archiveGroup?(runId: string): Promise<{ archivedAt: string }>
  reportArchiveFailure?(message: string): void
  renameGroup(id: string, title: string): Promise<WorkbenchGroup>
  workspacePath?(workspaceId: string): string | undefined
}

type SidebarMember = WorkbenchGroup['members'][number] & SessionActivity & { activityAt?: number }
type SidebarGroup = Omit<WorkbenchGroup, 'members'> & { members: SidebarMember[]; activityAt?: number }
type LoadFeedback = 'failed' | 'stale' | 'retrying'

const G: any = globalThis
const containerClass = 'dsh-project-workbenches'
const groupedSession = 'data-dsh-workbench-grouped-session'
const backgroundSession = 'data-dsh-workbench-background-session'
const retryLabel = () => translateMessage('重试加载工作台')
const loadMessages: Record<LoadFeedback, string> = {
  failed: '无法加载工作台', stale: '工作台列表未更新', retrying: '正在重新加载工作台…',
}
const GROUP_LIST_TIMEOUT_MS = 12_000

function timestamp(value: string | number | undefined): number | undefined {
  const parsed = typeof value === 'number' ? new Date(value).getTime() : Date.parse(value ?? '')
  return Number.isFinite(parsed) ? parsed : undefined
}

function selectRow(button: HTMLButtonElement, selected: boolean): void {
  button.setAttribute('aria-selected', String(selected))
  if (selected) button.setAttribute('aria-current', 'true')
  else button.removeAttribute('aria-current')
}

function bindTitleReveal(row: HTMLElement, button: HTMLElement, title: HTMLElement): void {
  let frame = 0
  let hovered = false
  let focused = false

  function place(left: number, range: number): void {
    title.scrollLeft = left
    title.toggleAttribute('data-scrolled', left > 0)
    title.toggleAttribute('data-clipped', left < range)
  }

  function reveal(): void {
    const range = title.scrollWidth - title.clientWidth
    if (range <= 8 || frame || title.scrollLeft > 0) return
    if (G.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      place(range, range)
      return
    }
    if (typeof G.requestAnimationFrame !== 'function') return
    let startedAt: number | undefined
    function advance(now: number): void {
      frame = 0
      if (!title.isConnected) return
      startedAt ??= now
      const left = Math.min((now - startedAt) * 0.03, range)
      place(left, range)
      if (left < range) frame = G.requestAnimationFrame(advance)
    }
    frame = G.requestAnimationFrame(advance)
  }

  function reset(): void {
    if (hovered || focused) return
    if (frame) G.cancelAnimationFrame(frame)
    frame = 0
    place(0, 0)
  }

  row.addEventListener('pointerenter', event => {
    if (event.pointerType === 'touch') return
    hovered = true
    reveal()
  })
  row.addEventListener('pointerleave', () => { hovered = false; reset() })
  button.addEventListener('focus', () => {
    if (!button.matches(':focus-visible')) return
    focused = true
    reveal()
  })
  button.addEventListener('blur', () => { focused = false; reset() })
}

/** Interleave workbenches without moving host-owned rows. */
export function mountProjectWorkbenchSidebar(actions: SidebarActions): {
  isMounted(): boolean
  refresh(): void
  refreshSessionPresentation(): void
  group(runId: string): WorkbenchGroup | undefined
  ownsSession(runId: string, id: string): boolean
  rename(runId: string): void
  archive(runId: string): Promise<void>
  dispose(): void
} {
  const document = G.document
  if (!document?.body || typeof G.MutationObserver !== 'function') {
    return { isMounted: () => false, refresh() {}, refreshSessionPresentation() {}, group() { return undefined }, ownsSession() { return false }, rename() {}, async archive() {}, dispose() {} }
  }
  const lifetime = new AbortController()
  const views = new Map<string, { element: any; signature: string }>()
  const hiddenRows = new Set<HTMLElement>()
  const backgroundRows = new Set<HTMLElement>()
  const expanded = new Set<string>()
  const archiving = new Set<string>()
  let groups: WorkbenchGroup[] = []
  let tree: any
  let unbindNavigation: (() => void) | undefined
  let editing: { id: string; value: string; saving: boolean; error?: string; input?: HTMLInputElement; renderState?: () => void } | undefined
  let loadState: 'initial' | 'ready' | 'failed' | 'stale' = 'initial'
  let activeRead: AbortController | undefined
  let requested = false
  let scheduled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let memberMenu: HTMLElement | undefined
  let mutationRevision = 0

  function button(text: string, label: string, run: () => void): any {
    const element = document.createElement('button')
    element.type = 'button'
    element.textContent = text
    element.title = label
    element.setAttribute('aria-label', label)
    element.addEventListener('click', (event: any) => { event.stopPropagation(); run() })
    return element
  }

  function titleButton(row: HTMLElement, title: string, label: string, run: () => void): HTMLButtonElement {
    const trigger = button('', label, run)
    trigger.title = title
    trigger.setAttribute('role', 'treeitem')
    trigger.setAttribute('aria-selected', 'false')
    trigger.setAttribute('data-dsh-workbench-nav', '')
    const text = document.createElement('span')
    text.className = containerClass + '__title-text'
    text.textContent = title
    const indicator = document.createElement('span')
    indicator.className = containerClass + '__status'
    indicator.setAttribute('aria-hidden', 'true')
    trigger.append(text, indicator)
    bindTitleReveal(row, trigger, text)
    return trigger
  }

  function bindMenu(trigger: HTMLElement, open: (point: MenuPoint) => boolean, surface = trigger): void {
    const openAt = (event: MouseEvent | KeyboardEvent, point: MenuPoint) => {
      trigger.focus({ preventScroll: true })
      if (!open(point)) return
      event.preventDefault()
      event.stopPropagation()
    }
    surface.addEventListener('contextmenu', event => {
      if (event.defaultPrevented) return
      const rect = trigger.getBoundingClientRect()
      openAt(event, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom })
    })
    trigger.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
          !(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) return
      const rect = trigger.getBoundingClientRect()
      openAt(event, { x: rect.left, y: rect.bottom })
    })
  }

  function openMemberMenu(anchor: HTMLElement, sessionId: string, title: string, { x, y }: MenuPoint): boolean {
    if (actions.openSessionMenu?.(sessionId, title, { x, y })) return true
    if (!actions.deleteSession || typeof anchor.showPopover !== 'function') return false
    memberMenu?.remove()
    const menu = document.createElement('div') as HTMLElement
    menu.className = 'dsh-multipane-session-menu'
    menu.setAttribute('popover', 'auto')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', '会话操作')
    const remove = button('永久删除', '永久删除', () => {
      menu.hidePopover()
      anchor.focus()
      actions.deleteSession?.(sessionId)
    })
    remove.setAttribute('role', 'menuitem')
    menu.append(remove)
    menu.addEventListener('toggle', () => {
      if (menu.matches(':popover-open')) return
      menu.remove()
      if (memberMenu === menu) memberMenu = undefined
    })
    document.body.append(menu)
    memberMenu = menu
    menu.showPopover()
    menu.style.left = `${Math.max(0, Math.min(x, G.innerWidth - menu.offsetWidth))}px`
    menu.style.top = `${Math.max(0, Math.min(y, G.innerHeight - menu.offsetHeight))}px`
    remove.focus()
    return true
  }

  function group(runId: string): WorkbenchGroup | undefined {
    return groups.find(entry => entry.id === runId)
  }

  // Only sessions hidden exclusively inside this group may receive host read marks.
  function ownsSession(runId: string, id: string): boolean {
    const member = group(runId)?.members.find(item => item.sessionId === id)
    return loadState === 'ready' && (actions.canOpenSession?.() ?? true) && !!member?.createdByWorkbench && !member.showSeparately &&
      !actions.pinnedSessionIds?.()?.includes(id) && !groups.some(other => other.sourceSessionId === id ||
        (other.id !== runId && other.members.some(item => item.sessionId === id)))
  }

  function rename(runId: string): void {
    const item = group(runId)
    if (!item || item.archivedAt || item.deletionPending || editing || archiving.has(runId)) return
    editing = { id: runId, value: item.title, saving: false }
    reconcile()
    for (const { element } of views.values()) {
      const input = element.querySelector('input[data-dsh-workbench-rename]')
      if (!input) continue
      input.focus()
      input.select()
      break
    }
  }

  async function archive(runId: string): Promise<void> {
    const item = group(runId)
    if (!item || item.archivedAt || item.deletionPending || archiving.has(runId) || !actions.archiveGroup) return
    archiving.add(runId)
    try {
      const updated = await actions.archiveGroup(runId)
      if (lifetime.signal.aborted) return
      mutationRevision++
      groups = groups.map(entry => entry.id === runId ? { ...entry, archivedAt: updated.archivedAt } : entry)
      if (editing?.id === runId) editing = undefined
      refresh()
    } finally {
      archiving.delete(runId)
      reconcile()
    }
  }

  function workspaceLabel(key: string, n = 1): string | undefined {
    const label = actions.translateWorkspace?.(key, { n })
    if (label && label !== key && label !== `workspace.${key}`) return label
  }

  function timeLabel(updatedAt: number, now: number): string {
    const elapsed = Math.max(0, now - updatedAt)
    const tier = actions.relativeTime ? undefined : timeUnits.find(([, duration]) => elapsed >= duration)
    const { unit, n } = actions.relativeTime?.(updatedAt, now) ?? (tier
      ? { unit: tier[0], n: Math.floor(elapsed / tier[1]) } : { unit: 'now', n: 0 })
    return workspaceLabel(`time.${unit}`, n) ?? (unit === 'now' ? '刚刚' : `${n}${timeUnitLabels[unit] ?? ''}`)
  }

  function updateTimeLabel(time: HTMLElement, now: number, button = time.parentElement): void {
    const updatedAt = timestamp(time.getAttribute('datetime') ?? undefined)
    if (updatedAt === undefined) return
    const label = timeLabel(updatedAt, now)
    if (time.textContent === label) return
    time.textContent = label
    const activity = time.dataset.activityDescription
    button?.setAttribute('aria-description', `${activity ? `${activity}，` : ''}最近更新 ${label}`)
  }

  function showUpdatedAt(button: HTMLButtonElement, updatedAt: number, memberId?: string): void {
    const time = document.createElement('time')
    time.className = `${containerClass}__status-label ${containerClass}__time`
    time.setAttribute('datetime', new Date(updatedAt).toISOString())
    time.setAttribute('aria-hidden', 'true')
    if (memberId) time.dataset.memberId = memberId
    time.dataset.activityDescription = button.getAttribute('aria-description') ?? ''
    button.append(time)
    updateTimeLabel(time, Date.now(), button)
  }

  function showActivity(button: HTMLButtonElement, members: readonly SidebarMember[], updatedAt?: number, combined = false): void {
    const pending = Object.entries(waitingLabels).map(([kind, label]) => ({ kind, label,
      count: members.filter(member => member.pendingInteraction === kind).length,
    })).filter(entry => entry.count > 0)
    const running = members.some(member => member.running)
    const completionFailed = members.some(member => member.completionUnread && member.completionFailed)
    // A retained transcript opens separately after cleanup. Its own dot stays
    // until read, but it cannot be read by opening the remaining panes.
    const completionUnread = members.some(member => member.completionUnread && !member.completionFailed &&
      !(combined && member.retainedChat))
    const memberIds = new Set(members.map(member => member.sessionId))
    const childIds = new Set(members.flatMap(member => member.runningSubagentIds ?? []))
    if (combined) for (const id of memberIds) childIds.delete(id)

    const status = pending.length ? 'warning' : running || childIds.size ? 'ongoing'
      : completionFailed ? 'error' : completionUnread ? 'done' : undefined
    if (status) {
      const details = pending.map(({ label, count }) => count === 1 ? label : `${label}（${count}）`)
      if (running) details.push(workspaceLabel('status.running') ?? '进行中')
      if (childIds.size) details.push(workspaceLabel(childIds.size === 1 ? 'status.subagentsRunning.one' : 'status.subagentsRunning.other', childIds.size)
        ?? `${childIds.size} 个子智能体运行中`)
      if (completionFailed) details.push(workspaceLabel('status.failed') ?? translateMessage('运行出错'))
      if (completionUnread) details.push(status === 'done' ? '已完成，待查看' : combined ? '有成员完成待查看' : '已完成，待查看')
      const description = details.join('，')
      button.setAttribute('data-dsh-workbench-status', status)
      button.setAttribute('aria-description', description)
      button.title += ` · ${description}`
    }
    if (pending.length) {
      const label = document.createElement('span')
      label.className = containerClass + '__status-label'
      label.setAttribute('aria-hidden', 'true')
      const count = pending.reduce((total, entry) => total + entry.count, 0)
      const key = pending[0].kind === 'plan-review' ? 'planReview' : pending[0].kind === 'question' ? 'answer' : 'approval'
      label.textContent = count === 1 ? workspaceLabel(`status.compact.${key}`) ?? pending[0].label : `${count} 项待处理`
      button.append(label)
    } else if (updatedAt !== undefined) {
      showUpdatedAt(button, updatedAt, combined ? undefined : members[0]?.sessionId)
    }
  }

  function preservesRename(element: HTMLElement): boolean {
    return Boolean(editing?.input?.isConnected && element.contains(editing.input))
  }

  function draw(element: any, projectGroups: SidebarGroup[], activeRunId?: string, activeMemberId?: string, loadFeedback?: LoadFeedback): void {
    if (preservesRename(element)) return
    const focus = element.contains(document.activeElement) ? document.activeElement?.getAttribute('aria-label') : undefined
    const canUseSessionMenu = actions.canOpenSessionMenu?.() ?? Boolean(actions.openSessionMenu)
    const fragment = document.createDocumentFragment()
    if (loadFeedback) {
      const feedback = document.createElement('div')
      feedback.className = containerClass + '__load-feedback'
      const message = document.createElement('span')
      message.setAttribute('role', 'status')
      message.textContent = translateMessage(loadMessages[loadFeedback])
      const retry = button(translateMessage('重试'), retryLabel(), () => {
        if (!activeRead && !timer) refresh()
      })
      retry.className = containerClass + '__retry'
      retry.setAttribute('data-dsh-workbench-nav', '')
      if (loadFeedback === 'retrying') retry.setAttribute('aria-disabled', 'true')
      feedback.append(message, retry)
      fragment.append(feedback)
    }
    for (const group of projectGroups) {
      const item = document.createElement('div')
      item.className = containerClass + '__group'
      item.dataset.dshWorkbenchId = group.id
      const line = document.createElement('div')
      line.className = containerClass + '__line'
      const members = document.createElement('div')
      members.className = containerClass + '__members'
      members.id = 'dsh-project-workbench-members-' + group.id
      members.setAttribute('role', 'group')
      let groupTitle: HTMLButtonElement | undefined
      let currentChild: HTMLButtonElement | undefined
      const expand = button('', '', () => {
        if (!expanded.delete(group.id)) expanded.add(group.id)
        updateExpansion()
      })
      function updateExpansion(): void {
        const open = expanded.has(group.id)
        const label = (open ? '收起 ' : '展开 ') + group.title
        expand.setAttribute('aria-label', label)
        expand.title = label
        expand.setAttribute('aria-expanded', String(open))
        members.hidden = !open
        if (groupTitle) {
          if (group.members.length) groupTitle.setAttribute('aria-expanded', String(open))
          selectRow(groupTitle, group.id === activeRunId || (!open && Boolean(currentChild)))
        }
        if (currentChild) selectRow(currentChild, open)
      }
      expand.className = containerClass + '__expand'
      expand.setAttribute('aria-controls', members.id)
      if (group.members.length) line.append(expand)
      const currentEdit = !group.deletionPending && editing?.id === group.id ? editing : undefined
      if (currentEdit) {
        const form = document.createElement('form')
        form.className = containerClass + '__rename'
        const input = document.createElement('input')
        input.value = currentEdit.value
        input.maxLength = 80
        input.setAttribute('aria-label', '工作台名称')
        input.setAttribute('data-dsh-workbench-rename', '')
        currentEdit.input = input
        let composing = false
        input.addEventListener('compositionstart', () => { composing = true })
        input.addEventListener('compositionend', () => {
          composing = false
          syncInput()
        })
        const save = button('保存', '保存工作台名称', () => {})
        save.type = 'submit'
        function syncInput(): void {
          currentEdit!.value = input.value
          save.disabled = currentEdit!.saving || !input.value.trim()
        }
        input.addEventListener('input', syncInput)
        const error = document.createElement('span')
        error.setAttribute('role', 'alert')
        error.className = containerClass + '__error'
        const cancelButton = button('取消', '取消改名', cancel)
        function renderEditState(): void {
          if (currentEdit!.input !== input) return
          input.disabled = cancelButton.disabled = currentEdit!.saving
          syncInput()
          error.hidden = !currentEdit!.error
          error.textContent = currentEdit!.error ?? ''
        }
        function cancel(): void {
          if (editing === currentEdit && !currentEdit!.saving) { editing = undefined; reconcile() }
        }
        form.addEventListener('keydown', (event: KeyboardEvent) => {
          if (event.key !== 'Escape' || composing || event.isComposing) return
          event.stopPropagation()
          cancel()
        })
        form.addEventListener('submit', (event: any) => {
          event.preventDefault()
          const title = input.value.trim()
          if (editing !== currentEdit || !title || currentEdit.saving || composing || event.isComposing) return
          currentEdit.saving = true
          currentEdit.error = undefined
          renderEditState()
          void actions.renameGroup(group.id, title).then(updated => {
            if (lifetime.signal.aborted) return
            mutationRevision++
            groups = groups.map(entry => entry.id === updated.id ? updated : entry)
            editing = undefined
          }).catch(failure => {
            if (lifetime.signal.aborted) return
            currentEdit.error = failure instanceof Error ? failure.message : '无法保存工作台名称。'
            currentEdit.saving = false
            currentEdit.renderState?.()
          }).finally(reconcile)
        })
        form.append(input, save, cancelButton)
        line.append(form)
        item.append(error)
        currentEdit.renderState = renderEditState
        renderEditState()
      } else {
        const name = titleButton(line, group.title, '打开工作台 ' + group.title, () => actions.openGroup(group))
        name.className = containerClass + '__title'
        name.disabled = Boolean(group.deletionPending)
        if (!group.deletionPending) {
          groupTitle = name
          if (group.members.length) name.setAttribute('aria-controls', members.id)
          showActivity(name, group.members, group.activityAt, true)
        }
        line.append(name)
        if (actions.canOpenGroupMenu?.() && actions.openGroupMenu) {
          const more = button('⋯', '组合会话操作 ' + group.title, () => {
            const { left, bottom } = more.getBoundingClientRect()
            actions.openGroupMenu?.(group, { x: left, y: bottom })
          })
          more.className = containerClass + '__icon ' + containerClass + '__quick-action'
          more.setAttribute('aria-haspopup', 'menu')
          bindMenu(name.disabled ? more : name, point => actions.openGroupMenu?.(group, point) === true, line)
          bindMenu(more, point => actions.openGroupMenu?.(group, point) === true)
          line.append(more)
        } else {
          const edit = button('✎', '重命名 ' + group.title, () => rename(group.id))
          edit.className = containerClass + '__icon ' + containerClass + '__edit'
          edit.disabled = Boolean(group.deletionPending)
          line.append(edit)
          if (actions.dissolveGroup && !group.deletionPending) {
            const dissolve = button('解散', '解散组合，保留会话 ' + group.title, () => actions.dissolveGroup?.(group))
            dissolve.className = containerClass + '__quick-action'
            line.append(dissolve)
          }
          if (actions.deleteGroup) {
            const remove = button('×', '删除组合会话「' + group.title + '」', () => actions.deleteGroup?.(group.id))
            remove.className = containerClass + '__icon'
            line.append(remove)
          }
        }
        if (actions.archiveGroup && !group.deletionPending) {
          const archiveButton = button('', '归档组合会话 ' + group.title, () => {
            archiveButton.setAttribute('aria-busy', 'true')
            void archive(group.id).catch(failure => {
              actions.reportArchiveFailure?.(failure instanceof Error ? failure.message : '无法归档组合会话。')
            }).finally(() => archiveButton.removeAttribute('aria-busy'))
          })
          archiveButton.className = containerClass + '__icon ' + containerClass + '__quick-action ' + containerClass + '__archive'
          line.append(archiveButton)
        }
      }
      if (group.deletionPending) {
        const pending = document.createElement('span')
        pending.textContent = '待删除'
        line.append(pending)
      }
      for (const member of group.members) {
        const row = document.createElement('div')
        row.className = containerClass + '__member-row'
        const canRestore = member.archived && canUseSessionMenu && actions.openSessionMenu
        const title = member.archived ? member.title + ' · 已归档' : member.title
        const child = titleButton(row, title, (canRestore ? '会话操作 ' : '打开会话 ') + title, () => {
          if (canRestore) {
            const { left, bottom } = child.getBoundingClientRect()
            actions.openSessionMenu?.(member.sessionId, member.title, { x: left, y: bottom })
          } else if (!member.archived) actions.openSession(member.sessionId)
        })
        child.disabled = Boolean(group.deletionPending || member.unavailable || (member.archived && !canRestore))
        if (canRestore) child.setAttribute('aria-haspopup', 'menu')
        child.className = containerClass + '__member'
        if (!child.disabled && member.sessionId === activeMemberId) currentChild = child
        if (!group.deletionPending) showActivity(child, [member], member.activityAt)
        row.append(child)
        if (!child.disabled && (canUseSessionMenu || actions.deleteSession)) {
          const openMenu = (anchor: HTMLElement, point: MenuPoint) => member.archived
            ? actions.openSessionMenu?.(member.sessionId, member.title, point) === true
            : openMemberMenu(anchor, member.sessionId, member.title, point)
          const more = button('⋯', '更多操作 ' + member.title, () => {
            const { left, bottom } = more.getBoundingClientRect()
            openMenu(more, { x: left, y: bottom })
          })
          more.className = containerClass + '__icon ' + containerClass + '__quick-action'
          more.setAttribute('aria-haspopup', 'menu')
          bindMenu(child, point => openMenu(child, point))
          bindMenu(more, point => openMenu(more, point))
          row.append(more)
        }
        members.append(row)
      }
      updateExpansion()
      item.prepend(line)
      item.append(members)
      fragment.append(item)
    }
    element.replaceChildren(fragment)
    if (focus) {
      const target = Array.from<HTMLButtonElement>(element.querySelectorAll('[aria-label]')).find(
        target => target.getAttribute('aria-label') === focus)
      const focusTarget = target ?? (focus === retryLabel() ? element.querySelector('[data-dsh-workbench-nav]') : undefined)
        ?? element.parentElement?.querySelector(workspaceRow)
      focusTarget?.focus({ preventScroll: true })
    }
  }

  // DSH keeps a conversation mounted behind the workbench for its right sidebar.
  // Mask just its row, leaving the host's selection, retention and focus intact.
  // A subsequent explicit false from DSH takes precedence over our saved value.
  function releaseBackgroundRow(row: HTMLElement): void {
    if (row.getAttribute(backgroundSession) === row.getAttribute('data-row-key') && row.getAttribute('aria-selected') == null) {
      row.setAttribute('aria-selected', 'true')
    }
    row.removeAttribute(backgroundSession)
    backgroundRows.delete(row)
  }

  function reconcileSessionRows(grouped: Map<string, HTMLElement>): void {
    const pinned = new Set(actions.pinnedSessionIds?.() ?? [])
    const next = new Set<HTMLElement>()
    const overlay = actions.workbenchVisible?.()
    for (const row of backgroundRows) {
      if (!overlay || !row.isConnected || row.getAttribute('aria-selected') === 'false' ||
          row.getAttribute(backgroundSession) !== row.getAttribute('data-row-key')) releaseBackgroundRow(row)
    }
    for (const row of (tree?.querySelectorAll(sessionRow) ?? []) as Iterable<HTMLElement>) {
      if (row.closest(treeSelector) !== tree) continue
      const key = row.getAttribute('data-row-key')!
      if (overlay && row.getAttribute('aria-selected') === 'true') {
        row.setAttribute(backgroundSession, key)
        row.removeAttribute('aria-selected')
        backgroundRows.add(row)
      }
      const id = key.slice('session:'.length)
      const project = grouped.get(id)
      if (!project || pinned.has(id)) continue
      if (row.contains(document.activeElement)) project.focus({ preventScroll: true })
      row.setAttribute(groupedSession, '')
      next.add(row)
    }
    for (const row of hiddenRows) if (!next.has(row)) row.removeAttribute(groupedSession)
    hiddenRows.clear()
    for (const row of next) hiddenRows.add(row)
  }

  function reconcile(): void {
    if (!tree?.isConnected || lifetime.signal.aborted) return
    let rowsChanged = false
    const projects = new Set<string>()
    const seen = new Set<string>()
    const pinned = new Set(actions.pinnedSessionIds?.() ?? [])
    const grouped = new Map<string, HTMLElement>()
    const canOpen = actions.canOpenSession?.() ?? true
    const canOpenGroupMenu = actions.canOpenGroupMenu?.() ?? false
    const activeRunId = actions.activeRunId?.()
    const activeSessionId = actions.activeSessionId?.()
    const loadFeedback = loadState === 'failed' || loadState === 'stale' ? (activeRead ? 'retrying' : loadState) : undefined
    const sourceSessions = new Set(groups.map(group => group.sourceSessionId))
    const memberCounts = new Map<string, number>()
    for (const group of groups) {
      for (const member of group.members) {
        memberCounts.set(member.sessionId, (memberCounts.get(member.sessionId) ?? 0) + 1)
      }
    }
    for (const row of tree.querySelectorAll(workspaceRow)) {
      const header = workspaceHeader(tree, row)
      if (!header || projects.has(header.id)) continue
      const {anchor, section, id} = header
      const feedback = projects.size === 0 ? loadFeedback : undefined
      const projectGroups = groups.filter(group => group.workspaceId === id ||
        (!group.workspaceId && group.sourceCwd === actions.workspacePath?.(id)))
      if (!projectGroups.length && !feedback) continue
      const activeGroups = projectGroups.filter(group => !group.archivedAt || group.deletionPending)
      if (canOpen) {
        for (const group of activeGroups) {
          if (group.deletionPending) continue
          for (const member of group.members) {
            if (member.createdByWorkbench === true && !member.archived && !member.unavailable && !member.showSeparately &&
                !sourceSessions.has(member.sessionId) && memberCounts.get(member.sessionId) === 1) {
              grouped.set(member.sessionId, row)
            }
          }
        }
      }
      const visibleGroups = activeGroups.map(group => {
        let activityAt = timestamp(group.updatedAt) ?? timestamp(group.createdAt)
        const members = group.members.map(member => {
          const state = actions.sessionPresentation?.(member.sessionId, group.id)
          const available = !member.archived && !member.unavailable
          const memberActivityAt = timestamp(state?.updatedAt)
          if (available && memberActivityAt !== undefined && (activityAt === undefined || memberActivityAt > activityAt)) {
            activityAt = memberActivityAt
          }
          return { ...member,
            title: member.createdByWorkbench && state?.title ? state.title : member.title,
            activityAt: memberActivityAt,
            running: available && state?.running === true,
            completionUnread: available && state?.completionUnread === true,
            completionFailed: available && state?.completionFailed === true,
            pendingInteraction: available ? state?.pendingInteraction : undefined,
            runningSubagentIds: available ? state?.runningSubagentIds : undefined,
          }
        })
        return { ...group, members, activityAt }
      })
      const activeMemberId = activeSessionId && grouped.get(activeSessionId) === row &&
        !pinned.has(activeSessionId) ? activeSessionId : undefined
      if (!visibleGroups.length && !feedback) continue
      projects.add(id)
      visibleGroups.sort((a, b) => (b.activityAt ?? -Infinity) - (a.activityAt ?? -Infinity))

      // Nested projects have their own session lists. Keep each native wrapper
      // intact and skip rows already represented inside a workbench.
      const sessions = []
      for (const child of Array.from(section.children)) {
        if (child === anchor || child.getAttribute('role') === 'group') continue
        const native = child.matches(sessionRow) ? child : child.querySelector<HTMLElement>(sessionRow)
        if (!native) continue
        const sessionId = native.getAttribute('data-row-key')!.slice('session:'.length)
        if (!pinned.has(sessionId) && grouped.has(sessionId)) continue
        const updatedAt = timestamp(actions.sessionPresentation?.(sessionId)?.updatedAt)
        sessions.push({ child, time: pinned.has(sessionId) ? Infinity : updatedAt ?? Infinity })
      }

      let previous: Element = anchor
      let index = 0
      const entries: (SidebarGroup | undefined)[] = visibleGroups.slice()
      if (feedback) entries.unshift(undefined)
      for (const entry of entries) {
        if (entry) {
          while (index < sessions.length && sessions[index].time >= (entry.activityAt ?? -Infinity)) {
            previous = sessions[index++].child
          }
        }
        const key = JSON.stringify([id, entry?.id])
        seen.add(key)
        let view = views.get(key)
        if (!view) {
          const element = document.createElement('div')
          element.className = containerClass
          element.dataset.dshProjectWorkbenches = id
          element.setAttribute('role', 'group')
          view = { element, signature: '' }
          views.set(key, view)
        }
        const { element } = view
        if (previous.nextSibling !== element) {
          const focused = element.contains(document.activeElement) ? document.activeElement : undefined
          section.insertBefore(element, previous.nextSibling)
          focused?.focus({ preventScroll: true })
        }
        previous = element
        if (preservesRename(element)) continue
        const message = entry ? undefined : feedback
        // A timestamp change can move a row without replacing its focused controls.
        const content = entry && [entry.id, entry.title, entry.deletionPending, entry.activityAt !== undefined,
          entry.members.map(({activityAt, ...member}) => [member, activityAt !== undefined])]
        const signature = JSON.stringify([content, activeRunId, activeMemberId, canOpenGroupMenu,
          actions.canOpenSessionMenu?.(), editing?.id, editing?.saving, editing?.error, message, actions.language?.()])
        if (view.signature !== signature) {
          view.signature = signature
          draw(element, entry ? [entry] : [], activeRunId, activeMemberId, message)
          rowsChanged = true
        } else if (entry) {
          for (const time of element.querySelectorAll(`.${containerClass}__time`) as Iterable<HTMLElement>) {
            const id = time.dataset.memberId
            const at = id ? entry.members.find(member => member.sessionId === id)?.activityAt : entry.activityAt
            if (at === undefined || timestamp(time.getAttribute('datetime') ?? undefined) === at) continue
            time.setAttribute('datetime', new Date(at).toISOString())
            updateTimeLabel(time, Date.now())
          }
        }
      }
    }
    for (const [id, view] of views) {
      if (seen.has(id) || preservesRename(view.element)) continue
      if (view.element.contains(document.activeElement)) {
        view.element.parentElement?.querySelector(workspaceRow)?.focus({ preventScroll: true })
      }
      view.element.remove()
      views.delete(id)
      rowsChanged = true
    }
    reconcileSessionRows(grouped)
    if (rowsChanged) actions.renderStatusDots?.(Array.from(views.values()).flatMap(({ element }) =>
      Array.from<HTMLElement>(element.querySelectorAll('[data-dsh-workbench-status] .' + containerClass + '__status'))))
  }

  function scheduleDraw(): void {
    if (scheduled || lifetime.signal.aborted) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; reconcile() })
  }

  const treeObserver = new G.MutationObserver((records: any[]) => {
    if (records.some(record => !record.target.closest?.('.' + containerClass))) scheduleDraw()
  })
  function bindTree(): void {
    if (lifetime.signal.aborted || tree?.isConnected) return
    treeObserver.disconnect()
    unbindNavigation?.()
    for (const row of backgroundRows) releaseBackgroundRow(row)
    for (const row of hiddenRows) row.removeAttribute(groupedSession)
    hiddenRows.clear()
    tree = document.querySelector(workspaceRow)?.closest(treeSelector)
    if (!tree) return
    unbindNavigation = bindWorkbenchSidebarNavigation(tree)
    treeObserver.observe(tree, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded', 'aria-selected', 'data-row-key'] })
    scheduleDraw()
  }
  const bodyObserver = new G.MutationObserver(bindTree)
  bodyObserver.observe(document.body, { subtree: true, childList: true })
  bindTree()

  async function readGroups(): Promise<void> {
    const controller = new AbortController()
    activeRead = controller
    const revision = mutationRevision
    const timeout = setTimeout(() => controller.abort(), GROUP_LIST_TIMEOUT_MS)
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    let redraw = loadState === 'failed' || loadState === 'stale'
    if (redraw) scheduleDraw()
    try {
      const value = await Promise.race([actions.loadGroups(controller.signal), cancelled])
      if (lifetime.signal.aborted || controller.signal.aborted || revision !== mutationRevision) return
      groups = value.slice().sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      loadState = 'ready'
      actions.onGroupsLoaded?.()
      redraw = true
    } catch {
      if (lifetime.signal.aborted || revision !== mutationRevision) return
      loadState = loadState === 'ready' || loadState === 'stale' ? 'stale' : 'failed'
      redraw = true
    } finally {
      clearTimeout(timeout)
      activeRead = undefined
      if (redraw) scheduleDraw()
      if (requested) refresh()
    }
  }

  function refresh(): void {
    if (lifetime.signal.aborted) return
    requested = true
    if (activeRead || timer) return
    timer = setTimeout(() => {
      timer = undefined
      requested = false
      void readGroups()
    }, 120)
  }
  refresh()
  const timeRefresh = G.setInterval?.(() => {
    if (document.hidden) return
    const now = Date.now()
    for (const { element } of views.values()) {
      for (const label of element.querySelectorAll(`.${containerClass}__time`) as Iterable<HTMLElement>) updateTimeLabel(label, now)
    }
  }, 30_000)
  // The state file can change outside this UI (another host instance or a recovered backup).
  // Refresh on focus and periodically so a stale group row cannot outlive its run record.
  const onForeground = () => { if (!document.hidden) refresh() }
  const onVisibility = () => { if (!document.hidden) refresh() }
  G.addEventListener?.('focus', onForeground)
  document.addEventListener?.('visibilitychange', onVisibility)
  const listRefresh = G.setInterval?.(() => { if (!document.hidden) refresh() }, 60_000)
  const isMounted = () => !lifetime.signal.aborted && Boolean(tree?.isConnected && tree.querySelector(workspaceRow))
  return { isMounted, refresh, refreshSessionPresentation: scheduleDraw, group, ownsSession, rename, archive, dispose() {
    lifetime.abort()
    activeRead?.abort()
    clearTimeout(timer)
    G.clearInterval?.(timeRefresh)
    G.clearInterval?.(listRefresh)
    G.removeEventListener?.('focus', onForeground)
    document.removeEventListener?.('visibilitychange', onVisibility)
    memberMenu?.remove()
    editing = undefined
    treeObserver.disconnect()
    unbindNavigation?.()
    bodyObserver.disconnect()
    for (const row of backgroundRows) releaseBackgroundRow(row)
    for (const row of hiddenRows) row.removeAttribute(groupedSession)
    hiddenRows.clear()
    for (const view of views.values()) view.element.remove()
    views.clear()
  } }
}
