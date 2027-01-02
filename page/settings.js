const onMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent)
document.querySelectorAll?.(onMac ? '.windows' : '.mac').forEach(item => { item.hidden = true })
if (onMac) document.querySelector('h1').textContent = 'Pirten百轮守护 · Mac'
const askBranch = document.querySelector('#askBranch')
const continueSubagents = document.querySelector('#continueSubagents')
const desktop = document.querySelector('#desktop')
const belay = document.querySelector('#belay')
const deleteBelayOriginal = document.querySelector('#deleteBelayOriginal')
const archiveClosedBelay = document.querySelector('#archiveClosedBelay')
const belayIdleMinutes = document.querySelector('#belayIdleMinutes')
const continueGoal = document.querySelector('#continueGoal')
// An older cached frame can load this script without the latest Mac controls.
const macSwitches = ['orca', 'followCodexHost', 'groupHandoff', 'usageMonitor']
  .map(key => [key, document.querySelector('#' + key)]).filter(([, input]) => input)
const archiveOriginal = document.querySelector('#archiveOriginal')
const fields = document.querySelector('fieldset')
const enabled = document.querySelector('#enabled')
const nativeFailures = document.querySelector('#nativeFailures')
const xingchiEnabled = document.querySelector('#xingchiEnabled')
const xingchiStrategy = document.querySelector('#xingchiStrategy')
const xingchiContinue = document.querySelector('#xingchiContinue')
const xingchiFallback = document.querySelector('#xingchiFallback')
const xingchiStatus = document.querySelector('#xingchi-status')
const resumeXingchi = document.querySelector('#resumeXingchi')
const protectTools = document.querySelector('#protect-tools')
const rewriteToolCalls = document.querySelector('#rewrite-tool-calls')
const rewriteReplies = document.querySelector('#rewrite-replies')
const stopOnRejection = document.querySelector('#stopOnRejection')
const resumeStopped = document.querySelector('#resumeStopped')
const manualSource = document.querySelector('#manual-source')
const manualResume = document.querySelector('#manual-resume')
const manualInfo = document.querySelector('#manual-info')
const protectSubagents = document.querySelector('#protect-subagents')
const protectMagpie = document.querySelector('#protect-magpie')
const workerRoot = document.querySelector('#workerRoot')
const workerWrite = document.querySelector('#workerWrite')
const idleReview = document.querySelector('#idleReview')
const reviewRepo = document.querySelector('#reviewRepo')
// Both selectors use the same Magpie response. Selection moves an ID between
// guards in a single saved options object, including on slow or failed saves.
const providerGroups = [
  {key: 'providers', name: 'Pirten', selected: document.querySelector('#providers'),
    available: document.querySelector('#available-providers'), choices: document.querySelector('#provider-choices')},
  {key: 'xingchiProviders', name: '星驰', selected: document.querySelector('#xingchi-providers'),
    available: document.querySelector('#xingchi-available-providers'), choices: document.querySelector('#xingchi-provider-choices')}
].filter(group => group.selected && group.available && group.choices)
const providerStatus = document.querySelector('#provider-status')
const retryProviders = document.querySelector('#retry-providers')
const delay = document.querySelector('#delay')
const deliveryMode = document.querySelector('#delivery-mode')
const modeHelp = {
  auto: '终端优先后台接续，需要审批时尝试打开 Windows Terminal 或系统控制台。桌面端优先打开接续会话，未送达时改用后台。',
  background: '不切换窗口，不操作输入框。需要审批或子代理的主会话已关闭时，消息排队等你打开。',
  window: '桌面端打开接续会话。终端有 Python 时尝试原标签页，稳定 20 秒的普通草稿会随接续发送。失败时转用后台或新标签页。'
}
if (onMac) {
  modeHelp.auto = '桌面端优先打开接续会话，未送达时尝试后台。终端使用 App Server，需要审批时尝试打开 Terminal.app。开启分支提问时使用 Python 原窗口助手。'
  modeHelp.background = '不切换窗口，暂停 CodexHost 自动跳转。桌面端和终端使用 App Server，需要审批时排队等你打开。终端跳过额外的分支提问。'
  modeHelp.window = '桌面端优先打开接续会话。终端有 Python 3 时优先原标签页，否则尝试新终端。分支提问需要 Python 3。'
}
const status = document.querySelector('output')
const tabs = [...document.querySelector('.settings-tabs').querySelectorAll('[role="tab"]')].filter(tab => !tab.hidden)
const state = document.querySelector('#runtime-state')
const pause = document.querySelector('#pause')
const reason = document.querySelector('#pause-reason')
const notices = document.querySelector('#notices')
const customPanel = document.querySelector('#continuation-settings')
const editor = customPanel && typeof createContinuationEditor === 'function'
  ? createContinuationEditor(customPanel, patch => save({...options, ...patch})) : undefined
