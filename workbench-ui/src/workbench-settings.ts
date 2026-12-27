import type { ComparisonModel, ComparisonPrepare, ComparisonPreset, ComparisonSettings, ComparisonSlot } from '../../workbench-core/src/comparison-types.js'
import { comparisonPreferences, defaultWorktreePreferences } from '../../workbench-core/src/comparison-settings.js'
import type { LayoutPresetId } from '../../workbench-core/src/layout.js'
import { blankSlot, cls, modelKey, modelLabel, mp, startupLayout, type DefaultLayout, type ReactHost, type SettingsPage } from './comparison-client-helpers.js'
import { layoutIcon } from './layout-icons.js'
import { PRESETS } from './layout-ui.js'
import { createSettingsOverlay } from './settings-overlay.js'
import { createStateMaintenanceSections } from './state-maintenance-settings.js'
import { createWebChatSitesEditor, readWebChatSettings, saveWebChatSites, type WebChatSite } from './web-chat-settings.js'

interface SettingsControls {
  HostDiagnostics?: () => any
  Button?: any
  Modal?: any
  call<T>(operation: string, payload: object): Promise<T>
  clientRequestId(): string
  directoryPicker?(): (() => Promise<string | undefined>) | undefined
  pickDirectory(update: (path: string) => void, onError: (failure: unknown) => void): void
  input(label: string, value: string, change: (value: string) => void, props?: Record<string, unknown>): any
  select(label: string, value: string, change: (value: string) => void, options: readonly any[], disabled?: boolean): any
  option(value: string, title: string, disabled?: boolean): any
  iconButton(label: string, onClick: () => void, content: any, props?: Record<string, unknown>): any
  toolIcon(path: string): any
  dialogButton(label: string, onClick: () => void, disabled: boolean, primary?: boolean): any
  explicitWorkbenchActions?: boolean
  proactiveByDefault: boolean
  directAgentLayout: boolean
  agentModelFallback: boolean
  webSettingsInWorkbench: boolean
  keepOtherWindowsOnAdoption: boolean
}

interface WorkbenchSettingsContext {
  settings: ComparisonSettings | null
  availableModels: ComparisonPrepare['models']
  sourceModel?: ComparisonModel
  defaultLayout: DefaultLayout
  working: boolean
  busy: {current: boolean}
  showWebSettings: boolean
  mutate(operation: () => Promise<void>): Promise<void>
  setSettings(settings: ComparisonSettings): void
  onOpen(): void
  onSave(settings: ComparisonSettings): void
  onWebSitesSaved?(sites: readonly WebChatSite[]): void
}

