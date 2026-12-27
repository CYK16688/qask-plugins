import { G, cls, mp, type ReactHost } from './comparison-client-helpers.js'

type StateBackups = {revision: string; recovery?: 'missing' | 'damaged' | 'restart'; backups: Array<{
  id: string; createdAt: string; size: number; runs: number; digest: string; beforeRestore: boolean; includesHostRecords?: true
  legacyUnbound?: true
}>}
type WorktreeRecord = {id: string; path: string; title?: string; branch?: string}
type StateHealthInfo = {token: string; orphanProjectWorktrees: WorktreeRecord[]; orphanReleasedCheckouts: WorktreeRecord[]}

export function createStateMaintenanceSections(
  React: ReactHost,
  call: <T>(operation: string, payload: object) => Promise<T>,
  dialogButton: (label: string, onClick: () => void, disabled: boolean, primary?: boolean) => any,
) {
  const h = React.createElement
  const errorText = (failure: unknown) => failure instanceof Error ? failure.message : String(failure)

  function StateBackupSection({unsaved}: {unsaved: boolean}): any {
    const [preview, setPreview] = React.useState<StateBackups | undefined>(undefined)
    const [refresh, setRefresh] = React.useState(0)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [confirm, setConfirm] = React.useState(false)
    const [restartRequired, setRestartRequired] = React.useState(false)
    const [selectedId, setSelectedId] = React.useState('')
    React.useEffect(() => {
      let cancelled = false
      void call<StateBackups>('state.backups', {}).then(value => {
        if (cancelled) return
        setPreview(value)
        setSelectedId(previous => value.backups.some(item => item.id === previous) ? previous : value.backups[0]?.id ?? '')
      }).catch(failure => { if (!cancelled) setError(errorText(failure)) })
      return () => { cancelled = true }
    }, [refresh])
    const backups = preview?.backups.filter(item => preview.recovery !== 'missing' || item.includesHostRecords)
    const selected = backups?.find(item => item.id === selectedId) ?? backups?.[0]
    const restoreBlocked = unsaved || preview?.recovery === 'damaged'
    function reloadBackups(): void {
      setError('')
      setPreview(undefined)
      setConfirm(false)
      setRefresh(value => value + 1)
    }
    async function restore(): Promise<void> {
      if (!confirm || !preview || !selected || busy || restoreBlocked || restartRequired) return
      setBusy(true)
      setError('')
      try {
        const result = await call<{restored: true; runs: number; restartRequired?: true}>('state.restore', {
          backupId: selected.id, expectedRevision: preview.revision, digest: selected.digest,
          ...(selected.legacyUnbound ? {confirmLegacyScope: true} : {}),
        })
        setConfirm(false)
        if (result.restartRequired) setRestartRequired(true)
        else if (G.location?.reload) G.location.reload()
        else {
          reloadBackups()
          setError(`已恢复 ${result.runs} 个工作台，请重新打开工作台。`)
        }
      } catch (failure) {
        setConfirm(false)
        setPreview(undefined)
        setError(errorText(failure))
      } finally { setBusy(false) }
    }
    if (restartRequired || preview?.recovery === 'restart') return h('p', {className: cls('settings-section'), role: 'status'},
      '已恢复工作台存储。请重启宿主以继续。')
    return h('section', {className: cls('settings-section'), 'aria-label': '数据备份'},
      h('h3', {className: cls('settings-section-title')}, '数据备份'),
      h('p', {className: cls('settings-note')}, '保留最近 8 份工作台状态副本。'),
      preview?.recovery === 'missing' && h('p', {className: cls('settings-note')},
        '工作台存储缺失。请选择包含宿主记录的备份，恢复后重启宿主。'),
      preview?.recovery === 'damaged' && h('p', {className: cls('settings-note')},
        '宿主无法读取工作台存储。请先保留损坏的存储文件，按手册处理后重启宿主，再继续恢复。'),
      !backups && !error && h('p', {className: cls('settings-note')}, '正在读取备份…'),
      backups && backups.length > 0 && h('div', {className: cls('settings-group')},
        h('label', null, '备份版本',
          h('select', {className: mp('field'), value: selected?.id ?? '', disabled: busy,
            onChange: (event: any) => { setSelectedId(event.currentTarget.value); setConfirm(false) } },
            ...backups.map(item => {
              const time = new Date(item.createdAt).toLocaleString()
              return h('option', {key: item.id, value: item.id}, item.beforeRestore ? `${time}（恢复前的副本）` : time)
            })))),
      selected && h('p', {className: cls('settings-note')},
        `备份：${new Date(selected.createdAt).toLocaleString()} · ${selected.runs} 个工作台 · ${Math.max(1, Math.round(selected.size / 1024))} KB`),
      selected && unsaved && h('p', {className: cls('settings-note')}, '请先保存其他设置，再恢复备份。'),
      selected?.legacyUnbound && h('p', {className: cls('settings-note')},
        '这份旧版备份没有来源记录。请确认它来自当前配置。'),
      selected && confirm && h('p', {className: cls('settings-note')},
        preview?.recovery === 'missing'
          ? '恢复会写入备份里的工作台状态和宿主记录。原生会话、项目文件和 Git 分支会保留。'
          : '恢复会用所选备份替换当前的工作台记录、设置和引用。原生会话、项目文件和 Git 分支会保留。若要回退，可以选择「恢复前的副本」。'),
      selected && h('div', {className: cls('settings-linked')}, ...(confirm
        ? [dialogButton('取消恢复', () => setConfirm(false), busy),
          dialogButton(busy ? '正在恢复…' : selected.legacyUnbound ? '确认来源并恢复' : '确认恢复',
            () => { void restore() }, busy || restoreBlocked, true)]
        : [dialogButton('恢复所选备份', () => setConfirm(true), busy || restoreBlocked)])),
      backups?.length === 0 && h('p', {className: cls('settings-note')}, preview?.recovery === 'missing'
        ? '没有包含宿主记录的备份。旧版状态副本仍保留，可按手册处理。' : '暂无可用备份。'),
      error && h('p', {role: 'alert'}, error),
      (preview || error) && !confirm && dialogButton('重新读取备份', reloadBackups, busy))
  }

  function StateHealthSection(): any {
    const [health, setHealth] = React.useState<StateHealthInfo | undefined>(undefined)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [confirm, setConfirm] = React.useState(false)
    const [refresh, setRefresh] = React.useState(0)
    const [notice, setNotice] = React.useState('')
    React.useEffect(() => {
      if (!refresh) return
      let cancelled = false
      void call<StateHealthInfo>('state.health', {}).then(value => {
        if (!cancelled) setHealth(value)
      }).catch(failure => { if (!cancelled) setError(errorText(failure)) })
      return () => { cancelled = true }
    }, [refresh])
    const records = [...(health?.orphanProjectWorktrees ?? []), ...(health?.orphanReleasedCheckouts ?? [])]
    function recheck(): void {
      setError('')
      setHealth(undefined)
      setConfirm(false)
      setRefresh(value => value + 1)
    }
    async function forget(): Promise<void> {
      if (busy || !health || !records.length) return
      setBusy(true)
      setError('')
      setNotice('')
      try {
        const result = await call<{projectWorktrees: number; releasedCheckouts: number}>('state.forgetOrphans', {token: health.token})
        setNotice(`已移除 ${result.projectWorktrees + result.releasedCheckouts} 条记录。`)
        recheck()
      } catch (failure) {
        setHealth(undefined)
        setConfirm(false)
        setError(errorText(failure))
      }
      finally { setBusy(false) }
    }
    return h('section', {className: cls('settings-section'), 'aria-label': '工作树记录'},
      h('h3', {className: cls('settings-section-title')}, '工作树记录'),
      refresh > 0 && !health && !error && h('p', {className: cls('settings-note')}, '正在核对失效记录…'),
      health && !records.length && h('p', {className: cls('settings-note')}, '没有可移除的失效记录。'),
      records.length > 0 && h('div', null,
        h('ul', {className: cls('settings-records')}, ...records.map(record =>
          h('li', {key: `${record.id}:${record.path}`},
              (record.title || record.branch) && h('span', null, [record.title, record.branch].filter(Boolean).join(' · ')),
            h('code', null, record.path)))),
        confirm && h('p', {className: cls('settings-note')}, '只会移除上面列出的记录。会话、项目文件和 Git 分支会保留。'),
        h('div', {className: cls('settings-linked')}, ...(confirm
          ? [dialogButton('取消清理', () => setConfirm(false), busy),
            dialogButton(busy ? '正在清理…' : '确认移除记录', () => { void forget() }, busy, true)]
          : [dialogButton('移除失效记录', () => setConfirm(true), busy)]))),
      notice && h('p', {role: 'status'}, notice),
      error && h('p', {role: 'alert'}, error),
      !refresh && dialogButton('核对记录', recheck, busy),
      (health || error) && !confirm && dialogButton('重新核对记录', recheck, busy))
  }

  return {StateBackupSection, StateHealthSection}
}
