// Delivery reliability: one live successor, restart survival, approvals,
// outcomes kept per conversation, Codex choice and claim recovery.
// No Codex process, desktop app, console or network is used here.
import { execFile, spawnSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import { cursorFile, followUsage } from '../usage.mjs'
import { candidate, digest, handoffFolder, promptFor, readHandoff, surfaceFile, turnKey } from '../handoff.mjs'
import { codexBinaries, findCodex, launchDesktop, ownerAlive, recoverDrafts, recoverPending, threadProgress, transfer,
  watchRuns } from '../launch.mjs'
import { appServer, queueMessage, resumeThread, successorFor, withdrawHandoff } from '../successor.mjs'
import { clearNotice, notify, publish, readNotices } from '../runtime.mjs'
import { retries, retryDelay, savedSwitch } from '../pirten.hooks.mjs'
import { openTerminalThread } from '../launch.mjs'
import { EventEmitter } from 'node:events'
import { continuation } from '../config.mjs'
import { handoffIndex } from '../history.mjs'
import { nativeFailure, terminalEvent } from '../native-failures.mjs'

const time = new Date(2026, 0, 1, 12)
const uuid = n => {
  const stamp = time.getTime().toString(16).padStart(12, '0')
  return stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-00000000000' + n.toString(16)
}
const source = uuid(1), provider = 'pirten', model = 'pirten/gpt-6.3-astra'
const limit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续'
const record = (type, payload, at = time) => JSON.stringify({timestamp: at.toISOString(), type, payload}) + '\n'
const message = (role, text) => record('response_item', {type: 'message', role, content: [{type: 'input_text', text}]})
const user = text => message('user', text)
const event = (type, extra = {}, at) => record('event_msg', {type, ...extra}, at)
const instant = async () => {}
const forbidden = () => assert.fail('unexpected window or key')

async function home(t) {
  const parent = await realpath(os.tmpdir())
  const root = await mkdtemp(path.join(parent, 'magpie-pirten-delivery-'))
  t.after(async () => {
    assert.ok(path.basename(await realpath(root)).startsWith('magpie-pirten-delivery-'))
    await rm(root, {recursive: true, force: true})
  })
  await mkdir(path.join(root, 'sessions', '2026', '01', '01'), {recursive: true})
  return root
}
const rollout = (root, thread) => path.join(root, 'sessions', '2026', '01', '01', 'rollout-2026-01-01T12-00-00-' + thread + '.jsonl')
const writerLock = (root, thread) => path.join(root, 'thread-writer-locks', thread + '.lock')
const holdWriter = (root, thread) => mkdir(writerLock(root, thread), {recursive: true}) // reading it fails, like a held lock
const freeWriter = (root, thread) => rm(writerLock(root, thread), {recursive: true, force: true})
const folderOf = async (root, turn = 'task') => handoffFolder(root, source, await turnKey(root, source, turn))
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const deadPid = () => spawnSync(process.execPath, ['-e', ''], {windowsHide: true}).pid

function turnRecords(root, {id = 'task', text = '修复接续', approval = 'never', sandbox = 'danger-full-access', at = time, failed = true}) {
  const turn = {model, turn_id: id, cwd: root, sandbox_policy: {type: sandbox}, approval_policy: approval, effort: 'xhigh'}
  return event('task_started', {turn_id: id}, at) + record('turn_context', turn, at) + user(text) +
    event('task_complete', {turn_id: id, ...(failed && {error: {message: limit}})}, at)
}

async function stopped(root, {originator = 'codex-tui', modelProvider = 'magpie', ...turn} = {}) {
  const meta = {id: source, source: originator === 'codex-tui' ? 'cli' : 'vscode', originator, model_provider: modelProvider, cwd: root}
  if (originator === 'shared') Object.assign(meta, {source: 'vscode', originator: 'codex-tui'})
  await writeFile(rollout(root, source), record('session_meta', meta) + turnRecords(root, turn))
  return candidate({session: source, native_session: source, t: time.toISOString(), ms: 0, agent: 'codex', req: model,
    provider, ep: '/v1/responses', status: 400, upstream_status: 400}, +time, provider)
}

// A later message in the same source that was rejected too.
async function again(root, request, turn = {}) {
  const at = new Date(+time + 5000)
  await appendFile(rollout(root, source), turnRecords(root, {id: 'second', text: '再补一个要求', at, ...turn}))
  return {...request, startedAt: +at - 100, ended: +at}
}

// A minimal Codex: separate threads, their own queues, and queued input that
// runs when a server loads the thread.
function codex(root, {daemon = false, standalone = true, finish = true, approval = 'never', sandbox = 'danger-full-access',
    modelProvider = 'magpie'} = {}) {
  const calls = [], queue = [], settings = new Map()
  let threads = 1, items = 0
  const types = {'danger-full-access': 'dangerFullAccess', 'workspace-write': 'workspaceWrite'}
  const profiles = {'danger-full-access': ':danger-full-access', 'workspace-write': ':workspace'}
  const reply = thread => {
    const saved = settings.get(thread) || {}
    const mode = saved.sandbox || sandbox
    return {thread: {id: thread, source: 'vscode', originator: 'pirten_guard'}, model, modelProvider, cwd: root,
      approvalPolicy: saved.approvalPolicy || approval, approvalsReviewer: 'user', reasoningEffort: 'xhigh',
      activePermissionProfile: {id: profiles[mode]}, sandbox: mode === 'danger-full-access'
        ? {type: types[mode]} : {type: types[mode], networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: false, excludeSlashTmp: false}}
  }
  let onTurn
  const run = async (thread, text) => {
    const id = 'run-' + ++items
    onTurn?.(id)
    onTurn = undefined
    await appendFile(rollout(root, thread), event('task_started', {turn_id: id}) + user(text) +
      (finish ? event('task_complete', {turn_id: id}) : ''))
  }
  const server = {
    calls, queue, settings, run,
    get started() { return calls.filter(call => call.method === 'thread/start').length },
    of: thread => queue.filter(entry => entry.threadId === thread),
    open: async (binary, env, work, shared) => {
      if ((shared === true && !daemon) || (shared === false && !standalone)) {
        throw Object.assign(new Error('app-server-closed'), {startup: true})
      }
      return work({holdForTurn(thread, callback) { onTurn = callback }, close: async () => {}, call: async (method, params) => {
        calls.push({method, params, shared, binary})
        const thread = params.threadId
        if (method === 'thread/start') {
          const created = uuid(++threads)
          settings.set(created, {approvalPolicy: params.approvalPolicy})
          return reply(created)
        }
        if (method === 'thread/inject_items') {
          await writeFile(rollout(root, thread), record('session_meta',
            {id: thread, source: 'vscode', originator: 'pirten_guard', model_provider: modelProvider, cwd: root}))
        }
        if (method === 'thread/settings/update') {
          await appendFile(rollout(root, thread), event('thread_settings_applied', {thread_id: thread, thread_settings: {
            model, model_provider_id: modelProvider, approval_policy: params.approvalPolicy, approvals_reviewer: 'user',
            reasoning_effort: params.effort, service_tier: params.serviceTier, disabled_plugin_ids: params.disabledPluginIds}}))
        }
        if (method === 'thread/resume') {
          const result = reply(thread)
          if (shared !== undefined) {
            for (const entry of server.of(thread)) {
              queue.splice(queue.indexOf(entry), 1)
              await run(thread, entry.input[0].text)
            }
          }
          return result
        }
        if (method === 'turn/start') await run(thread, params.input[0].text)
        if (method === 'thread/queue/list') return {data: server.of(thread)}
        if (method === 'thread/queue/add') queue.push({id: 'item-' + ++items, ...params})
        if (method === 'thread/queue/delete') queue.splice(queue.findIndex(entry => entry.id === params.queuedSubmissionId), 1)
        return {}
      }})
    }
  }
  server.prepare = (dir, input) => successorFor(dir, input, ['codex'], server.open)
  server.tools = {
    now: () => +time + 60_000,
    binaries: () => [['codex']],
    heldByDesktop: async () => false,
    withdraw: (binary, dir, thread, from) => withdrawHandoff(binary, dir, thread, from, server.open),
    queue: (binary, dir, thread, clientId, input) => queueMessage(binary, dir, thread, clientId, input, server.open),
    resume: (binary, dir, options, shared) => resumeThread(binary, dir, options, shared, server.open)
  }
  return server
}

// The desktop app: opening a link loads the thread, which runs its queue.
function desktopApp(root, server, opened) {
  return (...args) => launchDesktop(...args, async thread => {
    opened.push(thread)
    for (const entry of server.of(thread)) {
      server.queue.splice(server.queue.indexOf(entry), 1)
      await server.run(thread, entry.input[0].text)
    }
  }, instant)
}

const go = (root, request, server, launch = forbidden, desktop = forbidden, tools = {}) =>
  transfer(root, request, launch, server.prepare, desktop, instant, {...server.tools, ...tools})

test('a simultaneous usage row and native fallback claim the same turn even if the timestamps differ', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const file = rollout(root,source)
  const bytes = (await readFile(file,'utf8')).replace(limit,'HTTP 400: '+limit)
  await writeFile(file,bytes)
  const native = nativeFailure({id:source,model,source:'cli',originator:'codex-tui',model_provider:'magpie'},
    terminalEvent(bytes),{providers:new Set([provider]),routes:new Set(),since:+time-1000,now:+time})
  assert.equal(native.turn,'task')
  const server = codex(root)
  const results = await Promise.all([go(root,{...native,deliveryMode:'background'},server),
    go(root,{...request,ended:+time+10,deliveryMode:'background'},server)])
  assert.deepEqual(results.sort(),['duplicate','resumed-background'])
  assert.equal(server.started,1)
  assert.equal(server.calls.filter(item=>item.method==='thread/queue/add').length,1)
})

