import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { controlChannel } from '../codex-control.mjs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentKinds, candidate, cleanupReadBrief, handoffFolder, promptFor, readHandoff, sessionSurface, surfaceFile, turnKey } from '../handoff.mjs'
import { confirmHandoff, launchDesktop, launchHandoff, recoverPending, transfer } from '../launch.mjs'
import { appServer, handoffStarted, marker, openDesktopThread, prepareSuccessor, successorFor, withdrawHandoff } from '../successor.mjs'
import { isStopped, recordStop, supplierStop } from '../stop.mjs'
import { pollDesktopArchives } from '../windows-archive.mjs'
import { followUsage, observedClient, reviewLauncher } from '../pirten.hooks.mjs'

// No Codex process, desktop app, console or network is used here.
const time = new Date(2026, 0, 1, 12)
const uuid = n => {
  const stamp = time.getTime().toString(16).padStart(12, '0')
  return stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-00000000000' + n
}
const id = uuid(1), successor = uuid(2), provider = 'pirten', model = 'pirten/gpt-6.3-astra'
const row = {session: id, native_session: id, t: time.toISOString(), ms: 0, agent: 'codex', req: model,
  provider, ep: '/v1/responses', status: 400, upstream_status: 400, client_ip: '127.0.0.1'}
const limit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续'
const record = (type, payload, at = time) => JSON.stringify({timestamp: at.toISOString(), type, payload}) + '\n'
const user = (text, at) => record('response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text}]}, at)

async function home(t) {
  const parent = await realpath(os.tmpdir())
  const root = await mkdtemp(path.join(parent, 'magpie-pirten-test-'))
  t.after(async () => {
    assert.ok(path.basename(await realpath(root)).startsWith('magpie-pirten-test-'))
    await rm(root, {recursive: true, force: true})
  })
  await mkdir(path.join(root, 'sessions', '2026', '01', '01'), {recursive: true})
  return root
}
const rolloutFile = (root, thread) => path.join(root, 'sessions', '2026', '01', '01', 'rollout-2026-01-01T12-00-00-' + thread + '.jsonl')
const meta = (thread, patch = {}) => ({id: thread, source: 'cli', originator: 'codex-tui', model_provider: 'magpie', ...patch})

async function stopped(root, thread = id, patch = {}, settings) {
  const turn = {model, turn_id: 'task', cwd: root, sandbox_policy: {type: 'danger-full-access'},
    approval_policy: 'never', effort: 'xhigh'}
  await writeFile(rolloutFile(root, thread), record('session_meta', {...meta(thread, patch), cwd: root}) +
    (settings ? record('event_msg', {type: 'thread_settings_applied', thread_id: thread, thread_settings: settings}) : '') +
    record('event_msg', {type: 'task_started', turn_id: 'task'}) + record('turn_context', turn) +
    user('<environment_context>x</environment_context>') + user('修复接续') +
    record('event_msg', {type: 'task_complete', turn_id: 'task', error: {message: limit}}))
  return candidate({...row, session: thread, native_session: thread}, +time, provider)
}

test('the app-server client speaks JSON lines and refuses server requests', async t => {
  const root = await home(t)
  const fake = path.join(root, 'fake-codex.mjs')
  await writeFile(fake, `
    import { createInterface } from 'node:readline'
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
    createInterface({input: process.stdin}).on('line', line => {
      const message = JSON.parse(line)
      if (message.method === 'ask') {
        send({id: 99, method: 'item/commandExecution/requestApproval', params: {}})
        send({method: 'thread/started', params: {}})
      }
      if (message.method && message.id !== undefined) send({id: message.id, result: {method: message.method, argv: process.argv.slice(2)}})
      if (message.id === 99) send({method: 'declined', params: message.error})
    })
  `)
  const server = appServer([process.execPath, fake], process.env)
  assert.deepEqual(await server.call('ask', {}), {method: 'ask', argv: ['app-server', '--stdio']})
  await server.close()
  await assert.rejects(server.call('again', {}), /app-server/)
  const proxy = appServer([process.execPath, fake], process.env, 5000, true)
  assert.deepEqual(await proxy.call('ask', {}), {method:'ask', argv:['app-server','proxy']})
  await proxy.close()
  const missing = appServer([path.join(root, 'no-such-codex.exe')], process.env)
  await assert.rejects(missing.call('initialize', {}), /app-server/)
})

test('Codex control socket waits for its upgrade, masks client requests and accepts split messages with interleaved pings', () => {
  const child = {stdin:new PassThrough(),stdout:new PassThrough()}
  const replies = []
  const channel = controlChannel(child, line => replies.push(JSON.parse(line)), assert.fail)
  const key = /Sec-WebSocket-Key: (\S+)/.exec(child.stdin.read().toString())[1]
  const accept = createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const request = {method:'thread/read',params:{threadId:id},id:1}
  channel.send(request)
  assert.equal(child.stdin.read(),null)
  child.stdout.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n')
  child.stdout.write('Sec-WebSocket-Accept: '+accept+'\r\n\r\n')
  const frame = child.stdin.read()
  assert.equal(frame[0],129)
  assert.equal(frame[1] & 128,128)
  const decoded = frame.subarray(6).map((byte,i)=>byte^frame[2+i%4])
  assert.deepEqual(JSON.parse(decoded.toString()),request)
  const result = {id:1,result:{status:'已完成'}}
  const payload = Buffer.from(JSON.stringify(result))
  const pos = payload.indexOf('已')+1
  const message = Buffer.concat([Buffer.from([1,pos]), payload.subarray(0,pos),
    Buffer.from([137,1,12,128,payload.length-pos]), payload.subarray(pos)])
  for (const byte of message) child.stdout.write(Buffer.from([byte]))
  assert.equal(child.stdin.read()[0],138)
  assert.deepEqual(replies,[result])
  channel.close()
})

test('a standalone background server stays alive through its own turn and exits afterwards', async t => {
  const root = await home(t)
  const folder = handoffFolder(root, id)
  await mkdir(folder, {recursive:true})
  await writeFile(path.join(folder, 'successor.json'), JSON.stringify({thread:successor, turn:'task', submitted:true}))
  const prompt = promptFor(id, 'brief.json')
  const entry = {id:'queued', clientUserMessageId:'pirten-' + id, input:[{text:prompt}]}
  const fake = path.join(root, 'fake-codex.mjs')
  const receipt = path.join(root, 'worker.log')
  await writeFile(fake, `
    import { appendFileSync } from 'node:fs'
    import { createInterface } from 'node:readline'
    const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
    const log = text => appendFileSync(${JSON.stringify(receipt)}, text)
    const lines = createInterface({input:process.stdin})
    lines.on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (!id) return
      if (method === 'thread/queue/list') return send({id, result:{data:[${JSON.stringify(entry)}]}})
      if (method !== 'thread/resume') return send({id, result:{}})
      const threadId = params.threadId
      lines.once('close', () => log('closed'))
      send({method:'turn/started', params:{threadId}})
      send({id, result:{thread:{id:threadId}}})
      send({method:'turn/completed', params:{threadId:'another'}})
      setTimeout(() => {
        log('completed,')
        send({method:'turn/completed', params:{threadId}})
      }, 80)
    })
  `)
  const input = {turn:original, brief:{source:id, cwd:root}, surface:'cli', prompt}
  const prepared = await successorFor(root, input, [process.execPath, fake])
  assert.equal(await prepared.activate(false), true)
  let log
  for (let attempt = 0; attempt < 100; attempt++) {
    log = await readFile(receipt, 'utf8').catch(() => '')
    if (log.includes('closed')) break
    await sleep(25)
  }
  assert.equal(log, 'completed,closed')
})

function defaultMode(instructions = null) {
  return {mode: 'default', settings: {model, reasoning_effort: 'xhigh', developer_instructions: instructions}}
}

function fakeServers(root, calls, patch = {}, cold = {}, provider = 'magpie') {
  let servers = 0
  const queue = []
  const header = record('session_meta', meta(successor, {source: 'vscode', originator: 'pirten_guard', model_provider: provider}))
  const open = async (codex, env, work) => {
    const server = ++servers
    return work({
      async call(method, params) {
        calls.push({server, method, params})
        if (method === 'thread/start' || method === 'thread/resume') {
          return {thread: {id: successor, source: 'vscode', originator: 'pirten_guard'}, model, modelProvider: provider,
            cwd: root, approvalPolicy: 'never', approvalsReviewer: 'user', reasoningEffort: 'xhigh',
            activePermissionProfile: {id: ':danger-full-access'}, sandbox: {type: 'dangerFullAccess'}, ...patch,
            ...(method === 'thread/resume' ? cold : {})}
        }
        // Codex writes a thread to disk with its first item.
        if (method === 'thread/inject_items') {
          await writeFile(rolloutFile(root, successor), header)
        }
        if (method === 'thread/settings/update') {
          // Codex 0.180 starts with no mode text. Explicitly applying the
          // same mode with null text inserts its built-in instructions.
          const mode = structuredClone(params.collaborationMode ?? defaultMode())
          if (params.collaborationMode && mode.settings.developer_instructions === null) {
            mode.settings.developer_instructions = 'Built-in mode instructions'
          }
          const thread_settings = {model, model_provider_id: provider, approval_policy: params.approvalPolicy,
            approvals_reviewer: 'user', reasoning_effort: params.effort, service_tier: params.serviceTier,
            permission_profile: {type: 'disabled'}, disabled_plugin_ids: params.disabledPluginIds, collaboration_mode: mode}
          await writeFile(rolloutFile(root, successor), header +
            record('event_msg', {type: 'thread_settings_applied', thread_id: successor, thread_settings}))
        }
        if (method === 'thread/queue/list') return {data: [...queue]}
        if (method === 'thread/queue/add') {
          const queuedSubmission = {id: 'item-' + calls.length, ...params}
          queue.push(queuedSubmission)
          return {queuedSubmission}
        }
        if (method === 'thread/queue/delete') {
          const i = queue.findIndex(entry => entry.id === params.queuedSubmissionId)
          assert.ok(i >= 0)
          queue.splice(i, 1)
        }
        return {}
      }
    })
  }
  open.queue = queue
  return open
}

const original = {model, turn_id: 'task', sandbox_policy: {type: 'danger-full-access'}, approval_policy: 'never',
  approvals_reviewer: 'user', effort: 'xhigh', applied: {service_tier: 'priority'}}

test('cold reload verifies the full policy and route before queueing, including temporary directory exclusions', async t => {
  const root = await home(t)
  const turn = {...original, sandbox_policy: {type: 'workspace-write', writable_roots: [root],
    network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true}}
  const sandbox = {type: 'workspaceWrite', writableRoots: [root], networkAccess: false,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true}
  const calls = []
  const input = {turn, cwd: root}
  const open = fakeServers(root, calls, {sandbox})
  assert.equal(await prepareSuccessor(['codex'], root, input, open), successor)
  const [start, note, settings, reload] = calls
  assert.equal(start.params.config.sandbox_workspace_write.exclude_slash_tmp, true)
  assert.equal(start.params.allowProviderModelFallback, false)
  assert.equal(start.params.serviceTier, 'priority')
  assert.equal(note.method, 'thread/inject_items')
  assert.equal(note.params.items[0].content[0].text, marker)
  assert.deepEqual(settings.params.sandboxPolicy, sandbox)
  assert.equal(settings.params.permissions, undefined)
  assert.equal(settings.params.effort, 'xhigh')
  assert.deepEqual([reload.method, reload.server, reload.params], ['thread/resume', 2, {threadId: successor, excludeTurns: true}])
  for (const change of [{sandbox: {type: 'readOnly'}}, {model: 'other/model'}, {approvalPolicy: 'on-request'},
    {modelProvider: 'openai'}, {thread: {id: 'bad'}}, {thread: {id: successor, source: 'vscode', originator: 'codex-tui'}},
    {approvalsReviewer: 'auto_review'}, {disabledPluginIds: ['x']},
    {cwd: 'different'}, ...[{networkAccess: true}, {excludeSlashTmp: false}, {writableRoots: []}, {excludeTmpdirEnvVar: false}]
      .map(diff => ({sandbox: {...sandbox, ...diff}}))]) {
    const bad = fakeServers(root, [], {sandbox}, change)
    await assert.rejects(prepareSuccessor(['codex'], root, input, bad), /app-server-profile/)
    assert.deepEqual(bad.queue, [])
  }
  await assert.rejects(prepareSuccessor(undefined, root, input, open), /app-server-missing/)
})

test('one prepared thread per stopped turn, and never a second one after it started', async t => {
  const root = await home(t)
  const calls = [], open = fakeServers(root, calls)
  const input = {turn: original, brief: {source: id, cwd: root}, surface: 'cli', prompt: promptFor(id, 'brief.json')}
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive: true})
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await successorFor(root, input, ['codex'], open)
    assert.equal(result.thread, successor)
    assert.equal(result.started, false)
    assert.equal(open.queue.length, 1)
    assert.equal(open.queue[0].input[0].text, input.prompt)
  }
  assert.equal(calls.find(c => c.method === 'thread/queue/add').server, 3)
  assert.deepEqual(JSON.parse(await readFile(surfaceFile(root, successor), 'utf8')), {surface: 'cli', source: id})
  await writeFile(rolloutFile(root, successor), record('session_meta', meta(successor)) + user(input.prompt))
  assert.equal(await handoffStarted(root, successor, id), true)
  assert.deepEqual(await successorFor(root, input, ['codex'], open), {thread: successor, started: true})
  assert.equal(calls.filter(c => c.method === 'thread/start').length, 1)
  assert.equal(await handoffStarted(root, uuid(3), id), false)
})

