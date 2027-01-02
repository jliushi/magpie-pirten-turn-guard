import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { publish } from '../runtime.mjs'
import { readStop, recordStop } from '../stop.mjs'

const root = new URL('../', import.meta.url)
const read = file => readFile(new URL(file, root), 'utf8')

test('Mac goal continuation is independent of archiving and opt-in',async()=>{
  const pkg=JSON.parse(await read('package.json'))
  assert.equal(pkg.magpie.options.continueGoal,false)
  const page=await read('page/index.html')
  assert.match(page,/<label class="mac">\s*<span>自动接续目标模式（\/goal）<\/span>\s*<input id="continueGoal" type="checkbox" role="switch">/)
  const js=await read('page/settings.js')
  assert.match(js,/continueGoal\.checked = options\.continueGoal === true/)
  assert.match(js,/continueGoal: continueGoal\.checked/)
  assert.match(js,/continueGoal\.disabled = !enabled.checked/)
})

test('desktop archive is opt-in on both platforms', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.magpie.options.archiveOriginal,false)
  const page = await read('page/index.html')
  assert.match(page,/<label>\s*<span>接续成功后自动归档原对话<\/span>\s*<input id="archiveOriginal" type="checkbox" role="switch" aria-describedby="archive-note">/)
  const js = await read('page/settings.js')
  assert.match(js,/archiveOriginal\.checked = options\.archiveOriginal === true/)
  assert.match(js,/archiveOriginal: archiveOriginal\.checked/)
  assert.match(js,/archiveOriginal\.disabled = !enabled\.checked/)
})

test('the desktop sidebar can still load either cached entry after a plugin upgrade', async () => {
  const pkg = JSON.parse(await read('package.json'))
  // v1.18.0 used providers.html. Change the entry URL to replace its cached frame.
  assert.equal(pkg.magpie.page.file, 'page/index.html')
  assert.equal(pkg.name, 'magpie-pirten-turn-guard')
  assert.equal(pkg.magpie.name, 'Pirten百轮守护')
  const html = await read(pkg.magpie.page.file)
  assert.equal(pkg.magpie.options.queueHandoff, undefined)
  assert.equal(pkg.magpie.options.askBranch, false)
  assert.doesNotMatch(html, /id="queueHandoff"/)
  assert.match(html, /<label class="mac">\s*<span>接续前多发.*\s*<input id="askBranch"/)
  assert.equal(pkg.magpie.options.stopOnRejection, true)
  assert.match(html, /自动守护.*Pirten 和星驰总开关/)
  assert.match(html, /Pirten 守护.*新会话接续/)
  assert.match(html, /星驰守护.*原会话原生压缩/)
  assert.match(html, /用 Codex 原生失败记录为 Pirten 补接/)
  assert.doesNotMatch(html, /星驰直连|官方 Codex 直连|XINGCHI_API_KEY/)
  for (const text of [html, pkg.magpie.summary.zh, await read('README.md')]) {
    assert.match(text, /GPT.*100 轮.*100 次调用.*250K/)
    assert.doesNotMatch(text, /Gemini|140 轮/i)
    assert.doesNotMatch(text, /预警|加分|凑轮|340K|111 轮|119 次调用/)
  }
  assert.match(html, /主会话和只缺工具记录的子代理.*超过 90 次.*停止补审/)
  assert.match(html, /累计调用.*上限.*停止.*补审/)
  assert.match(pkg.magpie.summary.en, /GPT.*100 replies.*100 calls.*250K/)
  assert.doesNotMatch(pkg.magpie.summary.en, /Gemini|140 replies/i)
  assert.doesNotMatch(html, /130 轮|400K|120 次|实验上限/)
  assert.doesNotMatch(html, /preemptEnabled|preemptRounds|preemptCalls/)
  assert.ok(!pkg.files.includes('preempt.mjs'))
  assert.equal(pkg.magpie.options.preemptEnabled, undefined)
  assert.match(html, /插件会尝试接续一次.*报错内容可以为空/)
  assert.equal(pkg.license, 'MIT')
  assert.ok(pkg.files.includes('LICENSE'))
  assert.match(await read('LICENSE'), /^MIT License/)
  assert.ok(pkg.files.includes('runtime.mjs'))
  assert.ok(!pkg.files.includes('page/runtime.css'))
  const intro = (await read('README.md')).split('## 主会话和子代理')[0]
  const description = html.split('<nav')[0].match(/<p class="intro">([^<]+)<\/p>/)?.[1]
  assert.match(description, /HTTP 400.*插件在本地.*生成交接提示.*不调用模型.*新会话沿用原模型设置/)
  assert.match(intro, /magpie plugin add[\s\S]*选择 Codex 使用的供应商/)
  for (const source of [html, await read('page/settings.js'), intro]) {
    assert.doesNotMatch(source, /共享后台|复制命令|本机环境|终端启动方式|环境检测时间|最近接续|已收到回复|toLocaleTimeString/)
  }
  assert.match(html, /<header[^>]*>\s*<h1>Pirten百轮守护<\/h1>\s*<span id="runtime-state" role="status"><\/span>\s*<\/header>/)
  assert.match(html, /<div id="pause" hidden>[\s\S]*?id="resumeStopped"/)
  assert.equal(pkg.magpie.options.tabMode, undefined)
  for (const [key, id] of [['rewriteToolCalls', 'rewrite-tool-calls'], ['rewriteReplies', 'rewrite-replies']]) {
    assert.equal(pkg.magpie.options[key], false)
    assert.match(html, new RegExp('<input id="' + id + '" type="checkbox" role="switch">'))
  }
  for (const [key, id, label] of [
    ['protectTools', 'protect-tools', '加强工具结果脱敏'],
    ['protectSubagents', 'protect-subagents', '加强子代理消息脱敏']
  ]) {
    assert.equal(pkg.magpie.options[key], true)
    assert.match(html, new RegExp('id="privacy-panel"[\\s\\S]*?<span>' + label +
      '</span>\\s*<input id="' + id + '" type="checkbox" role="switch" checked>'))
  }
  assert.equal(pkg.magpie.options.protectMagpie, false)
  assert.match(html, /id="privacy-panel"[\s\S]*?加强 Magpie 脱敏\s*<\/span>\s*<input id="protect-magpie" type="checkbox" role="switch">/)
  for (const name of ['handoff', 'review', 'privacy']) {
    assert.ok(html.includes('aria-controls="' + name + '-panel"'))
    assert.ok(html.includes('role="tabpanel" aria-labelledby="' + name + '-tab"'))
  }
  assert.match(html, /<details id="provider-choices"[^>]* hidden>/)
  assert.match(html, /所有子代理都记录，只有勾选的供应商才会自动补审/)
  assert.match(html, /桌面会话空闲时可在后台补审。你回到 Codex 操作时，插件会停止后台补审，让出会话/)
  assert.match(html, /2 次有效提问和 15 次助手回复/)
  assert.doesNotMatch(html, /tabMode|新标签页/)
  // Magpie retains the parsed sidebar URL while resolving files from the live package.
  for (const entry of ['page/index.html', 'page/providers.html']) {
    assert.ok(pkg.files.includes(entry), entry)
    assert.equal(await read(entry), html, entry)
  }
  const resources = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1])
  assert.ok(resources.includes('_magpie/bridge.js'))
  for (const resource of resources) {
    if (resource === '_magpie/bridge.js') continue
    const file = 'page/' + resource
    assert.ok(pkg.files.includes(file), file)
    assert.ok((await read(file)).trim(), file)
  }
})