const historyView = typeof createHistoryPanel === 'function' && document.querySelector('#history-panel')
  ? createHistoryPanel(enabled => save({...options, historyViewer: enabled})) : undefined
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
  orca: ['Orca', '在原工作区新建 Codex 聊天'],
  codexhost: ['CodexHost', '原项目接续'],
  belay: ['Belay', '原工作区接续'],
  cli: ['独立终端', '优先原标签页接续'],
  exec: ['codex exec', '仅后台接续'],
  shared: ['终端 · 共用后台', '优先原标签页接续'],
  desktop: ['Codex 桌面端', '新会话接续']
}
const deliveryIssues = {
  'app-server-profile': '新会话设置与原会话不一致，已停止本次交接。',
  'app-server-failed': '正在重试准备接续会话。',
  'desktop-not-opened': '桌面端未确认打开新会话。',
  'resume-unconfirmed': '等待确认交接消息，正在重试打开同一会话。',
  'same-tab-not-ready': '正在后台接续。',
  'resumed-background': '上次接续在后台运行，界面没有自动切换。本轮跑完后从会话列表打开（终端里用 /resume）。',
  'early-limit': '新会话很快再次报错，已停止这条接续。'
}

// Outcomes kept per conversation, each with what the user can do about it.
const outcomes = {
  'compact-unavailable': () => '星驰原会话暂时无法由插件控制。请在原会话使用 /compact。',
  'compact-window': () => '星驰原窗口有草稿或无法确认输入状态。请检查原会话，必要时使用 /compact。',
  'compact-settings': () => '原会话的供应商、模型或权限与记录不符，已暂停本次操作。',
  'compact-unconfirmed': () => '星驰原生压缩或继续任务的结果尚未确认，请查看原会话。',
  'compact-failed': () => '星驰原生压缩失败，请在 Codex 原会话查看原因。',
  'compact-ready': () => '星驰原会话已压缩，可以继续输入。',
  'compact-resumed': () => '星驰原会话已压缩，Codex 已接收继续任务的消息。',
  'compact-resume-failed': () => '星驰原会话已压缩，继续任务时再次失败。请在原会话查看原因。',
  'compact-queued': () => '星驰原会话已压缩。继续任务的消息已排队，在官方 Codex 打开原会话后执行。',
  'handoff-started': () => '已发送接续消息，可在新会话查看进度。',
  'group-preparing': () => '正在核对群成员交接，等待新会话读取摘要和补投消息。',
  'group-confirming': () => '已提交群成员切换，正在核对成员绑定和消息回执。请勿重复派发。',
  'group-resumed': () => '群成员已切换会话，已核实收到补投消息及模型响应。',
  'group-check-needed': () => '无法确认群聊安全接续，已保留原对话。请在群成员中核对会话和最新消息，避免重复派发。',
  'handoff-stopped': () => '原对话状态已变化或有待处理事项，本次交接已停止。',
  'handoff-unconfirmed': () => '无法确认接续消息是否送达，请先检查原项目中的接续会话。',
  'client-unavailable': () => '暂时无法连接原客户端，请检查客户端和本机服务。',
  'archive-waiting-reader': () => '旧对话只剩临时目录占位进程，正在等最终接手会话完成。',
  'archive-idle-countdown': () => '接手会话已完成，连续空闲 5 分钟后将复核并归档旧对话。',
  'archive-waiting-commands': () => '已确认接手，正在等原对话的后台命令结束。',
  'desktop-waiting-writer': () => '已确认接手，正在等 Codex 释放原对话的写入锁。',
  'archive-skipped': () => '原对话或接手状态未通过复核，已保留原对话。',
  'archive-unconfirmed': () => '已申请归档，尚未确认结果。请检查 Codex 的对话列表。',
  'codexhost-archived': () => '已确认原对话在 CodexHost 归档。',
  'orca-archived': () => '已归档 Orca 对应的 Codex 原记录，原聊天标签保留。',
  'desktop-archived': () => '已确认原对话在 Codex 桌面端归档。',
  'belay-delete-waiting': () => '接手已确认，正在等旧任务退出或接手会话满足空闲条件。',
  'belay-delete-waiting-host': () => '正在等 Belay 确认后台任务已退出。',
  'belay-delete-skipped': () => '未通过删除前的状态复核，本次没有删除 Belay 原对话。',
  'belay-delete-unconfirmed': () => '已申请删除，尚未确认 Belay 返回的结果。',
  'belay-source-gone': () => 'Belay 中已找不到原对话。',
  'belay-deleted': () => '已确认删除 Belay 原对话。',
  'belay-codex-archived': () => 'Belay 原对话已关闭，对应的 Codex 记录已确认归档。',
  'belay-codex-skipped': () => 'Belay 已关闭，Codex 记录未通过归档前的状态复核。',
  'belay-codex-unconfirmed': () => 'Belay 已关闭，尚未确认 Codex 记录已归档。',
  'belay-codex-unavailable': () => 'Belay 已关闭，暂时无法通过 CodexHost 同步归档。',
  'subagent-unconfirmed': () => '无法确认补派提示是否送达，已停止重发。',
  'receipt-expired': () => '20 分钟内未能确认接手，本次不自动删除或归档。',
  'resumed-background': item => item.done === 'failed' ? '后台接续因报错停下了。打开接续会话查看。'
    : item.done ? '后台接续已跑完。打开接续会话查看结果。' : '接续在后台运行，界面没有自动切换。跑完后打开接续会话查看。',
  'needs-open': () => '接续消息在排队。打开这个会话即开始，需要审批时在那里确认。',
  forwarded: () => '原会话再次中断，新要求已转给接续会话。打开它查看进展。',
  'forward-refused': () => '已有接续会话，未能确认可以安全转发新要求。请检查接续会话。',
  'resume-unconfirmed': () => '接续消息还没确认送达。打开这个会话即可开始。',
  'app-server-profile': () => '原会话的权限等设置无法原样复原，没有交接。请回原会话处理，或新开会话。',
  'app-server-failed': () => '准备接续会话失败。请确认 Codex 能正常启动。',
  'codex-missing': () => '找不到可用的 Codex 程序。安装或更新 Codex 后，在原会话发一条消息。',
  'missing-directory': () => '原工作目录已不存在。恢复目录后，在原会话发一条消息即可重新接续。',
  'history-unreadable': () => '读不全原会话记录，没有发送残缺的交接。请新开会话交代任务。',
  'early-limit': () => '新会话很快再次报错，已停止这条接续。请检查供应商后手动继续。',
  'subagent-queued': () => '子代理接续消息还在排队。打开这个会话即可执行。',
  'subagent-interrupted': () => '子代理接续停在这个会话里。打开它发一条消息即可继续。',
  'subagent-early-limit': () => '接替的子代理很快又失败，已停止补派。请在主会话确认后继续。',
  'subagent-loop-guard': () => '子代理反复失败，已停止补派。请在主会话确认后继续。',
  'run-stopped': () => '后台接续停下了（原会话设置已改，或多次被打断），没有再自动续跑。打开接续会话发一句“继续”。',
  'draft-cut': () => '搬移输入框草稿时被打断。在原输入框按 Ctrl+Y 找回草稿。'
}
// Threads the user is asked to open, so terminals also get the command.
const openable = new Set(['resumed-background', 'needs-open', 'forwarded', 'forward-refused', 'resume-unconfirmed',
  'subagent-queued', 'subagent-interrupted', 'run-stopped'])