test('cancelled terminal and desktop handoffs withdraw only their own message before reopening', async t => {
  for (const surface of ['cli', 'shared', 'desktop']) {
    for (const reason of ['abort', 'stop']) {
      const root = await home(t)
      const request = await stopped(root, id, surface === 'cli' ? {} : {
        source:'vscode', originator: surface === 'shared' ? 'codex-tui' : 'Codex Desktop'})
      const open = fakeServers(root, [])
      const controller = new AbortController()
      const prepare = (home, input) => successorFor(home, input, ['codex'], open)
      const launch = async (...args) => {
        assert.equal(open.queue.length, 1)
        open.queue.push({id:'manual', clientUserMessageId:'user', input:[{text:'keep'}]})
        if (reason === 'abort') controller.abort()
        if (reason === 'stop') await recordStop(root, {session: uuid(3), category:'safety-violation'})
        assert.equal(await args[3].current(), false)
        return 'session-changed'
      }
      const result = await transfer(root, {...request, signal: controller.signal}, launch, prepare, launch)
      assert.equal(result, 'session-changed')
      assert.deepEqual(open.queue.map(x => x.id), ['manual'])
    }
  }
})

test('a daemon-owned terminal resumes in the original tab and the next limit keeps that route', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source:'vscode', originator:'codex-tui', thread_source:'user'})
  const calls = [], open = fakeServers(root, calls)
  const commands = []
  const status = await transfer(root, request, (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options,
    async (turn, brief, file, ask, provider, resume, pid, thread, control) => {
      assert.equal(control.surface, 'shared')
      assert.equal(thread, successor)
      assert.equal(ask, false)
      commands.push('/resume ' + thread)
      assert.equal(open.queue.length, 1)
      const next = meta(thread, {source:'vscode', originator:'pirten_guard'})
      await writeFile(rolloutFile(root, thread), record('session_meta', next) + user(open.queue.shift().input[0].text))
      return 0
    }), (home, input) => successorFor(home, input, ['codex'], open), () => assert.fail('opened desktop'))
  assert.equal(status, 'resumed')
  assert.deepEqual(commands, ['/resume ' + successor])
  assert.equal(await observedClient(root, successor), 'shared')
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1)
  assert.equal(await transfer(root, request, () => assert.fail('retyped command')), 'duplicate')
})