const notices = async root => (await readNotices(root)).map(({status, thread, kind, done}) => ({status, thread, kind, done}))

const successRow = (n, extra = {}) => JSON.stringify({session:source, agent:'codex', provider, req:model,
  ep:'/v1/responses', t:time.toISOString(), ms:0, status:200, upstream_status:200, response_id:'response-' + n,
  ...extra}) + '\n'
test('successful replies, warnings and retries through 100 calls never hand off, the next rejected turn does', async t => {
  for (const originator of ['codex-tui', 'Codex Desktop']) {
    const root = await home(t), found = []
    const file = rollout(root, source), usage = path.join(root, 'usage.jsonl')
    await stopped(root, {originator, failed:false})
    const poll = followUsage(usage, r => found.push(r), undefined, undefined, root, {durable:true})
    const completed = event('task_complete', {turn_id:'task'})
    let log = (await readFile(file,'utf8')).replace(completed,'')
    await poll(+time, provider)
    for (let n = 1; n <= 100; n++) {
      // Ten retries or tool calls leave 90 assistant replies.
      if (n > 10) log += record('token_usage_record', {turn_id:'task', thread_id:source, response_id:'response-' + n})
      const warning = n === 85 ? {err:'85 次调用 / 212.5K 输入预警'} : n === 95 ? {err:'85 轮预警'} : {}
      await appendFile(usage, successRow(n, warning))
      if (![56,67,70,80,85,90,95,99,100].includes(n)) continue
      await writeFile(file, log + completed)
      await poll(+time, provider)
      assert.deepEqual(found, [], 'successful response ' + n)
      assert.deepEqual((await json(cursorFile(root))).pending, [])
    }
    await appendFile(usage, successRow(101, {status:400, upstream_status:400, err:limit, response_id:undefined}))
    await poll(+time, provider)
    assert.equal(found.length, 1)
    assert.equal(found[0].trigger, 'turn')
    const server = codex(root)
    assert.equal(await go(root, found[0], server), 'skipped')
    assert.equal(server.started, 0)
    await writeFile(file, log + event('task_complete', {turn_id:'task',error:{message:limit}}))
    const result = await go(root, {...found[0],deliveryMode:'background'},server)
    assert.equal(result, 'resumed-background')
    assert.equal(server.started, 1)
    assert.equal(server.calls.filter(c=>c.method==='thread/queue/add').length, 1)
  }
})

test('upgrade drops early jobs from a prior cursor while retaining an actual failure', async t => {
  const root = await home(t), found = []
  const usage = path.join(root, 'usage.jsonl')
  const boot = () => followUsage(usage, r => found.push(r), undefined, undefined, root, {durable:true})
  const request = await stopped(root)
  const legacy = {...request, turn:'task', trigger:'turn', limit:true,
    preemptive:{rounds:74,calls:74,response:digest('response-74')}}
  await writeFile(usage, successRow(74))
  await boot()(+time, provider)
  const state = await json(cursorFile(root))
  state.progress = [{id:source,provider,waiting:legacy,seen:[]}]
  state.pending = [legacy,{...request,id:uuid(5)}]
  await writeFile(cursorFile(root), JSON.stringify(state))
  await boot()(+time, provider)
  assert.deepEqual(found.map(r => r.id), [uuid(5)])
  const after = await json(cursorFile(root))
  assert.equal(after.progress, undefined)
  assert.deepEqual(after.pending.map(r => r.id), [uuid(5)])
  const server = codex(root)
  assert.equal(await go(root, legacy, server), 'skipped')
  assert.equal(await readHandoff(root, rollout(root, source), legacy), undefined)
  assert.equal(server.calls.length, 0)
})

test('old early queues are withdrawn without reactivating or deleting the user input', async t => {
  const root = await home(t)
  const request = await stopped(root, {approval:'on-request'})
  const server = codex(root, {approval:'on-request'})
  assert.equal(await go(root, {...request, deliveryMode:'background'}, server), 'needs-open')
  const file = path.join(await folderOf(root), 'pending.json')
  const prior = {...await json(file), preemptive:{rounds:56,calls:56}}
  delete prior.waiting
  await writeFile(file, JSON.stringify(prior))
  assert.deepEqual(await recoverPending(root, new Set([provider])), [])
  const keep = savedSwitch([{spec:root,options:{providers:[provider],preemptEnabled:true,preemptRounds:56}}],root)
  assert.equal(keep(provider,prior), false)
  const {withdrawPending} = await import('../launch.mjs')
  server.queue.push({threadId:server.queue[0].threadId, id:'user', clientUserMessageId:'user', input:[{type:'text',text:'继续'}]})
  assert.equal(await withdrawPending(root, async () => ['codex'], keep, server.open), 1)
  assert.deepEqual(server.queue.map(item => item.id), ['user'])
  assert.equal(existsSync(file), false)
})

test('excluded clients, failure types and compaction do not even create an empty successor', async t => {
  for (const [originator, options, extra] of [
    ['codex-tui', {targets:['desktop']}, {}], ['Codex Desktop', {targets:['cli','shared']}, {}],
    ['shared', {targets:['cli']}, {}], ['codex-tui', {triggers:['context','other']}, {}],
    ['codex-tui', {includeCompaction:false}, {compact:true}], ['Codex Desktop', {triggers:[]}, {}]
  ]) {
    const root = await home(t)
    const request = await stopped(root, {originator})
    const server = codex(root)
    const result = await go(root, {...request, ...extra, preferences:continuation(options)}, server)
    assert.equal(result, 'out-of-scope')
    assert.equal(server.calls.length, 0)
  }
})

test('only a new in-scope handoff writes pictures, and a forwarded image uses a text path', async t => {
  const root = await home(t)
  const first = await stopped(root, {text:'第一张'})
  const server = codex(root)
  const preferences = continuation({imagesAsPaths:true})
  const addImage = async (text, data) => {
    const file = rollout(root, source)
    const image = {type:'input_image', image_url:'data:image/png;base64,' + data}
    const original = await readFile(file, 'utf8')
    await writeFile(file, original.replace(user(text), record('response_item', {type:'message', role:'user',
      content:[{type:'input_text', text}, image]})))
  }
  await addImage('第一张', 'AQID')
  assert.equal(await go(root, {...first, preferences:{...preferences,targets:['desktop']}}, server), 'out-of-scope')
  const folder = await folderOf(root)
  assert.equal(existsSync(path.join(folder, 'images')), false)
  const switchTab = async () => {
    const [entry] = server.queue.splice(0, 1)
    assert.equal(entry.input.length, 1)
    assert.equal(entry.input[0].type, 'text')
    await appendFile(rollout(root, uuid(2)), event('task_started', {turn_id:'running'}) + user(entry.input[0].text))
    return 'resumed'
  }
  assert.equal(await go(root, {...first, preferences}, server, switchTab), 'resumed')
  const summary = await json(path.join(folder, 'brief.json'))
  assert.deepEqual([...await readFile(summary.imageFiles[0])], [1,2,3])
  assert.equal(path.dirname(summary.imageFiles[0]), path.join(folder, 'images'))
  await holdWriter(root, uuid(2))
  const second = await again(root, first)
  await addImage('再补一个要求', 'BAUG')
  assert.equal(await go(root, {...second, preferences}, server), 'forwarded')
  const [{input}] = server.of(uuid(2))
  assert.equal(input.length, 1)
  assert.equal(input[0].type, 'text')
  const file = input[0].text.split('[图片本地路径] ').at(-1)
  assert.deepEqual([...await readFile(file)], [4,5,6])
  assert.equal(existsSync(path.join(await folderOf(root, 'second'), 'images')), false)
})