test('privacy help starts collapsed and explains each switch in display order', async () => {
  const html = await read(JSON.parse(await read('package.json')).magpie.page.file)
  const panel = html.match(/<section id="privacy-panel"[^>]*>([\s\S]*?)<\/section>/)[1]
  const labels = [...panel.matchAll(/<span>([^<]+)<\/span>/g)].map(match => match[1])
  const help = panel.match(/<\/label>\s*<details class="privacy-help">\s*<summary>[^<]+<\/summary>([\s\S]*?)<\/details>/)
  assert.ok(help, 'collapsed help below the switches')
  const entries = [...help[1].matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([\s\S]+?)<\/dd>/g)]
  assert.deepEqual(entries.map(entry => entry[1]), labels)
  assert.match(entries[0][2], /返回结果/)
  assert.match(entries[1][2], /默认关闭.*调用参数/)
  assert.match(entries[2][2], /默认关闭.*回复/)
  assert.match(entries[3][2], /任务.*回传/)
  assert.match(entries[4][2], /占位符.*还原/)
})

async function settingsPage(initial, list, runtimeCSS = '', platform='Win32', missing=[]) {
  let focused, failSave = false
  const saved = []
  class Element {
    constructor(tag = 'div') {
      this.tag = tag
      this.children = []
      this.attributes = {}
      this.dataset = {}
      this.handlers = {}
      this.open = false
    }
    get childElementCount() { return this.children.length }
    addEventListener(type, handler) { this.handlers[type] = handler }
    setAttribute(name, value) { this.attributes[name] = value }
    getAttribute(name) { return this.attributes[name] }
    querySelectorAll(selector) {
      return this.children.filter(child => selector === 'button'
        ? child.tag === 'button' : child.getAttribute('role') === 'tab')
    }
    querySelector(selector) { return this.children.find(child => child.tag === selector) }
    append(child) {
      if (child.parentElement) {
        const siblings = child.parentElement.children
        siblings.splice(siblings.indexOf(child), 1)
      }
      this.children.push(child)
      child.parentElement = this
    }
    replaceChildren(...children) {
      for (const child of this.children) child.parentElement = null
      this.children = []
      for (const child of children) this.append(child)
    }
    focus() { focused = this }
    remove() {}
  }
  const elements = new Map()
  const element = selector => {
    if (missing.includes(selector)) return null
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  element('fieldset').disabled = true
  element('#provider-choices').append(new Element('summary'))
  element('#xingchi-provider-choices')?.append(new Element('summary'))
  for (const name of ['handoff', 'review', 'privacy']) {
    const tab = element('#' + name + '-tab')
    tab.tag = 'button'
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-controls', name + '-panel')
    element('.settings-tabs').append(tab)
    element('#' + name + '-panel').hidden = name !== 'handoff'
  }
  const magpie = {ready: Promise.resolve(), read: async key => { assert.equal(key, 'providers:list'); return list }, options: {
    get: async () => initial,
    set: async next => {
      if (failSave) throw new Error('save-failed')
      saved.push(JSON.parse(JSON.stringify(next)))
    }
  }}
  let refresh
  const script = await read('page/settings.js')
  await runInNewContext(script, {document: {
    querySelector: element, createElement: tag => new Element(tag),
    head: {append(sheet) {
      assert.match(sheet.href, /^runtime\.css\?t=\d+$/)
      sheet.onload()
    }},
    addEventListener() {}
  }, magpie, navigator:{platform}, atob, clearTimeout, setTimeout, setInterval(fn) { refresh = fn },
  getComputedStyle: () => ({getPropertyValue: key =>
    key === '--pirten-runtime' ? runtimeCSS.match(/--pirten-runtime:([^}]+)/)?.[1] || '' : ''})})
  return {
    element, saved,
    update(css) { runtimeCSS = css; refresh() },
    failSaving() { failSave = true },
    focused: () => focused,
    button: (id, prefix = '') => [...element('#' + prefix + 'providers').children, ...element('#' + prefix + 'available-providers').children]
      .find(button => button.dataset.provider === id)
  }
}

