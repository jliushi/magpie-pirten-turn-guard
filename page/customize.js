// Magpie also serves older cached settings pages, so the editor is optional.
function createContinuationEditor(panel, save) {
  const find = id => panel.querySelector('#' + id)
  const groups = ['targets', 'triggers']
  const choices = group => [...panel.querySelectorAll('input[name="' + group + '"]')].filter(item => !item.parentElement.hidden)
  const switches = [...panel.querySelectorAll('input[role="switch"]')]
  const counts = [...panel.querySelectorAll('input[type="number"]')]
  const prompts = [...panel.querySelectorAll('textarea')]

  function number(input, value) {
    if (value === '' || value == null || !Number.isInteger(Number(value))) return Number(input.defaultValue)
    return Math.max(Number(input.min), Math.min(Number(input.max), Number(value)))
  }

  function scope(reset = false) {
    const patch = {}
    for (const group of groups) {
      patch[group] = choices(group).filter(input => reset ? input.defaultChecked : input.checked).map(input => input.value)
    }
    for (const input of switches) patch[input.id] = reset ? input.defaultChecked : input.checked
    for (const input of counts) patch[input.id] = number(input, reset ? input.defaultValue : input.value)
    if (patch.retainHandoff === false) patch.handoffRetentionHours = 0
    delete patch.retainHandoff
    return patch
  }

  function templates(reset = false) {
    const patch = {}
    for (const input of prompts) {
      const value = input.value.trim()
      patch[input.id] = reset || value === input.defaultValue ? '' : value
    }
    return patch
  }

  function preview() {
    const settings = scope()
    const total = settings.targets.length
    const triggers = settings.triggers.length
    const custom = templates()
    const selection = total === choices('targets').length ? '全部对象' : total + ' 类对象'
    find('scope-summary').textContent = total && triggers ? selection + ' · ' + triggers + ' 类报错' : '未选择'
    find('prompt-summary').textContent = custom.handoffPrompt || custom.subagentPrompt ? '自定义' : '默认'
    const common = {source: '示例会话', model: 'pirten/model', provider: 'pirten'}
    const main = custom.handoffPrompt || find('handoffPrompt').defaultValue
    const child = custom.subagentPrompt || find('subagentPrompt').defaultValue
    const brief = '…/brief.json'
    const children = '「Ada」见「…/children/agent.brief.json」'
    const expand = (text, values) => text.replace(/\{([a-z]+)\}/g, (token, name) =>
      Object.hasOwn(values, name) ? values[name] : token)
    find('main-preview').textContent = '接续订单管理\n【Pirten 自动接续 示例会话】' +
      (main.includes('{brief}') ? '' : '请用 UTF-8 读取「' + brief + '」。\n') +
      expand(main, {...common, brief, cwd: 'D:\\project', branch: 'main', turn: '示例轮次', time: '2027-01-01T10:00:00Z'})
    find('child-preview').textContent = '【Pirten 子代理接续】' +
      (child.includes('{children}') ? '' : children + '。\n') +
      expand(child, {...common, children, count: 1})
  }

  panel.addEventListener('input', preview)
  panel.addEventListener('change', event => save(prompts.includes(event.target) ? templates() : scope()))
  find('reset-scope').addEventListener('click', () => save(scope(true)))
  find('reset-prompts').addEventListener('click', () => save(templates(true)))

  return {
    render(options) {
      for (const group of groups) {
        for (const item of choices(group)) {
          item.checked = Array.isArray(options[group]) ? options[group].includes(item.value) : item.defaultChecked
        }
      }
      for (const item of switches) item.checked = item.defaultChecked ? options[item.id] !== false : options[item.id] === true
      for (const item of counts) item.value = String(number(item, options[item.id]))
      const retention = find('retainHandoff')
      if (retention) {
        const hours = find('handoffRetentionHours')
        retention.checked = options.handoffRetentionHours !== 0
        hours.disabled = !retention.checked
        if (hours.disabled) hours.value = hours.defaultValue
      }
      for (const item of prompts) {
        const value = options[item.id]
        item.value = typeof value === 'string' && value.length <= item.maxLength && value.trim()
          ? value : item.defaultValue
      }
      preview()
    }
  }
}