/** Owns settings editing, dirty-state checks, and saving for the workbench. */
export function createWorkbenchSettings(React: ReactHost, {
  Button, Modal, HostDiagnostics, call, clientRequestId, directoryPicker, pickDirectory, input, select, option, iconButton, toolIcon, dialogButton,
  explicitWorkbenchActions, webSettingsInWorkbench, keepOtherWindowsOnAdoption, proactiveByDefault, directAgentLayout, agentModelFallback,
}: SettingsControls) {
  const h = React.createElement
  const SettingsOverlay = createSettingsOverlay(React, Modal)
  const WebChatSitesEditor = createWebChatSitesEditor(React)
  const {StateBackupSection, StateHealthSection} = createStateMaintenanceSections(React, call, dialogButton)
  const errorText = (failure: unknown) => failure instanceof Error ? failure.message : String(failure)

  return function useWorkbenchSettings({
    settings, availableModels, sourceModel, defaultLayout, working, busy, showWebSettings,
    mutate, setSettings, onOpen, onSave, onWebSitesSaved,
  }: WorkbenchSettingsContext) {
    const [settingsDraft, setSettingsDraft] = React.useState<ComparisonSettings | null>(null)
    const [settingsSites, setSettingsSites] = React.useState<WebChatSite[]>([])
    const settingsBaseline = React.useRef('')
    const sitesBaseline = React.useRef('')
    const [discardSettings, setDiscardSettings] = React.useState(false)
    const [worktreeNamingOpen, setWorktreeNamingOpen] = React.useState(false)
    const [editingTaskPreset, setEditingTaskPreset] = React.useState(false)
    const presetSettingsSection = React.useRef<HTMLElement | null>(null)
    const [settingsPage, setSettingsPage] = React.useState<SettingsPage>('workbench')
    const [settingsLayout, setSettingsLayout] = React.useState<LayoutPresetId>('dual')
    const [editedPresetId, setEditedPresetId] = React.useState('')
    const [settingsError, setSettingsError] = React.useState('')
    const [websiteError, setWebsiteError] = React.useState('')
    const [directoryCheck, setDirectoryCheck] = React.useState<{ label: string; path: string } | null>(null)
    React.useEffect(() => {
      if (settingsPage === 'agent' && editingTaskPreset) presetSettingsSection.current?.scrollIntoView?.({ block: 'start' })
    }, [settingsPage, editingTaskPreset])

    function openSettings(page: SettingsPage = 'workbench'): void {
      if (!settings || busy.current) return
      onOpen()
      setSettingsError('')
      setWebsiteError('')
      setDiscardSettings(false)
      setEditingTaskPreset(false)
      setDirectoryCheck(null)
      setWorktreeNamingOpen(false)
      setSettingsPage(page)
      setSettingsLayout(startupLayout(defaultLayout))
      void mutate(async () => {
        const saved = await call<ComparisonSettings>('settings.get', {})
        const preferences = comparisonPreferences(saved, true)
        setSettings(saved)
        const draft = { ...saved, ...preferences, standaloneWorktree: saved.standaloneWorktree }
        const sites = readWebChatSettings().sites
        settingsBaseline.current = JSON.stringify(draft)
        sitesBaseline.current = JSON.stringify(sites)
        setSettingsSites(sites)
        setSettingsDraft(draft)
        setEditedPresetId(saved.presets.find(preset => preset.id === preferences.taskPresetId)?.id ?? saved.presets[0]?.id ?? '')
      })
    }

    function patchSettings(change: Partial<ComparisonSettings>): void {
      setSettingsDraft((previous) => previous && { ...previous, ...change })
      setSettingsError('')
    }

    function changeLayoutModel(preset: LayoutPresetId, index: number, model: ComparisonModel | null): void {
      setSettingsDraft(previous => {
        if (!previous) return previous
        const count = PRESETS.find(option => option.id === preset)!.count
        const models = previous.layoutModels?.[preset] ?? []
        return { ...previous, layoutModels: { ...previous.layoutModels,
          [preset]: Array.from({ length: count }, (_, slot) => slot === index ? model : models[slot] ?? null) } }
      })
      setSettingsError('')
    }

    function patchPreset(id: string, change: Partial<ComparisonPreset>): void {
      setSettingsDraft((previous) => previous && { ...previous,
        presets: previous.presets.map((preset) => preset.id === id ? { ...preset, ...change } : preset) })
      setSettingsError('')
    }

    function addPreset(draft: ComparisonSettings, from?: ComparisonPreset): void {
      const id = clientRequestId()
      const names = new Set(draft.presets.map(({ name }) => name))
      const base = from ? from.name + ' 副本' : '新预设'
      let name = base
      for (let index = 2; names.has(name); index++) name = base + ' ' + index
      patchSettings({ ...(!comparisonPreferences(draft).taskPresetId
        ? { taskPresetId: id, defaultPresetId: id, taskWindowCount: undefined } : {}),
        presets: [...draft.presets, { id, name, mode: from?.mode ?? 'trial',
        slots: from?.slots.map((slot) => ({ ...slot, model: { ...slot.model } }))
          ?? Array.from({ length: comparisonPreferences(draft).taskWindowCount - 1 }, (_, index) => blankSlot(index)),
        testCommand: from?.testCommand ?? '' }] })
      setEditedPresetId(id)
    }

    function deletePreset(draft: ComparisonSettings, preset: ComparisonPreset): void {
      const presets = draft.presets.filter(({ id }) => id !== preset.id)
      const preferences = comparisonPreferences(draft)
      const taskPresetId = preferences.taskPresetId === preset.id ? '' : preferences.taskPresetId
      patchSettings({ presets, taskPresetId, defaultPresetId: taskPresetId,
        standalonePresetId: preferences.standalonePresetId === preset.id ? '' : preferences.standalonePresetId })
      setEditedPresetId(presets[0]?.id ?? '')
    }

    async function validateDirectory(path: string): Promise<string> {
      return call<string>('worktree.directory.check', {path})
    }

    function checkSettingsDirectory(label: string, path: string, update: (path: string) => void): void {
      if (!path.trim()) return
      void mutate(async () => {
        try {
          const resolved = await validateDirectory(path.trim())
          update(resolved)
          setDirectoryCheck({ label, path: resolved })
        } catch (failure) {
          setDirectoryCheck(null)
          setSettingsError(errorText(failure))
        }
      })
    }

    function closeSettings(): void {
      if (working) return
      if (settingsDraft && (JSON.stringify(settingsDraft) !== settingsBaseline.current || JSON.stringify(settingsSites) !== sitesBaseline.current)) {
        setDiscardSettings(true)
      } else setSettingsDraft(null)
    }

    function saveWebsiteSettings(draft: ComparisonSettings): void {
      try {
        const { sites } = saveWebChatSites(settingsSites)
        onWebSitesSaved?.(sites)
        sitesBaseline.current = JSON.stringify(sites)
        setSettingsSites(sites)
        setWebsiteError('')
        setDiscardSettings(false)
        if (JSON.stringify(draft) === settingsBaseline.current) setSettingsDraft(null)
      } catch (failure) {
        setWebsiteError(errorText(failure))
      }
    }

    function saveSettings(draft: ComparisonSettings): void {
      void mutate(async () => {
        try {
          const preferences = comparisonPreferences(draft, true)
          const presets = draft.presets.map((preset) => ({ ...preset, name: preset.name.trim(), testCommand: preset.testCommand?.trim() ?? '',
            slots: preset.slots.map((slot) => ({ ...slot, title: slot.title.trim(), instruction: slot.instruction.trim() })) }))
          for (const preset of presets) {
            if (!preset.name || preset.slots.some((slot) => !slot.title || !slot.model.provider || !slot.model.model)) {
              setSettingsPage('agent')
              setEditedPresetId(preset.id)
              setEditingTaskPreset(true)
              throw new Error('请填写预设和窗口名称，并为每个窗口选择模型。')
            }
          }
          if (draft.automatic === 'proactive' && !preferences.taskPresetId && !agentModelFallback) {
            setSettingsPage('agent')
            throw new Error('允许 Agent 主动发起前，请先选择默认外援预设。')
          }
          const worktree = preferences.worktree
          let directory = worktree.directory?.trim()
          if (worktree.location === 'custom' && (settings?.worktree?.location !== 'custom' || settings.worktree.directory !== directory)) {
            try {
              if (!directory) throw new Error('请选择工作树目录。')
              directory = await validateDirectory(directory)
            } catch (failure) {
              setSettingsPage('worktree')
              throw failure
            }
          }
          const layoutModelChanges = PRESETS.flatMap(({ id, count }) => Array.from({ length: count }, (_, index) => {
            const before = settings?.layoutModels?.[id]?.[index] ?? null
            const model = draft.layoutModels?.[id]?.[index] ?? null
            return JSON.stringify(before) === JSON.stringify(model) ? [] : [{ layout: id, index, model }]
          }).flat())
          const saved = await call<ComparisonSettings>('settings.save', { settings: { ...draft, ...preferences, presets,
            defaultPresetId: preferences.taskPresetId,
            taskWindowCount: draft.taskWindowCount, standaloneWorktree: draft.standaloneWorktree,
            worktree: { ...worktree, directory, nameTemplate: worktree.nameTemplate.trim(), branchPrefix: worktree.branchPrefix.trim() } }, layoutModelChanges })
          setSettings(saved)
          const savedDraft = { ...saved, ...comparisonPreferences(saved, true), standaloneWorktree: saved.standaloneWorktree }
          settingsBaseline.current = JSON.stringify(savedDraft)
          setSettingsError('')
          setDiscardSettings(false)
          setSettingsDraft(JSON.stringify(settingsSites) === sitesBaseline.current ? null : savedDraft)
          onSave(saved)
        } catch (failure) {
          setSettingsError(errorText(failure))
        }
      })
    }

    function chooseDirectory(update: (path: string) => void): void {
      pickDirectory(update, failure => setSettingsError(errorText(failure)))
    }

    function presetSlotFields(slot: ComparisonSlot, index: number, change: (change: Partial<ComparisonSlot>) => void): any {
      const number = index + 1
      const selectedModel = modelKey(slot.model)
      const modelAvailable = availableModels.some((model) => modelKey(model) === selectedModel)
      const field = (label: string, control: any, wide = false) =>
        h('label', { className: wide ? cls('settings-wide') : undefined }, label, control)
      return h('fieldset', { className: cls('slot'), key: number, disabled: working },
        h('legend', null, `外援 ${number}`),
        field('名称', input(`窗口 ${number} 名称`, slot.title, (title) => change({ title }), { required: true })),
        field('模型', select(`窗口 ${number} 模型`, modelAvailable ? selectedModel : '', (value) => {
          const model = availableModels.find((entry) => modelKey(entry) === value)
          if (model) change({ model })
        }, [option('', slot.model.model ? modelLabel(slot.model) + ' · 不可用' : '选择模型', true),
          ...availableModels.map((model) => option(modelKey(model), model.name ? `${model.name} · ${modelLabel(model)}` : modelLabel(model)))], working)),
        field('分工（可选）', input(`窗口 ${number} 分工`, slot.instruction, (instruction) => change({ instruction })), true),
        !modelAvailable && slot.model.model && h('small', { className: cls('slot-note') }, '启动前请选择可用模型。'))
    }

    function settingsPanel(draft: ComparisonSettings): any {
      const preferences = comparisonPreferences(draft, true)
      const worktree = preferences.worktree
      const edited = draft.presets.find((preset) => preset.id === editedPresetId)
      const taskPreset = draft.presets.find(preset => preset.id === preferences.taskPresetId)
      const presetOptions = draft.presets.map((preset) => option(preset.id, preset.name || '未命名预设'))
      const settingsTabs: [SettingsPage, string][] = [['workbench', '窗口与模型'], ['agent', '外援发起与预设'],
        ['worktree', '工作树与分支']]
      if (showWebSettings && webSettingsInWorkbench) settingsTabs.push(['web', '网页对话'])
      settingsTabs.push(['recovery', '备份与恢复'])
      function button(label: string, onClick: () => void, props: Record<string, unknown> = {}, content: any = label): any {
        const primary = String(props.className ?? '').includes(mp('button--primary'))
        return Button ? h(Button, { type: 'button', size: 'sm', variant: primary ? 'primary' : label === '取消' ? 'outline' : 'ghost', onClick,
          ...props, className: cls('settings-button') }, content)
          : h('button', { type: 'button', onClick, className: mp('button'), ...props }, content)
      }
      function worktreeChange(value: Partial<typeof worktree>): void {
        setSettingsDraft((previous) => previous && { ...previous, worktree: { ...comparisonPreferences(previous).worktree, ...value } })
        setSettingsError('')
      }
      function directoryField(label: string, path: string, update: (path: string) => void): any {
        return h('div', { className: cls('settings-directory') },
          h('label', null, label, input(label, path, (value) => { setDirectoryCheck(null); update(value) },
            { disabled: working, autoComplete: 'off', spellCheck: false })),
          h('div', { className: mp('actions') },
            directoryPicker?.() && button('选择目录', () => chooseDirectory((value) => {
              update(value)
              checkSettingsDirectory(label, value, update)
            }), { disabled: working, 'aria-label': `选择${label}` }),
            directoryCheck?.label === label && directoryCheck.path === path && h('span', { role: 'status' }, '目录可用')))
      }
      function row(label: string, control: any, note?: string): any {
        return h('label', { className: cls('settings-row') }, h('span', null, label,
          note && h('small', { className: cls('settings-note') }, note)), control)
      }
      function checkbox(label: string, checked: boolean, change: (checked: boolean) => void): any {
        return h('label', { className: cls('check') }, h('input', { type: 'checkbox', checked, disabled: working,
          onChange: (event: any) => change(event.currentTarget.checked) }), label)
      }
      function section(title: string | { label: string; action: any }, ...fields: any[]): any {
        const label = typeof title === 'string' ? title : title.label
        const heading = h('h3', { className: cls('settings-section-title') }, label)
        return h('section', { className: cls('settings-section'), 'aria-label': label },
          typeof title === 'string' ? heading : h('div', { className: cls('settings-section-heading') }, heading, title.action),
          h('div', { className: cls('settings-group') }, ...fields))
      }

      function workbenchSettings(): any {
        const modelCount = PRESETS.find(preset => preset.id === settingsLayout)!.count
        return [
          section('新建工作台',
            !explicitWorkbenchActions && row('打开工作台时',
              select('打开工作台时', preferences.startupBehavior,
                value => patchSettings({ startupBehavior: value as ComparisonSettings['startupBehavior'] }),
                [option('preset', '新建工作台'), option('resume', '回到上次的工作台')], working)),
            row('默认布局', select('默认布局', startupLayout(preferences.defaultLayout),
              value => patchSettings({ defaultLayout: value as LayoutPresetId }),
              PRESETS.map(preset => option(preset.id, preset.label)), working),
              '每个项目会记住上次的布局。')),
          section('各布局的默认模型',
            h('div', { className: cls('settings-model-controls') + ' ' + cls('settings-wide') },
              h('div', { role: 'group', 'aria-label': '配置布局', className: mp('layout') }, ...PRESETS.map(preset =>
                iconButton(`${preset.label}模型`, () => setSettingsLayout(preset.id), layoutIcon(h, preset.id), {
                  key: preset.id, 'aria-pressed': settingsLayout === preset.id, disabled: working,
                }))),
              h('small', { className: cls('settings-note') }, '在聊天框选择的模型会按布局记住。')),
            ...Array.from({ length: modelCount }, (_, index) => {
              const model = preferences.layoutModels[settingsLayout]?.[index]
              const label = `窗口 ${index + 1} 默认模型`
              const key = model ? modelKey(model) : ''
              const unavailable = model && !availableModels.some(entry => modelKey(entry) === key)
              return h('div', { key: index }, row(`窗口 ${index + 1}`, select(label, key, value =>
                changeLayoutModel(settingsLayout, index, availableModels.find(entry => modelKey(entry) === value) ?? null),
                [option('', '留空'), ...(unavailable ? [option(key, modelLabel(model) + ' · 不可用', true)] : []),
                  ...availableModels.map(entry => option(modelKey(entry), entry.name || modelLabel(entry)))], working)))
            })),
        ]
      }

      function agentSettings(): any {
        return section('发起权限',
            proactiveByDefault ? row('允许 Agent 自主请外援',
              h('input', {type: 'checkbox', role: 'switch', className: cls('agent-switch'),
                'aria-label': '允许 Agent 自主请外援', checked: draft.automatic !== 'manual',
                'aria-checked': draft.automatic !== 'manual', disabled: working,
                onChange: (event: any) => patchSettings({automatic: event.currentTarget.checked ? 'proactive' : 'manual'})}),
              'Agent 根据任务需要和调用成本，自行决定是否请外援及窗口数量。关闭后只能手动发起。')
            : row('Agent 发起', select('Agent 发起', draft.automatic,
              value => patchSettings({ automatic: value as ComparisonSettings['automatic'] }),
              [option('manual', '仅手动'), option('explicit', '按明确要求'), option('proactive', '允许主动发起')], working),
              '设置 Agent 何时可以自动打开外援窗口。'),
            !directAgentLayout && draft.automatic !== 'manual' && row('Agent 发起时',
              select('Agent 发起时', preferences.agentAutoLayout === 'ask' ? 'ask' : 'direct',
                value => patchSettings({ agentAutoLayout: value === 'direct' ? 'direct' : 'ask' }),
                [option('ask', '先确认窗口数'), option('direct', '直接开始')], working)),
            draft.automatic === 'proactive' && !taskPreset && h('p', { className: cls('settings-note') },
              agentModelFallback ? '未选预设时，外援沿用主线模型。' : '允许主动发起前，请先选择默认外援预设。'))
      }

      function presetSettings(): any {
        const manage = button(editingTaskPreset ? '收起预设编辑' : draft.presets.length ? '管理预设' : '新建预设', () => {
          if (!editingTaskPreset && !draft.presets.length) addPreset(draft)
          setEditingTaskPreset(!editingTaskPreset)
        }, { disabled: working, 'aria-expanded': editingTaskPreset })
        return h('div', { className: cls('settings-preset-section'), ref: presetSettingsSection },
          section({ label: '外援预设', action: manage },
            row('默认外援预设', select('默认外援预设', preferences.taskPresetId,
              taskPresetId => patchSettings({ taskPresetId, defaultPresetId: taskPresetId,
                taskWindowCount: undefined }),
              [option('', '使用默认窗数'), ...presetOptions], working)),
            !taskPreset && row('首次打开的窗口数',
              select('首次打开的窗口数', String(preferences.taskWindowCount),
                value => patchSettings({ taskWindowCount: Number(value) }),
                [2, 3, 4, 5, 6].map(count => option(String(count), `${count} 个，含主线`)), working)),
            h('p', { className: cls('settings-note') + ' ' + cls('settings-wide') },
              '从已有会话请外援时，原会话保留在第一窗；手动打开沿用上次的窗数。')),
          editingTaskPreset && section('预设编辑',
            h('div', { className: cls('settings-preset-toolbar') },
              edited && h('label', null, '编辑预设', select('编辑预设', edited.id, setEditedPresetId, presetOptions, working)),
              button('新增预设', () => addPreset(draft), { disabled: working }),
              edited && button('复制预设', () => addPreset(draft, edited), { disabled: working }),
              edited && button('删除预设', () => deletePreset(draft, edited),
                { disabled: working, title: '删除预设，保留已创建的会话' })),
            edited && h('div', { className: cls('settings-preset') },
              row('预设名称', input('预设名称', edited.name, name => patchPreset(edited.id, { name }), { disabled: working })),
              row('窗口总数', select('预设窗口数量', String(edited.slots.length),
                value => patchPreset(edited.id, { slots: Array.from({ length: Number(value) },
                  (_, index) => edited.slots[index] ?? blankSlot(index, sourceModel)) }),
                [1, 2, 3, 4, 5].map(count => option(String(count), `${count + 1} 个，含主线`)), working)),
              ...edited.slots.map((slot, index) => presetSlotFields(slot, index, change => patchPreset(edited.id,
                { slots: edited.slots.map((entry, position) => index === position ? { ...entry, ...change } : entry) }))),
              row('验收命令（可选）', input('预设验收命令', edited.testCommand ?? '',
                value => patchPreset(edited.id, { testCommand: value }), { disabled: working })))))
      }

      function worktreeSettings(): any {
        const prefix = worktree.branchPrefix.trim()
        const example = prefix && prefix + (prefix.endsWith('/') ? '' : '-') + '5f8a2c-1'
        return [
          section('存放位置',
            row('工作树位置', select('工作树位置', worktree.location,
              value => worktreeChange({ location: value as typeof worktree.location }),
              [option('managed', '插件管理目录'), option('adjacent', '项目同级目录'), option('custom', '自定义目录')], working)),
            worktree.location === 'custom' && directoryField('工作树目录', worktree.directory ?? '',
              directory => worktreeChange({ directory })),
            h('p', { className: cls('settings-note') },
              '这些设置只影响新建工作台，已有工作台沿用原配置。')),
          section('命名规则',
            row('Git 分支前缀', input('Git 分支前缀', worktree.branchPrefix,
              branchPrefix => worktreeChange({ branchPrefix }), { disabled: working, spellCheck: false })),
            example && h('small', { className: cls('settings-note') }, '分支名示例 ', h('code', null, example)),
            h('details', { open: worktreeNamingOpen, className: cls('settings-wide'),
              onToggle: (event: any) => setWorktreeNamingOpen(event.currentTarget.open) },
              h('summary', null, '自定义命名'),
              row('目录名称模板', input('目录名称模板', worktree.nameTemplate,
                nameTemplate => worktreeChange({ nameTemplate }), { disabled: working, spellCheck: false }),
                '{project}、{window}、{date}。自动追加唯一后缀。')),
            h('div', { className: cls('settings-wide') },
              button('恢复默认', () => { patchSettings({ worktree: { ...defaultWorktreePreferences } }); setDirectoryCheck(null) },
                { disabled: working }))),
          ...(!explicitWorkbenchActions ? collaborationSettings() : []),
          h(StateHealthSection, {key: 'state-health'}),
        ]
      }

      function collaborationSettings(): any {
        return [
          !keepOtherWindowsOnAdoption && section('采纳结果后',
            h('div', { className: cls('settings-checks') + ' ' + cls('settings-wide') },
              checkbox('采纳后取消其他窗口的待发广播', draft.stopOthersOnSelect, stopOthersOnSelect => patchSettings({ stopOthersOnSelect }))),
            h('small', { className: cls('settings-note') + ' ' + cls('settings-wide') }, '已开始的回复会继续运行。')),
          section('工作树清理',
            checkbox('完成后提醒清理未采纳的工作树', preferences.remindWorktreeCleanup, remindWorktreeCleanup => patchSettings({ remindWorktreeCleanup })),
            h('small', { className: cls('settings-note') + ' ' + cls('settings-wide') },
              '采纳时可以选择要清理的工作树和分支。')),
        ]
      }

      const pages = {
        workbench: workbenchSettings,
        agent: () => [agentSettings(), presetSettings()],
        worktree: worktreeSettings,
        recovery: () => [h(StateBackupSection, {key: 'backups',
          unsaved: JSON.stringify(draft) !== settingsBaseline.current || JSON.stringify(settingsSites) !== sitesBaseline.current,
        }), HostDiagnostics && section('宿主接口检查', h(HostDiagnostics, {}))],
        web: () => h(WebChatSitesEditor, {
          value: settingsSites,
          onChange: (sites: WebChatSite[]) => {
            setSettingsSites(sites)
            setWebsiteError('')
            setDiscardSettings(false)
          },
        }),
      }
      const websitePage = settingsPage === 'web'
      const saveError = websitePage ? websiteError : settingsError
      return h(SettingsOverlay, { onClose: closeSettings },
      h('section', { className: cls('settings') + ' ' + cls('settings--rail'), 'aria-label': '对比设置' },
        h('header', { className: cls('settings-heading') }, h('h2', null, '请外援设置'),
          iconButton('关闭设置', closeSettings, toolIcon('m6 6 12 12M18 6 6 18'), { disabled: working })),
        h('div', { className: cls('settings-body') },
          h('nav', { className: cls('settings-navigation'), 'aria-label': '设置分类' },
            ...settingsTabs.map(([id, label]) => button(label, () => { setSettingsPage(id); setDiscardSettings(false) }, {
              key: id, disabled: working, 'aria-current': settingsPage === id ? 'page' : undefined,
            }))),
          h('div', { key: settingsPage, className: cls('settings-fields') }, pages[settingsPage]())),
        h('div', { className: cls('settings-actions') },
          saveError && h('span', { className: mp('alert'), role: 'alert' }, saveError),
          discardSettings && h('span', { role: 'alert' }, '有未保存的修改。'),
          discardSettings ? button('放弃修改', () => setSettingsDraft(null), { disabled: working })
            : button('取消', closeSettings, { disabled: working }),
          discardSettings && button('继续编辑', () => setDiscardSettings(false), { disabled: working }),
          settingsPage !== 'recovery' && button(websitePage ? '保存网站' : working ? '保存中…' : '保存设置',
            () => websitePage ? saveWebsiteSettings(draft) : saveSettings(draft),
            { disabled: working, className: mp('button') + ' ' + mp('button--primary') }))))
    }

    return {
      settingsOpen: Boolean(settingsDraft),
      openSettings, closeSettings,
      dismissSettings: () => setSettingsDraft(null),
      syncStandaloneDirectory: (standaloneCwd: string) =>
        setSettingsDraft(previous => previous && {...previous, standaloneCwd}),
      renderSettings: () => settingsDraft && settingsPanel(settingsDraft),
      renderRecovery: () => h(StateBackupSection, {unsaved: false}),
    }
  }
}