test('the configured multiline command reaches the checked queue and the scope can withdraw it', async t => {
  const root = await home(t)
  const request = await stopped(root, {approval:'on-request'})
  const server = codex(root, {approval:'on-request'})
  const preferences = continuation({targets:['cli'], triggers:['turn'],
    handoffPrompt:'核对 {brief}\n{turn} · {source} · {cwd} · {provider} · {model}'})
  assert.equal(await go(root, {...request, preferences, deliveryMode:'background'}, server), 'needs-open')
  const brief = path.join(await folderOf(root), 'brief.json')
  assert.equal(server.queue[0].input[0].text, '接续原会话\n【Pirten 自动接续 ' + source + '】核对 ' + brief +
    '\ntask · ' + source + ' · ' + root + ' · pirten · ' + model)
  const keep = savedSwitch([{spec:root, options:{providers:['pirten'], targets:['desktop']}}], root)
  const {withdrawPending} = await import('../launch.mjs')
  assert.equal(await withdrawPending(root, async () => ['codex'], keep, server.open), 1)
  assert.equal(server.queue.length, 0)
})

test('auto dispatches CLI through the daemon or stdio without touching the composer', async t => {
  for (const daemon of [true, false]) {
    const root = await home(t)
    const request = await stopped(root, {originator: daemon ? 'shared' : 'codex-tui'})
    const server = codex(root, {daemon})
    let keys = 0
    const status = await go(root, {...request, deliveryMode:'auto'}, server, () => { keys++ }, forbidden,
      {terminal: forbidden})
    assert.equal(status, 'resumed-background')
    assert.equal(keys, 0)
    assert.deepEqual(server.calls.filter(c => c.method === 'thread/resume' && c.shared !== undefined)
      .map(c => c.shared), [daemon])
    assert.equal(server.started, 1)
    assert.equal(server.queue.length, 0)
    const [link] = await handoffIndex(root)
    assert.equal(link.via, daemon ? 'proxy' : 'stdio')
    assert.equal(link.confirmed, true)
    assert.equal(link.thread, uuid(2))
  }
})

test('Mac CLI auto uses the same verified server, configured template and delivery receipt', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const server = codex(root)
  const job = {...request, target:'codexhost', cli:true, deliveryMode:'auto',
    preferences:continuation({handoffPrompt:'从 {brief} 接着做 {turn}'})}
  const calls = []
  const touch = () => { calls.push('typed'); return 'same-tab' }
  assert.equal(await go(root, job, server, touch, forbidden, {prepare:server.prepare}), 'resumed-background')
  assert.deepEqual(calls, [])
  assert.equal(server.started, 1)
  const record = server.calls.find(r => r.method === 'thread/queue/add')
  assert.match(record.params.input[0].text, /brief\.json 接着做 task/)
  assert.equal((await handoffIndex(root))[0].via, 'stdio')
  assert.equal(await go(root, job, server, touch, forbidden, {prepare:server.prepare}), 'duplicate')
})

test('an interactive terminal is only opened for the checked ID and stays out of the command text', async t => {
  const root = await home(t)
  const command = [path.join(root, 'node.exe'), path.join(root, 'codex cli', 'codex.js')]
  let calls = 0
  function start(exe, args, opts) {
    calls++
    assert.equal(path.basename(exe), 'wt.exe')
    assert.deepEqual(args, ['-w', '0', 'new-tab', '-d', root, ...command, 'resume', uuid(2)])
    assert.equal(opts.shell, false)
    const child = Object.assign(new EventEmitter(), {unref() {}})
    queueMicrotask(() => child.emit('spawn'))
    return child
  }
  const local = process.env.LOCALAPPDATA
  try {
    process.env.LOCALAPPDATA = root
    assert.equal(await openTerminalThread(command, root, uuid(2), start), true)
    assert.equal(await openTerminalThread(command, root + '; exit', uuid(2), start), false)
    assert.equal(await openTerminalThread(command, root, 'invalid', start), false)
    assert.equal(calls, 1)
    const fallback = (exe, args, opts) => {
      const child = Object.assign(new EventEmitter(), {unref() {}})
      if (path.basename(exe) === 'wt.exe') queueMicrotask(() => child.emit('error', new Error('ENOENT')))
      else {
        assert.equal(path.basename(exe), 'powershell.exe')
        assert.equal(opts.env.PIRTEN_THREAD, uuid(2))
        assert.equal(opts.env.PIRTEN_SCRIPT, command[1])
        assert.equal(opts.env.PIRTEN_DIRECTORY, root)
        assert.ok(!Buffer.from(args.at(-1), 'base64').toString('utf16le').includes(root))
        queueMicrotask(() => child.emit('spawn'))
      }
      return child
    }
    assert.equal(await openTerminalThread(command, root, uuid(2), fallback), true)
  } finally {
    if (local === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = local
  }
})

test('auto opens the same queued CLI target for approval or unavailable servers, once', async t => {
  for (const approval of ['on-request', 'never']) {
    const root = await home(t)
    const request = await stopped(root, {approval})
    const server = codex(root, {approval, standalone:false})
    const opened = []
    const terminal = async (command, cwd, thread) => {
      opened.push([command, cwd, thread])
      await server.run(thread, server.queue.shift().input[0].text)
      return true
    }
    const job = {...request, deliveryMode:'auto', active: () => true}
    assert.equal(await go(root, job, server, forbidden, forbidden, {terminal}), 'resumed')
    assert.equal(await go(root, job, server, forbidden, forbidden, {terminal}), 'duplicate')
    assert.deepEqual(opened, [[['codex'], root, uuid(2)]])
    assert.equal(server.calls.filter(c => c.method === 'thread/queue/add').length, 1)
    assert.equal(server.calls.some(c => c.method === 'turn/start'), false)
  }
})

test('background mode keeps desktop links and approval windows closed, including at completion', async t => {
  for (const approval of ['on-request', 'never']) {
    const root = await home(t)
    const request = await stopped(root, {approval, originator:'Codex Desktop'})
    const server = codex(root, {approval})
    let shown = 0
    const window = async () => { shown++; return 'desktop-not-opened' }
    const deliveryMode = 'background'
    const status = await go(root, {...request, deliveryMode}, server, window, window, {terminal:window})
    assert.equal(status, approval === 'never' ? 'resumed-background' : 'needs-open')
    await watchRuns(root, new Set([provider]), {...server.tools, deliveryMode, open:window})
    assert.equal(shown, 0)
    assert.equal(server.queue.length, approval === 'never' ? 0 : 1)
  }
})

test('noninteractive codex exec stays in the background even with original window selected', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const file = rollout(root, source)
  await writeFile(file, (await readFile(file, 'utf8')).replace('"source":"cli"', '"source":"exec"')
    .replace('"codex-tui"', '"codex_exec"'))
  const server = codex(root)
  let windows = 0
  const open = async () => { windows++; return 'terminal-unavailable' }
  assert.equal(await go(root, {...request, deliveryMode:'window'}, server, open, open, {terminal:open}), 'resumed-background')
  assert.equal(windows, 0)
  assert.equal((await json(surfaceFile(root, uuid(2)))).surface, 'exec')
})

test('window mode prefers the original tab and switches to native background on helper failure', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const server = codex(root)
  const calls = []
  const status = await go(root, {...request, deliveryMode:'window'}, server,
    (turn, brief, file, options) => { calls.push(options.successor); return 'python-missing' })
  assert.deepEqual(calls, [uuid(2)])
  assert.equal(status, 'resumed-background')
  assert.equal(server.started, 1)
})

// ---- D4: one live successor per source ----

test('a newer limit replaces an older handoff that has not started', async t => {
  const root = await home(t)
  const first = await stopped(root)
  const server = codex(root, {standalone: false})
  assert.equal(await go(root, first, server, () => 'python-missing'), 'resume-unconfirmed')
  const older = await folderOf(root)
  assert.equal(server.of(uuid(2)).length, 1)
  const second = await again(root, first)
  const launched = []
  assert.equal(await go(root, second, server, (turn, brief) => {
    launched.push(brief.user.map(item => item.text))
    return 'launched'
  }), 'launched')
  assert.deepEqual(launched, [['修复接续', '再补一个要求']])
  assert.deepEqual(server.of(uuid(2)), [], 'the older message is withdrawn')
  assert.equal(server.of(uuid(3)).length, 1)
  assert.equal((await json(path.join(older, 'successor.json'))).cancelled, true)
  assert.equal(existsSync(path.join(older, 'pending.json')), false)
  assert.equal(existsSync(path.join(older, 'superseded')), true)
})