test('terminal handoff queues first and only then passes the thread to the helper', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const prepared = []
  const prepare = async (homeDir, input) => { prepared.push(input); return {thread: successor, started: false} }
  const status = await transfer(root, request, (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options,
    async (turn, brief, file, ask, provider, resume, pid, thread) => {
      assert.equal(thread, successor)
      assert.equal(ask, false)
      await writeFile(rolloutFile(root, successor), user(prepared[0].prompt))
      return 0
    }), prepare)
  assert.equal(status, 'resumed')
  assert.equal(prepared[0].surface, 'cli')
  assert.equal(prepared[0].turn.effort, 'xhigh')
  assert.match(prepared[0].prompt, new RegExp('^接续原会话\n【Pirten 自动接续 ' + id + '】'))
})

test('an open thread is confirmed only after its own handoff message is recorded', async t => {
  const root = await home(t)
  const file = rolloutFile(root, successor)
  await writeFile(file, record('session_meta', meta(successor)) + user(promptFor(uuid(3), 'other.json')))
  assert.equal(await confirmHandoff(root, successor, id, async () => {}), false)
  let waits = 0
  const received = await confirmHandoff(root, successor, id, async () => {
    if (++waits === 3) await appendFile(file, user(promptFor(id, 'brief.json')))
  })
  assert.ok(received)
  assert.equal(waits, 3)
})

test('a profile mismatch never falls back to /new, even with a legacy branch setting', async t => {
  const root = await home(t)
  const request = await stopped(root)
  for (const askBranch of [false, true]) {
    assert.equal(await transfer(root, {...request, askBranch}, () => assert.fail('unexpected key'),
      async () => { throw new Error('app-server-profile') }), 'app-server-profile')
  }
})

test('desktop sessions open the prepared thread instead of typing', async t => {
  for (const originator of ['Codex Desktop', 'codex_work_desktop']) {
    const root = await home(t)
    const request = await stopped(root, id, {source: 'vscode', originator, thread_source: 'user'})
    const opened = []
    const status = await transfer(root, request, () => assert.fail('no console for the desktop app'),
      async () => ({thread: successor, started: false}),
      async (homeDir, brief, thread, options) => {
        assert.equal(options.claim(), true)
        opened.push(thread)
        return 'desktop'
      })
    assert.equal(status, 'desktop')
    assert.deepEqual(opened, [successor])
    assert.equal(await transfer(root, request, () => assert.fail('again'), () => assert.fail('again')), 'duplicate')
  }
})

test('desktop limit with unset default instructions queues once and opens the prepared thread', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source: 'vscode', originator: 'Codex Desktop', thread_source: 'user'},
    {collaboration_mode: defaultMode(), service_tier: 'default', reasoning_effort: 'xhigh'})
  const calls = [], opened = [], open = fakeServers(root, calls)
  const prepare = (home, input) => successorFor(home, input, ['offline'], open)
  const desktop = (...args) => launchDesktop(...args, async thread => {
    opened.push(thread)
    const item = open.queue.shift()
    assert.equal(item.threadId, thread)
    await appendFile(rolloutFile(root, thread), user(item.input[0].text))
  }, instant)
  assert.equal(await transfer(root, request, forbidden, prepare, desktop, instant), 'desktop')
  assert.equal(await transfer(root, request, forbidden, prepare, desktop, instant), 'duplicate')
  assert.deepEqual(opened, [successor])
  const update = calls.find(c => c.method === 'thread/settings/update').params
  assert.equal(Object.hasOwn(update, 'collaborationMode'), false)
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1)
  assert.ok(await handoffStarted(root, successor, id))
})

test('explicit mode instructions survive a cold reload', async t => {
  const root = await home(t)
  for (const mode of [defaultMode('custom'), defaultMode(''), {...defaultMode('plan rules'), mode: 'plan'}]) {
    const turn = {...original, applied: {collaboration_mode: mode}}
    const calls = []
    await prepareSuccessor(['offline'], root, {turn, cwd: root}, fakeServers(root, calls))
    assert.deepEqual(calls.find(c => c.method === 'thread/settings/update').params.collaborationMode, mode)
  }
})

test('an unexpected change to the initial default mode still stops delivery before queueing', async t => {
  const root = await home(t)
  await mkdir(handoffFolder(root, id), {recursive: true})
  const turn = {...original, applied: {collaboration_mode: defaultMode()}}
  const peer = fakeServers(root, [])
  const changed = (cmd, env, run) => peer(cmd, env, rpc => run({
    call(method, params) {
      if (method === 'thread/settings/update') params = {...params, collaborationMode: {...defaultMode('plan rules'), mode: 'plan'}}
      return rpc.call(method, params)
    }
  }))
  const input = {turn, brief: {source: id, cwd: root}, surface: 'desktop', prompt: promptFor(id, 'brief.json')}
  await assert.rejects(successorFor(root, input, ['offline'], changed), /app-server-profile/)
  assert.equal(peer.queue.length, 0)
})

test('desktop preparation failure releases the lock for a later attempt', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source: 'vscode', originator: 'Codex Desktop'})
  const status = await transfer(root, request, () => assert.fail('no console'), async () => { throw new Error('app-server-timeout') })
  assert.equal(status, 'app-server-failed')
  await assert.rejects(readFile(path.join(root, 'pirten-handoff', id, 'launch.lock')), {code: 'ENOENT'})
})

test('the desktop link is checked, opened once per attempt and confirmed by the rollout', async t => {
  const root = await home(t)
  const starts = []
  const start = (file, args, options) => {
    starts.push({file, args, options})
    const child = new EventEmitter()
    process.nextTick(() => child.emit('exit', 0))
    return child
  }
  await openDesktopThread(successor, start)
  assert.match(starts[0].file, /rundll32\.exe$/)
  assert.deepEqual(starts[0].args, ['url.dll,FileProtocolHandler', 'codex://threads/' + successor])
  assert.equal(starts[0].options.shell, false)
  for (const bad of ['x', successor + '&calc', '../' + successor]) assert.throws(() => openDesktopThread(bad, start))

  let opens = 0
  const options = {current: async () => true, claim: () => true}
  const open = async () => {
    if (++opens === 2) await writeFile(rolloutFile(root, successor), user(promptFor(id, 'brief.json')))
  }
  assert.equal(await launchDesktop(root, {source: id}, successor, options, open, async () => {}), 'desktop')
  assert.equal(opens, 2)
  await rm(rolloutFile(root, successor))
  opens = 0
  assert.equal(await launchDesktop(root, {source: id}, successor, options, async () => { opens++ }, async () => {}),
    'desktop-not-opened')
  assert.equal(opens, 3)
  assert.equal(await launchDesktop(root, {source: id}, successor, {...options, claim: () => false}, open), 'duplicate')
})