async function statusFiles(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pirten-status-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  return {
    dir,
    async css(values) {
      await publish({at:Date.now(), watching:false, ...values}, dir)
      return readFile(path.join(dir, 'runtime.css'), 'utf8')
    }
  }
}

test('Xingchi selects Magpie providers while the Pirten native switch and platform stop stay independent', async t => {
  const {css} = await statusFiles(t)
  const initial = {providers:[],resumeAfterStop:45}
  const page = await settingsPage(initial, [{id:'xc'},{id:'XingchiAPI'},{id:'p2'}], await css({xingchi:'off'}))
  assert.ok(page.button('xc'))
  assert.ok(page.button('xc','xingchi-'))
  assert.ok(page.button('p2'))
  const toggle = page.element('#xingchiEnabled')
  assert.equal(toggle.checked,false)
  assert.equal(page.element('#nativeFailures').checked,true)
  const start = Date.now()
  toggle.checked = true
  page.element('#nativeFailures').checked = false
  page.element('fieldset').handlers.change({target:toggle})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.saved[0].xingchiEnabled,true)
  assert.equal(page.saved[0].xingchiStrategy,'compact')
  assert.equal(page.saved[0].xingchiContinue,true)
  assert.equal(page.saved[0].xingchiFallback,false)
  assert.equal(page.element('#xingchi-options').hidden,false)
  assert.match(page.element('#xingchi-action').textContent,/原生 .compact/)
  assert.match(page.element('#xingchi-delivery').textContent,/后台压缩/)
  assert.ok(page.saved[0].xingchiSince >= start)
  assert.equal(page.saved[0].nativeFailures,false)
  assert.deepEqual(page.saved[0].providers,[])
  assert.match(page.element('#xingchi-status').textContent,/选择 Magpie 供应商/)
  await page.button('xc','xingchi-').handlers.click()
  assert.deepEqual(page.saved.at(-1).xingchiProviders,['xc'])
  assert.ok(page.saved.at(-1).xingchiProviderSince.xc >= start)
  assert.equal(page.button('xc','xingchi-').parentElement,page.element('#xingchi-providers'))
  page.update(await css({xingchi:'listening'}))
  assert.equal(page.element('#runtime-state').textContent,'正在监控')
  page.update(await css({xingchi:'compacting'}))
  assert.match(page.element('#xingchi-status').textContent,/压缩上下文/)
  page.update(await css({xingchi:'resuming'}))
  assert.match(page.element('#xingchi-status').textContent,/继续任务/)
  const strategy = page.element('#xingchiStrategy')
  page.element('#xingchiContinue').checked = false
  page.element('#xingchiFallback').checked = true
  strategy.value = 'handoff'
  page.element('fieldset').handlers.change({target:strategy})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.saved.at(-1).xingchiStrategy,'handoff')
  assert.equal(page.saved.at(-1).xingchiContinue,false)
  assert.equal(page.saved.at(-1).xingchiFallback,true)
  assert.equal(page.element('#xingchi-compact-options').hidden,true)
  assert.equal(page.element('#xingchiContinue').disabled,true)
  assert.equal(page.element('#xingchi-delivery').hidden,false)
  page.update(await css({xingchi:'blocked'}))
  assert.match(page.element('#xingchi-status').textContent,/已暂停/)
  const resume = page.element('#resumeXingchi')
  assert.equal(resume.hidden,false)
  await resume.handlers.click()
  assert.equal(page.saved.at(-1).resumeAfterStop,45)
  assert.equal(page.saved.at(-1).xingchiSince,page.saved.at(-1).xingchiResumeAfter)
  page.update(await css({xingchi:'missing'}))
  assert.match(page.element('#xingchi-status').textContent,/选择 Magpie 供应商/)
  assert.equal(resume.hidden,true)
})

test('Magpie provider moves persist both assignments together, including when paused and after a failed save', async t => {
  const {css} = await statusFiles(t)
  const list = [{id:'pirten'},{id:'p2'},{id:'custom-xc',name:'星驰副号'}]
  const page = await settingsPage({providers:['pirten','p2'],xingchiEnabled:true,
    xingchiProviders:['custom-xc'],xingchiProviderSince:{'custom-xc':123}},list,await css({watching:true,xingchi:'blocked'}))
  assert.equal(page.element('#runtime-state').textContent,'星驰已暂停')
  assert.match(page.button('p2','xingchi-').textContent,/从Pirten移入/)
  assert.match(page.button('custom-xc').textContent,/星驰副号（custom-xc）.*从星驰移入/)
  const since = Date.now()
  await page.button('p2','xingchi-').handlers.click()
  assert.equal(page.saved.length,1)
  assert.deepEqual(page.saved[0].providers,['pirten'])
  assert.deepEqual(page.saved[0].xingchiProviders,['custom-xc','p2'])
  assert.equal(page.saved[0].xingchiProviderSince['custom-xc'],123)
  assert.ok(page.saved[0].xingchiProviderSince.p2>=since)
  const loaded = await settingsPage(page.saved[0],list)
  assert.equal(loaded.button('p2','xingchi-').parentElement,loaded.element('#xingchi-providers'))
  await loaded.button('p2').handlers.click()
  assert.deepEqual(loaded.saved[0].providers,['pirten','p2'])
  assert.deepEqual(loaded.saved[0].xingchiProviders,['custom-xc'])
  assert.deepEqual(loaded.saved[0].xingchiProviderSince,{'custom-xc':123})
  loaded.failSaving()
  await loaded.button('custom-xc').handlers.click()
  assert.equal(loaded.saved.length,1)
  assert.equal(loaded.button('custom-xc','xingchi-').parentElement,loaded.element('#xingchi-providers'))
  assert.equal(loaded.button('custom-xc').parentElement,loaded.element('#available-providers'))
})

