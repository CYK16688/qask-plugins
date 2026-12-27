import type {AdoptionCleanupJob, ComparisonIntegrationRecord} from '../../workbench-core/src/comparison-types.js'
import {cls, type ReactHost, type Services} from './comparison-client-helpers.js'
import {dialogHeading} from './dialog-heading.js'

export function createAdoptionCleanupStatus(React: ReactHost, {call, SelectionDialog, button, dialogButton, openWorkspaceDirectory, canOpenWorkspaceDirectory = () => true}: {
  call(operation: string, payload: object): Promise<unknown>
  SelectionDialog(props: {title: string; onClose(): void; children: any}): any
  button(label: string, onClick: () => void, props: Record<string, unknown>): any
  dialogButton(label: string, onClick: () => void, disabled: boolean, primary?: boolean): any
  canOpenWorkspaceDirectory?: Services['canOpenWorkspaceDirectory']
  openWorkspaceDirectory?: Services['openWorkspaceDirectory']
}) {
  const h = React.createElement
  return function AdoptionCleanupStatus({runId, job, receipt, working, mutate, refresh, showReceipt}: {
    runId: string; job: AdoptionCleanupJob; receipt?: ComparisonIntegrationRecord; working: boolean
    mutate(operation: () => Promise<void>, onError: (failure: unknown) => void): Promise<void>
    refresh(): Promise<void>
    showReceipt(receipt: ComparisonIntegrationRecord): void
  }) {
    const [open, setOpen] = React.useState(false)
    const [error, setError] = React.useState('')
    const report = (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))
    const source = receipt?.sources[0]
    const tree = source?.worktree
    const pending = job.state === 'waiting'
    if (!pending && job.state !== 'blocked') return null
    const title = job.branchOnly ? '原分支待清理' : '原工作树待清理'
    const close = () => { if (!working) setOpen(false) }
    const act = (action: 'keep' | 'retry') => void mutate(async () => {
      setError('')
      try {
        await call('git.integration.cleanup', {runId, integrationId:job.integrationId, followup:action,
          token:job.token, ...(action === 'retry' && {deleteSourceBranch:true})})
        setOpen(false)
      } finally { await refresh() }
    }, report)
    const process = job.reason?.match(/^(?:进程 |Process )(\d+) (?:正在使用此目录|is using this directory)(?:（([^）]+)）)?/)
    return h('div', {className:cls('round-progress')},
      h('span', {role:'status'}, pending && !job.reason ? '正在清理…' : title),
      button('查看', () => {setOpen(true); setError('')}, {
        'aria-label':'查看' + title, 'aria-haspopup':'dialog', disabled:working}),
      open && h(SelectionDialog, {title, onClose:close},
        h('div', {className:cls('dialog-frame')},
          dialogHeading(h, 'review', title, close, working),
          h('div', {className:cls('dialog-body'), style:{whiteSpace:'normal'}},
            h('p', null, process ? (process[2] || '进程') + '（PID ' + process[1] + '）正在使用此目录。'
              : job.reason || '正在检查工作树和分支。'),
            tree && h('code', {className:cls('dialog-path')}, job.branchOnly ? tree.branch : tree.path),
            tree && !job.branchOnly && openWorkspaceDirectory && canOpenWorkspaceDirectory() && dialogButton('打开目录', () => void mutate(async () => {
              if (!await openWorkspaceDirectory(tree.path)) throw new Error('无法打开目录，请核对路径。')
            }, report), working),
            receipt && dialogButton('查看合入详情', () => {
              close()
              showReceipt(receipt)
            }, working),
            process && h('p', {className:cls('muted')}, '请关闭仍占用目录的外部程序，再点立即重试。'),
            error && h('p', {role:'alert'}, error)),
          h('footer', {className:cls('dialog-footer')},
            !pending && dialogButton(job.branchOnly ? '保留分支' : '保留工作树', () => act('keep'), working),
            dialogButton('立即重试', () => act('retry'), working, true)))))
  }
}