test('surfaces are recognised and a prepared thread chains only with its record', async t => {
  assert.equal(sessionSurface(meta(id), id), 'cli')
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'codex_vscode'}), id), undefined)
  assert.equal(sessionSurface(meta(id, {thread_source: 'subagent'}), id), undefined)
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'Codex Desktop', model_provider: 'openai'}), id), 'desktop')
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'codex_work_desktop', model_provider: 'openai'}), id), 'desktop')
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'pirten_guard', model_provider: 'openai'}), id), 'successor')
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'codex-tui', model_provider: 'openai'}), id), undefined)
  assert.equal(sessionSurface(meta(id, {source: 'vscode', originator: 'pirten_guard'}), id), 'successor')
  const root = await home(t)
  const request = await stopped(root, id, {source: 'vscode', originator: 'pirten_guard'})
  const file = rolloutFile(root, id)
  assert.equal(await readHandoff(root, file, request), undefined)
  await mkdir(path.dirname(surfaceFile(root, id)), {recursive: true})
  await writeFile(surfaceFile(root, id), JSON.stringify({surface: 'cli', source: uuid(9)}))
  assert.equal((await readHandoff(root, file, request)).surface, 'cli')
})

test('Windows desktop handoff accepts standard openai provider threads', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source: 'vscode', originator: 'Codex Desktop', model_provider: 'openai'})
  const file = rolloutFile(root, id)
  const result = await readHandoff(root, file, request)
  assert.equal(result?.surface, 'desktop')
  assert.equal(result?.modelProvider, 'openai')
})

test('Windows desktop handoff keeps the openai provider for the successor', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source: 'vscode', originator: 'Codex Desktop', model_provider: 'openai'},
    {model_provider_id: 'openai'})
  const result = await readHandoff(root, rolloutFile(root, id), request)
  await mkdir(handoffFolder(root, id), {recursive: true})
  const calls = []
  const prepared = await successorFor(root, {
    turn: result.turn, brief: result.brief, surface: result.surface, prompt: '继续', modelProvider: result.modelProvider,
  }, ['codex'], fakeServers(root, calls, {}, {}, 'openai'))
  assert.equal(prepared.thread, successor)
  assert.equal(calls.find(call => call.method === 'thread/start')?.params.modelProvider, 'openai')
  assert.equal(await observedClient(root, successor), 'desktop')
})

test('Windows accepts Codex Desktop backend-api response endpoints', () => {
  assert.equal(candidate({...row, ep: '/backend-api/codex/responses', err: limit}, +time, provider)?.limit, true)
  for (const ep of ['/backend-api/codex/responses', '/backend-api/codex/responses → /v1/responses']) {
    assert.equal(supplierStop(rejected({ep}), providers)?.category, 'masking-placeholder')
    assert.equal(supplierStop(rejected({ep, provider: 'other'}), providers), undefined)
  }
  assert.equal(candidate({...row, ep: '/backend-api/codex/responses/compact'}, +time, provider), undefined)
})

const rejected = (patch = {}) => ({...row, session: successor, native_session: successor, t: new Date(+time - 100).toISOString(),
  ms: 100, err: 'pirten: 检测到 Magpie 等客户端脱敏代理用占位符替换真实内容，本会话已停止。', ...patch})
const providers = new Set([provider])

test('only explicit supplier restrictions pause other threads, including during a background review', () => {
  assert.deepEqual(supplierStop(rejected(), providers), {session: successor, category: 'masking-placeholder'})
  const err = 'pirten: 本会话已检测到疑似真实密钥或敏感违规内容，后续请求已自动中止；请清理后新开会话继续（账号未受影响）'
  assert.deepEqual(supplierStop({...row, err}, providers), {session: id, category: 'sensitive-content'})
  assert.equal(supplierStop(rejected({agent: 'pirten_guard'}), providers).category, 'masking-placeholder')
  for (const kind of agentKinds) {
    assert.equal(supplierStop(rejected({kind}), providers).category, 'masking-placeholder', kind)
  }
  assert.equal(candidate(rejected({agent: 'pirten_guard', err: limit}), +time, provider), undefined)
  for (const patch of [{status: 429, upstream_status: 429}, {status: 499, err_type: 'agent_canceled'}, {status: 502},
    {kind: 'memory_consolidation'}, {provider: 'other'}, {agent: 'claude'}, {ep: '/v1/responses/compact'},
    {upstream_status: undefined}, {upstream_status: 502}, {native_session: id}, {err: limit},
    {err: 'p2: 历史上下文引用无效'}, {err: 'p2: 本站只收文本，请去掉图片、音频、文件等非文本内容'},
    {status: 403, upstream_status: 403, err: 'pirten: No active subscription found for this group'}]) {
    assert.equal(supplierStop(rejected(patch), providers), undefined, JSON.stringify(patch))
  }
})

test('the stop persists until the settings page resumes it', async t => {
  const root = await home(t)
  assert.equal(await isStopped(root), false)
  await recordStop(root, supplierStop(rejected(), providers), 1000)
  assert.equal(await isStopped(root), true)
  assert.equal(await isStopped(root, 999), true)
  assert.equal(await isStopped(root, 1001), false)
})

test('rejections are judged before the same poll can schedule another continuation', async t => {
  const root = await home(t)
  const usage = path.join(root, 'usage.jsonl')
  await writeFile(usage, '')
  const order = []
  const read = followUsage(usage, () => order.push('schedule'), undefined, async () => {
    await new Promise(resolve => setImmediate(resolve))
    order.push('judged')
  })
  await appendFile(usage, JSON.stringify(row) + '\n')
  await read(+time, provider)
  assert.deepEqual(order, ['judged', 'schedule'])
})

test('recorded client sources distinguish the shared TUI, independent TUI and desktop', async t => {
  const root = await home(t)
  for (const [patch, expected] of [[{}, 'cli'], [{source:'vscode'}, 'shared'],
      [{source:'vscode', originator:'Codex Desktop'}, 'desktop'],
      [{source:'vscode', originator:'Codex Desktop', model_provider:'openai'}, 'desktop'],
      [{thread_source:'subagent'}, undefined]]) {
    await stopped(root, id, patch)
    assert.equal(await observedClient(root, id), expected)
  }
  await stopped(root, id, {source:'vscode', originator:'pirten_guard'})
  await mkdir(path.dirname(surfaceFile(root, id)), {recursive:true})
  await writeFile(surfaceFile(root, id), JSON.stringify({surface:'desktop', source:successor}))
  assert.equal(await observedClient(root, id), 'desktop')
})

test('desktop-only idle review waits for the bundled executable and uses it on the next tick', async () => {
  const launched = []
  let searches = 0
  const start = reviewLauncher(command => launched.push(command), () => undefined, async () => {
    searches++
    return ['desktop/codex.exe']
  })
  start()
  start()
  assert.deepEqual(launched, [])
  await new Promise(resolve => setImmediate(resolve))
  start()
  assert.equal(searches, 1)
  assert.deepEqual(launched, [['desktop/codex.exe']])
})

test('retry cannot resume a prepared thread with a manual message waiting', async t => {
  const root = await home(t)
  const calls = [], open = fakeServers(root, calls)
  const input = {turn: original, brief: {source: id, cwd: root}, surface: 'cli', prompt: promptFor(id, 'brief.json')}
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive:true})
  await successorFor(root, input, ['codex'], open)
  open.queue.push({id:'manual', clientUserMessageId:'mine', input:[{text:'keep'}]})
  calls.length = 0
  await assert.rejects(successorFor(root, input, ['codex'], open), /session-changed/)
  assert.deepEqual(open.queue.map(item => item.id), ['manual'])
  assert.deepEqual(calls.map(c => c.method), ['thread/queue/list','thread/queue/list','thread/queue/delete'])
})

