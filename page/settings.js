const fields = document.querySelector('fieldset')
const enabled = document.querySelector('#enabled')
const quality = document.querySelector('#quality')
const alerts = document.querySelector('#alerts')
const filter = document.querySelector('#filter')
const providers = document.querySelector('#providers')
const providerStatus = document.querySelector('#provider-status')
const retryProviders = document.querySelector('#retry-providers')
const delay = document.querySelector('#delay')
const tabMode = document.querySelector('#tabMode')
const status = document.querySelector('output')
let options = {}
let snapshot
let loading = false

function selected() {
  return new Set(Array.isArray(options.providers) ? options.providers : [options.provider].filter(Boolean))
}

function render() {
  enabled.checked = options.enabled !== false
  quality.checked = options.quality !== false
  alerts.checked = options.alerts !== false
  alerts.disabled = !quality.checked
  delay.value = String(options.delaySeconds || 3)
  tabMode.value = options.tabMode === 'new' ? 'new' : 'same'
  tabMode.disabled = !enabled.checked
  delay.disabled = !enabled.checked
  for (const button of providers.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(selected().has(button.dataset.provider)))
  }
  renderSessions()
}

function showProviders(list) {
  const choices = new Map()
  for (const item of list) {
    if (typeof item?.id !== 'string' || !/^[a-z0-9][\w.-]*$/i.test(item.id)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    choices.set(item.id, name && name !== item.id ? `${name}（${item.id}）` : item.id)
  }
  for (const id of selected()) if (!choices.has(id)) choices.set(id, id)
  providers.replaceChildren(...Array.from(choices, ([id, name]) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.provider = id
    button.textContent = name
    button.addEventListener('click', () => {
      const ids = selected()
      if (!ids.delete(id)) ids.add(id)
      const next = { ...options, providers: [...ids] }
      delete next.provider
      save(next)
    })
    return button
  }))
  render()
  return choices.size
}

async function loadProviders() {
  retryProviders.hidden = true
  providerStatus.textContent = '正在读取供应商…'
  providerStatus.hidden = false
  try {
    const list = await magpie.read('providers:list')
    if (!Array.isArray(list)) throw new Error('invalid-provider-list')
    const count = showProviders(list)
    providerStatus.hidden = count > 0
    if (!count) providerStatus.textContent = 'Magpie 暂无供应商。'
  } catch {
    showProviders([])
    providerStatus.textContent = '供应商列表读取失败。'
    retryProviders.hidden = false
  }
}

async function init() {
  try {
    await magpie.ready
    options = await magpie.options.get() || {}
    render()
    fields.disabled = false
    await loadProviders()
    refresh()
    setInterval(refresh, 5000)
  } catch {
    providerStatus.hidden = true
    status.value = '无法读取配置，请在 Magpie 插件页重新打开。'
  }
}

async function save(next) {
  if (fields.disabled) return
  fields.disabled = true
  try {
    await magpie.options.set(next)
    options = next
    refresh()
    status.value = '已保存'
  } catch {
    status.value = '保存失败，请重试。'
  } finally {
    render()
    fields.disabled = false
  }
}

fields.addEventListener('change', () => {
  save({ ...options, enabled: enabled.checked, quality: quality.checked, alerts: alerts.checked,
    delaySeconds: Number(delay.value), tabMode: tabMode.value })
})
retryProviders.addEventListener('click', loadProviders)

const states = { ready:'四项齐全', near:'接近上限', limit:'百次上限', interrupted:'已中断',
  working:'进行中', missing:'待完善', waiting:'同步中', limited:'限流', over:'超过百次' }

function element(tag, text, className) {
  const el = document.createElement(tag)
  el.textContent = text
  if (className) el.className = className
  return el
}

function dateText(time) {
  return new Date(time).toLocaleString('zh-CN', {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false})
}