const noticeKey = item => item.status + ':' + item.thread + ':' + item.at
// Dismissals stay in this page: saving an option would restart the plugin.
const dismissed = new Set(readDismissed())
let renderedNotices = ''

function readDismissed() {
  try { return JSON.parse(localStorage.getItem('pirten-dismissed')) || [] } catch { return [] }
}

function dismiss(item) {
  dismissed.add(noticeKey(item))
  try { localStorage.setItem('pirten-dismissed', JSON.stringify([...dismissed].slice(-50))) } catch {}
  renderNotices()
}

function renderMeters(live, ids) {
  const box=document.querySelector('#meter-panel')
  if (!box) return
  const items=onMac && options.usageMonitor!==false && live && runtime?.watching && Array.isArray(runtime.meters)
    ? runtime.meters.filter(m=>m && ids.has(m.provider) && Object.hasOwn(clients,m.surface) && /^[a-f0-9]{6}$/.test(m.suffix) &&
        [m.rounds,m.peak,m.quiet].every(n=>Number.isSafeInteger(n) && n>=0)) : []
  box.hidden=!items.length
  if (!items.length) return
  const warning=items.filter(m=>m.level==='warning' || m.level==='limit').length
  const quiet=items.filter(m=>m.quiet).length
  box.dataset.alert=String(!!(warning || quiet))
  document.querySelector('#meter-summary').textContent='近期会话 '+items.length+
    (warning?' · '+warning+' 条用量预警':'')+(quiet?' · '+quiet+' 条暂无进展':'')
  document.querySelector('#meter-rows').replaceChildren(...items.map(m=>{
    const row=document.createElement('div'),name=document.createElement('strong')
    const usage=document.createElement('span'),note=document.createElement('small')
    name.textContent=(m.member && options.groupHandoff?'@'+m.member:clients[m.surface][0])+' · '+m.suffix+' · '+m.provider
    const rounds = m.roundLimit ?? (m.contextLimit === 1000000 ? 140 : 100)
    const context = m.contextLimit === 1000000 ? '1M' : (m.contextLimit ?? 250000) / 1000 + 'K'
    const calls = Number.isSafeInteger(m.calls) && m.calls >= 0 ? ' · ' + m.calls + ' / ' + (m.callLimit ?? rounds) + ' 次调用' : ''
    usage.textContent = m.rounds + ' / ' + rounds + ' 轮' + calls + ' · 输入峰值 ' + Number((m.peak / 1000).toFixed(1)) + 'K / ' + context
    const messages=[]
    if (m.level==='limit') messages.push('估算已达上限')
    else if (m.level==='warning') messages.push('接近上限')
    if (m.quiet) messages.push(m.quiet+' 分钟未见进展')
    row.dataset.alert=String(!!messages.length)
    if (m.closed) messages.push('本轮已结束')
    note.textContent=messages.join(' · ')
    note.hidden=!messages.length
    row.replaceChildren(name,usage,note)
    return row
  }))
}

