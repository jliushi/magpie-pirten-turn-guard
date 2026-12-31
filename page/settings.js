const fields = document.querySelector('fieldset')
const enabled = document.querySelector('#enabled')
const protectTools = document.querySelector('#protect-tools')
const rewriteToolCalls = document.querySelector('#rewrite-tool-calls')
const rewriteReplies = document.querySelector('#rewrite-replies')
const stopOnRejection = document.querySelector('#stopOnRejection')
const resumeStopped = document.querySelector('#resumeStopped')
const protectSubagents = document.querySelector('#protect-subagents')
const protectMagpie = document.querySelector('#protect-magpie')
const idleReview = document.querySelector('#idleReview')
const reviewRepo = document.querySelector('#reviewRepo')
const providers = document.querySelector('#providers')
const availableProviders = document.querySelector('#available-providers')
const providerChoices = document.querySelector('#provider-choices')
const providerStatus = document.querySelector('#provider-status')
const retryProviders = document.querySelector('#retry-providers')
const delay = document.querySelector('#delay')
const status = document.querySelector('output')
const tabs = [...document.querySelector('.settings-tabs').querySelectorAll('[role="tab"]')]
const state = document.querySelector('#runtime-state')
const pause = document.querySelector('#pause')
const reason = document.querySelector('#pause-reason')
let options = {}
let runtime, providerIds, loadingStatus = false

const reasons = {
  'account-disabled': '平台已永久停用账号的 API 调用',
  'masking-placeholder': '平台因脱敏代理强制停止会话',
  'sensitive-content': '平台检测到疑似真实密钥或敏感违规内容',
  'safety-violation': '平台明确返回安全限制',
  'invalid-reference': '旧版因历史引用无效暂停',
  'early-limit': '旧版因接续后过早撞限暂停',
  rejected: '供应商拒绝了接续请求'
}

const clients = {
  cli: ['独立终端', '优先原标签页接续'],
  shared: ['终端 · 共用后台', '优先原标签页接续'],
  desktop: ['Codex 桌面端', '新会话接续']
}
const deliveryIssues = {
  'app-server-profile': '新会话设置与原会话不一致，已停止本次交接。',
  'app-server-failed': '正在重试准备接续会话。',
  'desktop-not-opened': '桌面端未确认打开新会话。',
  'resume-unconfirmed': '等待确认交接消息，正在重试打开同一会话。',
  'same-tab-not-ready': '正在后台接续。',
  'early-limit': '新会话很快再次报错，已停止这条接续。'
}

function renderClient(current, paused) {
  const client = current && runtime?.watching && clients[runtime.client]
  const box = document.querySelector('#client')
  box.hidden = !client
  const reviewIssue = document.querySelector('#review-unavailable')
  const missingPython = runtime?.reviewAvailable === 'python-missing'
  reviewIssue.hidden = !current || !options.idleReview || (!missingPython && runtime?.reviewAvailable !== false)
  reviewIssue.textContent = missingPython ? '空闲审查需要 Python 3 启动器。' : '暂时找不到 Codex，仅记录回复次数。'
  if (!client) return
  box.dataset.mode = paused ? 'paused' : runtime.client
  document.querySelector('#client-name').textContent = client[0]
  document.querySelector('#client-method').textContent = paused ? '等待恢复' : client[1]
  const detail = document.querySelector('#client-detail')
  const issue = deliveryIssues[runtime.delivery]
  detail.hidden = paused || !issue
  detail.textContent = issue || ''
}

function renderStatus() {
  const active = options.enabled !== false
  const ids = selected()
  const age = Date.now() - runtime?.at
  const current = age >= -5000 && age < 65000
  const paused = active && options.stopOnRejection !== false &&
    runtime?.stop?.at > (Number(options.resumeAfterStop) || 0)
  pause.hidden = !paused
  resumeStopped.disabled = !paused || fields.disabled
  reason.textContent = paused ? reasons[runtime.stop.category] || reasons.rejected : ''
  document.querySelector('#pause-time').textContent = paused
    ? new Date(runtime.stop.at).toLocaleString('zh-CN', {hour12: false}) : ''
  renderClient(current && active && ids.size > 0, paused)
  let label = '正在监控'
  if (!active) label = '已关闭'
  else if (paused) label = current ? '已暂停' : '上次记录为暂停'
  else if (!ids.size) label = '未选择供应商'
  else if (providerIds && ![...ids].some(id => providerIds.has(id))) label = '供应商不可用'
  else if (runtime === undefined) label = ''
  else if (!current || runtime.stop === null || !providerIds) label = '状态未知'
  else if (!runtime.watching) label = '待命'
  state.dataset.state = paused ? 'paused' : label === '正在监控' ? 'live' : 'neutral'
  if (state.textContent !== label) state.textContent = label
}

// Only load a same-folder stylesheet, including in the sandboxed desktop frame.
function refreshStatus() {
  if (loadingStatus || document.hidden || magpie.visible === false) return
  loadingStatus = true
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = 'runtime.css?t=' + Date.now()
  function finish() {
    if (!loadingStatus) return
    clearTimeout(timeout)
    loadingStatus = false
    sheet.onload = sheet.onerror = null
    try {
      const encoded = getComputedStyle(document.documentElement).getPropertyValue('--pirten-runtime').trim()
      const data = JSON.parse(atob(encoded))
      runtime = Number.isFinite(data?.at) ? data : null
    } catch { runtime = null }
    sheet.remove()
    renderStatus()
  }
  const timeout = setTimeout(finish, 5000)
  sheet.onload = sheet.onerror = finish
  document.head.append(sheet)
}