test('an older failure processed after a newer one adds no second successor', async t => {
  const root = await home(t)
  const first = await stopped(root)
  const second = await again(root, first)
  const server = codex(root)
  assert.equal(await go(root, second, server, () => 'launched'), 'launched')
  assert.equal(await go(root, first, server), 'superseded')
  assert.equal(server.started, 1)
})

test('a successor that is running gets the new message instead of a second agent', async t => {
  const root = await home(t)
  const first = await stopped(root)
  const server = codex(root)
  const switchTab = async () => {
    const [entry] = server.queue.splice(0, 1)
    await appendFile(rollout(root, uuid(2)), event('task_started', {turn_id: 'running'}) + user(entry.input[0].text))
    return 'resumed'
  }
  assert.equal(await go(root, first, server, switchTab), 'resumed')
  await holdWriter(root, uuid(2))
  const second = await again(root, first)
  assert.equal(await go(root, second, server), 'forwarded')
  assert.equal(server.started, 1)
  const [queued] = server.of(uuid(2))
  assert.match(queued.input[0].text, /^【Pirten 原会话补充】[\s\S]*再补一个要求$/)
  assert.doesNotMatch(queued.input[0].text, /修复接续/, 'only what was added since')
  assert.deepEqual(await notices(root), [{status: 'forwarded', thread: uuid(2), kind: undefined, done: undefined}])
  // The same failure replayed later queues nothing more.
  assert.equal(await go(root, second, server), 'already-continued')
  assert.equal(server.of(uuid(2)).length, 1)
})

test('a finished successor still receives the new message, run in the background or in its window', async t => {
  for (const originator of ['codex-tui', 'Codex Desktop']) {
    const root = await home(t)
    const first = await stopped(root, {originator})
    const server = codex(root)
    const opened = []
    const desktop = desktopApp(root, server, opened)
    const tab = async () => {
      const [entry] = server.queue.splice(0, 1)
      await server.run(uuid(2), entry.input[0].text)
      return 'resumed'
    }
    assert.equal(await go(root, first, server, tab, desktop), originator === 'codex-tui' ? 'resumed' : 'desktop')
    const second = await again(root, first)
    const status = await go(root, second, server, forbidden, desktop)
    assert.equal(status, originator === 'codex-tui' ? 'resumed-background' : 'desktop')
    assert.equal(server.started, 1)
    assert.ok((await threadProgress(root, uuid(2), source)).delivered)
    assert.match(await readFile(rollout(root, uuid(2)), 'utf8'), /再补一个要求/)
    assert.equal(opened.length, originator === 'codex-tui' ? 0 : 2)
    assert.ok(opened.every(thread => thread === uuid(2)))
  }
})

test('desktop follow-ups and interrupted background turns resume the original openai provider', async t => {
  for (const finish of [true, false]) {
    const root = await home(t)
    const server = codex(root, {modelProvider:'openai', finish})
    const first = await stopped(root, {originator:'codex_work_desktop', modelProvider:'openai'})
    const request = {...first, deliveryMode:'background'}
    assert.equal(await go(root, request, server), 'resumed-background')
    if (finish) {
      assert.equal(await go(root, await again(root, request), server), 'resumed-background')
    } else {
      assert.equal(await watchRuns(root, new Set([provider]), server.tools), true)
    }
    assert.equal(server.started, 1)
    const resumes = server.calls.filter(c => c.method === 'thread/resume' && c.shared !== undefined)
    assert.deepEqual(resumes.map(c => c.params.modelProvider), ['openai', 'openai'])
  }
})

test('a message from a narrower turn is never handed to a wider successor', async t => {
  const root = await home(t)
  const first = await stopped(root)
  const server = codex(root)
  assert.equal(await go(root, first, server, async () => {
    const [entry] = server.queue.splice(0, 1)
    await appendFile(rollout(root, uuid(2)), record('turn_context', {model, cwd: root, approval_policy: 'never',
      sandbox_policy: {type: 'danger-full-access'}}) + user(entry.input[0].text))
    return 'resumed'
  }), 'resumed')
  const second = await again(root, first, {sandbox: 'read-only'})
  // The finished, wider successor is left alone and a new one is prepared.
  assert.notEqual(await go(root, second, server), 'forwarded')
  assert.deepEqual(server.of(uuid(2)), [])
  assert.equal(server.started, 2)
})

test('a running successor with other permissions is not given the message', async t => {
  const root = await home(t)
  const first = await stopped(root)
  const server = codex(root)
  assert.equal(await go(root, first, server, async () => {
    const [entry] = server.queue.splice(0, 1)
    await appendFile(rollout(root, uuid(2)), record('turn_context', {model, cwd: root, approval_policy: 'never',
      sandbox_policy: {type: 'danger-full-access'}}) + user(entry.input[0].text) +
      event('task_started', {turn_id: 'working'}))
    await holdWriter(root, uuid(2))
    return 'resumed'
  }), 'resumed')
  const second = await again(root, first, {sandbox: 'read-only'})
  assert.equal(await go(root, second, server), 'app-server-profile')
  assert.deepEqual(server.queue, [])
  assert.equal(server.started, 1)
  assert.deepEqual(await notices(root), [{status: 'forward-refused', thread: uuid(2), kind: undefined, done: undefined}])
})

test('forwarding requires the same reviewer, plugins and plan mode as the latest turn', async t => {
  for (const [changed, expected] of [
    [{}, 'resumed-background'],
    [{approvals_reviewer: 'auto_review'}, 'app-server-profile'],
    [{disabled_plugin_ids: ['p']}, 'app-server-profile'],
    [{applied: {collaboration_mode: {mode: 'plan'}}}, 'app-server-profile'],
    [{permission_profile: {type: 'managed'}}, 'app-server-profile']
  ]) {
    const root = await home(t)
    const first = await stopped(root)
    const server = codex(root)
    const settings = {model, cwd: root, approval_policy: 'never', approvals_reviewer: 'user', disabled_plugin_ids: [],
      permission_profile: {type: 'disabled'}, sandbox_policy: {type: 'danger-full-access'}}
    assert.equal(await go(root, first, server, async () => {
      const [entry] = server.queue.splice(0, 1)
      await appendFile(rollout(root, uuid(2)), record('turn_context', settings))
      await server.run(uuid(2), entry.input[0].text)
      return 'resumed'
    }), 'resumed')
    const {applied, ...context} = changed
    const second = await again(root, first)
    await appendFile(rollout(root, source), '')
    const file = rollout(root, source)
    const lines = (await readFile(file, 'utf8')).split('\n').map(line => {
      if (!line.includes('"turn_context"') || !line.includes('"second"')) return line
      const entry = JSON.parse(line)
      Object.assign(entry.payload, {approvals_reviewer: 'user', disabled_plugin_ids: [], permission_profile: {type: 'disabled'}}, context)
      return JSON.stringify(entry)
    })
    if (applied) {
      lines.splice(1, 0, event('thread_settings_applied', {thread_id: source, thread_settings: applied}).trim())
    }
    await writeFile(file, lines.join('\n'))
    assert.equal(await go(root, second, server), expected, JSON.stringify(changed))
    assert.equal(server.queue.length, 0)
  }
})

// ---- D3: approvals ----

test('a thread that needs approvals stays queued for the user and never runs in the background', async t => {
  const root = await home(t)
  const request = await stopped(root, {approval: 'on-request'})
  const server = codex(root, {approval: 'on-request'})
  assert.equal(await go(root, request, server, () => 'python-missing'), 'needs-open')
  assert.equal(server.of(uuid(2)).length, 1)
  assert.equal(server.calls.some(call => call.method === 'thread/resume' && call.shared !== undefined), false)
  const folder = await folderOf(root)
  assert.deepEqual((await json(path.join(folder, 'pending.json'))).waiting, {thread: uuid(2), surface: 'cli'})
  assert.deepEqual(await notices(root), [{status: 'needs-open', thread: uuid(2), kind: undefined, done: undefined}])
  // Waiting for the user is not rescheduled, and nothing changes until it opens.
  assert.deepEqual(await recoverPending(root, new Set([provider])), [])
  assert.equal(await watchRuns(root, new Set([provider]), server.tools), false)
  assert.equal((await notices(root)).length, 1)
  await server.run(uuid(2), server.queue.splice(0, 1)[0].input[0].text)
  await watchRuns(root, new Set([provider]), server.tools)
  assert.deepEqual(await notices(root), [])
  assert.equal(existsSync(path.join(folder, 'pending.json')), false)
})

