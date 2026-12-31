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

test('the desktop sidebar can still load either cached entry after a plugin upgrade', async () => {
  const pkg = JSON.parse(await read('package.json'))
  // v1.9.0 used providers.html. Change the entry URL to replace its cached frame.
  assert.equal(pkg.magpie.page.file, 'page/index.html')
  const html = await read(pkg.magpie.page.file)
  assert.equal(pkg.magpie.options.queueHandoff, undefined)
  assert.equal(pkg.magpie.options.askBranch, undefined)
  assert.doesNotMatch(html, /id="(?:queueHandoff|askBranch)"/)
  assert.equal(pkg.magpie.options.stopOnRejection, true)
  assert.match(html, /供应商返回 HTTP 400 时自动接续主会话/)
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

async function settingsPage(initial, list, runtimeCSS = '') {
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
    if (!elements.has(selector)) elements.set(selector, new Element())
    return elements.get(selector)
  }
  element('fieldset').disabled = true
  element('#provider-choices').append(new Element('summary'))
  for (const name of ['handoff', 'review', 'privacy']) {
    const tab = element('#' + name + '-tab')
    tab.tag = 'button'
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-controls', name + '-panel')
    element('.settings-tabs').append(tab)
    element('#' + name + '-panel').hidden = name !== 'handoff'
  }
  const magpie = {ready: Promise.resolve(), read: async () => list, options: {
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
  }, magpie, atob, clearTimeout, setTimeout, setInterval(fn) { refresh = fn },
  getComputedStyle: () => ({getPropertyValue: key =>
    key === '--pirten-runtime' ? runtimeCSS.match(/--pirten-runtime:([^}]+)/)?.[1] || '' : ''})})
  return {
    element, saved,
    update(css) { runtimeCSS = css; refresh() },
    failSaving() { failSave = true },
    focused: () => focused,
    button: id => [...element('#providers').children, ...element('#available-providers').children]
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

test('the first provider selection needs no setup step and stays quiet until a stop', async t => {
  const {css} = await statusFiles(t)
  const page = await settingsPage({}, [{id:'p2'}, {id:'pirten'}], await css({}))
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
  for (const [client, name, method] of [['cli','独立终端','优先原标签页接续'],
      ['shared','终端 · 共用后台','优先原标签页接续'], ['desktop','Codex 桌面端','新会话接续']]) {
    page.update(await css({client, watching:true, reviewAvailable:false}))
    assert.equal(page.element('#client-name').textContent, name)
    assert.equal(page.element('#client-method').textContent, method)
    assert.equal(page.element('#review-unavailable').hidden, false)
    assert.equal(page.element('#client-detail').hidden, true)
    assert.equal(page.element('#runtime-state').textContent, '正在监控')
  }
  page.update(await css({watching:true, client:'cli', reviewAvailable:'python-missing'}))
  assert.equal(page.element('#review-unavailable').hidden, false)
  assert.match(page.element('#review-unavailable').textContent, /空闲审查需要 Python 3/)
  assert.equal(page.element('#runtime-state').textContent, '正在监控')
  page.update(await css({watching:true, client:'cli', delivery:'app-server-profile'}))
  assert.match(page.element('#client-detail').textContent, /设置与原会话不一致/)
  page.update(await css({watching:true, client:'cli', at:Date.now()-90000}))
  assert.equal(page.element('#client').hidden, true)
  assert.equal(page.element('#runtime-state').textContent, '状态未知')
})
