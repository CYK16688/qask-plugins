import { dialogHeading } from './dialog-heading.js'
import { cls, mp, modelKey, modelLabel, type ReactHost } from './comparison-client-helpers.js'
import { MAX_BROADCAST_CHARS, type AssignmentPreview, type ComparisonModel, type ComparisonRoute } from '../../workbench-core/src/comparison-types.js'

type Target = Pick<ComparisonRoute, 'id' | 'sessionId' | 'title' | 'cwd' | 'branch' | 'model'>
type Source = Target & Pick<ComparisonRoute, 'dispatches' | 'phase'>
type Row = Target & {text: string; filled?: 'sent' | 'draft'; requestId: string; error?: string; attemptedText?: string}
interface Props {
  runId: string
  routes: Source[]
  models: readonly ComparisonModel[]
  disabled: boolean
  append(sessionId: string, text: string): boolean
  close(): void
  requestId(): string
  preview(ids: string[]): Promise<AssignmentPreview[]>
  chooseModel(sessionId: string, selection: ComparisonModel): Promise<void>
  dispatch(row: Target, text: string, requestId: string, fingerprint: string): Promise<void>
  completed(sent?: boolean): void
}

export const assignmentLabels = {
  name: '分窗分工', options: '分窗分工选项', hint: '给不同窗口分配不同任务',
  sent: '已派发任务，可在广播记录中核对各窗口状态。', drafted: '已填入各窗草稿，请分别核对后发送。',
}

export function failedAssignment(route: Source) {
  const last = route.dispatches.at(-1)
  if (!last?.assignmentFingerprint || last.deliveryWorkspace?.cwd !== route.cwd ||
      last.hasAttachments || last.pendingReply || !last.question.trim()) return
  if ((route.phase === 'failed' || route.phase === 'interrupted') &&
      (last.phase === 'failed' || last.phase === 'interrupted') &&
      (!last.result || last.result.status === 'failed' || last.result.status === 'interrupted')) return last
}