test('desktop cancellation after one link prevents all retries and removes the prepared message', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source:'vscode', originator:'Codex Desktop'})
  const open = fakeServers(root, [])
  const controller = new AbortController()
  const links = []
  const status = await transfer(root, {...request, signal:controller.signal}, () => assert.fail('no keys'),
    (home, input) => successorFor(home, input, ['codex'], open),
    (home, brief, thread, options) => launchDesktop(home, brief, thread, options,
      async target => { links.push(target) }, async () => { controller.abort() }))
  assert.equal(status, 'session-changed')
  assert.deepEqual(links, [successor])
  assert.deepEqual(open.queue, [])
})

test('a terminal writer lock alone cannot report delivery or leave a cancelled handoff queued', async t => {
  const root = await home(t)
  let checks = 0
  assert.equal(await confirmHandoff(root, successor, id, async () => {}, () => ++checks < 3), false)
  assert.equal(checks, 3)
  assert.equal(await confirmHandoff(root, successor, id, async () => {}), false)
  const file = rolloutFile(root, successor)
  await writeFile(file, user('ordinary message'))
  const ack = async () => appendFile(file, user(promptFor(id, 'brief.json')))
  assert.equal(await confirmHandoff(root, successor, id, ack), true)
})

test('a cancellation just after /resume cannot leave a stale queue or claim delivery', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const open = fakeServers(root, [])
  const controller = new AbortController()
  const status = await transfer(root, {...request, signal:controller.signal}, () => {
    assert.equal(open.queue.length, 1)
    controller.abort()
    return 'resumed'
  }, (home, input) => successorFor(home, input, ['codex'], open))
  assert.equal(status, 'resume-unconfirmed')
  assert.deepEqual(open.queue, [])
})


// The first cold resume verifies permissions with no queued input. Only a
// subsequent resume by an available server can deliver the queued message.
function delivery(root, {loseAck = false, daemon = true, standalone = false} = {}) {
  const calls = []
  const fake = fakeServers(root, calls)
  const opened = []
  const held = []
  const open = (codex, env, work, shared) => fake(codex, env, server => work({
    holdForTurn(thread) { held.push(thread) },
    async call(method, params) {
      if ((shared && !daemon) || (shared === false && !standalone)) throw new Error('app-server-closed')
      const result = await server.call(method, params)
      if (method === 'thread/queue/add' && loseAck) throw new Error('app-server-closed')
      if (shared !== undefined && method === 'thread/resume') {
        opened.push(params.threadId)
        const entry = fake.queue.shift()
        assert.equal(params.threadId, entry.threadId)
        await appendFile(rolloutFile(root, params.threadId), user(entry.input[0].text))
      }
      return result
    }
  }))
  return {calls, opened, held, open, queue: fake.queue, prepare: (home, input) => successorFor(home, input, ['codex'], open)}
}

const forbidden = () => assert.fail('unexpected window or key')
const instant = async () => {}

test('a draft, a missing Python launcher and lost focus all continue the one queued task', async t => {
  for (const reason of ['composer-not-empty','waiting-for-focus','python-missing','layout-unrecognized','busy','handoff-text-unconfirmed',
                        'terminal-unavailable','same-tab-not-ready','composer-not-focused','model-mismatch']) {
    const root = await home(t)
    const request = await stopped(root)
    const mock = delivery(root, {loseAck:true})
    const status = await transfer(root, request, () => reason, mock.prepare, forbidden, instant)
    assert.equal(status, 'resumed-background', reason)
    assert.deepEqual(mock.opened, [successor])
    const resume = mock.calls.findLast(x => x.method === 'thread/resume').params
    assert.equal(resume.approvalPolicy, 'never')
    assert.equal(resume.sandbox, 'danger-full-access')
    assert.equal(resume.model, model)
    assert.equal(mock.calls.filter(x => x.method === 'thread/queue/add').length, 1)
    assert.equal(await handoffStarted(root, successor, id), true)
    assert.equal(await transfer(root, request, forbidden, forbidden), 'duplicate')
  }
})

test('without py.exe or a shared daemon, the default terminal launcher delivers in the background', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const mock = delivery(root, {daemon:false, standalone:true})
  const previous = process.env.SystemRoot
  let launcher
  try {
    process.env.SystemRoot = root
    launcher = await import('../launch.mjs?without-python')
  } finally {
    if (previous === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = previous
  }
  const result = await launcher.transfer(root, request, undefined, mock.prepare, forbidden, instant)
  assert.equal(result, 'resumed-background')
  assert.deepEqual(mock.held, [successor])
  assert.deepEqual(mock.opened, [successor])
  assert.equal(mock.calls.filter(c => c.method === 'thread/queue/add').length, 1)
})

test('a later user turn does not cancel or overwrite a failed turn, even during the delay', async t => {
  for (const during of [false,true]) {
    const root = await home(t)
    const request = await stopped(root)
    const mock = delivery(root)
    const later = async () => appendFile(rolloutFile(root, id),
      record('event_msg', {type:'task_started', turn_id:'later'}) + user('下一条独立要求'))
    if (!during) await later()
    const status = await transfer(root, request, async (turn, brief, file, options) => {
      assert.equal(during, true)
      await later()
      assert.equal(await options.current(), false)
      return 'session-changed'
    }, mock.prepare, forbidden, instant)
    assert.equal(status, 'resumed-background')
    const {key} = JSON.parse(await readFile(surfaceFile(root, successor), 'utf8'))
    const file = path.join(root, 'pirten-handoff', id + '.' + key, 'brief.json')
    const body = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(body.user.map(x => x.text), ['修复接续'])
    assert.deepEqual(mock.opened, [successor])
  }
})

test('the shared CLI and a desktop after three failed links use the same prepared thread', async t => {
  for (const originator of ['codex-tui','Codex Desktop']) {
    const root = await home(t)
    const request = await stopped(root, id, {source:'vscode',originator})
    const mock = delivery(root)
    const links = []
    const desktop = (...args) => launchDesktop(...args, thread => links.push(thread), instant)
    assert.equal(await transfer(root, request, () => 'same-tab-not-ready', mock.prepare, desktop, instant), 'resumed-background')
    assert.equal(links.length, originator === 'codex-tui' ? 0 : 3)
    assert.ok(links.every(thread => thread === successor))
    assert.deepEqual(mock.opened,[successor])
    assert.equal(mock.calls.filter(x => x.method === 'thread/queue/add').length,1)
  }
})

test('retry after an unavailable daemon reopens by id only, with no second queue entry', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source:'vscode', originator:'Codex Desktop'})
  const mock = delivery(root, {daemon:false})
  const desktop = (...args) => launchDesktop(...args, instant, instant)
  assert.equal(await transfer(root, request, forbidden, mock.prepare, desktop, instant), 'resume-unconfirmed')
  const [recovered] = await recoverPending(root, providers)
  assert.equal(recovered.turn, 'task')
  assert.equal(recovered.id, id)
  assert.deepEqual(await recoverPending(root, providers, request.ended), [])
  const restarted = delivery(root, {daemon:false, standalone:true})
  restarted.queue.push(...mock.queue)
  assert.equal(await transfer(root, recovered, forbidden, restarted.prepare, forbidden, instant), 'resumed-background')
  assert.deepEqual(restarted.held, [successor])
  assert.deepEqual(restarted.opened, [successor])
  assert.equal(restarted.calls.some(c => c.method === 'thread/start' || c.method === 'thread/queue/add'), false)
  assert.deepEqual(await recoverPending(root, providers), [])
  assert.equal(mock.calls.filter(x => x.method === 'thread/start').length, 1)
  assert.equal(mock.calls.filter(x => x.method === 'thread/queue/add').length, 1)
})


