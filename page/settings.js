const fields = document.querySelector('fieldset')
const enabled = document.querySelector('#enabled')
const protectTools = document.querySelector('#protect-tools')
const askBranch = document.querySelector('#askBranch')
const providers = document.querySelector('#providers')
const providerStatus = document.querySelector('#provider-status')
const retryProviders = document.querySelector('#retry-providers')
const delay = document.querySelector('#delay')
const tabMode = document.querySelector('#tabMode')
const status = document.querySelector('output')
let options = {}

function selected() {
  return new Set(Array.isArray(options.providers) ? options.providers : [options.provider].filter(Boolean))
}

function render() {
  enabled.checked = options.enabled !== false
  if (protectTools) protectTools.checked = options.protectTools !== false
  askBranch.checked = options.askBranch === true
  askBranch.disabled = !enabled.checked
  delay.value = String(options.delaySeconds || 3)
  tabMode.value = options.tabMode === 'new' ? 'new' : 'same'
  tabMode.disabled = !enabled.checked
  delay.disabled = !enabled.checked
  for (const button of providers.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(selected().has(button.dataset.provider)))
  }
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
    options = { ...await magpie.options.get() }
    delete options.alerts
    delete options.quality
    render()
    fields.disabled = false
    await loadProviders()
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
    status.value = '已保存'
  } catch {
    status.value = '保存失败，请重试。'
  } finally {
    render()
    fields.disabled = false
  }
}

fields.addEventListener('change', () => {
  save({ ...options, enabled: enabled.checked, askBranch: askBranch.checked,
    protectTools: protectTools ? protectTools.checked : options.protectTools !== false,
    delaySeconds: Number(delay.value), tabMode: tabMode.value })
})
retryProviders.addEventListener('click', loadProviders)

init()
