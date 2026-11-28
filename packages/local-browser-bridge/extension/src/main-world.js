// 页面主世界里的弹窗接管：alert / confirm / prompt 会被记录，并按当前策略代答。
// 主世界没有扩展 API，所以只通过 window.postMessage 与隔离世界的 content.js 沟通。
;(() => {
  if (window.__dshBridgeMainLoaded) return
  window.__dshBridgeMainLoaded = true

  let policy = 'dismiss'
  let seq = 0
  const originals = { alert: window.alert, confirm: window.confirm, prompt: window.prompt }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const data = event.data
    if (data === null || typeof data !== 'object' || data.__dshBridge !== 'dialog-policy') return
    policy = data.policy === 'accept' ? 'accept' : 'dismiss'
  })

  function record(type, message, answeredWith) {
    seq += 1
    window.postMessage(
      {
        __dshBridge: 'dialog',
        kind: 'opened',
        id: seq,
        type,
        message: typeof message === 'string' ? message : String(message ?? ''),
        answeredWith: answeredWith === undefined ? null : answeredWith,
      },
      '*',
    )
  }

  window.alert = function alert(message) {
    record('alert', message, null)
    // 策略为接受时也不弹原生框：桥接只记录，不阻塞页面。
  }

  window.confirm = function confirm(message) {
    const answer = policy === 'accept'
    record('confirm', message, answer)
    return answer
  }

  window.prompt = function prompt(message, defaultValue) {
    const answer = policy === 'accept' ? String(defaultValue ?? '') : null
    record('prompt', message, answer)
    return answer
  }

  // 保留原函数，便于用户从控制台恢复
  window.__dshBridgeOriginalDialogs = originals
})()
