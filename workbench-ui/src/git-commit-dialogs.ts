import { dialogHeading } from './dialog-heading.js'
import type { ComparisonRoute } from '../../workbench-core/src/comparison-types.js'
import type { LaunchCommitPreview, WindowCommitPreview } from '../../workbench-core/src/comparison-window-commit.js'
import { cls, mp, type LaunchDirtyReview, type ReactHost } from './comparison-client-helpers.js'

export function createGitCommitDialogs(React: ReactHost, {call, SelectionDialog, dialogButton}: {
  call<T>(operation: string, payload: object, signal?: AbortSignal): Promise<T>
  SelectionDialog(props: {title: string; onClose(): void; wide?: boolean; children: any}): any
  dialogButton(label: string, onClick: () => void, disabled: boolean, primary?: boolean): any
}) {
  const h = React.createElement

  function WindowCommitDialog({runId, route, close, completed, defaultMessage}: {
    runId: string; route: ComparisonRoute; close(): void; completed(): void; defaultMessage?: string
  }): any {
    const [preview, setPreview] = React.useState<WindowCommitPreview | undefined>(undefined)
    const [paths, setPaths] = React.useState<string[]>([])
    const [message, setMessage] = React.useState(defaultMessage ?? '')
    const [error, setError] = React.useState('')
    const [revision, setRevision] = React.useState(0)
    const [saving, setSaving] = React.useState(false)
    const submitting = React.useRef(false)
    React.useEffect(() => {
      const controller = new AbortController()
      setPreview(undefined)
      setError('')
      void call<WindowCommitPreview>('git.commit.preview', {runId, routeId: route.id}, controller.signal)
        .then(value => {
          if (!controller.signal.aborted) {
            setPreview(value)
            setPaths(value.files.filter(file => file.staged).map(file => file.path))
          }
        }).catch(failure => {
          if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure))
        })
      return () => controller.abort()
    }, [runId, route.id, route.sessionId, revision])
    const apply = async () => {
      if (submitting.current || !preview || !paths.length || !message.trim()) return
      submitting.current = true
      setSaving(true)
      setError('')
      try {
        await call('git.commit.apply', {runId, routeId: route.id, fingerprint: preview.fingerprint, paths, message})
        completed()
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure))
        submitting.current = false
        setSaving(false)
      }
    }
    const title = '选择文件并提交'
    const selected = new Set(paths)
    return h(SelectionDialog, {title, onClose: () => { if (!submitting.current) close() }, wide: true},
      h('div', {className: cls('dialog-frame'), 'data-form': 'commit'},
        dialogHeading(h, 'git', title, close, saving),
        h('div', {className: cls('dialog-body')},
          h('p', {className: cls('commit-location')}, route.title, ' · ', h('code', null, preview?.branch ?? route.branch), preview && ' · ' + preview.head.slice(0, 8)),
          !preview && !error && h('p', {role: 'status'}, '正在检查 Git 改动…'),
          preview && (preview.files.length ? h('section', {className:cls('commit-files')},
            h('div', {className:cls('section-caption')},
              h('strong', null, `已选 ${paths.length} / ${preview.files.length} 个文件`),
              dialogButton(paths.length === preview.files.length ? '取消全选' : '全选文件',
                () => setPaths(paths.length === preview.files.length ? [] : preview.files.map(file => file.path)), saving)),
            h('ul', {className: cls('selection-list') + ' ' + cls('git-file-list')},
              ...preview.files.map(file => h('li', {key: file.path}, h('label', null,
                h('input', {type: 'checkbox', checked: selected.has(file.path), disabled: saving,
                  onChange: (e: any) => setPaths(e.currentTarget.checked ? [...paths, file.path] : paths.filter(p => p !== file.path))}),
                h('code', null, file.path), h('span', {className: cls('muted')}, file.deleted ? '删除' : file.staged ? '暂存版本' : '工作树版本'))))))
            : h('p', null, '工作树没有待提交的文件。')),
          !!preview?.files.length && h('label', {className:cls('commit-input')}, '提交信息', h('input', {type: 'text', value: message, maxLength: 4096,
            disabled: saving, onChange: (e: any) => setMessage(e.currentTarget.value)})),
          error && h('p', {role: 'alert', className: mp('alert')}, error)),
        h('footer', {className: cls('dialog-footer')},
          dialogButton('取消', close, saving),
          error && dialogButton('重新预览', () => setRevision(n => n + 1), saving),
          dialogButton(saving ? '正在提交…' : '提交所选文件', () => { void apply() },
            saving || !preview || !paths.length || !message.trim(), true))))
  }

  /**
   * Source checkouts with uncommitted work must be confirmed before a worktree is
   * created. The commit fingerprint pins the exact changes the user reviewed.
   */
  function LaunchDirtyDialog({ review, close, choose, retry }: {
    review: LaunchDirtyReview; close(): void; retry(): void
    choose(choice: 'commit' | 'head', fingerprint?: string): void
  }): any {
    const [preview, setPreview] = React.useState<LaunchCommitPreview | undefined>(undefined)
    const [loading, setLoading] = React.useState(true)
    const [error, setError] = React.useState('')
    const [revision, setRevision] = React.useState(0)
    React.useEffect(() => {
      const controller = new AbortController()
      setPreview(undefined)
      setLoading(true)
      setError('')
      void call<LaunchCommitPreview>('git.launch.preview', { cwd: review.cwd }, controller.signal)
        .then(value => {
          if (controller.signal.aborted) return
          setPreview(value)
          setLoading(false)
        })
        .catch(failure => {
          if (controller.signal.aborted) return
          setError(failure instanceof Error ? failure.message : String(failure))
          setLoading(false)
        })
      return () => controller.abort()
    }, [review.cwd, revision])
    const title = '原目录有未提交改动'
    const busy = Boolean(review.loading)
    const files = preview?.files ?? []
    const canCommit = Boolean(preview) && files.length > 0 && !loading && !busy
    const expansionBase = review.launch.entry === 'resize' ? review.launch.review.git?.latestCommit : undefined
    return h(SelectionDialog, { title, onClose: () => { if (!busy) close() } },
      h('div', { className: cls('dialog-frame') },
        dialogHeading(h, 'git', title, close, busy),
        h('div', { className: cls('dialog-body') },
          h('p', null, '新窗口从 Git 提交创建，原目录里还没提交的改动不会带过去。先选择这次怎么处理。'),
          expansionBase && h('p', null, '保留改动时使用已核对的提交 ', h('code', { title: expansionBase }, expansionBase.slice(0, 10)),
            '。先提交时，新窗口会从这次新提交创建。'),
          h('code', { className: cls('dialog-path'), title: review.git.root }, review.git.root),
          review.git.branch && h('p', { className: cls('muted') }, '当前分支 · ', h('code', null, review.git.branch)),
          loading && h('p', { role: 'status', className: cls('muted') }, '正在核对可提交的改动…'),
          preview && (files.length
            ? h('div', { className: cls('git-file-section') },
              h('p', null, `将提交 ${files.length} 个文件；被 .gitignore 忽略的文件不会提交。`),
              files.some(file => file.staged) && h('p', { className: cls('muted') }, '有暂存版本的文件按暂存版本提交，未暂存的改动留在原目录。'),
              h('ul', { className: cls('selection-list') + ' ' + cls('git-file-list'), 'aria-label': '待提交的文件' },
                ...files.map(file => h('li', { key: file.path }, h('code', null, file.path),
                  h('span', { className: cls('muted') }, file.deleted ? '删除' : file.added ? '新增' : file.staged ? '暂存版本' : '工作树版本')))))
            : h('p', { className: cls('muted') }, '没有可提交的改动。')),
          files.length > 0 && h('div', { className: cls('launch-commit-message') },
            h('p', { className: cls('muted') }, '提交信息'),
            h('code', null, review.message)),
          error && h('p', { role: 'alert', className: mp('alert') }, error),
          (error || review.error) && !busy && dialogButton('重新核对', () => {
            retry()
            setRevision(previous => previous + 1)
          }, loading),
          review.error && h('p', { role: 'alert', className: mp('alert') }, review.error),
          busy && h('p', { role: 'status', className: cls('muted') }, '正在处理原目录的改动…')),
        h('footer', { className: cls('dialog-footer') },
          h('div', { className: cls('dialog-secondary') }, dialogButton('取消', close, busy)),
          dialogButton('不提交，直接打开', () => choose('head'), busy),
          dialogButton(busy ? '正在处理…' : '先提交，再打开', () => choose('commit', preview?.fingerprint), busy || !canCommit, true))))
  }

  return {WindowCommitDialog, LaunchDirtyDialog}
}
