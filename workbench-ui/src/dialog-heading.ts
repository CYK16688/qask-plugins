import { cls, type ReactHost } from './comparison-client-helpers.js'

const icons = {
  review: 'M5 3h14v18H5z M9 8h6 M9 12h6 M9 16h3',
  transfer: 'M4 8h16l-4-4 M20 16H4l4 4',
  git: 'M6 7v10 M18 7v1a5 5 0 0 1-5 5H9a3 3 0 0 0-3 3 M9 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M21 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M9 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  windows: 'M3 4h18v16H3z M3 9h18 M12 9v11',
  tasks: 'M3 6l2 2 4-4 M12 6h9 M3 13l2 2 4-4 M12 13h9 M12 20h9',
  history: 'M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l3 2',
  cleanup: 'M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7',
}

export function dialogHeading(h: ReactHost['createElement'], kind: keyof typeof icons, title: string,
  close: () => void, disabled = false, headingProps?: Record<string, unknown>) {
  const icon = (path: string) => h('svg', {width:18, height:18, viewBox:'0 0 24 24', fill:'none',
    stroke:'currentColor', strokeWidth:1.75, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true}, h('path',{d:path}))
  return h('header', {className:cls('dialog-header'), 'data-kind':kind},
    h('h2', headingProps ?? null, title),
    h('span', {className:cls('dialog-icon')}, icon(icons[kind])),
    h('button', {type:'button', className:cls('dialog-dismiss'), 'aria-label':'关闭弹窗', title:'关闭弹窗',
      disabled, onClick:close}, icon('M6 6l12 12M18 6 6 18')))
}
