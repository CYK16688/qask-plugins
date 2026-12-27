export function createWebBroadcastView(createWebChatWorkbench, getBrowser = () => ({})) {
  let cursor = 0
  const slots = []
  const React = {
    createElement(type, props, ...children) { return {type, props, children} },
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef(initial) {
      const index = cursor++
      return slots[index] ??= {current: initial}
    },
    useEffect(effect) {
      const index = cursor++
      if (!(index in slots)) slots[index] = effect()
    },
  }
  function find(node, test) {
    if (!node || typeof node !== 'object') return
    return test(node) ? node : node.children.map(child => find(child, test)).find(Boolean)
  }
  const WebChat = createWebChatWorkbench(React, undefined, undefined, getBrowser)
  return function render() {
    cursor = 0
    const tree = WebChat({onBack() {}})
    return {
      composer: find(tree, node => node.props?.textOnly)?.props,
      pane(id) {
        const pane = find(tree, node => node.props?.site?.id === id).props
        const group = find(tree, node => node.props?.className === 'dsh-web-chat__window' &&
          find(node, item => item.type === 'select' && item.props.value === id))
        if (!group) return pane
        const checkbox = find(group, node => node.props?.type === 'checkbox').props
        const status = find(group, node => node.props?.['data-status'])?.props['data-status']
        return {
          ...pane, checked: checkbox.checked, recipientDisabled: checkbox.disabled,
          toggle: checked => checkbox.onChange({currentTarget: {checked}}),
          result: status && {status},
          draftOnly: find(group, node => node.children.includes('改为仅填入'))?.props.onClick,
        }
      },
      action: label => find(tree, node => node.children.includes(label) && node.props?.onClick)?.props.onClick,
      layout: label => find(tree, node => node.props?.['aria-label'] === label && node.props?.onClick)?.props.onClick,
      clear: () => {
        const start = find(tree, node => node.children.includes('放弃草稿') && node.props?.onClick)?.props.onClick
        start?.()
        render().confirmClear?.()
      },
      confirmClear: find(tree, node => node.children.includes('确认清空') && node.props?.onClick)?.props.onClick,
      review: find(tree, node => typeof node.children[0] === 'string' && node.children[0].includes('确认没有发送')),
      unsaved: find(tree, node => node.props?.role === 'status' && node.children[0]?.includes?.('未能保存'))?.children[0],
      settings: find(tree, node => node.children.includes('设置') && node.props?.onClick)?.props.onClick,
      editor: find(tree, node => node.props?.onSave)?.props,
    }
  }
}
