import type { ReactHost } from './comparison-client-helpers.js'
import { layoutIcon } from './layout-icons.js'

// Measure the header content box. The native sidebar, traffic lights and right
// panel can all change its usable width without resizing the browser window.
export function useHeaderSize(React: ReactHost, visible: boolean) {
  const ref = React.useRef<HTMLElement | null>(null)
  const [width, setWidth] = React.useState(Infinity)
  React.useEffect(() => {
    if (!visible || !ref.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(Math.floor(entry.contentRect.width))
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [visible])
  return { ref, width }
}

// Keep every preset available in the compact header, including the current
// layout (choosing it again can restore a focused pane).
export function compactLayouts(h: ReactHost['createElement'], icon: string, disabled: boolean,
  choices: readonly { label: string; run(): void }[]) {
  return h('label', { className: 'dsh-multipane__layout-picker', title: '窗口布局' },
    layoutIcon(h, icon),
    h('select', { value: '', disabled, 'aria-label': '窗口布局',
      onChange: (event: any) => choices[Number(event.currentTarget.value)]?.run() },
      h('option', { value: '', disabled: true }, '窗口布局'),
      ...choices.map(({ label }, index) => h('option', { key: index, value: String(index) }, label))))
}