test('an older Pirten-only frame cannot silently take a Magpie supplier assigned to Xingchi', async () => {
  const initial = {providers:['p2'],xingchiProviders:['xc'],xingchiEnabled:true,nativeFailures:false}
  const missing = ['#xingchiEnabled','#xingchi-providers','#xingchi-available-providers','#xingchi-provider-choices',
    '#xingchi-delivery','#xingchi-status','#xingchiStrategy','#nativeFailures']
  const page = await settingsPage(initial,[{id:'p2'},{id:'xc'}],'','Win32',missing)
  assert.equal(page.button('xc').hidden,true)
  assert.equal(page.button('p2').hidden,false)
  page.element('#enabled').checked = false
  page.element('fieldset').handlers.change()
  assert.equal(page.saved[0].enabled,false)
  assert.deepEqual(page.saved[0].xingchiProviders,['xc'])
  assert.equal(page.saved[0].nativeFailures,false)
})

test('worker status shows questions separately from active work without displaying message bodies', async () => {
  const rows = [{short:'aaaa1111',state:'needs-input',question:'不应展示',firstTurnReplies:12,
    questions:3,replies:17,confirmed:true,met:true},
    {short:'bbbb2222',state:'running',questions:2,replies:15,confirmed:false,met:false}]
  const css = ':root{--pirten-runtime:'+Buffer.from(JSON.stringify({at:Date.now(),watching:true,workers:rows})).toString('base64')+'}'
  const page = await settingsPage({providers:['pirten'],workerRoot:'D:/work'},[{id:'pirten'}],css)
  assert.equal(page.element('#worker-summary').textContent,'1 项进行中 · 1 项待答复')
  const label = page.element('#worker-list').children[0].children[0].textContent
  assert.equal(label,'aaaa1111 · 等待主代理答复')
  assert.equal(page.element('#worker-list').children[0].children[1].textContent,'3 次提问 · 17 次回复 · 首段 12 次 · 已达 2/15')
  assert.equal(page.element('#worker-list').children[1].children[1].textContent,'2 次提问 · 15 次回复 · 记录待核实')
})

test('worker dispatch requires a directory and changing the project resets write access', async () => {
  const page = await settingsPage({providers:['pirten'],workerRoot:'',workerWrite:false}, [{id:'pirten'}])
  const root = page.element('#workerRoot'), write = page.element('#workerWrite')
  const change = async target => {
    page.element('fieldset').handlers.change({target})
    await new Promise(resolve => setImmediate(resolve))
    return page.saved.at(-1)
  }
  assert.equal(write.disabled,true)
  root.value = '"D:\\work"'
  assert.equal((await change(root)).workerRoot,'D:\\work')
  assert.equal(write.disabled,false)
  write.checked = true
  assert.equal((await change(write)).workerWrite,true)
  root.value = 'D:\\other'
  assert.equal((await change(root)).workerWrite,false)
  root.value = ''
  await change(root)
  assert.equal(write.disabled,true)
  assert.deepEqual(page.saved.at(-1).providers,['pirten'])
})

test('fresh installs monitor pirten, and mode changes survive reload and failed saves', async () => {
  const {magpie} = JSON.parse(await read('package.json'))
  assert.deepEqual(magpie.options.providers, ['pirten'])
  const page = await settingsPage(magpie.options, [{id:'pirten'}])
  const mode = page.element('#delivery-mode')
  assert.equal(mode.value, 'auto')
  assert.match(page.element('#delivery-help').textContent, /后台/)
  mode.value = 'background'
  page.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.saved.at(-1).deliveryMode, 'background')
  const again = await settingsPage(page.saved.at(-1), [{id:'pirten'}])
  assert.equal(again.element('#delivery-mode').value, 'background')
  again.failSaving()
  again.element('#delivery-mode').value = 'window'
  again.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(again.element('#delivery-mode').value, 'background')
})

test('the first provider selection needs no setup step and stays quiet until a stop', async t => {
  const {css} = await statusFiles(t)
  const page = await settingsPage({providers:[]}, [{id:'p2'}, {id:'pirten'}], await css({}))
  const state = page.element('#runtime-state')
  const choices = page.element('#provider-choices')
  assert.equal(state.textContent, '未选择供应商')
  assert.equal(choices.open, false)
  assert.equal(choices.hidden, false)
  assert.equal(choices.querySelector('summary').textContent, '选择供应商')
  assert.equal(page.saved.length, 0)
  choices.open = true
  await page.button('p2').handlers.click()
  assert.equal(choices.querySelector('summary').textContent, '添加供应商')
  assert.deepEqual(page.saved, [{providers:['p2']}])
  assert.equal(state.textContent, '待命')
  page.update(await css({watching:true}))
  assert.equal(state.textContent, '正在监控')
  assert.equal(page.element('#pause').hidden, true)
  assert.equal(page.element('#resumeStopped').disabled, true)
  page.update(await css({at: Date.now()-90000, watching:true}))
  assert.equal(state.textContent, '状态未知')
  assert.equal(page.saved.length, 1)
})

