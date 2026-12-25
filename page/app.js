const fields = document.querySelector('fieldset')
const enabled = document.querySelector('#enabled')
const delay = document.querySelector('#delay')
const tabMode = document.querySelector('#tabMode')
const status = document.querySelector('output')
let options = {}

function render() {
  enabled.checked = options.enabled !== false
  delay.value = String(options.delaySeconds || 3)
  tabMode.value = options.tabMode === 'new' ? 'new' : 'same'
  tabMode.disabled = !enabled.checked
  delay.disabled = !enabled.checked
}

async function init() {
  try {
    await magpie.ready
    options = await magpie.options.get() || {}
    render()
    fields.disabled = false
  } catch {
    status.value = '无法读取配置，请在 Magpie 插件页重新打开。'
  }
}

fields.addEventListener('change', async () => {
  fields.disabled = true
  const next = { ...options, enabled: enabled.checked, delaySeconds: Number(delay.value), tabMode: tabMode.value }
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