test('a second desktop limit replaces the first handoff that never started', async t => {
  const root = await home(t)
  const first = await stopped(root, id, {source:'vscode', originator:'Codex Desktop'})
  const mock = delivery(root, {daemon:false})
  let links = 0
  const desktop = (...args) => launchDesktop(...args, () => { links++ }, instant)
  assert.equal(await transfer(root, first, forbidden, mock.prepare, desktop, instant), 'resume-unconfirmed')
  assert.equal(links, 3)
  const [waiting] = await recoverPending(root, providers)
  const file = rolloutFile(root, id)
  const original = await readFile(file, 'utf8')
  const second = {...first, startedAt:+time + 1, ended:+time + 500}
  await appendFile(file, original.slice(original.indexOf('\n') + 1)
    .replaceAll('"task"', '"second"').replaceAll(time.toISOString(), new Date(second.ended).toISOString()))
  const prepare = async (_, input) => {
    assert.equal(input.turn.turn_id, 'second')
    return {thread:uuid(3), started:false}
  }
  const opened = async (home, brief, thread, controls) => {
    assert.equal(thread, uuid(3))
    assert.ok(controls.claim())
    return 'desktop'
  }
  const tools = {withdraw: (codex, home, thread, source) => withdrawHandoff(codex, home, thread, source, mock.open)}
  assert.ok(waiting)
  assert.equal(await transfer(root, second, forbidden, prepare, opened, instant, tools), 'desktop')
  assert.deepEqual(await recoverPending(root, providers), [])
  assert.deepEqual(mock.queue, [])
})

test('a stop while waiting for the daemon withdraws the existing queue once', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const mock = delivery(root, {daemon:false})
  const controller = new AbortController()
  let checks = 0
  const pause = async () => {
    if (++checks === 21) controller.abort()
    assert.ok(checks <= 21)
  }
  const status = await transfer(root, {...request, active: () => !controller.signal.aborted, signal:controller.signal},
    () => 'composer-not-empty', mock.prepare, forbidden, pause)
  assert.equal(status,'session-changed')
  assert.deepEqual(mock.opened, [])
  assert.deepEqual(mock.queue,[])
  assert.equal(mock.calls.filter(c => c.method === 'thread/queue/delete').length,1)
  assert.deepEqual(await recoverPending(root, providers), [])
})

test('two nearby limits use different snapshots and a background successor reads only its own parent', async t => {
  const root = await home(t)
  const first = await stopped(root)
  const second = {...first,startedAt:+time+1,ended:+time+50}
  const mock = delivery(root)
  assert.equal(await transfer(root,first,() => 'python-missing',mock.prepare,forbidden,instant),'resumed-background')
  const later = await readFile(rolloutFile(root,id),'utf8')
  await appendFile(rolloutFile(root,id), later.slice(later.indexOf('\n')+1)
    .replaceAll('"task"','"task-later"').replaceAll(time.toISOString(),new Date(second.ended).toISOString())
    .replace('修复接续','第二次要求'))
  const link = JSON.parse(await readFile(surfaceFile(root,successor),'utf8'))
  const saved = path.join(handoffFolder(root,id,link.key),'brief.json')
  const body = await readFile(saved,'utf8')
  // With the first successor archived, the second limit gets a successor of its own.
  await rm(rolloutFile(root,successor))
  let next
  const prepare = async (_,input) => {
    next = path.join(handoffFolder(root,id,input.key),'brief.json')
    return {thread:uuid(3),started:false}
  }
  assert.equal(await transfer(root,second,() => 'launched',prepare),'launched')
  assert.notEqual(saved,next)
  assert.deepEqual(JSON.parse(await readFile(next,'utf8')).user.map(x=>x.text),['修复接续','第二次要求'])
  assert.equal(await readFile(saved,'utf8'),body)
  const file = rolloutFile(root,successor)
  const metaLine = record('session_meta', meta(successor,{source:'vscode',originator:'pirten_guard',cwd:root}))
  const turn = {turn_id:'chain',model,cwd:root}
  const history = metaLine + record('event_msg',{type:'task_started',turn_id:'chain'}) + record('turn_context',turn) +
    user(promptFor(id,saved)) + record('response_item',{type:'function_call_output',output:body}) + record('token_usage_record',{})
  const failure = record('event_msg',{type:'task_complete',turn_id:'chain',error:{message:limit}})
  await writeFile(file, history + failure)
  assert.equal(await cleanupReadBrief(root,successor,undefined,undefined,0),'removed')
  await assert.rejects(readFile(saved),{code:'ENOENT'})
  assert.ok(await readFile(next,'utf8'))
  const usage = path.join(root,'usage.jsonl')
  const observed = []
  const read = followUsage(usage,item => observed.push(item),undefined,undefined,root)
  await writeFile(usage,JSON.stringify({...row,agent:'pirten_guard',session:successor,native_session:successor,err:limit})+'\n')
  await read(+time,providers)
  assert.equal(observed.length,1)
  const continued = await readHandoff(root,file,observed[0])
  assert.deepEqual(continued.brief.user.map(x => x.text),['修复接续'])
  assert.equal(continued.earlyLimit,false)
  await writeFile(file, history + user('review ' + 'a'.repeat(40) + '，仓库「test」。') + failure)
  assert.equal(await readHandoff(root,file,observed[0]),undefined)
})

test('an old source-only record is reused after upgrading with one task already queued', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const folder = handoffFolder(root,id)
  await mkdir(folder,{recursive:true})
  const mock = delivery(root)
  await writeFile(path.join(folder,'successor.json'), JSON.stringify({thread:successor,turn:'task'}))
  mock.queue.push({id:'old',threadId:successor,clientUserMessageId:'pirten-'+id,
    input:[{type:'text',text:promptFor(id,path.join(folder,'brief.json'))}]})
  assert.equal(await transfer(root,request,() => 'python-missing',mock.prepare,forbidden,instant),'resumed-background')
  assert.equal(mock.calls.some(c => c.method === 'thread/queue/add' || c.method === 'thread/start'),false)
  assert.deepEqual(mock.opened,[successor])
})


test('upgrading while an old handoff is being dequeued does not enqueue it again', async t => {
  const root = await home(t)
  const folder = handoffFolder(root, id)
  const calls = []
  const open = fakeServers(root, calls)
  await mkdir(folder, {recursive: true})
  await prepareSuccessor(['codex'], root, {turn: original, cwd: root}, open)
  await writeFile(path.join(folder, 'successor.json'), JSON.stringify({thread: successor, turn: 'task'}))
  const input = {turn: original, brief: {source: id, cwd: root}, surface: 'cli', prompt: promptFor(id, 'brief.json')}
  const result = await successorFor(root, input, ['codex'], open)
  assert.equal(result.confirming, true)
  assert.equal(open.queue.length, 0)
  await appendFile(rolloutFile(root, successor), user(input.prompt))
  assert.deepEqual(await successorFor(root, input, ['codex'], open), {thread: successor, started: true})
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 0)
})

test('host exit after a link is reclaimed by one worker, and never repeats the original keyboard action', async t => {
  const root = await home(t)
  const request = await stopped(root, id, {source:'vscode', originator:'Codex Desktop'})
  const mock = delivery(root, {daemon:false})
  const desktop = (...args) => launchDesktop(...args, instant, instant)
  assert.equal(await transfer(root,request,forbidden,mock.prepare,desktop,instant),'resume-unconfirmed')
  const {key} = JSON.parse(await readFile(surfaceFile(root,successor),'utf8'))
  const folder = handoffFolder(root,id,key)
  const dead = String(spawnSync(process.execPath, ['-e',''], {windowsHide:true}).pid)
  await writeFile(path.join(folder,'launch.lock'),dead)
  const [pending] = await recoverPending(root,providers)
  const restarted = delivery(root, {daemon:false, standalone:true})
  restarted.queue.push(...mock.queue)
  const run = () => transfer(root,pending,forbidden,restarted.prepare,forbidden,instant)
  assert.deepEqual((await Promise.all([run(),run()])).sort(),['duplicate','resumed-background'])
  assert.deepEqual(restarted.opened, [successor])
  assert.equal(restarted.calls.some(c => c.method === 'thread/queue/add'), false)
  assert.equal(mock.calls.filter(c => c.method === 'thread/queue/add').length,1)
  assert.deepEqual(await recoverPending(root,providers),[])
})