function renderNotices() {
  const list = (Array.isArray(runtime?.notices) ? runtime.notices : []).filter(item =>
    Object.hasOwn(outcomes, item?.status) && Date.now() - item.at < 3 * 86400000 && !dismissed.has(noticeKey(item)))
  const signature = list.map(item => noticeKey(item) + (item.done ? ':done' : '')).join()
  notices.hidden = !list.length
  // Unchanged entries keep their buttons focused across status refreshes.
  if (signature === renderedNotices) return
  renderedNotices = signature
  notices.replaceChildren(...list.map(item => {
    const row = document.createElement('div')
    row.dataset.status = item.status
    const text = document.createElement('p')
    text.textContent = outcomes[item.status](item)
    const where = document.createElement('small')
    const terminal = openable.has(item.status) && ['cli', 'shared', 'exec'].includes(item.surface)
    const desktop = openable.has(item.status) && item.surface === 'desktop'
    where.textContent = new Date(item.at).toLocaleString('zh-CN', {hour12: false}) +
      (terminal ? ' · 终端：codex resume ' + item.thread : ' · 会话 ' + item.thread) +
      (desktop ? (onMac ? ' · 在原项目查找 Pirten 接续' : ' · 可按接续编号末四位查找') : '')
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '知道了'
    button.addEventListener('click', () => dismiss(item))
    row.replaceChildren(text, where, button)
    return row
  }))
}

function renderClient(current, paused) {
  const client = current && runtime?.watching && clients[runtime.client]
  const box = document.querySelector('#client')
  box.hidden = !client
  const reviewIssue = document.querySelector('#review-unavailable')
  reviewIssue.hidden = !current || !options.idleReview || ![false, 'unavailable'].includes(runtime?.reviewAvailable)
  reviewIssue.textContent = runtime?.reviewAvailable === 'unavailable'
    ? '暂时无法读取 Codex 线程索引，稍后自动重试。' : '暂时找不到 Codex，仅记录回复次数。'
  if (!client) return
  box.dataset.mode = paused ? 'paused' : runtime.client
  document.querySelector('#client-name').textContent = client[0]
  let method = client[1]
  if (deliveryMode?.value === 'background') method = '仅后台接续'
  else if (deliveryMode?.value === 'auto' && ['cli', 'shared'].includes(runtime.client)) method = '优先后台接续'
  if (Array.isArray(options.targets) && !options.targets.includes(runtime.client)) method = '不在接续范围内'
  document.querySelector('#client-method').textContent = paused ? '等待恢复' : method
  const detail = document.querySelector('#client-detail')
  const issue = deliveryIssues[runtime.delivery]
  detail.hidden = paused || !issue
  detail.textContent = issue || ''
}

const manualResults = {
  'group-preparing': outcomes['group-preparing'](),
  'group-check-needed': outcomes['group-check-needed'](),
  checking: '正在核对原对话和交接记录…',
  started: '新对话已接收交接消息。请在原项目查看进度。',
  duplicate: '已有接续任务，未重复发送。',
  changed: '会话状态已变化或未通过检查，已停止补接。',
  unconfirmed: '无法确认是否送达。请先查看接续对话，避免重复发送。',
  expired: '本次操作已过期，请重新选择。'
}
let choiceSignature, submitting = false
function renderManual(current, paused) {
  if (!onMac) return
  const live = current && runtime?.watching && runtime.stop !== null && options.enabled !== false && !paused
  const choices = live && Array.isArray(runtime.manual?.choices) ? runtime.manual.choices.filter(item =>
    selected().has(item.provider) && clients[item.client] && /^[a-f0-9]{64}$/.test(item.key)) : []
  const signature = JSON.stringify(choices)
  if (choiceSignature !== signature) {
    const before = manualSource.value
    const empty = document.createElement('option')
    empty.value = ''
    empty.textContent = choices.length ? '选择要接续的对话' : '暂无可补接的对话'
    manualSource.replaceChildren(empty)
    for (const item of choices) {
      const option = document.createElement('option')
      const time = new Date(item.ended).toLocaleString('zh-CN', {hour12:false, hour:'2-digit', minute:'2-digit'})
      option.value = item.key
      option.textContent = [time, clients[item.client][0], decodeURIComponent(item.project), item.suffix].join(' · ') +
        (item.reuse ? ' · 复用分支查询对话' : '')
      manualSource.append(option)
    }
    manualSource.value = choices.some(item => item.key === before) ? before : ''
    choiceSignature = signature
  }
  const action = options.manualHandoff
  const result = action && runtime?.manual?.result?.at === action.at ? runtime.manual.result.status : undefined
  const pending = submitting || (action && Date.now() - action.at < 120000 && (!result || result === 'checking'))
  manualSource.disabled = !!pending || !choices.length || fields.disabled
  manualResume.disabled = manualSource.disabled || !choices.some(item => item.key === manualSource.value)
  const picked = choices.find(item => item.key === manualSource.value)
  manualInfo.textContent = !live ? '请先开启自动接续并确认监控正在运行。' :
    pending ? manualResults.checking : picked ? '只接续所选对话，会使用 ' + picked.provider + ' 的额度。' :
      (result && Date.now() - action.at < 300000 && manualResults[result]) ||
      '只显示过去 24 小时仍停在失败轮次的普通对话。接续会使用供应商额度。'
}