test('a waiting message is withdrawn once the user carries on in the original thread', async t => {
  const root = await home(t)
  const request = await stopped(root, {approval: 'on-request'})
  const server = codex(root, {approval: 'on-request'})
  assert.equal(await go(root, request, server, () => 'python-missing'), 'needs-open')
  await appendFile(rollout(root, source), event('task_started', {turn_id: 'later'}) + user('我在原会话继续') +
    event('task_complete', {turn_id: 'later'}))
  let attempts = 0
  const broken = {...server.tools, withdraw: async () => { attempts++; throw new Error('app-server-closed') }}
  await watchRuns(root, new Set([provider]), broken)
  await watchRuns(root, new Set([provider]), broken)
  assert.equal(attempts, 1, 'no retry every few seconds')
  await watchRuns(root, new Set([provider]), {...server.tools, now: () => +time + 3_600_000})
  assert.deepEqual(server.queue, [])
  assert.deepEqual(await notices(root), [])
  assert.equal(existsSync(path.join(await folderOf(root), 'pending.json')), false)
})

test('an expired waiting message is withdrawn, not left to run weeks later', async t => {
  const root = await home(t)
  const request = await stopped(root, {approval: 'on-request'})
  const server = codex(root, {approval: 'on-request'})
  assert.equal(await go(root, request, server, () => 'python-missing'), 'needs-open')
  await watchRuns(root, new Set([provider]), {...server.tools, now: () => +time + 8 * 86_400_000})
  assert.deepEqual(server.queue, [])
  assert.equal((await json(path.join(await folderOf(root), 'successor.json'))).cancelled, true)
  assert.equal(existsSync(path.join(await folderOf(root), 'pending.json')), false)
})

test('a shared daemon may run a gated thread, and the notice still asks to open it', async t => {
  const root = await home(t)
  const request = await stopped(root, {originator: 'shared', approval: 'on-request'})
  const server = codex(root, {daemon: true, finish: false, approval: 'on-request'})
  assert.equal(await go(root, request, server, () => 'composer-not-empty'), 'needs-open')
  assert.equal(server.calls.filter(call => call.method === 'thread/resume' && call.shared === false).length, 0)
  assert.equal(server.calls.filter(call => call.method === 'thread/resume' && call.shared === true).length, 1)
  assert.equal((await json(path.join(await folderOf(root), 'pending.json'))).run.thread, uuid(2))
  await assert.rejects(resumeThread(['codex'], root, {turn: {model, approval_policy: 'on-request',
    sandbox_policy: {type: 'danger-full-access'}}, cwd: root, thread: uuid(2)}, false, server.open), /needs-open/)
})

test('a standalone activation refuses a thread that needs approvals', async t => {
  const root = await home(t)
  const server = codex(root, {approval: 'on-request'})
  const turn = {model, turn_id: 'task', effort: 'xhigh', approval_policy: 'on-request', sandbox_policy: {type: 'danger-full-access'}}
  await mkdir(handoffFolder(root, source), {recursive: true})
  const prepared = await successorFor(root, {turn, brief: {source, cwd: root}, surface: 'cli', prompt: promptFor(source, 'b.json')},
    ['codex'], server.open)
  await assert.rejects(prepared.activate(false), /needs-open/)
  assert.equal(server.of(prepared.thread).length, 1)
})

test('server requests are left to the user on the shared daemon and refused otherwise', async t => {
  const root = await home(t)
  const fake = path.join(root, 'fake-codex.mjs')
  await writeFile(fake, `
    import { createInterface } from 'node:readline'
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
    let answered = false
    createInterface({input: process.stdin}).on('line', line => {
      const message = JSON.parse(line)
      if (message.id === 7) answered = true
      if (message.method === 'ask') {
        send({id: 7, method: 'item/commandExecution/requestApproval', params: {}})
        setTimeout(() => send({id: message.id, result: {answered}}), 200)
      }
    })
  `)
  for (const [shared, answered] of [[false, true], [true, false]]) {
    const server = appServer([process.execPath, fake], process.env, 5000, shared)
    assert.deepEqual(await server.call('ask', {}), {answered})
    await server.close()
  }
})

test('a standalone server stays up for a message queued during its turn', async t => {
  const root = await home(t)
  const fake = path.join(root, 'fake-codex.mjs')
  const log = path.join(root, 'log.txt')
  await writeFile(fake, `
    import { appendFileSync } from 'node:fs'
    import { createInterface } from 'node:readline'
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
    const lines = createInterface({input: process.stdin})
    lines.on('close', () => appendFileSync(${JSON.stringify(log)}, 'closed'))
    lines.on('line', line => {
      const {id} = JSON.parse(line)
      send({id, result: {}})
      const turn = method => send({method, params: {threadId: 't'}})
      turn('turn/started')
      turn('turn/completed')
      turn('turn/started')
      setTimeout(() => { appendFileSync(${JSON.stringify(log)}, 'second-done,'); turn('turn/completed') }, 1500)
    })
  `)
  const server = appServer([process.execPath, fake], process.env)
  server.holdForTurn('t')
  await server.call('thread/resume', {})
  await server.finished
  await server.close()
  assert.equal(await readFile(log, 'utf8'), 'second-done,closed')
})

// ---- D3: surviving a plugin host restart ----

async function background(t, originator = 'codex-tui') {
  const root = await home(t)
  const request = await stopped(root, {originator})
  const server = codex(root, {finish: false})
  const opened = []
  // The window never takes the thread, so the background server runs it.
  const desktop = (...args) => launchDesktop(...args, async thread => { opened.push(thread) }, instant)
  assert.equal(await go(root, request, server, () => 'python-missing', desktop), 'resumed-background')
  const folder = await folderOf(root)
  return {root, request, server, folder, opened, pending: path.join(folder, 'pending.json')}
}

test('a background turn keeps its record until it completes, then a desktop opens it once', async t => {
  const {root, request, server, pending, opened} = await background(t, 'Codex Desktop')
  assert.equal(opened.length, 3)
  opened.length = 0
  assert.equal((await json(pending)).run.thread, uuid(2))
  assert.equal(await go(root, request, server), 'duplicate')
  await holdWriter(root, uuid(2))
  assert.equal(await watchRuns(root, new Set([provider]), server.tools), false, 'still running')
  assert.equal(server.calls.filter(call => call.method === 'turn/start').length, 0)
  assert.deepEqual(await recoverPending(root, new Set([provider])), [], 'the watcher owns a started run')
  const turn = (await readFile(rollout(root, uuid(2)), 'utf8')).match(/"turn_id":"(run-\d+)"/)[1]
  await appendFile(rollout(root, uuid(2)), event('task_complete', {turn_id: turn}, new Date(+time + 30_000)))
  await freeWriter(root, uuid(2))
  const open = async thread => { opened.push(thread) }
  assert.equal(await watchRuns(root, new Set([provider]), {...server.tools, open}), true)
  assert.equal(existsSync(pending), false)
  assert.deepEqual(opened, [uuid(2)])
  assert.deepEqual(await notices(root), [{status: 'resumed-background', thread: uuid(2), kind: undefined, done: true}])
})

test('a background turn that failed is shown as stopped and not opened', async t => {
  const {root, server, opened} = await background(t, 'Codex Desktop')
  opened.length = 0
  const turn = (await readFile(rollout(root, uuid(2)), 'utf8')).match(/"turn_id":"(run-\d+)"/)[1]
  await appendFile(rollout(root, uuid(2)), event('task_complete', {turn_id: turn, error: {message: 'x'}}, new Date(+time + 30_000)))
  await watchRuns(root, new Set([provider]), {...server.tools, open: async thread => { opened.push(thread) }})
  assert.deepEqual(opened, [])
  assert.equal((await notices(root))[0].done, 'failed')
})

test('a turn cut off by a restart is continued once with the same checked settings', async t => {
  const {root, server, pending} = await background(t)
  await mkdir(path.join(root, 'thread-writer-locks'), {recursive: true})
  await writeFile(writerLock(root, uuid(2)), '') // left by the dead process, readable
  assert.equal(await watchRuns(root, new Set([provider]), server.tools), true)
  const [start] = server.calls.filter(call => call.method === 'turn/start')
  assert.match(start.params.input[0].text, /^【Pirten 接续恢复】/)
  assert.equal(start.params.approvalPolicy, 'never')
  assert.equal(start.shared, false)
  const resume = server.calls.findLast(call => call.method === 'thread/resume')
  assert.equal(resume.params.approvalPolicy, 'never')
  assert.equal(resume.params.sandbox, 'danger-full-access')
  assert.equal((await json(pending)).run.resumes, 1)
  // The note is the plugin's own, never a user requirement in a later brief.
  const progress = await threadProgress(root, uuid(2), source)
  assert.equal(progress.takenOver, undefined)
})