test('a restarted host still switches the original tab unless a key may already have been typed', async t => {
  for (const [typed, expected] of [[false, ['tab']], [true, []]]) {
    const root = await home(t)
    const request = await stopped(root)
    const mock = delivery(root, {daemon: false})
    // The first host dies while preparing: nothing was typed yet.
    assert.equal(await transfer(root, request, () => 'python-missing', mock.prepare, forbidden, instant), 'resume-unconfirmed')
    const {key} = JSON.parse(await readFile(surfaceFile(root, successor), 'utf8'))
    const folder = handoffFolder(root, id, key)
    const dead = String(spawnSync(process.execPath, ['-e', ''], {windowsHide: true}).pid)
    await writeFile(path.join(folder, 'launch.lock'), dead)
    if (!typed) await writeFile(path.join(folder, 'launch.unsent'), '')
    const [pending] = await recoverPending(root, providers)
    const restarted = delivery(root, {daemon: false, standalone: true})
    restarted.queue.push(...mock.queue)
    const seen = []
    const status = await transfer(root, pending, async (turn, brief, file, options) => {
      seen.push('tab')
      assert.equal(options.successor, successor)
      await rm(path.join(folder, 'launch.unsent'))
      await appendFile(rolloutFile(root, successor), user(restarted.queue.shift().input[0].text))
      return 'resumed'
    }, restarted.prepare, forbidden, instant)
    assert.deepEqual(seen, expected)
    assert.equal(status, typed ? 'resumed-background' : 'resumed')
  }
})

test('an empty queue between dequeue and history flush never authorizes a resend', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const mock = delivery(root,{daemon:false})
  const first = await transfer(root,request,() => 'python-missing',mock.prepare,forbidden,instant)
  assert.equal(first,'resume-unconfirmed')
  const item = mock.queue.shift()
  const [pending] = await recoverPending(root,providers)
  let pauses = 0
  const flush = async () => {
    if (++pauses === 2) await appendFile(rolloutFile(root,successor),user(item.input[0].text))
  }
  assert.equal(await transfer(root,pending,forbidden,mock.prepare,forbidden,flush),'resumed')
  assert.equal(mock.calls.filter(c => c.method === 'thread/queue/add').length,1)
  assert.equal(mock.calls.filter(c => c.method === 'thread/queue/delete').length,0)
})


test('a thread that stopped before it was written is replaced, not resumed forever', async t => {
  const root = await home(t)
  const calls = [], server = fakeServers(root, calls)
  let interrupted = false
  const flaky = (cmd, env, run) => server(cmd, env, rpc => run({
    async call(method, params) {
      if (!interrupted && method === 'thread/inject_items') {
        interrupted = true
        throw new Error('app-server-closed')
      }
      return rpc.call(method, params)
    }
  }))
  const input = {turn: original, brief: {source: id, cwd: root}, surface: 'cli', prompt: promptFor(id, 'brief.json')}
  await mkdir(handoffFolder(root, id), {recursive: true})
  await assert.rejects(successorFor(root, input, ['codex'], flaky), /app-server-closed/)
  assert.equal((await successorFor(root, input, ['codex'], flaky)).thread, successor)
  assert.equal(calls.filter(call => call.method === 'thread/start').length, 2)
  assert.equal(calls.filter(call => call.method === 'thread/resume' && !call.params.excludeTurns).length, 0)
  assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, 1)
})

test('a reloaded thread may call an unset tier default', async t => {
  const root = await home(t)
  const open = fakeServers(root, [], {}, {serviceTier: 'default'})
  assert.equal(await prepareSuccessor(['codex'], root, {turn: {...original, applied: undefined}, cwd: root}, open), successor)
  // The service tier is cosmetic, so another one does not stop delivery.
  const other = fakeServers(root, [], {}, {serviceTier: 'priority'})
  assert.equal(await prepareSuccessor(['codex'], root, {turn: {...original, applied: undefined}, cwd: root}, other), successor)
})

test('a closed app-server after thread/start reuses the saved target on retry', async t => {
  for (const failedMethod of ['thread/settings/update', 'thread/resume']) {
    const root = await home(t)
    const request = await stopped(root)
    const calls = []
    const server = fakeServers(root, calls)
    let interrupted = false
    const flaky = (cmd, env, run) => server(cmd, env, rpc => run({
      async call(method, params) {
        if (!interrupted && method === failedMethod) {
          interrupted = true
          throw new Error('app-server-closed')
        }
        return rpc.call(method, params)
      }
    }))
    const prepare = (home, input) => successorFor(home, input, ['codex'], flaky)
    assert.equal(await transfer(root, request, forbidden, prepare), 'app-server-failed')
    const [pending] = await recoverPending(root, providers)
    assert.equal(pending.turn, 'task')
    const folder = handoffFolder(root, id, await turnKey(root, id, 'task'))
    const target = JSON.parse(await readFile(path.join(folder, 'successor.json'), 'utf8'))
    assert.equal(target.thread, successor)
    const deliver = async () => {
      const entry = server.queue.shift()
      assert.equal(entry.threadId, successor)
      await appendFile(rolloutFile(root, successor), user(entry.input[0].text))
      return 'resumed'
    }
    assert.equal(await transfer(root, request, deliver, prepare, forbidden, instant), 'resumed')
    assert.equal(calls.filter(c => c.method === 'thread/start').length, 1)
    assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1)
  }
})

test('delivery uncertainty after the first key keeps the original queue for a delayed receipt', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const mock = delivery(root, {daemon:false})
  let attempts = 0
  const launch = async (turn, brief, file, controls) => {
    attempts++
    assert.equal(controls.claim(), true)
    return 'resume-unconfirmed'
  }
  const status = await transfer(root, request, launch, mock.prepare, forbidden, instant)
  assert.equal(status, 'resume-unconfirmed')
  assert.equal(mock.queue.length, 1)
  const [pending] = await recoverPending(root, providers)
  await appendFile(rolloutFile(root,successor), user(mock.queue.shift().input[0].text))
  assert.equal(await transfer(root,pending,forbidden,mock.prepare,forbidden,instant),'already-continued')
  assert.equal(mock.calls.filter(c => c.method === 'thread/queue/delete').length, 0)
  assert.equal(attempts, 1)
})


test('restart after the launch lock but before the first pending file still delivers once', async t => {
  const root = await home(t)
  const request = await stopped(root)
  const folder = handoffFolder(root,id,await turnKey(root,id,'task'))
  await mkdir(folder,{recursive:true})
  const dead = String(spawnSync(process.execPath, ['-e',''], {windowsHide:true}).pid)
  await writeFile(path.join(folder,'launch.lock'),dead)
  await writeFile(path.join(folder,'launch.unsent'),'')
  const mock = delivery(root)
  const run = () => transfer(root,request,forbidden,mock.prepare,forbidden,instant)
  assert.equal(await run(),'resumed-background')
  assert.equal(await run(),'duplicate')
  assert.equal(mock.calls.filter(c => c.method === 'thread/start').length, 1)
  assert.equal(mock.calls.filter(c => c.method === 'thread/queue/add').length, 1)
})