function selectTab(next) {
  for (const tab of tabs) {
    const active = tab === next
    tab.setAttribute('aria-selected', String(active))
    tab.tabIndex = active ? 0 : -1
    document.querySelector('#' + tab.getAttribute('aria-controls')).hidden = !active
  }
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab))
  tab.addEventListener('keydown', event => {
    let next
    switch (event.key) {
      case 'ArrowRight':
        next = tabs[(index + 1) % tabs.length]
        break
      case 'ArrowLeft':
        next = tabs[(index + tabs.length - 1) % tabs.length]
        break
      case 'Home':
        next = tabs[0]
        break
      case 'End':
        next = tabs.at(-1)
        break
      default:
        return
    }
    event.preventDefault()
    selectTab(next)
    next.focus()
  })
}

function selected() {
  return new Set(Array.isArray(options.providers) ? options.providers : [options.provider].filter(Boolean))
}

function render() {
  enabled.checked = options.enabled !== false
  const tools = options.protectTools !== false
  if (protectTools) protectTools.checked = tools
  if (rewriteToolCalls) rewriteToolCalls.checked = options.rewriteToolCalls === true
  if (rewriteReplies) rewriteReplies.checked = options.rewriteReplies === true
  stopOnRejection.checked = options.stopOnRejection !== false
  if (protectSubagents) protectSubagents.checked = options.protectSubagents ?? tools
  if (protectMagpie) protectMagpie.checked = options.protectMagpie === true
  if (idleReview) idleReview.checked = options.idleReview === true
  document.querySelector('#review-options').hidden = !idleReview.checked
  if (reviewRepo) reviewRepo.value = options.reviewRepo || ''
  delay.value = String(options.delaySeconds || 1)
  delay.disabled = !enabled.checked
  const ids = selected()
  for (const button of [...providers.querySelectorAll('button'), ...availableProviders.querySelectorAll('button')]) {
    const active = ids.has(button.dataset.provider)
    button.setAttribute('aria-pressed', String(active))
    const list = active ? providers : availableProviders
    if (button.parentElement !== list) list.append(button)
  }
  const summary = providerChoices.querySelector('summary')
  if (summary) summary.textContent = providers.childElementCount ? '添加供应商' : '选择供应商'
  providerChoices.hidden = availableProviders.childElementCount === 0
  if (providerChoices.hidden) providerChoices.open = false
  renderStatus()
}

function showProviders(list) {
  const choices = new Map()
  for (const item of list || []) {
    if (typeof item?.id !== 'string' || !/^[a-z0-9][\w.-]*$/i.test(item.id)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    choices.set(item.id, name && name.toLowerCase() !== item.id.toLowerCase() ? `${name}（${item.id}）` : item.id)
  }
  providerIds = list ? new Set(choices.keys()) : undefined
  for (const id of selected()) if (!choices.has(id)) choices.set(id, id)
  availableProviders.replaceChildren()
  providers.replaceChildren(...Array.from(choices, ([id, name]) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.provider = id
    button.textContent = name
    button.addEventListener('click', async () => {
      const ids = selected()
      if (!ids.delete(id)) ids.add(id)
      const next = { ...options, providers: [...ids] }
      if (next.idleReview && !next.reviewSince && ids.size) next.reviewSince = Date.now()
      delete next.provider
      await save(next)
      if (button.parentElement === availableProviders && !providerChoices.open) {
        providerChoices.querySelector('summary').focus()
      } else {
        button.focus()
      }
    })
    return button
  }))
  render()
  return providerIds?.size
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
    showProviders(null)
    providerStatus.textContent = '供应商列表读取失败。'
    retryProviders.hidden = false
  }
}

async function init() {
  try {
    await magpie.ready
    options = { ...await magpie.options.get() }
    delete options.alerts
    delete options.quality
    delete options.askBranch
    delete options.queueHandoff
    delete options.tabMode
    fields.disabled = false
    render()
    if (document.head) {
      refreshStatus()
      setInterval(refreshStatus, 5000)
      document.addEventListener('visibilitychange', refreshStatus)
      magpie.onVisibility?.(refreshStatus)
    }
    await loadProviders()
  } catch {
    providerStatus.hidden = true
    status.value = '无法读取配置。'
  }
}

async function save(next) {
  if (fields.disabled) return
  fields.disabled = true
  resumeStopped.disabled = true
  try {
    await magpie.options.set(next)
    options = next
    resumeStopped.textContent = '恢复自动接续'
    status.value = '已保存'
  } catch {
    status.value = '保存失败，请重试。'
    if (next.resumeAfterStop !== options.resumeAfterStop) resumeStopped.textContent = '恢复失败，重试'
  } finally {
    fields.disabled = false
    render()
  }
}

fields.addEventListener('change', () => {
  const next = { ...options, enabled: enabled.checked,
    protectTools: protectTools ? protectTools.checked : options.protectTools !== false,
    delaySeconds: Number(delay.value), stopOnRejection: stopOnRejection.checked }
  if (rewriteToolCalls) next.rewriteToolCalls = rewriteToolCalls.checked
  if (rewriteReplies) next.rewriteReplies = rewriteReplies.checked
  if (protectSubagents) next.protectSubagents = protectSubagents.checked
  if (protectMagpie) next.protectMagpie = protectMagpie.checked
  if (idleReview && reviewRepo) {
    next.idleReview = idleReview.checked
    next.reviewRepo = reviewRepo.value.trim().replace(/^(["'])(.+)\1$/, '$2')
    if (!next.idleReview) next.reviewSince = 0
    else if (!options.idleReview || !options.reviewSince) next.reviewSince = Date.now()
  }
  save(next)
})
retryProviders.addEventListener('click', loadProviders)
resumeStopped.addEventListener('click', () => save({ ...options, resumeAfterStop: Date.now() }))

init()
