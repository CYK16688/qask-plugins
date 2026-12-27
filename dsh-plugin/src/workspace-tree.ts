// DSH 0.3 groups nested workspaces under role=group. Other plugins, including
// Better Sidebar's task pane, own separate trees with independent focus order.
const nativeItem = '[role="treeitem"]:not([data-tasks-row])'
export const workspaceRow = nativeItem + '[data-row-key^="workspace:"]'
export const sessionRow = nativeItem + '[data-row-key^="session:"]'
export const treeSelector = '[role="tree"]'

export function workspaceHeader(tree: HTMLElement, row: HTMLElement) {
  if (row.closest(treeSelector) !== tree || row.getAttribute('aria-expanded') !== 'true') return
  const anchor = row.parentElement
  const section = anchor?.parentElement
  if (!section || !anchor) return
  const parent = section.parentElement
  if (parent !== tree && parent?.getAttribute('role') !== 'group') return
  const id = row.getAttribute('data-row-key')?.slice('workspace:'.length)
  if (id) return {anchor, section, id}
}