function sessionRow(row) {
  const item = document.createElement('details')
  item.dataset.key = row.provider + '/' + row.id
  const top = document.createElement('summary')
  const headline = element('div', '', 'heading')
  headline.append(element('strong', row.project || row.id.slice(0,13)),
    element('span', states[row.state], 'badge ' + row.state))
  top.append(headline, element('small', [row.provider, row.id.slice(0,13), dateText(row.time)].join('  ·  ')))
  const checks = element('div', '', 'checks')
  for (const [name, value, pass] of [
    ['提问', row.questions < 2 ? row.questions + ' / 2' : row.questions + ' 次', row.questions >= 2],
    ['回复', row.replies < 15 ? row.replies + ' / 15' : row.replies + ' 次', row.replies >= 15 && row.replies <= 100],
    ['工具定义', row.tools ? '有' : '未检测到', row.tools],
    ['调用返回', row.pairs + ' 对', row.pairs > 0]
  ]) checks.append(element('span', name + ' ' + value, pass ? 'ok' : 'warn'))
  if (row.replies) top.append(checks)
  else top.append(element('div','尚无可核对的成功回复','pending'))
  item.append(top)
  if (row.forwarded) item.append(element('p', '另有 ' + row.forwarded + ' 次自动交接或委派。'))
  if (row.replies && row.gaps.length) item.append(element('p', row.gaps.join('，')))
  if (row.state === 'limit') {
    item.append(element('p', '供应商已要求新开会话，请查看接续任务。'))
  } else if (row.state === 'working' || row.state === 'waiting') {
    item.append(element('p', '正在等待当前任务完成。'))
  } else {
    if (row.state === 'limited') item.append(element('p', '供应商暂时限流，额度恢复后可继续。'))
    const command = element('input', '', 'command')
    command.type = 'text'
    command.readOnly = true
    command.setAttribute('aria-label','在原项目中继续会话')
    command.value = 'codex resume ' + (row.model ? '-m ' + row.model + ' ' : '') + row.id
    command.addEventListener('click', () => command.select())
    item.append(element('small','在原项目中继续会话'), command)
  }
  return item
}

function renderSessions() {
  const ids = selected()
  document.querySelector('#sessions').hidden = !quality.checked
  const fresh = document.querySelector('#freshness')
  const rows = document.querySelector('#rows')
  const background = document.querySelector('#background')
  const opened = new Set([...rows.querySelectorAll('details[open]')].map(item => item.dataset.key))
  rows.replaceChildren()
  background.replaceChildren()
  if (!ids.size || !snapshot) {
    fresh.textContent = ids.size ? '等待 Codex CLI 请求…' : '请先选择监控供应商。'
    return
  }
  const all = snapshot.sessions.filter(row => ids.has(row.provider))
  const list = all.filter(row => filter.value === 'all' || (filter.value === 'ready'
    ? !row.gaps.length && row.replies <= 100 : row.gaps.length || ['interrupted','limited','over','near'].includes(row.state)))
  fresh.textContent = '近 7 天 · ' + list.length + ' 条 · 本地更新于 ' + dateText(snapshot.time)
  const aux = snapshot.background.filter(row => ids.has(row.provider))
  if (aux.length) {
    const summary = aux.map(row => row.provider + (row.kind === 'thread_title' ? ' 标题 ' : ' 记忆 ') + row.count + ' 次')
    background.append(element('small', '已分开统计后台请求 · ' + summary.join(' · ')))
    if (aux.some(row => row.kind === 'memory_consolidation')) {
      background.append(element('p','后台记忆曾使用所选供应商，可在 Magpie 的 Codex 记忆设置中单独指定其他模型。'))
    }
  }
  for (const row of list) {
    const item = sessionRow(row)
    item.open = opened.has(item.dataset.key)
    rows.append(item)
  }
  if (!list.length) rows.append(element('p','暂无匹配的会话。'))
}

window.showSessionData = data => {
  if (snapshot?.time === data.time) return
  snapshot = data
  renderSessions()
}
function refresh() {
  if (loading || document.hidden || !selected().size || options.quality === false ||
      document.activeElement?.classList.contains('command')) return
  loading = true
  const script = document.createElement('script')
  script.src = 'session-data.js?t=' + Date.now()
  script.onload = script.onerror = () => { loading = false; script.remove() }
  document.head.append(script)
}
filter.addEventListener('change', renderSessions)
document.addEventListener('visibilitychange', refresh)
init()