test('the actual stop file exposes only reason and time, and a failed resume stays paused', async t => {
  const {dir, css} = await statusFiles(t)
  const at = Date.now()-5000
  await recordStop(dir, {session:'private-id',category:'masking-placeholder'}, at)
  const stop = await readStop(dir)
  assert.deepEqual(stop, {category:'masking-placeholder',at})
  const data = await css({stop, watching:true})
  const initial = {providers:['p2'],reviewRepo:'private-folder',idleReview:true}
  const page = await settingsPage(initial, [{id:'p2'}], data)
  assert.equal(page.element('#runtime-state').textContent, '已暂停')
  assert.equal(page.element('#pause-reason').textContent, '平台因脱敏代理强制停止会话')
  assert.equal(page.element('#pause').hidden, false)
  await page.element('#resumeStopped').handlers.click()
  assert.equal(page.element('#pause').hidden, true)
  assert.deepEqual(page.saved[0], {...initial, resumeAfterStop:page.saved[0].resumeAfterStop})
  page.update(data)
  assert.equal(page.element('#runtime-state').textContent, '正在监控')
  const other = await settingsPage(initial, [{id:'p2'}], data)
  other.failSaving()
  await other.element('#resumeStopped').handlers.click()
  assert.equal(other.element('#runtime-state').textContent, '已暂停')
  assert.equal(other.element('#resumeStopped').disabled, false)
  assert.equal(other.element('#resumeStopped').textContent, '恢复失败，重试')
  assert.equal(other.element('#pause').hidden, false)
  assert.equal(other.saved.length, 0)
  assert.deepEqual((await readdir(dir)).sort(), ['pirten-handoff','runtime.css'])
})

test('unavailable status, disabled switch or missing providers never claim monitoring', async t => {
  const {css} = await statusFiles(t)
  const data = await css({watching:true})
  for (const [opts, list, sheet, expected] of [
    [{providers:['p2']}, [{id:'p2'}], '', '状态未知'],
    [{providers:['p2'],enabled:false}, [{id:'p2'}], data, '已关闭'],
    [{providers:['removed']}, [{id:'p2'}], data, '供应商不可用'],
    [{providers:['p2']}, [{id:'p2'}], await css({watching:true,stop:null}), '状态未知'],
    [{providers:[]}, [], data, '未选择供应商']
  ]) {
    const page = await settingsPage(opts, list, sheet)
    assert.equal(page.element('#runtime-state').textContent, expected)
    assert.equal(page.saved.length, 0)
  }
})

test('runtime updates need neither environment scans nor interaction history', async t => {
  const {css} = await statusFiles(t)
  const source = await read('runtime.mjs')
  assert.doesNotMatch(source, /node:child_process|Get-CimInstance|--version|app\.log|usage\.jsonl/)
  const data = await css({at:123,watching:true,env:{cli:'private'},last:{at:123},matchedAt:123})
  const encoded = data.match(/--pirten-runtime:([^}]+)/)[1]
  assert.deepEqual(JSON.parse(atob(encoded)), {at:123,watching:true})
})

test('Mac 手动接续选择明确失败轮次，避免自动选中、重复提交或覆盖其他选项',async t=>{
  const {css}=await statusFiles(t)
  const initial={enabled:true,providers:['pirten'],archiveOriginal:true,belay:true,belayIdleMinutes:5}
  const item={key:'a'.repeat(64),provider:'pirten',ended:Date.now()-80000,project:'19X',suffix:'abcd01',client:'codexhost',reuse:true}
  const page=await settingsPage(initial,[{id:'pirten'}],await css({watching:true,manual:{choices:[item]}}),'MacIntel')
  const select=page.element('#manual-source'),button=page.element('#manual-resume')
  assert.equal(button.disabled,true);assert.equal(select.childElementCount,2)
  assert.match(select.children[1].textContent,/19X.*abcd01.*复用分支查询对话/)
  select.value=item.key;select.handlers.change({stopPropagation(){}});assert.equal(button.disabled,false)
  await button.handlers.click();await button.handlers.click()
  assert.equal(page.saved.length,1);const {manualHandoff,...rest}=page.saved[0]
  assert.deepEqual(rest,initial);assert.equal(manualHandoff.key,item.key);assert.ok(manualHandoff.at>item.ended)
  page.update(await css({watching:true,manual:{choices:[],result:{at:manualHandoff.at,status:'started'}}}))
  assert.match(page.element('#manual-info').textContent,/已接收/);assert.equal(button.disabled,true)
  page.update(await css({watching:true,manual:{choices:[item]},stop:{at:Date.now(),category:'rejected'}}))
  assert.equal(select.disabled,true)
})

test('Windows 自动归档开关可独立保存，停用守护时不能修改', async () => {
  const page = await settingsPage({enabled:true, providers:['pirten','p2']}, [])
  const toggle = page.element('#archiveOriginal')
  assert.equal(toggle.checked,false)
  toggle.checked = true
  page.element('fieldset').handlers.change()
  assert.equal(page.saved.at(-1).archiveOriginal,true)
  assert.deepEqual(page.saved.at(-1).providers,['pirten','p2'])
  const loaded = await settingsPage({...page.saved.at(-1),enabled:false}, [])
  assert.equal(loaded.element('#archiveOriginal').checked,true)
  assert.equal(loaded.element('#archiveOriginal').disabled,true)
})

test('Mac 桌面端单独开启，保留原有 Belay 空闲时间、供应商和目标开关',async()=>{
  const initial={providers:['pirten','2'],enabled:true,delaySeconds:5,askBranch:true,continueGoal:false,
    archiveOriginal:true,belay:true,deleteBelayOriginal:true,archiveClosedBelay:true,belayIdleMinutes:5}
  const page=await settingsPage(initial,[],'','MacIntel')
  assert.equal(page.element('#followCodexHost').checked,false)
  page.element('#followCodexHost').checked=true
  assert.equal(page.element('#groupHandoff').checked,false)
  page.element('#groupHandoff').checked=true
  assert.equal(page.element('#desktop').checked,false)
  assert.equal(page.element('#continueSubagents').checked,false)
  page.element('#continueSubagents').checked=true
  page.element('#desktop').checked=true
  page.element('fieldset').handlers.change()
  const saved=page.saved.at(-1)
  assert.equal(saved.desktop,true)
  assert.equal(saved.followCodexHost,true)
  assert.equal(saved.groupHandoff,true)
  for (const [key,value] of Object.entries(initial)) assert.deepEqual(saved[key],value,key)
  const loaded=await settingsPage(saved,[],'','MacIntel')
  assert.equal(loaded.element('#desktop').checked,true)
  assert.equal(loaded.element('#followCodexHost').checked,true)
  assert.equal(loaded.element('#groupHandoff').checked,true)
  assert.equal(loaded.element('#continueSubagents').checked,true)
  assert.equal(loaded.element('#belayIdleMinutes').value,'5')
})

