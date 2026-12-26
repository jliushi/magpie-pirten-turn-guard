const fields = document.querySelector('fieldset')
const enabled = document.querySelector('#enabled')
const provider = document.querySelector('#provider')
const delay = document.querySelector('#delay')
const tabMode = document.querySelector('#tabMode')
const status = document.querySelector('output')
let options = {}

function render() {
  enabled.checked = options.enabled !== false
  provider.value = options.provider || 'pirten'
  delay.value = String(options.delaySeconds || 3)
  tabMode.value = options.tabMode === 'new' ? 'new' : 'same'
  provider.disabled = !enabled.checked
  tabMode.disabled = !enabled.checked
  delay.disabled = !enabled.checked
}

function showProviders(list) {
  const choices = new Map([['pirten', 'Pirten']])
  for (const item of list) {
    if (typeof item?.id !== 'string' || !/^[a-z0-9][\w.-]*$/i.test(item.id)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    choices.set(item.id, name && name !== item.id ? `${name}（${item.id}）` : (choices.get(item.id) || item.id))
  }
  if (options.provider && !choices.has(options.provider)) choices.set(options.provider, options.provider)
  provider.replaceChildren(...Array.from(choices, ([id, name]) => new Option(name, id)))
}

async function init() {
  try {
    await magpie.ready
    options = await magpie.options.get() || {}
    try {
      const list = await magpie.read('providers:list')
      if (!Array.isArray(list)) throw new Error('invalid-provider-list')
      showProviders(list)
    } catch {
      showProviders([])
      status.value = '暂时无法读取供应商列表。'
    }
    render()
    fields.disabled = false
  } catch {
    status.value = '无法读取配置，请在 Magpie 插件页重新打开。'
  }
}

fields.addEventListener('change', async () => {
  fields.disabled = true
  const next = {
    ...options, enabled: enabled.checked, provider: provider.value,
    delaySeconds: Number(delay.value), tabMode: tabMode.value
  }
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
})

init()