const xingchiStates = {
  listening: '正在监听星驰守护选中的 Magpie 供应商',
  'waiting-client': '原会话正由 Codex 窗口占用，正在等待控制权。',
  compacting: 'Codex 正在原会话压缩上下文…',
  resuming: '压缩已完成，正在原会话继续任务…',
  waiting: '等待 Codex 创建本地会话',
  missing: '请为星驰守护选择 Magpie 供应商。',
  blocked: '星驰守护已暂停。请先处理历史校验或账号限制，再恢复。',
  unavailable: '暂时无法读取 Magpie 配置、用量或 Codex 会话信息，正在重试。',
  removed: '星驰守护选中的供应商在 Magpie 中已不可用。',
  scope: '请在接续范围中勾选会话轮数上限和需要守护的客户端。'
}

const xingchiDelivery = {
  auto: '星驰由官方 Codex 打开接续对话。打开失败时保留排队消息。',
  background: '星驰只排队。手动打开接续对话后，Codex 才开始执行。',
  window: '星驰优先在原窗口打开已准备的会话。终端草稿保留在原处。'
}

const workerStates = {starting:'准备中', running:'运行中', cancelling:'停止中', continuing:'接续中',
  'review-wait':'等待补审', 'needs-input':'等待主代理答复',
  completed:'已完成', failed:'失败', cancelled:'已取消', interrupted:'需核实'}
let workerSnapshot
function renderWorkers(current) {
  if (!workerRoot || !workerWrite) return
  const rows = current && Array.isArray(runtime.workers) ? runtime.workers : []
  const snapshot = JSON.stringify([rows, options.workerRoot])
  if (snapshot === workerSnapshot) return
  workerSnapshot = snapshot
  const active = rows.filter(row => ['starting','running','cancelling','continuing','review-wait'].includes(row.state)).length
  const questions = rows.filter(row => row.state === 'needs-input').length
  const summary = [active && active + ' 项进行中', questions && questions + ' 项待答复'].filter(Boolean)
  document.querySelector('#worker-summary').textContent = summary.join(' · ') || (options.workerRoot ? '已开启' : '未开启')
  document.querySelector('#worker-list').replaceChildren(...rows.map(row => {
    const line = document.createElement('div')
    const state = document.createElement('span')
    state.textContent = row.short + ' · ' + (workerStates[row.state] || '未知') + (row.continued ? ' · 已接续' : '')
    const counts = document.createElement('small')
    if (Number.isInteger(row.replies)) {
      const details = [row.questions + ' 次提问', row.replies + ' 次回复']
      if (Number.isInteger(row.firstTurnReplies) && row.firstTurnReplies !== row.replies) {
        details.push('首段 ' + row.firstTurnReplies + ' 次')
      }
      if (row.confirmed === false) details.push('记录待核实')
      else if (row.met != null) details.push(row.met ? '已达 2/15' : '未达标')
      counts.textContent = details.join(' · ')
    }
    line.replaceChildren(state, counts)
    return line
  }))
}