test('feature buttons switch panels and support keyboard navigation without saving options', async () => {
  const page = await settingsPage({providers: []}, [])
  const handoff = page.element('#handoff-tab')
  const review = page.element('#review-tab')
  const privacy = page.element('#privacy-tab')
  review.handlers.click()
  assert.equal(page.element('#handoff-panel').hidden, true)
  assert.equal(page.element('#review-panel').hidden, false)
  assert.equal(page.element('#privacy-panel').hidden, true)
  assert.equal(review.getAttribute('aria-selected'), 'true')
  const press = (tab, key) => tab.handlers.keydown({key, preventDefault() {}})
  press(review, 'End')
  assert.equal(page.focused(), privacy)
  assert.equal(page.element('#privacy-panel').hidden, false)
  press(privacy, 'ArrowRight')
  assert.equal(page.focused(), handoff)
  press(handoff, 'ArrowLeft')
  assert.equal(page.focused(), privacy)
  press(privacy, 'Home')
  assert.equal(page.focused(), handoff)
  assert.equal(handoff.tabIndex, 0)
  assert.equal(review.tabIndex, -1)
  assert.equal(privacy.tabIndex, -1)
  assert.equal(page.saved.length, 0)
})

test('local masking follows the old value while rewriting model output stays off until chosen', async () => {
  const ids = ['#protect-tools', '#rewrite-tool-calls', '#rewrite-replies', '#protect-subagents']
  const states = page => ids.map(id => page.element(id).checked)
  for (const legacy of [{}, {protectTools:true, protectReplies:true}, {protectTools:false}]) {
    let page = await settingsPage({providers:['p2'], ...legacy}, [])
    const tools = legacy.protectTools !== false
    const expected = [tools, false, false, tools]
    assert.deepEqual(states(page), expected)
    for (const [index, id] of ids.entries()) {
      expected[index] = !expected[index]
      page.element(id).checked = expected[index]
      page.element('fieldset').handlers.change()
      await new Promise(resolve => setImmediate(resolve))
      const saved = page.saved.at(-1)
      assert.deepEqual([saved.protectTools, saved.rewriteToolCalls, saved.rewriteReplies, saved.protectSubagents], expected)
      page = await settingsPage(saved, [])
      assert.deepEqual(states(page), expected)
    }
    page.failSaving()
    page.element('#rewrite-replies').checked = !expected[2]
    page.element('fieldset').handlers.change()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(states(page), expected)
  }
})

test('Magpie masking is opt-in, persists independently and rolls back a failed save', async () => {
  const original = {providers:['pirten','p2'], enabled:false, protectTools:false,
    delaySeconds:3, tabMode:'auto', idleReview:true, reviewSince:123, reviewRepo:'D:\\work'}
  const page = await settingsPage(original, [])
  const control = page.element('#protect-magpie')
  assert.equal(control.checked, false)
  control.checked = true
  page.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  const saved = page.saved.at(-1)
  const {tabMode, ...kept} = original
  assert.deepEqual(saved, {...kept, stopOnRejection:true,
    rewriteToolCalls:false, rewriteReplies:false, protectSubagents:false, protectMagpie:true})
  const loaded = await settingsPage(saved, [])
  const toggle = loaded.element('#protect-magpie')
  assert.equal(toggle.checked, true)
  loaded.failSaving()
  toggle.checked = false
  loaded.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(toggle.checked, true)
  assert.equal(loaded.element('output').value, '保存失败，请重试。')
  control.checked = false
  page.element('fieldset').handlers.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.saved.at(-1).protectMagpie, false)
})

test('adding the first provider keeps the tracking start time for existing children', async () => {
  const page = await settingsPage({providers:[], idleReview:true, reviewSince:123}, [{id:'p2'}])
  await page.button('p2').handlers.click()
  assert.equal(page.saved.at(-1).reviewSince, 123)
})

test('unselected providers stay collapsed and move between lists only after a successful save', async () => {
  const page = await settingsPage({providers: ['pirten'], protectTools: true, delaySeconds: 3},
    [{id: 'pirten'}, {id: 'p2', name: 'P2'}])
  const selected = page.element('#providers')
  const available = page.element('#available-providers')
  const choices = page.element('#provider-choices')
  assert.deepEqual(selected.children.map(button => button.dataset.provider), ['pirten'])
  assert.deepEqual(available.children.map(button => button.dataset.provider), ['p2'])
  assert.equal(choices.open, false)
  assert.equal(choices.hidden, false)
  choices.open = true
  await page.button('p2').handlers.click()
  assert.equal(page.button('p2').parentElement, selected)
  assert.deepEqual(page.saved.at(-1).providers, ['pirten', 'p2'])
  assert.equal(page.saved.at(-1).protectTools, true)
  assert.equal(choices.hidden, true)
  assert.equal(choices.open, false)
  await page.button('p2').handlers.click()
  assert.equal(page.button('p2').parentElement, available)
  assert.equal(choices.open, false)
  assert.equal(page.focused(), choices.querySelector('summary'))
  page.failSaving()
  await page.button('pirten').handlers.click()
  assert.equal(page.button('pirten').parentElement, selected)
  assert.equal(page.element('output').value, '保存失败，请重试。')
  assert.equal(page.element('fieldset').disabled, false)
})

