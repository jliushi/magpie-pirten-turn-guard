// CodexHost 原生窗口使用 Web 扩展接口。只接收运行期间的新交接，不重播已保存的设置。
const thread = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export function activate(api) {
  let closed = false
  let selected = api.session.getActive()?.id
  let since = Date.now()
  const seen = new Map()
  const stopSession = api.session.onChange(session => {
    if (session?.id !== selected) {
      selected = session?.id
      since = Date.now()
    }
  })
  const stopStorage = api.storage.onChange(async values => {
    if (closed || api.signal.aborted) return
    // 安装检测只回送随机值，不读取会话、导航或发起模型请求。
    if (/^[0-9a-f]{32}$/.test(values?.probe) && !values.moves) {
      await api.storage.set({ready: values.probe})
      return
    }
    if (!Array.isArray(values?.moves) || values.moves.length > 8) return
    const now = Date.now()
    for (const [key, time] of seen) if (now - time > 15000) seen.delete(key)
    const active = api.session.getActive()
    let target
    for (const move of values.moves) {
      if (!thread.test(move?.source) || !thread.test(move.reader) || move.source === move.reader ||
          !Number.isSafeInteger(move.at) || move.at < since || move.at > now || now - move.at > 15000) continue
      const key = move.source + '/' + move.reader
      if (seen.has(key)) continue
      seen.set(key, move.at)
      if (selected === move.source && active?.id === move.source && active.isRemote === false && !active.isBlank) target = move.reader
    }
    if (!target || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return
    await api.navigate.openThread(target)
  })
  return () => {
    if (closed) return
    closed = true
    stopSession()
    stopStorage()
    seen.clear()
  }
}