test('a cut-off turn is not continued after the user interrupted, moved on or it finished', async t => {
  for (const [change, ours] of [
    // A turn another window ran can be interrupted by the user.
    [turn => event('turn_aborted', {turn_id: turn, reason: 'interrupted'}), false],
    [turn => event('task_complete', {turn_id: turn}), true],
    [() => event('task_started', {turn_id: 'mine'}) + user('我自己接着做'), true]
  ]) {
    const {root, server, pending} = await background(t)
    const saved = await json(pending)
    assert.equal(saved.run.turns.length, 1)
    if (!ours) await writeFile(pending, JSON.stringify({...saved, run: {...saved.run, turns: undefined}}))
    const turn = (await readFile(rollout(root, uuid(2)), 'utf8')).match(/"turn_id":"(run-\d+)"/)[1]
    await appendFile(rollout(root, uuid(2)), change(turn))
    await watchRuns(root, new Set([provider]), server.tools)
    assert.equal(server.calls.filter(call => call.method === 'turn/start').length, 0)
    assert.equal(existsSync(pending), false)
  }
})

test('an abort written while the standalone server shut down is continued', async t => {
  const {root, server} = await background(t)
  const turn = (await readFile(rollout(root, uuid(2)), 'utf8')).match(/"turn_id":"(run-\d+)"/)[1]
  await appendFile(rollout(root, uuid(2)), user('<turn_aborted>\nThe user interrupted') +
    event('turn_aborted', {turn_id: turn, reason: 'interrupted'}))
  await watchRuns(root, new Set([provider]), server.tools)
  assert.equal(server.calls.filter(call => call.method === 'turn/start').length, 1)
})

test('switching off drops a running record without cancelling the successor that ran', async t => {
  const {root, server, folder, pending} = await background(t)
  const {withdrawPending} = await import('../launch.mjs')
  assert.equal(await withdrawPending(root, async () => ['codex'], () => false, server.open), 1)
  assert.equal(existsSync(pending), false)
  assert.equal((await json(path.join(folder, 'successor.json'))).cancelled, false)
})

// ---- Restart, claims and late handling ----

test('a desktop restart reopens the link even after it was sent', async t => {
  const root = await home(t)
  const request = await stopped(root, {originator: 'Codex Desktop'})
  const server = codex(root, {standalone: false})
  const links = []
  const lost = (...args) => launchDesktop(...args, thread => { links.push(thread) }, instant)
  assert.equal(await go(root, request, server, forbidden, lost), 'resume-unconfirmed')
  const folder = await folderOf(root)
  await writeFile(path.join(folder, 'launch.lock'), String(deadPid()))
  const [pending] = await recoverPending(root, new Set([provider]))
  links.length = 0
  assert.equal(await go(root, pending, server, forbidden, desktopApp(root, server, links)), 'desktop')
  assert.deepEqual(links, [uuid(2)])
})

test('a successor whose message may be missing is queued again before any window opens it', async t => {
  const root = await home(t)
  const request = await stopped(root, {originator: 'Codex Desktop'})
  const server = codex(root)
  const folder = await folderOf(root)
  await mkdir(folder, {recursive: true})
  await writeFile(rollout(root, uuid(2)), record('session_meta', {id: uuid(2), source: 'vscode', originator: 'pirten_guard'}))
  await writeFile(path.join(folder, 'successor.json'), JSON.stringify({thread: uuid(2), turn: 'task', submitted: true,
    at: Date.now() - 130_000}))
  const links = []
  const desktop = desktopApp(root, server, links)
  const checked = (...args) => desktop(...args.slice(0, 3), args[3])
  const opening = (...args) => {
    assert.equal(server.of(uuid(2)).length, 1, 'never opened while nothing is queued')
    return checked(...args)
  }
  assert.equal(await go(root, request, server, forbidden, opening), 'desktop')
  assert.equal(server.calls.filter(call => call.method === 'thread/queue/add').length, 1)
  assert.deepEqual(links, [uuid(2)])
})

test('a terminal thread now open in the desktop app continues there', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const server = codex(root)
  const links = []
  assert.equal(await go(root, request, server, () => 'same-tab-not-ready', desktopApp(root, server, links),
    {heldByDesktop: async (dir, thread) => thread === source}), 'desktop')
  assert.deepEqual(links, [uuid(2)])
  assert.equal((await json(surfaceFile(root, uuid(2)))).surface, 'desktop')
})

test('a claim held by another live host is retried, and a finished one is not', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const folder = await folderOf(root)
  await mkdir(folder, {recursive: true})
  await writeFile(path.join(folder, 'launch.lock'), String(process.ppid))
  assert.equal(await transfer(root, request, forbidden), 'claimed')
  await writeFile(path.join(folder, 'successor.json'), JSON.stringify({thread: uuid(2), turn: 'task'}))
  await writeFile(rollout(root, uuid(2)), user(promptFor(source, 'brief.json')))
  assert.equal(await transfer(root, request, forbidden), 'already-continued')
})

test('a reused PID and a lock-only folder do not block a handoff', async t => {
  const root = await home(t)
  const file = path.join(root, 'lock')
  await writeFile(file, String(process.ppid))
  assert.equal(await ownerAlive(process.ppid, file, async () => 0), true)
  assert.equal(await ownerAlive(process.ppid, file, async () => Date.now() + 60_000), false, 'started after the lock')
  await utimes(file, new Date(0), new Date(0))
  assert.equal(await ownerAlive(process.ppid, file, async () => NaN), false, 'unreadable, written before this boot')
  for (const lock of [String(deadPid()), '']) {
    const dir = await home(t)
    const request = await stopped(dir)
    const folder = await folderOf(dir)
    await mkdir(folder, {recursive: true})
    await writeFile(path.join(folder, 'launch.lock'), lock)
    const server = codex(dir)
    assert.equal(await go(dir, request, server, () => 'launched'), 'launched')
  }
})

test('a reclaim claim left by a dead host is cleared and retried', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const folder = await folderOf(root)
  await mkdir(folder, {recursive: true})
  const dead = String(deadPid())
  await writeFile(path.join(folder, 'launch.lock'), dead)
  await writeFile(path.join(folder, 'reclaim.lock'), dead)
  const server = codex(root)
  assert.equal(await go(root, request, server, () => 'launched'), 'claimed')
  assert.equal(await go(root, request, server, () => 'launched'), 'launched')
})

test('a late handoff for a source that moved on withdraws its queued message', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const server = codex(root, {standalone: false})
  assert.equal(await go(root, request, server, () => 'python-missing'), 'resume-unconfirmed')
  await appendFile(rollout(root, source), event('task_started', {turn_id: 'later'}) + user('我来继续') +
    event('task_complete', {turn_id: 'later'}))
  const folder = await folderOf(root)
  assert.equal(await go(root, {...request, late: true}, server), 'continued')
  assert.deepEqual(server.queue, [])
  assert.equal((await json(path.join(folder, 'successor.json'))).cancelled, true)
  assert.equal(existsSync(path.join(folder, 'pending.json')), false)
})

test('a removed working directory is reported', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const file = rollout(root, source)
  const gone = path.join(root, 'worktree')
  await writeFile(file, (await readFile(file, 'utf8')).replaceAll(JSON.stringify(root), JSON.stringify(gone)))
  assert.equal(await transfer(root, request, forbidden), 'missing-directory')
  assert.equal((await notices(root))[0].status, 'missing-directory')
})

test('an interrupted draft move is reported after the helper or a restart', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const server = codex(root)
  assert.equal(await go(root, request, server, async (turn, brief, saved) => {
    await writeFile(path.join(path.dirname(saved), 'draft.cut'), '')
    return 'python-missing'
  }), 'resumed-background')
  assert.ok((await notices(root)).some(item => item.status === 'draft-cut' && item.thread === source))
  const folder = handoffFolder(root, uuid(5), 'a'.repeat(24))
  await mkdir(folder, {recursive: true})
  await writeFile(path.join(folder, 'draft.cut'), '')
  await writeFile(path.join(folder, 'launch.lock'), String(process.pid))
  await recoverDrafts(root)
  assert.equal(existsSync(path.join(folder, 'draft.cut')), true, 'its helper still runs')
  await writeFile(path.join(folder, 'launch.lock'), String(deadPid()))
  await recoverDrafts(root)
  assert.equal(existsSync(path.join(folder, 'draft.cut')), false)
  assert.ok((await readNotices(root)).some(item => item.source === uuid(5) && item.status === 'draft-cut'))
})

// ---- D5 and Codex discovery ----

