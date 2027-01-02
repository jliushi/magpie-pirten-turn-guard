function createHistoryPanel(save) {
  const byId = id => document.getElementById(id)
  const viewer = byId('historyViewer')
  const search = byId('history-search')
  const list = byId('history-list')
  const feedback = byId('history-feedback')
  const more = byId('history-more')
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/
  const routes = {
    proxy: 'App Server · 共用后台', stdio: 'App Server · 独立后台',
    terminal: 'App Server · 新终端', desktop: 'App Server · 桌面端',
    'same-tab': 'App Server · 原标签页', forwarded: 'App Server · 已转交',
    'needs-open': 'App Server · 等待打开', resumed: '已接续'
  }
  const clients = {cli: '独立终端', shared: '共用终端', desktop: '桌面端', exec: 'codex exec', belay: 'Belay', codexhost: 'CodexHost', orca: 'Orca'}
  const date = at => new Date(at).toLocaleString('zh-CN', {hour12:false})
  let rows = [], limit = 12, port, canView = false, previous
  function element(tag, text, className) {
    const node = document.createElement(tag)
    if (text) node.textContent = text
    if (className) node.className = className
    return node
  }

  async function open(token, result) {
    try {
      if (!/^[a-f0-9]{48}$/.test(token)) throw new Error()
      const opened = await magpie.open('http://127.0.0.1:' + port + '/#' + token)
      if (opened?.ok === false) throw new Error()
      result.hidden = true
    } catch {
      result.hidden = false
      result.textContent = '无法打开本机回看，请刷新后重试。'
    }
  }

  function threadLine(index, original) {
    const id = original ? rows[index].source : rows[index].thread
    const line = element('div', '', 'thread-line')
    const code = element('code', id.slice(0, 8) + '…' + id.slice(-8))
    code.title = id
    line.append(element('small', original ? '原会话' : '接续后'), code)
    const result = element('p', '', 'command')
    result.hidden = true
    result.setAttribute('role', 'status')
    const button = (name, action) => {
      const control = element('button', name)
      control.type = 'button'
      control.addEventListener('click', action)
      line.append(control)
    }
    if (canView) button('只读回看', () => open(original ? rows[index].original : rows[index].continuation, result))
    button('复制恢复命令', async () => {
      const command = 'codex resume ' + id
      try {
        const copied = await magpie.copy(command)
        if (copied?.ok === false) throw new Error()
        result.textContent = '已复制 ' + command
      } catch { result.textContent = command }
      result.hidden = false
    })
    line.append(result)
    return line
  }

  function render() {
    const query = search.value.toLowerCase().trim()
    const cards = []
    let found = 0
    for (const [index, row] of rows.entries()) {
      const route = routes[row.via] || (row.confirmed ? '已接续' : '已创建')
      const client = clients[row.surface]
      const title = [row.current && '当前会话', row.preemptive && '提前接续', client && !route.includes(client) && client, route].filter(Boolean).join(' · ')
      const time = date(row.at)
      if (![title, row.source, row.thread, time].join(' ').toLowerCase().includes(query)) continue
      if (++found > limit) continue
      const card = element('article')
      if (row.current) card.className = 'current'
      const head = element('header')
      head.append(element('strong', title), element('small', time))
      card.append(head, threadLine(index, true), threadLine(index, false))
      if (canView && row.chain) {
        const all = element('button', '连起来看 · ' + row.length + ' 段对话', 'chain')
        all.type = 'button'
        const result = element('p', '', 'command')
        result.hidden = true
        all.addEventListener('click', () => open(rows[index].chain, result))
        card.append(all, result)
      }
      cards.push(card)
    }
    list.replaceChildren(...cards)
    more.hidden = found <= limit
    const help = viewer.checked && !canView ? '本机回看暂不可用，可复制恢复命令。' : ''
    feedback.textContent = !rows.length ? '暂时没有可关联的接续记录。' : !found ? '没有匹配的记录。'
      : [found + ' 条记录', help].filter(Boolean).join(' · ')
  }
  search.addEventListener('input', () => { limit = 12; render() })
  more.addEventListener('click', () => { limit += 12; render() })
  viewer.addEventListener('change', () => save(viewer.checked))

  return {
    update(data, current, options, disabled) {
      const hook = byId('hook-state')
      byId('pathway').hidden = !current || !data?.watching || options.enabled === false
      hook.textContent = data?.responseAt ? '网关 Hook 已收到响应' : data?.requestAt ? '网关 Hook 已收到请求' : '网关 Hook 待命'
      hook.dataset.live = String(Boolean(data?.requestAt))
      hook.title = data?.responseAt ? date(data.responseAt) : ''
      byId('server-state').textContent = ['codexhost','belay','orca'].includes(data?.client) ? '本机客户端接续'
        : options.deliveryMode === 'background' ? 'App Server 仅后台'
        : options.deliveryMode === 'window' ? 'App Server 排队 · 原窗口优先' : 'App Server 自动接续'
      viewer.checked = options.historyViewer === true
      viewer.disabled = disabled
      rows = (Array.isArray(data?.history?.rows) ? data.history.rows : []).filter(row =>
        uuid.test(row?.source) && uuid.test(row.thread) && Number.isFinite(row.at))
      port = data?.history?.port
      canView = current && viewer.checked && Number.isInteger(port) && port > 0 && port <= 65535 && typeof magpie.open === 'function'
      // Rotating short-lived links must not steal focus from a command.
      const key = JSON.stringify([canView, viewer.checked, rows.map(({source, thread, at, via, surface, confirmed, current, length, preemptive}) =>
        [source, thread, at, via, surface, confirmed, current, length, preemptive])])
      if (key === previous) return
      previous = key
      render()
    }
  }
}