test('empty and legacy selections preserve provider identity and discoverability', async () => {
  const empty = await settingsPage({providers: []}, [{id: 'p2'}])
  assert.equal(empty.element('#provider-choices').querySelector('summary').textContent, '选择供应商')
  assert.equal(empty.element('#provider-choices').open, false)
  empty.element('#provider-choices').open = true
  await empty.button('p2').handlers.click()
  assert.equal(empty.element('#provider-choices').hidden, true)
  assert.deepEqual(empty.saved.at(-1).providers, ['p2'])
  const legacy = await settingsPage({provider: 'old-provider'}, [{id: 'p2'}])
  assert.equal(legacy.button('old-provider').parentElement, legacy.element('#providers'))
  assert.equal(legacy.button('old-provider').textContent, 'old-provider')
  await legacy.button('p2').handlers.click()
  assert.deepEqual(legacy.saved.at(-1).providers, ['old-provider', 'p2'])
  assert.equal(Object.hasOwn(legacy.saved.at(-1), 'provider'), false)
})

test('a disabled stop switch suppresses the old pause and a new stop is resumable', async t => {
  const {css} = await statusFiles(t)
  const stop = {at: Date.now()-5000, category: 'account-disabled'}
  const data = await css({stop,watching:true})
  const config = {providers: ['pirten'], delaySeconds: 3}
  const list = [{id:'pirten'}]
  const disabled = await settingsPage({...config,stopOnRejection:false},list,data)
  assert.equal(disabled.element('#runtime-state').textContent, '正在监控')
  assert.equal(disabled.element('#pause').hidden, true)
  const page = await settingsPage(config,list,data)
  assert.equal(page.element('#pause').hidden, false)
  const before = Date.now()
  await page.element('#resumeStopped').handlers.click()
  const saved = page.saved.at(-1)
  assert.ok(saved.resumeAfterStop >= before)
  assert.equal(saved.delaySeconds, 3)
  page.update(await css({watching:true,stop:{...stop,at:saved.resumeAfterStop+1}}))
  assert.equal(page.element('#runtime-state').textContent, '已暂停')
  assert.equal(page.element('#pause').hidden, false)
})

test('the last observed client determines the method and stale data loses its live indicator', async t => {
  const {css} = await statusFiles(t)
  const page = await settingsPage({providers:['p2'], idleReview:true}, [{id:'p2'}], await css({watching:true}))
  assert.equal(page.element('#client').hidden, true)
  for (const [client, name, method] of [['cli','独立终端','优先后台接续'],
      ['shared','终端 · 共用后台','优先后台接续'], ['desktop','Codex 桌面端','新会话接续']]) {
    page.update(await css({client, watching:true, reviewAvailable:false}))
    assert.equal(page.element('#client-name').textContent, name)
    assert.equal(page.element('#client-method').textContent, method)
    assert.equal(page.element('#review-unavailable').hidden, false)
    assert.equal(page.element('#client-detail').hidden, true)
    assert.equal(page.element('#runtime-state').textContent, '正在监控')
  }
  page.update(await css({watching:true, client:'cli', reviewAvailable:'unavailable'}))
  assert.equal(page.element('#review-unavailable').hidden, false)
  assert.match(page.element('#review-unavailable').textContent, /线程索引/)
  assert.equal(page.element('#runtime-state').textContent, '正在监控')
  page.update(await css({watching:true, client:'cli', delivery:'app-server-profile'}))
  assert.match(page.element('#client-detail').textContent, /设置与原会话不一致/)
  page.update(await css({watching:true, client:'cli', at:Date.now()-90000}))
  assert.equal(page.element('#client').hidden, true)
  assert.equal(page.element('#runtime-state').textContent, '状态未知')
})

test('continuation editor saves zero for immediate deletion and restores the 24 hour default', async () => {
  const html = await read('page/index.html')
  const editor = runInNewContext(await read('page/customize.js') + '\ncreateContinuationEditor')
  const events = {}
  const controls = {}
  const field = id => controls[id] ??= {id, addEventListener(event, fn) { this[event] = fn }}
  const switches = ['imagesAsPaths','retainHandoff','includeTools'].map(id => {
    const input = html.match(new RegExp('<input id="' + id + '"[^>]*>'))[0]
    return Object.assign(field(id), {defaultChecked:input.includes(' checked')})
  })
  const hours = field('handoffRetentionHours')
  const attrs = html.match(/id="handoffRetentionHours" type="number" min="(\d+)" max="(\d+)" value="(\d+)"/)
  ;[, hours.min, hours.max, hours.defaultValue] = attrs
  const prompts = ['handoffPrompt', 'subagentPrompt'].map(id => Object.assign(field(id), {defaultValue:'{brief}'}))
  let saved
  const panel = {querySelector: key => field(key.slice(1)), addEventListener(type, fn) { events[type] = fn },
    querySelectorAll: key => ({'input[role="switch"]':switches, 'input[type="number"]':[hours], textarea:prompts})[key] || []}
  const view = editor(panel, patch => { saved = patch; view.render(patch) })
  view.render({})
  assert.equal(field('imagesAsPaths').checked, false)
  assert.equal(hours.value, '24')
  assert.match(field('main-preview').textContent, /^接续订单管理\n【Pirten 自动接续 /)
  field('retainHandoff').checked = false
  events.change({target:field('retainHandoff')})
  assert.equal(saved.handoffRetentionHours, 0)
  assert.equal(hours.disabled, true)
  assert.equal(field('retainHandoff').checked, false)
  field('imagesAsPaths').checked = true
  events.change({target:field('imagesAsPaths')})
  assert.equal(saved.imagesAsPaths, true)
  assert.equal(saved.handoffRetentionHours, 0)
  field('retainHandoff').checked = true
  events.change({target:field('retainHandoff')})
  assert.equal(saved.handoffRetentionHours, 24)
  assert.equal(hours.disabled, false)
  hours.value = '48'
  events.change({target:hours})
  assert.equal(saved.handoffRetentionHours, 48)
  field('reset-scope').click()
  assert.equal(saved.imagesAsPaths, false)
  assert.equal(saved.handoffRetentionHours, 24)
})