export function createAssignmentDialog(React: ReactHost, SelectionDialog: (props: any) => any,
  dialogButton: (label: string, onClick: () => void, disabled: boolean, primary?: boolean) => any) {
  const h = React.createElement
  // In-memory only. A reopened draft stays bound to its original windows and request IDs.
  const drafts = new Map<string, {common:string; rows:Row[]}>()
  return function AssignmentDialog({runId, routes, models, disabled, append, close, completed, requestId, preview, chooseModel, dispatch}: Props) {
    const fresh = (): Row[] => routes.map(({id,sessionId,title,cwd,branch,model}) =>
      ({id,sessionId,title,cwd,branch,model,text:'',requestId:requestId()}))
    const [common, setCommon] = React.useState(() => drafts.get(runId)?.common ?? '')
    const [rows, setRows] = React.useState<Row[]>(() => drafts.get(runId)?.rows ?? fresh())
    const [review, setReview] = React.useState<AssignmentPreview[]>([])
    const [error, setError] = React.useState('')
    const [sending, setSending] = React.useState(false)
    const [discarding, setDiscarding] = React.useState(false)
    const lock = React.useRef(false)
    const revision = React.useRef(0)
    const confirm = review.length > 0
    const pending = rows.filter(row => !row.filled && row.text.trim())
    const promptFor = (text: string) => [common.trim(), text.trim()].filter(Boolean).join('\n\n')
    const tooLong = pending.some(row => promptFor(row.text).length > MAX_BROADCAST_CHARS)
    const sameWindow = (row: Row) => routes.some(item => item.id === row.id && item.sessionId === row.sessionId && item.cwd === row.cwd)
    const blocked = disabled || !pending.length || sending
    const failed = pending.some(row => row.error)
    const failedDraft = pending.some(row => row.error && !row.attemptedText)
    const binding = JSON.stringify(routes.map(({id,sessionId,cwd}) => [id,sessionId,cwd]))
    React.useEffect(() => {
      const version = ++revision.current
      const ids = rows.filter(row => !row.filled && sameWindow(row)).map(row => row.id)
      if (!ids.length) return
      let disposed = false
      void preview(ids).then(snapshot => {
        if (disposed || revision.current !== version) return
        setRows(previous => previous.map(row => {
          const live = snapshot.find(item => item.routeId === row.id && item.sessionId === row.sessionId && item.cwd === row.cwd)
          return live && !row.filled ? {...row,model:live.model,branch:live.branch} : row
        }))
      }).catch(() => {
        if (!disposed && revision.current === version) setError('暂时无法同步模型，派发前会再次核对。')
      })
      return () => { disposed = true }
    }, [runId, binding])
    React.useEffect(() => {
      if (common || rows.some(row => row.text)) drafts.set(runId, {common,rows})
      else drafts.delete(runId)
    }, [common, rows, runId])
    function leave() {
      if (lock.current) return
      close()
    }
    function finish(next:Row[], sent = false) {
      if (next.every(row => row.filled || !row.text.trim())) {
        drafts.delete(runId)
        completed(sent)
      } else {
        drafts.set(runId, {common, rows:next})
        setRows(next)
      }
    }
    async function guarded(action: () => Promise<void>) {
      if (disabled || lock.current) return
      revision.current++
      setDiscarding(false)
      lock.current = true
      setSending(true)
      setError('')
      try { await action() }
      catch (failure) {
        setReview([])
        setError(failure instanceof Error ? failure.message : '窗口已变化，请重新核对。')
      } finally { lock.current = false; setSending(false) }
    }
    function submit() {
      if (blocked || tooLong) return
      void guarded(async () => {
        if (!pending.every(sameWindow)) throw new Error('窗口已变化，请重新核对。')
        const snapshot = await preview(pending.map(row => row.id))
        const targets = new Map(snapshot.map(item => [item.routeId, item]))
        if (!pending.every(row => {
          const target = targets.get(row.id)
          return target && target.sessionId === row.sessionId && target.cwd === row.cwd && target.fingerprint
        })) throw new Error('窗口已变化，请重新核对。')
        const checked = rows.map(row => {
          const live = targets.get(row.id)
          return live ? {...row, branch:live.branch, model:live.model} : row
        })
        if (snapshot.some(item => !item.model)) {
          setRows(checked)
          throw new Error('请先为待派发的窗口选择模型。')
        }
        if (!confirm) { setRows(checked); setReview(snapshot); return }
        if (!snapshot.every(item => review.some(prev => prev.routeId === item.routeId && prev.fingerprint === item.fingerprint))) {
          setRows(checked)
          throw new Error('模型、目录或分支已变化，本次未派发。请重新核对。')
        }
        const next = await Promise.all(checked.map(async (row):Promise<Row> => {
          const target = targets.get(row.id)
          if (!target || row.filled || !row.text.trim()) return row
          const attemptedText = promptFor(row.text)
          const id = row.attemptedText && row.attemptedText !== attemptedText ? requestId() : row.requestId
          try {
            await dispatch(row, attemptedText, id, target.fingerprint)
            return {...row, filled:'sent', error:''}
          } catch (failure) {
            return {...row, attemptedText, requestId:id, error:failure instanceof Error ? failure.message : '请核对投递记录。'}
          }
        }))
        finish(next, true)
      })
    }
    function apply() {
      if (blocked || lock.current) return
      setDiscarding(false)
      finish(rows.map(row => {
        if (row.filled || !row.text.trim()) return row
        return sameWindow(row) && append(row.sessionId, promptFor(row.text))
          ? {...row, filled:'draft', error:''} : {...row, error:'窗口已变化或暂时无法写入，请重试。'}
      }))
    }
    function update(row: Row, change: Partial<Row>) {
      setError('')
      setDiscarding(false)
      setRows(previous => previous.map(item => item.id === row.id ? {...item, ...change, error:''} : item))
    }
    const recoverable = routes.filter(item => failedAssignment(item) && rows.some(row =>
      row.id === item.id && sameWindow(row) && !row.filled && !row.text.trim() && !row.attemptedText))
    function restoreFailed() {
      if (disabled || lock.current || common.trim() || pending.length) return
      setError('')
      setDiscarding(false)
      setRows(previous => previous.map(row => {
        const target = recoverable.find(item => item.id === row.id)
        const last = target && failedAssignment(target)
        return last ? {...row, text:last.question, requestId:requestId(), error:''} : row
      }))
    }
    const title = confirm ? '核对分工' : assignmentLabels.name
    return h(SelectionDialog, {title, onClose:leave},
      h('div', {className:cls('dialog-frame'), 'data-form':'assignment'},
        dialogHeading(h, 'tasks', title, leave, sending),
        h('div', {key:confirm ? 'confirm' : 'edit', className:cls('dialog-body')},
          h('p', {className:cls('muted')}, confirm ? '确认后将直接派发下方任务，不包含各窗口的原草稿和附件。' : '留空的窗口会跳过。关闭后可在本工作台继续编辑分工。'),
          !confirm && recoverable.length > 0 && !common.trim() && !pending.length &&
            h('section', {className:cls('dialog-group')},
              h('p', {className:cls('muted')}, '仅载入最近失败或中断的分工，包含原共同背景。请核对已有改动并按需换模型，确认后将新建请求。'),
              dialogButton('载入失败任务', restoreFailed, sending || disabled)),
          confirm ? common.trim() && h('section', {className:cls('dialog-group')},
            h('strong', null, '共同背景'), h('pre', null, common.trim())) :
          h('label', {className:cls('question')}, '共同背景（可选）',
            h('textarea', {'aria-label':'共同背景（可选）', value:common, disabled:sending || rows.some(row => row.filled),
              onChange:(event:any) => {
                setCommon(event.currentTarget.value)
                setDiscarding(false)
                setError('')
              }})),
          h('fieldset', {className:cls('dialog-group')}, h('legend', null, `窗口任务 · 待处理 ${pending.length} 项`),
            ...rows.map(row => confirm && !row.text.trim() ? null : h('div', {key:row.id, className:cls('assignment')},
              h('span', {className:cls('assignment-title')}, row.title,
                confirm && row.model && h('small',null,modelLabel(row.model)),
                row.filled && (row.filled === 'sent' ? ' · 已派发' : ' · 已填入')),
              h('code', {className:cls('dialog-path')}, row.branch && row.branch + ' · ', row.cwd),
              !confirm && !row.filled && models.length ? h('select', {'aria-label':`${row.title} 的模型`, disabled:disabled || sending || !sameWindow(row),
                value:row.model ? modelKey(row.model) : '', onChange:(event:any) => {
                  const model = models.find(item => modelKey(item) === event.currentTarget.value)
                  if (model) void guarded(async () => { await chooseModel(row.sessionId, model); update(row,{model}) })
                }},
                h('option',{value:'',disabled:true},'选择模型'),
                row.model && !models.some(item => modelKey(item) === modelKey(row.model!)) &&
                  h('option',{value:modelKey(row.model)},modelLabel(row.model)),
                ...models.map(item => h('option',{key:modelKey(item), value:modelKey(item)},modelLabel(item)))) :
                !confirm && h('span',{className:cls('muted')},row.model ? modelLabel(row.model) : '在窗口选择模型'),
              row.error && h('span', {role:'alert'}, row.error),
              confirm ? h('pre', null, row.text) : h('textarea', {rows:2, 'aria-label':`${row.title} 的任务`, value:row.text, disabled:sending || Boolean(row.filled),
                onChange:(event:any) => update(row,{text:event.currentTarget.value})}),
              !row.filled && row.text.trim() && promptFor(row.text).length > MAX_BROADCAST_CHARS &&
                h('span',{role:'alert'},'含共同背景超过 40000 字，请精简后派发。')))),
          pending.some(row => row.attemptedText) && h('p',{role:'status', className:cls('muted')},
            '请先核对投递记录。原文重试会沿用原请求，修改后派发会新建请求。'),
          error && h('p',{role:'alert',className:mp('alert')},error)),
        h('footer', {className:cls('dialog-footer')},
          dialogButton('关闭', leave, sending),
          confirm && dialogButton('返回编辑', () => setReview([]), sending),
          !confirm && (common || rows.some(row => row.text)) && dialogButton(discarding ? '确认清空' : '清除分工草稿', () => {
            if (!discarding) { setDiscarding(true); return }
            setDiscarding(false)
            drafts.delete(runId)
            setRows(fresh().map(row => {
              const current = rows.find(item => item.id === row.id && sameWindow(item))
              return current ? {...row,model:current.model,branch:current.branch} : row
            }))
            setCommon(''); setError('')
          }, sending),
          !confirm && dialogButton(failedDraft ? '重试剩余窗口' : '填入各窗草稿', apply, blocked),
          dialogButton(confirm ? failed ? '重试剩余窗口' : '确认派发' : '核对并派发', submit, blocked || tooLong, true))))
  }
}