test('desktop sources try the bundled Codex first, terminals the CLI, without repeats', async () => {
  const order = async (surface, cli, desktop) => {
    const found = []
    for await (const binary of codexBinaries(surface, () => cli, async () => desktop)) found.push(binary[0])
    return found
  }
  assert.deepEqual(await order('desktop', ['cli'], ['app']), ['app', 'cli'])
  assert.deepEqual(await order('cli', ['cli'], ['app']), ['cli', 'app'])
  assert.deepEqual(await order('shared', undefined, ['app']), ['app'])
  assert.deepEqual(await order('desktop', ['same'], ['same']), ['same'])
})

test('a Codex that cannot do the job is replaced by the other one, a passing failure is not', async t => {
  for (const [failure, used] of [['app-server-refused', ['old', 'new']], ['app-server-profile', ['old', 'new']],
    [Object.assign(new Error('app-server-closed'), {startup: true}), ['old', 'new']], ['app-server-timeout', ['old']]]) {
    const root = await home(t)
    const request = await stopped(root)
    const seen = []
    const status = await transfer(root, request, () => 'launched', async (dir, input, binary) => {
      seen.push(binary[0])
      if (binary[0] === 'old') throw typeof failure === 'string' ? new Error(failure) : failure
      return {thread: uuid(2), started: false}
    }, forbidden, instant, {binaries: () => [['old'], ['new']], heldByDesktop: async () => false})
    assert.deepEqual(seen, used, String(failure.message || failure))
    assert.equal(status, used.length > 1 ? 'launched' : 'app-server-failed')
  }
})

test('a retry after a failed preparation starts with the other Codex', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const seen = []
  for (const retry of [undefined, 1, 2]) {
    await transfer(root, {...request, retry, reason: retry && 'app-server-failed'}, () => 'launched', async (dir, input, binary) => {
      seen.push(binary[0])
      throw new Error('app-server-timeout')
    }, forbidden, instant, {binaries: () => [['first'], ['second']], heldByDesktop: async () => false})
  }
  assert.deepEqual(seen, ['first', 'second', 'first'])
})

test('a missing Codex is reported instead of retried', async t => {
  const root = await home(t)
  const request = await stopped(root)
  assert.equal(await transfer(root, request, forbidden, successorFor, forbidden, instant, {binaries: () => []}),
    'codex-missing')
  assert.equal((await notices(root))[0].status, 'codex-missing')
})

test('npm and pnpm .cmd shims resolve to their target without a shell', {skip: process.platform !== 'win32'}, async t => {
  const root = await home(t)
  const nodeDir = path.join(root, 'node'), npm = path.join(root, 'npm'), pnpm = path.join(root, 'pnpm')
  const target = path.join(root, 'global', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  for (const dir of [nodeDir, npm, pnpm, path.dirname(target)]) await mkdir(dir, {recursive: true})
  await writeFile(path.join(nodeDir, 'node.exe'), '')
  await writeFile(target, '')
  await writeFile(path.join(npm, 'codex.cmd'), 'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n' +
    '  SET "_prog=node"\r\n)\r\nendLocal & "%_prog%"  "%dp0%\\..\\global\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
  await writeFile(path.join(pnpm, 'codex.cmd'), '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  ' +
    '"%~dp0\\..\\global\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n  node  ' +
    '"%~dp0\\..\\global\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n')
  for (const dir of [npm, pnpm]) {
    assert.deepEqual(findCodex([dir, nodeDir].join(path.delimiter)), [path.join(nodeDir, 'node.exe'), target])
  }
  assert.equal(findCodex(npm), undefined, 'no node to run it with')
})

// ---- D1: outcomes kept and shown ----

test('outcomes are kept per conversation, published and expire', async t => {
  const root = await home(t)
  await notify(root, source, 'app-server-profile')
  await notify(root, uuid(3), 'resumed-background', {thread: uuid(4), surface: 'desktop'})
  await notify(root, uuid(3), 'draft-cut', {kind: 'draft'})
  await notify(root, 'bad', 'draft-cut')
  await notify(root, source, 'unknown-status')
  assert.equal((await readNotices(root)).length, 3)
  await clearNotice(root, source, ['needs-open'])
  assert.equal((await readNotices(root)).length, 3)
  await clearNotice(root, source, ['app-server-profile'])
  assert.equal((await readNotices(root)).length, 2)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pirten-status-'))
  t.after(() => rm(dir, {recursive: true, force: true}))
  await publish({at: 1, watching: true, notices: await readNotices(root)}, dir)
  const data = JSON.parse(atob((await readFile(path.join(dir, 'runtime.css'), 'utf8')).match(/--pirten-runtime:([^}]+)/)[1]))
  assert.deepEqual(data.notices.map(item => [item.status, item.thread, item.surface]),
    [['draft-cut', uuid(3), undefined], ['resumed-background', uuid(4), 'desktop']])
  assert.equal(Object.hasOwn(data.notices[0], 'source'), false)
  assert.deepEqual(await readNotices(root, Date.now() + 4 * 86_400_000), [])
  assert.deepEqual(await readdir(path.join(root, 'pirten-handoff', 'notices')), [])
})

async function page(notices) {
  class Element {
    constructor(tag = 'div') { Object.assign(this, {tag, children: [], dataset: {}, handlers: {}, attributes: {}}) }
    addEventListener(type, handler) { this.handlers[type] = handler }
    setAttribute(name, value) { this.attributes[name] = value }
    getAttribute(name) { return this.attributes[name] }
    querySelectorAll() { return [] }
    querySelector() {}
    get childElementCount() { return this.children.length }
    append(child) { this.children.push(child) }
    replaceChildren(...children) { this.children = children }
    remove() {}
  }
  const elements = new Map()
  const element = selector => elements.get(selector) || elements.set(selector, new Element()).get(selector)
  element('.settings-tabs').querySelectorAll = () => []
  const css = Buffer.from(JSON.stringify({at: Date.now(), watching: true, notices})).toString('base64')
  const saved = []
  let refresh
  await runInNewContext(await readFile(new URL('../page/settings.js', import.meta.url), 'utf8'), {
    document: {querySelector: element, createElement: tag => new Element(tag), head: {append: sheet => sheet.onload()},
      addEventListener() {}},
    magpie: {ready: Promise.resolve(), read: async () => [], options: {get: async () => ({providers: ['p2']}),
      set: async next => saved.push(next)}},
    atob, clearTimeout, setTimeout, setInterval: fn => { refresh = fn }, getComputedStyle: () => ({getPropertyValue: () => css})
  })
  await sleep(10)
  return {box: element('#notices'), saved, refresh: () => refresh()}
}

test('the settings page lists each outcome with what to do, and dismissing saves no option', async () => {
  const at = Date.now() - 1000
  const view = await page([
    {status: 'needs-open', thread: uuid(2), surface: 'cli', at},
    {status: 'resumed-background', thread: uuid(3), surface: 'desktop', done: true, at},
    {status: 'draft-cut', thread: source, at},
    {status: 'not-a-status', thread: source, at},
    {status: 'codex-missing', thread: source, at: at - 4 * 86_400_000}
  ])
  assert.equal(view.box.hidden, false)
  const rows = view.box.children.map(row => row.children.map(child => child.textContent))
  assert.equal(rows.length, 3)
  assert.match(rows[0][0], /打开这个会话/)
  assert.match(rows[0][1], new RegExp('codex resume ' + uuid(2)))
  assert.match(rows[1][0], /已跑完/)
  assert.doesNotMatch(rows[1][1], /codex resume/)
  assert.match(rows[2][0], /Ctrl\+Y/)
  view.box.children[0].children[2].handlers.click()
  assert.equal(view.box.children.length, 2)
  view.refresh()
  assert.equal(view.box.children.length, 2)
  assert.equal(view.saved.length, 0, 'saving would restart the plugin')
})

test('a message already taken by the window that holds it is not replaced', async t => {
  const root = await home(t)
  const first = await stopped(root)
  const server = codex(root, {standalone: false})
  assert.equal(await go(root, first, server, () => 'python-missing'), 'resume-unconfirmed')
  // The window dequeued it, but its history is not written yet.
  server.queue.length = 0
  await holdWriter(root, uuid(2))
  const second = await again(root, first)
  assert.equal(await go(root, second, server), 'forwarded')
  assert.deepEqual(server.of(uuid(3)), [], 'the replacement prepared meanwhile is withdrawn')
  assert.equal((await json(path.join(await folderOf(root, 'second'), 'successor.json'))).thread, uuid(2))
  assert.match(server.of(uuid(2))[0].input[0].text, /再补一个要求/)
})

test('the watcher leaves a turn alone while this process still delivers it', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const server = codex(root)
  let seen
  const watched = async () => {
    const folder = await folderOf(root)
    const pending = path.join(folder, 'pending.json')
    await writeFile(pending, JSON.stringify({...await json(pending), run: {thread: uuid(2), shared: false}}))
    // The background turn has already finished, before the job reports it.
    await server.run(uuid(2), server.queue.splice(0, 1)[0].input[0].text)
    seen = await watchRuns(root, new Set([provider]), server.tools)
    assert.equal(existsSync(pending), true)
    return 'resumed'
  }
  assert.equal(await go(root, request, server, watched), 'resumed')
  assert.equal(seen, false)
})