test('Mac 逐条区分接续、等待删除与同步归档，隐藏通知不修改接续设置',async t=>{
  const {css}=await statusFiles(t)
  const initial={providers:['pirten'],desktop:true,belay:true,enabled:true}
  const notices=['resumed-background','belay-delete-waiting','belay-codex-archived'].map((status,index)=>({
    status,thread:'example-'+index,surface:index?'belay':'desktop',at:Date.now()-index
  }))
  const page=await settingsPage(initial,[{id:'pirten'}],await css({watching:true,notices}),'MacIntel')
  const list=page.element('#notices')
  assert.equal(list.children.length,3)
  assert.match(list.children[0].children[0].textContent,/后台运行/)
  assert.match(list.children[1].children[0].textContent,/空闲/)
  assert.match(list.children[2].children[0].textContent,/确认归档/)
  list.children[0].children[2].handlers.click()
  assert.equal(list.children.length,2);assert.equal(page.saved.length,0)
})

test('升级时缓存的旧 Mac 设置页能保存已有选项', async () => {
  const initial = {enabled:true, providers:['pirten'], groupHandoff:true, orca:true, usageMonitor:false}
  const missing = ['#orca', '#followCodexHost', '#groupHandoff', '#usageMonitor', '#meter-panel']
  const page = await settingsPage(initial, [{id:'pirten'}], '', 'MacIntel', missing)
  page.element('#desktop').checked = true
  page.element('fieldset').handlers.change()
  const saved = page.saved.at(-1)
  assert.equal(saved.desktop, true)
  assert.equal(saved.orca, true)
  assert.equal(saved.groupHandoff, true)
  assert.equal(saved.usageMonitor, false)
})

test('Mac 面板分别显示轮数和调用限额、上下文峰值和静默分钟数，关闭后保留群聊接续',async t=>{
  const {css}=await statusFiles(t)
  const readings=[{surface:'codexhost',provider:'pirten',member:'reviewer',suffix:'abc123',rounds:78,calls:85,peak:186200,
    level:'warning',quiet:5,closed:false,text:'不应写入状态页'},
    {surface:'codexhost',provider:'other',suffix:'aabbcc',rounds:2,peak:150,level:'normal',quiet:0}]
  const value=await css({watching:true,meters:readings})
  const data=JSON.parse(Buffer.from(value.match(/--pirten-runtime:([^}]+)/)[1],'base64'))
  assert.equal(data.meters[0].text,undefined)
  const page=await settingsPage({enabled:true,providers:['pirten'],groupHandoff:true},[{id:'pirten'}],value,'MacIntel')
  assert.equal(page.element('#meter-panel').hidden,false)
  assert.equal(page.element('#meter-rows').children.length,1)
  const cells=page.element('#meter-rows').children[0].children
  assert.match(cells[0].textContent,/@reviewer.*abc123/)
  assert.match(cells[1].textContent,/78.*100.*85.*100.*186\.2K/)
  assert.match(cells[2].textContent,/5 分钟/)
  assert.match(cells[1].textContent,/250K/)
  page.update(await css({watching:true,meters:[{...readings[0],roundLimit:100,callLimit:100,contextLimit:250000}]}))
  assert.match(page.element('#meter-rows').children[0].children[1].textContent,/78.*100 轮.*85.*100 次调用.*250K/)
  page.update(await css({watching:true,meters:[{...readings[0],roundLimit:140,contextLimit:1000000}]}))
  assert.match(page.element('#meter-rows').children[0].children[1].textContent,/78.*140.*85.*140.*186\.2K.*1M/)
  page.update(await css({watching:true,meters:[{...readings[0],contextLimit:1000000}]}))
  assert.match(page.element('#meter-rows').children[0].children[1].textContent,/1M/)
  assert.equal(page.element('#usageMonitor').checked,true)
  page.element('#usageMonitor').checked=false;page.element('fieldset').handlers.change()
  assert.equal(page.saved.at(-1).usageMonitor,false)
  assert.equal(page.saved.at(-1).groupHandoff,true)
  const off=await settingsPage(page.saved.at(-1),[{id:'pirten'}],value,'MacIntel')
  assert.equal(off.element('#meter-panel').hidden,true)
  page.update(await css({watching:true,meters:readings,at:Date.now()-90000}))
  assert.equal(page.element('#meter-panel').hidden,true)
})


test('Mac 设置可以单独启用 Orca，显示接手与归档并保留其他客户端选择',async t=>{
  const {css}=await statusFiles(t)
  const live=await css({watching:true,client:'orca',delivery:'orca-started'})
  const page=await settingsPage({enabled:true,providers:['pirten'],desktop:false,archiveOriginal:true,belay:true},[{id:'pirten'}],live,'MacIntel')
  assert.equal(page.element('#orca').checked,false)
  assert.match(page.element('#client-name').textContent,/Orca/)
  page.element('#orca').checked=true;page.element('fieldset').handlers.change()
  const saved=page.saved.at(-1)
  assert.equal(saved.orca,true);assert.equal(saved.desktop,false);assert.equal(saved.belay,true);assert.equal(saved.archiveOriginal,true)
})
