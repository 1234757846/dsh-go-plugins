// The native panel the app draws: a static tree whose values bind to the data
// emitted by lib/index.js. Nothing here touches the network or the file system.

const zh = (caps) => !String(caps?.locale ?? '').startsWith('en')

export function panelView(caps) {
  const cn = zh(caps)
  return {
    v: 1,
    type: 'stack',
    title: cn ? 'WorkBuddy 网关' : 'WorkBuddy gateway',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: cn ? '状态' : 'Status', value: { $: 'data.onlineText' } },
          { type: 'metric', label: cn ? '积分' : 'Credits', value: { $: 'data.creditsText' } },
          { type: 'metric', label: cn ? '今日签到' : 'Check-in', value: { $: 'data.checkinText' } },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.notice' } },
      { type: 'text', text: cn ? '用哪个账号（切换后签到和积分都跟着它）' : 'Account in use', tone: 'muted' },
      { type: 'options', id: 'account-pick', options: { $: 'data.accountOptions' }, selected: { $: 'data.accountSelected' } },
      { type: 'keyValue', items: { $: 'data.facts' } },
      {
        type: 'actions',
        items: [
          { label: cn ? '检测模型' : 'Check', action: 'check', icon: 'search' },
          { label: cn ? '同步可用' : 'Sync usable', action: 'apply', icon: 'download', style: 'primary' },
          { label: cn ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
          { label: cn ? '签到' : 'Check in', action: 'checkin', icon: 'check' },
        ],
      },
      { type: 'text', text: cn ? '网关里的模型' : 'Models on the gateway', tone: 'muted' },
      { type: 'list', items: { $: 'data.items' } },
    ],
  }
}

export function stripText(state, caps) {
  const cn = zh(caps)
  if (state.checkedAt === 0 && state.checking) {
    return cn ? 'WorkBuddy 检查中' : 'WorkBuddy checking'
  }
  if (state.online) {
    const sign = state.checkinDone ? (cn ? '已签' : 'signed') : (cn ? '待签' : 'due')
    return cn
      ? `WorkBuddy ${state.modelCount} 模型 · ${sign}`
      : `WorkBuddy ${state.modelCount} models · ${sign}`
  }
  return cn ? 'WorkBuddy 未连接' : 'WorkBuddy offline'
}