test('subagent notices clear once the thread has the message', async t => {
  const root = await home(t)
  const children = path.join(root, 'pirten-handoff', 'children')
  await mkdir(children, {recursive: true})
  const child = uuid(7)
  await writeFile(path.join(children, child + '.json'), JSON.stringify(
    {child, root: source, status: 'queued', thread: uuid(2), attempt: {thread: uuid(2), notified: +time}}))
  await writeFile(rollout(root, uuid(2)), user('其他内容'))
  await notify(root, source, 'subagent-queued', {thread: uuid(2), kind: 'child'})
  await notify(root, source, 'resumed-background', {thread: uuid(3)})
  await watchRuns(root, new Set([provider]), {})
  assert.equal((await readNotices(root)).length, 2, 'still waiting')
  // A notice written before this failure was sent does not count.
  await appendFile(rollout(root, uuid(2)), message('user', '【Pirten 子代理接续】' + child) .replace(time.toISOString(),
    new Date(+time - 60_000).toISOString()))
  await watchRuns(root, new Set([provider]), {})
  assert.equal((await readNotices(root)).length, 2)
  await appendFile(rollout(root, uuid(2)), user('【Pirten 子代理接续】见 ' + child))
  await watchRuns(root, new Set([provider]), {})
  assert.deepEqual(await notices(root), [{status: 'resumed-background', thread: uuid(3), kind: undefined, done: undefined}])
})

test('a dismissal holds across retries of one failure but not for a later one', async t => {
  const root = await home(t)
  await notify(root, source, 'app-server-failed', {event: 1})
  const [first] = await readNotices(root)
  await sleep(5)
  await notify(root, source, 'app-server-failed', {event: 1})
  assert.equal((await readNotices(root))[0].at, first.at)
  await sleep(5)
  await notify(root, source, 'app-server-failed', {event: 2})
  assert.ok((await readNotices(root))[0].at > first.at)
})

// ---- Retries and switching off ----

test('an undecided outcome is retried for a week; a settled one is not', () => {
  const request = {ended: 0}
  for (const status of ['app-server-failed', 'claimed', 'resume-unconfirmed', 'subagent-waiting']) {
    assert.equal(retries(request, status, 1000), true, status)
    assert.equal(retries(request, status, 8 * 86_400_000), false, status)
  }
  for (const status of ['needs-open', 'desktop', 'resumed-background', 'superseded', 'forwarded', 'duplicate']) {
    assert.equal(retries(request, status, 1000), false, status)
  }
  assert.equal(retries({ended: 0, child: true}, 'subagent-queued', 8 * 86_400_000), true)
})

test('unconfirmed deliveries back off further than passing failures', () => {
  assert.deepEqual([1, 2, 3, 6, 20].map(n => retryDelay(n, 'resume-unconfirmed')), [30_000, 60_000, 120_000, 600_000, 600_000])
  assert.deepEqual([1, 2, 20].map(n => retryDelay(n, 'app-server-failed')), [5000, 10_000, 60_000])
})

test('the saved options tell a retired host that the plugin or supplier was switched off', () => {
  const folder = path.resolve('plugin')
  const entry = patch => [{spec: 'github:jliushi/magpie-pirten-turn-guard', options: {providers: ['pirten']}, ...patch}]
  assert.equal(savedSwitch(entry(), folder)('pirten'), true)
  assert.equal(savedSwitch(entry(), folder)('p2'), false)
  assert.equal(savedSwitch(entry({off: true}), folder)('pirten'), false)
  assert.equal(savedSwitch(entry({options: {providers: ['pirten'], enabled: false}}), folder)('pirten'), false)
  assert.equal(savedSwitch(entry({options: undefined}), folder)('pirten'), true)
  assert.equal(savedSwitch([{spec: 'something-else'}], folder)('pirten'), true, 'not listed is not off')
})

test('a delayed continuation is dropped once the saved options deselect its supplier', {skip: process.platform !== 'win32'}, async t => {
  const root = await home(t)
  const config = path.join(root, 'custom config', 'magpie')
  await mkdir(config, {recursive: true})
  await writeFile(path.join(config, 'usage.jsonl'), '')
  await writeFile(path.join(config, 'plugins.json'), JSON.stringify({plugins: [
    {spec: 'github:jliushi/magpie-pirten-turn-guard', options: {providers: []}}]}))
  const script = path.join(root, 'host.mjs')
  const hooks = pathToFileURL(fileURLToPath(new URL('../pirten.hooks.mjs', import.meta.url))).href
  await writeFile(script, `
    import { appendFile } from 'node:fs/promises'
    const {onRequest} = await import(${JSON.stringify(hooks)})
    // This retired host still believes the supplier is selected.
    onRequest(null, {protocol: 'responses', agent: 'codex', options: {providers: ['pirten'], delaySeconds: 1}})
    await new Promise(resolve => setTimeout(resolve, 1500))
    await appendFile(${JSON.stringify(path.join(config, 'usage.jsonl'))}, JSON.stringify({session: ${JSON.stringify(source)},
      t: new Date().toISOString(), ms: 0, agent: 'codex', req: 'pirten/model', provider: 'pirten', ep: '/v1/responses',
      status: 400, upstream_status: 400}) + '\\n')
    await new Promise(resolve => setTimeout(resolve, 3500))
    process.exit(0)
  `)
  const {stdout} = await promisify(execFile)(process.execPath, [script], {windowsHide: true, timeout: 30_000,
    env: {...process.env, USERPROFILE: root, HOME: root, CODEX_HOME: path.join(root, '.codex'),
      XDG_CONFIG_HOME: path.dirname(config)}})
  const cursor = JSON.parse(await readFile(cursorFile(path.join(root, '.codex')), 'utf8'))
  assert.equal(cursor.offset, (await readFile(path.join(config, 'usage.jsonl'))).length)
  assert.doesNotMatch(stdout, /\[pirten-handoff\]/, 'no transfer was attempted')
})

// ---- Never a hidden copy of work the source moved past ----

async function movedOn(root, extra) {
  await appendFile(rollout(root, source), extra)
}

test('a terminal tab that cannot switch starts no background run once the source moved past the turn', async t => {
  const newer = event('task_started', {turn_id: 'newer'}) + user('继续')
  for (const [rows, held, expected] of [
    [newer + event('task_complete', {turn_id: 'newer', error: {message: limit}}), false, 'superseded'],
    [newer + event('task_complete', {turn_id: 'newer'}), false, 'continued'],
    [newer, true, 'claimed']
  ]) {
    const root = await home(t)
    const request = await stopped(root)
    const server = codex(root)
    if (held) await holdWriter(root, source)
    const status = await go(root, request, server, async () => {
      await movedOn(root, rows)
      return 'session-changed'
    })
    assert.equal(status, expected)
    assert.equal(server.calls.some(call => call.method === 'thread/resume' && call.shared !== undefined), false)
    assert.equal(server.calls.some(call => call.method === 'turn/start'), false)
  }
})

test('a permission change during delivery is prepared again, not run with the old access', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const server = codex(root)
  const status = await go(root, request, server, async () => {
    await movedOn(root, event('thread_settings_applied', {thread_id: source, thread_settings: {model,
      model_provider_id: 'magpie', approval_policy: 'on-request', approvals_reviewer: 'user'}}))
    return 'session-changed'
  })
  assert.equal(status, 'claimed')
  assert.equal(server.calls.some(call => call.method === 'turn/start' || call.shared === false), false)
  // The retry drops the successor prepared with the old access.
  await go(root, {...request, retry: 1, reason: 'claimed'}, server, () => 'python-missing')
  assert.deepEqual(server.of(uuid(2)), [])
  assert.equal(server.started, 2)
})

test('a repeated follow-up is queued each time, and an older notice never replaces a newer one', async t => {
  const root = await home(t)
  await notify(root, source, 'forwarded', {event: 2000})
  await notify(root, source, 'resumed-background', {event: 1000})
  assert.deepEqual((await notices(root)).map(item => item.status), ['forwarded'])
  await notify(root, source, 'run-stopped', {event: 3000})
  assert.deepEqual((await notices(root)).map(item => item.status), ['run-stopped'])
})