test('a handoff that never reached the queue is submitted once more, only after the thread stayed idle', async t => {
  for (const [age, ran, expected] of [[0, false, 0], [130_000, true, 0], [130_000, false, 1]]) {
    const root = await home(t)
    const calls = [], open = fakeServers(root, calls)
    let dropped = false
    const lossy = (cmd, env, run) => open(cmd, env, rpc => run({
      async call(method, params) {
        if (!dropped && method === 'thread/queue/add') {
          dropped = true
          throw new Error('app-server-timeout')
        }
        return rpc.call(method, params)
      }
    }))
    const input = {turn: original, brief: {source: id, cwd: root}, surface: 'cli', prompt: promptFor(id, 'brief.json')}
    await mkdir(handoffFolder(root, id), {recursive: true})
    const made = await successorFor(root, input, ['codex'], lossy)
    assert.equal(made.confirming, true)
    const saved = path.join(handoffFolder(root, id), 'successor.json')
    const record_ = JSON.parse(await readFile(saved, 'utf8'))
    await writeFile(saved, JSON.stringify({...record_, at: Date.now() - age}))
    if (ran) await appendFile(rolloutFile(root, successor), record('event_msg', {type: 'task_started', turn_id: 'x'}))
    await made.activate()
    await made.activate()
    assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, expected, age + ' ' + ran)
    if (!expected) continue
    // Seen queued, then removed by the user: it must not come back.
    const after = JSON.parse(await readFile(saved, 'utf8'))
    await writeFile(saved, JSON.stringify({...after, at: Date.now() - age, resubmitted: false}))
    open.queue.length = 0
    await made.activate()
    assert.equal(calls.filter(call => call.method === 'thread/queue/add').length, expected)
  }
})

async function windowsHandoff(t, {enabled = true, extra = '', prompt = '读取 {brief} 并继续第 {turn} 轮', alter = ''} = {}) {
  const root = await home(t)
  const request = await stopped(root, id, {source:'vscode', originator:'Codex Desktop', thread_source:'user'})
  const file = rolloutFile(root,id)
  if (extra) await writeFile(file,(await readFile(file,'utf8')).replace(user('修复接续'),user('修复接续')+extra))
  const open = fakeServers(root,[])
  let link, folder
  const prepare = (home,input) => successorFor(home,input,['offline'],open)
  const desktop = async (_,brief,thread,controls) => {
    assert.equal(controls.claim(),true)
    link = JSON.parse(await readFile(surfaceFile(root,thread),'utf8'))
    folder = handoffFolder(root,id,link.key)
    const body = await readFile(path.join(folder,'brief.json'),'utf8')
    const text = open.queue.shift().input[0].text
    const line = record('session_meta',meta(thread,{source:'vscode',originator:'pirten_guard',cwd:root})) +
      record('turn_context',{turn_id:'received'}) + user(text + (alter === 'prompt' ? ' edited' : '')) +
      record('response_item',{type:'function_call_output',output:alter === 'partial' ? body.slice(0,-15) : body}) +
      (alter === 'turn' ? record('turn_context',{turn_id:'second'}) : '') +
      record('token_usage_record',{turn_id:alter === 'turn' ? 'second' : 'received',thread_id:thread})
    await writeFile(rolloutFile(root,thread),line)
    return 'desktop'
  }
  assert.equal(await transfer(root,{...request,archiveOriginal:enabled,preferences:{
    targets:['desktop'],triggers:['turn','other'],prompt,users:24,progress:12,files:80,images:6
  }},forbidden,prepare,desktop,instant,{binaries:()=>[['offline']]}),'desktop')
  const archived = [], reports = [], cleanup = []
  const state = {locked:false,active:true,stopped:false,queue:[],goal:null,reader:'completed',source:'task'}
  const prior = {id,cwd:root,model,modelProvider:'magpie',originator:'Codex Desktop',source:'vscode',path:file}
  const child = {...prior,id:successor,originator:'pirten_guard',path:rolloutFile(root,successor)}
  const row = {id,cwd:root,rollout_path:file,originator:prior.originator,source:'vscode',thread_source:'user',
    is_pinned:0,thread_section_id:null,archived:0}
  const server = async (_cmd,_env,work) => work({call:async (method,p) => {
    const original = p.threadId === id
    if (method === 'thread/read') return {thread:original ? prior : child}
    if (method === 'thread/turns/list') return {data:original
      ? [{id:state.source,status:'failed',error:{message:limit}}]
      : [{id:p.sortDirection === 'asc' ? 'received' : 'later',status:state.reader}]}
    if (method === 'thread/queue/list') return {data:state.queue}
    if (method === 'thread/goal/get') return {goal:state.goal}
    if (method === 'thread/archive') { archived.push(p.threadId); row.archived=1; return {} }
    assert.fail(method)
  }})
  const poll = () => pollDesktopArchives(root,{active:job=>state.active && job.provider === provider,
    cleanup:thread=>cleanup.push(thread),stopped:()=>state.stopped,locked:async thread=>thread===id && state.locked,
    find:()=>['offline'],lookup:async()=>({...row}),server,report:(_,status)=>reports.push(status)})
  const receipt = () => cleanupReadBrief(root,successor)
  return {root, file, folder, state, row, child, poll, receipt, archived, reports, cleanup}
}

test('Windows waits for the exact reply and writer release across restarts, then archives only the failed source once', async t => {
  const x = await windowsHandoff(t)
  await x.poll()
  assert.deepEqual(x.cleanup,[successor])
  assert.deepEqual(x.archived,[])
  assert.equal(await x.receipt(),'retained')
  x.state.locked=true
  await x.poll()
  assert.deepEqual(x.reports,[])
  x.state.locked=false
  await Promise.all([x.poll(),x.poll()])
  await x.poll()
  assert.deepEqual(x.archived,[id])
  assert.ok(x.reports.includes('desktop-archived'))
})

test('Windows keeps unconfirmed, edited and unrelated sources even after a full read', async t => {
  for (const alter of ['turn','prompt','partial']) {
    const x = await windowsHandoff(t,{alter})
    await x.receipt()
    await x.poll()
    assert.deepEqual(x.archived,[],alter)
  }
  for (const options of [{enabled:false},
    {extra:record('response_item',{type:'function_call',name:'request_user_input_async',call_id:'q'})},
    {extra:record('response_item',{type:'message',role:'developer',content:[{type:'input_text',text:'<command_sessions>running 12</command_sessions>'}]})}]) {
    const x = await windowsHandoff(t,options)
    assert.equal(await x.receipt(),'retained')
    await x.poll()
    assert.deepEqual(x.archived,[])
  }
})

test('Windows rechecks source activity, scope, queue, goal, sidebar and receiving turn after lock release', async t => {
  for (const [reason,change] of Object.entries({
    pinned:x=>x.row.is_pinned=1, section:x=>x.row.thread_section_id='custom',
    archived:x=>x.row.archived=1, queue:x=>x.state.queue=[{}], goal:x=>x.state.goal={},
    failed:x=>x.state.reader='failed', interrupted:x=>x.state.reader='interrupted',
    project:x=>x.child.projectId='other', source:x=>x.state.source='later',
    paused:x=>x.state.stopped=true, disabled:x=>x.state.active=false,
    moved:x=>appendFile(x.file,user('还有补充')),
    superseded:x=>writeFile(path.join(x.folder,'superseded'),'1'),
    expired:async x=>{
      const file = path.join(x.folder,'launch.lock')
      const lock = JSON.parse(await readFile(file,'utf8'))
      await writeFile(file,JSON.stringify({...lock,verifiedAt:lock.verifiedAt+1201000}))
    }
  })) {
    const x = await windowsHandoff(t)
    assert.equal(await x.receipt(),'retained')
    await change(x)
    await x.poll()
    x.state.active=true
    x.state.stopped=false
    await x.poll()
    assert.deepEqual(x.archived,[],reason)
  }
})