function renderStatus() {
  const active = options.enabled !== false
  const ids = selected()
  const age = Date.now() - runtime?.at
  const current = age >= -5000 && age < 65000
  const xingchi = active && options.xingchiEnabled === true
  const assigned = selected('xingchiProviders')
  let xingchiState = xingchi && current && runtime?.xingchi
  if (!assigned.size) xingchiState = 'missing'
  else if (providerIds && ![...assigned].some(id => providerIds.has(id))) xingchiState = 'removed'
  else if ((Array.isArray(options.targets) && !options.targets.some(id => ['cli','shared','desktop','exec'].includes(id))) ||
      (options.triggers && !options.triggers.includes('turn'))) xingchiState = 'scope'
  else if (!providerIds) xingchiState = 'unavailable'
  if (xingchiStatus) {
    xingchiStatus.hidden = !xingchi
    xingchiStatus.textContent = xingchi ? xingchiStates[xingchiState] || '等待星驰守护启动' : ''
  }
  if (resumeXingchi) {
    resumeXingchi.hidden = !xingchi || xingchiState !== 'blocked'
    resumeXingchi.disabled = resumeXingchi.hidden || fields.disabled
  }
  const paused = active && ids.size > 0 && options.stopOnRejection !== false &&
    runtime?.stop?.at > (Number(options.resumeAfterStop) || 0)
  pause.hidden = !paused
  renderWorkers(current)
  renderManual(current, paused)
  renderMeters(current && active && !paused,ids)
  resumeStopped.disabled = !paused || fields.disabled
  reason.textContent = paused ? reasons[runtime.stop.category] || reasons.rejected : ''
  document.querySelector('#pause-time').textContent = paused
    ? new Date(runtime.stop.at).toLocaleString('zh-CN', {hour12: false}) : ''
  renderClient(current && active && ids.size > 0, paused)
  historyView?.update(runtime, current, options, fields.disabled)
  renderNotices()
  let label = '正在监控'
  if (!active) label = '已关闭'
  else if (paused) label = current ? '已暂停' : '上次记录为暂停'
  else if (options.targets?.length === 0 || options.triggers?.length === 0) label = '未选择接续范围'
  else if (!ids.size && xingchi) label = ({listening:'正在监控', compacting:'正在压缩', resuming:'正在继续',
    'waiting-client':'等待原会话', blocked:'已暂停', missing:'未选择供应商', removed:'供应商不可用',
    scope:'未选择接续范围', unavailable:'状态未知'})[xingchiState] || '待命'
  else if (!ids.size) label = '未选择供应商'
  else if (providerIds && ![...ids].some(id => providerIds.has(id))) label = '供应商不可用'
  else if (runtime === undefined) label = ''
  else if (!current || runtime.stop === null || !providerIds) label = '状态未知'
  else if (!runtime.watching) label = '待命'
  if (xingchi && ids.size) {
    if (paused) label = 'Pirten ' + label
    else if (xingchiState === 'blocked') label = '星驰已暂停'
    else if (xingchiState === 'compacting') label = '星驰正在压缩'
    else if (xingchiState === 'resuming') label = '星驰正在继续'
    else if (label && (label !== '正在监控' || xingchiState !== 'listening')) label = 'Pirten ' + label
  }
  state.dataset.state = paused || (xingchi && xingchiState === 'blocked') ? 'paused' : label === '正在监控' ? 'live' : 'neutral'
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
  fields.hidden = next.id === 'history-tab'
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

function selected(key = 'providers') {
  const star = new Set(Array.isArray(options.xingchiProviders) ? options.xingchiProviders : [])
  if (key === 'xingchiProviders') return star
  const ids = Array.isArray(options.providers) ? options.providers : [options.provider].filter(Boolean)
  return new Set(ids.filter(id => !star.has(id)))
}

function renderProviders(group) {
  const {key, selected: assigned, available, choices} = group
  const ids = selected(key)
  const other = providerGroups.find(item => item !== group)
  const reserved = selected(other?.key ?? 'xingchiProviders')
  for (const button of [...assigned.querySelectorAll('button'), ...available.querySelectorAll('button')]) {
    const {provider: id, label} = button.dataset
    const active = ids.has(id)
    const move = other && !active && reserved.has(id)
    button.textContent = move ? label + ' · 从' + other.name + '移入' : label
    if (move) button.dataset.assigned = other.name
    else delete button.dataset.assigned
    button.hidden = !active && (!providerIds?.has(id) || (!other && reserved.has(id)))
    button.setAttribute('aria-pressed', String(active))
    const list = active ? assigned : available
    if (button.parentElement !== list) list.append(button)
  }
  const summary = choices.querySelector('summary')
  if (summary) summary.textContent = assigned.childElementCount ? '添加供应商' : '选择供应商'
  choices.hidden = ![...available.querySelectorAll('button')].some(button => !button.hidden)
  if (choices.hidden) choices.open = false
}

async function selectProvider(group, button) {
  const id = button.dataset.provider
  const pirten = selected()
  const star = selected('xingchiProviders')
  const pickingStar = group.key === 'xingchiProviders'
  const ids = pickingStar ? star : pirten
  const add = !ids.delete(id)
  if (add) {
    if (!providerIds?.has(id)) return
    ids.add(id)
    if (pickingStar) pirten.delete(id)
    else star.delete(id)
  }
  const next = {...options, providers: [...pirten]}
  delete next.provider
  if (pickingStar || options.xingchiProviders !== undefined) {
    next.xingchiProviders = [...star]
    const since = {...options.xingchiProviderSince}
    if (pickingStar && add) since[id] = Date.now()
    if (!star.has(id)) delete since[id]
    if (Object.keys(since).length) next.xingchiProviderSince = since
    else delete next.xingchiProviderSince
  }
  if (!pickingStar && next.idleReview && !next.reviewSince && pirten.size) next.reviewSince = Date.now()
  await save(next)
  if (button.parentElement === group.available && !group.choices.open) {
    group.choices.querySelector('summary')?.focus()
  } else button.focus()
}

function render() {
  editor?.render(options)
  enabled.checked = options.enabled !== false
  // The desktop can still have a frame from the single-selector version.
  if (nativeFailures) {
    nativeFailures.checked = options.nativeFailures !== false
    nativeFailures.disabled = !enabled.checked
  }
  if (xingchiEnabled) {
    xingchiEnabled.checked = options.xingchiEnabled === true
    xingchiEnabled.disabled = !enabled.checked
  }
  const compact = options.xingchiStrategy !== 'handoff'
  const strategyName = document.querySelector('#xingchi-strategy-name')
  if (strategyName) strategyName.textContent = compact ? '原会话原生压缩' : '新会话接续'
  if (xingchiEnabled && xingchiStrategy && xingchiContinue && xingchiFallback) {
    document.querySelector('#xingchi-options').hidden = !xingchiEnabled.checked
    document.querySelector('#xingchi-compact-options').hidden = !compact
    xingchiStrategy.value = compact ? 'compact' : 'handoff'
    xingchiStrategy.disabled = !enabled.checked || !xingchiEnabled.checked
    xingchiContinue.checked = options.xingchiContinue !== false
    xingchiContinue.disabled = xingchiStrategy.disabled || !compact
    xingchiFallback.checked = options.xingchiFallback === true
    xingchiFallback.disabled = xingchiStrategy.disabled || !compact
    document.querySelector('#xingchi-action').textContent = compact
      ? '确认轮数到限后，自动调用 Codex 原生 /compact。每个失败轮次最多一次。'
      : '用本地交接文件在新会话继续，按下方接续方式打开。'
  }
  askBranch.checked = options.askBranch === true
  askBranch.disabled = !enabled.checked
  continueSubagents.checked = options.continueSubagents === true
  continueSubagents.disabled = !enabled.checked
  for (const [key, input] of macSwitches) {
    input.checked = key === 'usageMonitor' ? options[key] !== false : options[key] === true
    input.disabled = !enabled.checked
  }
  if (desktop) {
    desktop.checked = options.desktop === true
    desktop.disabled = !enabled.checked
  }
  if (belay) belay.checked = options.belay === true
  if (deleteBelayOriginal) {
    deleteBelayOriginal.checked = options.deleteBelayOriginal === true && belay.checked
    deleteBelayOriginal.disabled = !enabled.checked || !belay.checked
  }
  if (archiveClosedBelay) {
    archiveClosedBelay.checked = options.archiveClosedBelay === true && belay.checked
    archiveClosedBelay.disabled = !enabled.checked || !belay.checked
  }
  if (belayIdleMinutes) {
    belayIdleMinutes.value = String([5,15,30,60].includes(options.belayIdleMinutes) ? options.belayIdleMinutes : 0)
    belayIdleMinutes.disabled = !enabled.checked || !belay.checked || !deleteBelayOriginal.checked
  }
  continueGoal.checked = options.continueGoal === true
  continueGoal.disabled = !enabled.checked
  archiveOriginal.checked = options.archiveOriginal === true
  archiveOriginal.disabled = !enabled.checked
  const tools = options.protectTools !== false
  if (protectTools) protectTools.checked = tools
  if (rewriteToolCalls) rewriteToolCalls.checked = options.rewriteToolCalls === true
  if (rewriteReplies) rewriteReplies.checked = options.rewriteReplies === true
  stopOnRejection.checked = options.stopOnRejection !== false
  if (protectSubagents) protectSubagents.checked = options.protectSubagents ?? tools
  if (protectMagpie) protectMagpie.checked = options.protectMagpie === true
  if (workerRoot && workerWrite) {
    workerRoot.value = options.workerRoot || ''
    workerWrite.checked = Boolean(options.workerRoot) && options.workerWrite === true
    workerWrite.disabled = !options.workerRoot
  }
  if (idleReview) idleReview.checked = options.idleReview === true
  document.querySelector('#review-options').hidden = !idleReview.checked
  if (reviewRepo) reviewRepo.value = options.reviewRepo || ''
  delay.value = String(options.delaySeconds || 1)
  delay.disabled = !enabled.checked
  if (deliveryMode) {
    deliveryMode.value = Object.hasOwn(modeHelp, options.deliveryMode) ? options.deliveryMode : 'auto'
    deliveryMode.disabled = !enabled.checked
    const gatewayHelp = document.querySelector('#delivery-help')
    gatewayHelp.textContent = modeHelp[deliveryMode.value]
    gatewayHelp.hidden = xingchiEnabled?.checked && !selected().size
    const xingchiHelp = document.querySelector('#xingchi-delivery')
    if (xingchiHelp) {
      xingchiHelp.hidden = !xingchiEnabled?.checked
      const compactHelp = deliveryMode.value === 'background'
        ? '星驰只通过后台压缩。原窗口独占会话时，等待它释放会话。'
        : '星驰优先通过后台压缩。Windows 独占会话需确认原窗口和空输入框。'
      xingchiHelp.textContent = compact ? compactHelp : xingchiDelivery[deliveryMode.value]
    }
  }
  for (const group of providerGroups) renderProviders(group)
  renderStatus()
}

function showProviders(list) {
  const choices = new Map()
  for (const item of list || []) {
    if (typeof item?.id !== 'string' || !/^[a-z0-9][\w.-]*$/i.test(item.id)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    choices.set(item.id, name && name.toLowerCase() !== item.id.toLowerCase() ? name + '（' + item.id + '）' : item.id)
  }
  providerIds = list ? new Set(choices.keys()) : undefined
  for (const group of providerGroups) {
    const items = new Map(choices)
    for (const id of selected(group.key)) if (!items.has(id)) items.set(id, id)
    group.available.replaceChildren()
    group.selected.replaceChildren(...Array.from(items, ([id, label]) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.provider = id
      button.dataset.label = label
      button.addEventListener('click', () => selectProvider(group, button))
      return button
    }))
  }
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
    if (options.providers === undefined && options.provider === undefined) options.providers = ['pirten']
    delete options.alerts
    delete options.quality
    if (!onMac) delete options.askBranch
    delete options.queueHandoff
    if (!onMac) delete options.tabMode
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
  if (historyView) document.querySelector('#historyViewer').disabled = true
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

fields.addEventListener('change', event => {
  if (event?.target === manualSource) return
  if (editor && customPanel.contains(event.target)) return
  const next = { ...options, enabled: enabled.checked,
    ...(onMac || archiveOriginal.checked || options.archiveOriginal !== undefined
      ? {archiveOriginal: archiveOriginal.checked} : {}),
    protectTools: protectTools ? protectTools.checked : options.protectTools !== false,
    ...(onMac ? {askBranch:askBranch.checked, continueSubagents:continueSubagents.checked,
      ...Object.fromEntries(macSwitches.map(([key, input]) => [key, input.checked])),
      desktop: desktop.checked, continueGoal: continueGoal.checked,
      belay: belay.checked, deleteBelayOriginal: belay.checked && deleteBelayOriginal.checked,
      archiveClosedBelay: belay.checked && archiveClosedBelay.checked,
      belayIdleMinutes: belay.checked && deleteBelayOriginal.checked ? Number(belayIdleMinutes.value) : 0} : {}),
    delaySeconds: Number(delay.value), stopOnRejection: stopOnRejection.checked }
  if (!onMac) delete next.tabMode
  if (nativeFailures && (options.nativeFailures !== undefined || !nativeFailures.checked)) next.nativeFailures = nativeFailures.checked
  if (xingchiEnabled && (options.xingchiEnabled !== undefined || xingchiEnabled.checked)) next.xingchiEnabled = xingchiEnabled.checked
  if (xingchiEnabled?.checked && xingchiStrategy && xingchiContinue && xingchiFallback) {
    next.xingchiStrategy = xingchiStrategy.value === 'handoff' ? 'handoff' : 'compact'
    next.xingchiContinue = xingchiContinue.checked
    next.xingchiFallback = xingchiFallback.checked
  }
  if (enabled.checked && xingchiEnabled?.checked && (!options.xingchiEnabled || options.enabled === false)) {
    next.xingchiSince = Date.now()
  }
  if (rewriteToolCalls) next.rewriteToolCalls = rewriteToolCalls.checked
  if (deliveryMode && (options.deliveryMode || deliveryMode.value !== 'auto')) next.deliveryMode = deliveryMode.value
  if (rewriteReplies) next.rewriteReplies = rewriteReplies.checked
  if (protectSubagents) next.protectSubagents = protectSubagents.checked
  if (protectMagpie) next.protectMagpie = protectMagpie.checked
  if (workerRoot && workerWrite && (event?.target === workerRoot || event?.target === workerWrite)) {
    next.workerRoot = workerRoot.value.trim().replace(/^(["'])(.+)\1$/, '$2')
    next.workerWrite = Boolean(next.workerRoot) && next.workerRoot === options.workerRoot && workerWrite.checked
  }
  if (!onMac && idleReview && reviewRepo) {
    next.idleReview = idleReview.checked
    next.reviewRepo = reviewRepo.value.trim().replace(/^(["'])(.+)\1$/, '$2')
    if (!next.idleReview) next.reviewSince = 0
    else if (!options.idleReview || !options.reviewSince) next.reviewSince = Date.now()
  }
  save(next)
})
retryProviders.addEventListener('click', loadProviders)
resumeStopped.addEventListener('click', () => save({ ...options, resumeAfterStop: Date.now() }))
resumeXingchi?.addEventListener('click', () => {
  const at = Date.now()
  return save({...options, xingchiSince: at, xingchiResumeAfter: at})
})
if (onMac) {
  manualSource.addEventListener('change', renderStatus)
  manualResume.addEventListener('click', async () => {
    renderStatus()
    if (manualResume.disabled || submitting) return
    const key = manualSource.value
    submitting = true
    renderStatus()
    try {
      const latest = await magpie.options.get()
      if (latest.enabled === false || latest.manualHandoff?.at !== options.manualHandoff?.at) {
        options = {...latest}
        status.value = '设置已变更，请重新核对。'
        return
      }
      manualSource.value = ''
      await save({...latest, manualHandoff:{key,at:Date.now()}})
    } catch { status.value = '无法读取最新设置，请重试。' }
    finally { submitting = false; renderStatus() }
  })
}

init()
