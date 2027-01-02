import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { childNotice, handoffTag, promptFor, readHandoff, surfaceFile } from '../handoff.mjs'
import { childCandidate, continueSubagents, failedChildren, recoverSubagents, withdrawSubagents } from '../subagent.mjs'
import { continuation } from '../config.mjs'
import { followUsage } from '../usage.mjs'
import { observeChild } from '../threads.mjs'

const time = new Date(2026, 0, 1, 12)
const stamp = time.getTime().toString(16).padStart(12, '0')
const uuid = n => stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-00000000000' + n
const root = uuid(1), child = uuid(2), grandchild = uuid(3), sibling = uuid(4), next = uuid(5)
const model = 'gpt-6.3-astra', provider = 'pirten'
const row = {session: root, native_session: root, agent: 'codex', kind: 'collab_spawn', model, provider,
  ep: '/v1/responses', status: 400, upstream_status: 400, client_ip: '127.0.0.1',
  t: new Date(+time - 100).toISOString(), ms: 100}
const request = childCandidate(row, +time, provider)
const limit = 'pirten: 当前会话已达 130 轮上限，请新开会话继续'

const record = (type, payload, offset = 0) =>
  JSON.stringify({timestamp: new Date(+time + offset).toISOString(), type, payload}) + '\n'
const message = (role, text, offset) =>
  record('response_item', {type: 'message', role, content: [{type: 'input_text', text}]}, offset)
const event = (payload, offset) => record('event_msg', payload, offset)
const started = (turn, offset = -5000) => event({type: 'task_started', turn_id: turn}, offset)
const completed = (turn, error, offset = 0) =>
  event({type: 'task_complete', turn_id: turn, ...(error && {error: {message: limit}})}, offset)
const spawned = (id, offset = -4000) => event({type: 'item_completed', turn_id: 'root',
  item: {type: 'CollabAgentToolCall', tool: 'spawn_agent', receiver_thread_ids: [id]}}, offset)
const context = turn => record('turn_context', {turn_id: turn, model: request.model, cwd: 'C:/work'}, -4500)
const meta = (id, extra, born = -4000) => record('session_meta', {id, model_provider: 'magpie', cwd: 'C:/work',
  timestamp: new Date(+time + born).toISOString(), ...extra}, -6000)
const rootMeta = meta(root, {source: 'cli', originator: 'codex-tui', thread_source: 'user'})
const childMeta = (id, parent, depth, spawn = {}, born) => meta(id, {thread_source: 'subagent', session_id: root,
  source: {subagent: {thread_spawn: {parent_thread_id: parent, depth, agent_nickname: 'Ada', ...spawn}}}}, born)
const failedThread = (id, parent = root, depth = 1, born) => childMeta(id, parent, depth, {}, born) +
  started('work') + context('work') + message('user', '检查支付模块 ' + id.at(-1), -4400) +
  message('assistant', '已读完两个文件', -100) + completed('work', true)

async function setup(t, threads) {
  const parent = await realpath(os.tmpdir())
  const home = await mkdtemp(path.join(parent, 'magpie-pirten-child-'))
  t.after(() => rm(home, {recursive: true, force: true}))
  const dir = path.join(home, 'sessions', '2026', '01', '01')
  await mkdir(dir, {recursive: true})
  const file = id => path.join(dir, 'rollout-2026-01-01T12-00-00-' + id + '.jsonl')
  for (const [id, body] of Object.entries(threads)) await writeFile(file(id), body)
  return {home, file}
}

function harness(extra = {}) {
  const calls = [], entries = []
  const start = () => ({
    notify() {},
    async call(method, params) {
      calls.push({method, params})
      if (method === 'thread/goal/get') return {goal:extra.goal ?? null}
      if (method === 'thread/queue/list') return {data: entries, nextCursor: null}
      if (method === 'thread/queue/add') entries.push({id: 'q' + entries.length, ...params})
      if (method === 'thread/queue/delete') entries.splice(entries.findIndex(e => e.id === params.queuedSubmissionId), 1)
      return {}
    },
    async close() {}
  })
  const options = {codex: ['codex'], start, pause: async () => {}, now: () => +time + 2000,
    desktop: async () => {}, ...(!extra.usage && {parentAllowed: async () => true}), ...extra}
  return {calls, entries, options, added: () => calls.filter(call => call.method === 'thread/queue/add')}
}

const status = async (home, id) =>
  JSON.parse(await readFile(path.join(home, 'pirten-handoff', 'children', id + '.json'), 'utf8')).status

test('only a rejected subagent request of a selected supplier starts a subagent continuation', () => {
  assert.equal(request.child, true)
  assert.equal(request.id, root)
  for (const patch of [{kind: undefined}, {kind: 'compact'}, {agent: 'claude'}, {status: 429, upstream_status: 429},
    {upstream_status: undefined}, {err_type: 'agent_canceled'}, {provider: 'other'}, {native_session: child}]) {
    assert.equal(childCandidate({...row, ...patch}, +time, provider), undefined, JSON.stringify(patch))
  }
  assert.equal(childCandidate(row, +time + 61_000, provider), undefined)
  assert.equal(childCandidate({...row, ep: '/backend-api/codex/responses'}, +time, provider)?.child, true)
  // The plugin's own background server names its requests after itself.
  assert.equal(childCandidate({...row, agent: 'pirten_guard'}, +time, provider), undefined)
  assert.equal(childCandidate({...row, agent: 'pirten_guard'}, +time, provider, undefined, true).child, true)
})

test('failed subagents are found at any depth, without forked history or rejected reviews', async t => {
  const own = {agent_path: '/root/probe'}
  const review = 'review ' + 'a'.repeat(40) + '，仓库「demo」'
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + spawned(sibling) + spawned(next),
    [child]: childMeta(child, root, 1) + started('work') + context('work') + spawned(grandchild) +
      completed('work', false),
    [grandchild]: failedThread(grandchild, child, 2),
    [sibling]: childMeta(sibling, root, 1, own) + message('user', '父代理的整项任务', -4900) + started('work') +
      context('work') + record('response_item', {type: 'agent_message', author: '/root', recipient: '/root/probe',
        content: []}, -4300) + message('assistant', '读文件', -100) + completed('work', true),
    [next]: childMeta(next, root, 1) + started('work') + context('work') + message('user', review, -200) +
      completed('work', true)
  })
  const found = await failedChildren(home, request)
  assert.deepEqual(found.map(item => [item.child, item.depth]), [[sibling, 1], [grandchild, 2]])
  assert.deepEqual(found[0].task, [])
  assert.deepEqual(found[0].progress, ['读文件'])
  assert.deepEqual(found[1].task, ['检查支付模块 3'])
})

test('parallel failures share one visible message on the root, sent only once', async t => {
  const four = [child, grandchild, sibling, next]
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + message('user', '修复支付') + four.map(id => spawned(id)).join('') +
      spawned(uuid(7), 500) + completed('root', false, 900),
    ...Object.fromEntries(four.map(id => [id, failedThread(id)]))
  })
  const {calls, options, added} = harness()
  options.pause = async () => {
    if (added().length) await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
  }
  assert.equal(await continueSubagents(home, request, options), 'subagent-resumed')
  assert.equal(added().length, 1)
  assert.equal(added()[0].params.threadId, root)
  const text = added()[0].params.input[0].text
  assert.match(text, childNotice)
  assert.doesNotMatch(text, handoffTag)
  for (const id of four) assert.ok(text.includes(path.join(home, 'pirten-handoff', 'children', id + '.brief.json')))
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'thread/queue/list', 'thread/queue/add'])
  assert.equal(await continueSubagents(home, request, options), 'duplicate')
})

function ownerTurn(route, turn, response, failed = false) {
  return started(turn) + record('turn_context', {turn_id: turn, model: route, cwd: 'C:/work'}) +
    record('token_usage_record', {thread_id: root, session_id: root, turn_id: turn, model: route, response_id: response}) +
    spawned(child) + completed(turn, failed, 900)
}

const ownerRow = (req, provider, response_id) => ({...row, kind: undefined, req, provider, response_id,
  status: 200, upstream_status: 200})

test('a selected child cannot notify an unselected parent, even after a failed main turn or through a group', async t => {
  for (const route of ['myag/' + model, 'group/team']) {
    const {home} = await setup(t, {[root]: rootMeta + ownerTurn(route, 'root', 'main', true), [child]: failedThread(child)})
    const usage = path.join(home, 'usage.jsonl')
    const rows = [ownerRow(route, 'myag', 'main'), {...ownerRow(route, provider, 'child'), kind: 'collab_spawn'},
      {...ownerRow(route, provider, 'main'), kind: 'compact'}]
    await writeFile(usage, rows.map(item => JSON.stringify(item)).join('\n') + '\n')
    const {options, calls} = harness({usage, now: () => +time + 65_000})
    assert.equal(await continueSubagents(home, request, options), 'parent-unselected')
    assert.equal(await status(home, child), 'parent-unselected')
    assert.deepEqual(calls, [])
    assert.deepEqual(await recoverSubagents(home, new Set([provider]), 0, +time + 70_000), [])
  }
})

test('only a verified parent reply authorizes a notice and a provider switch withdraws the queued notice', async t => {
  const route = 'group/team'
  const {home, file} = await setup(t, {[root]: rootMeta + ownerTurn(route, 'root', 'ok'), [child]: failedThread(child)})
  const usage = path.join(home, 'usage.jsonl')
  const allowed = async (id = provider) => [provider, 'p2'].includes(id)
  const {options, entries, calls} = harness({usage, allowed})
  await writeFile(usage, JSON.stringify(ownerRow(route, 'p2', 'ok')) + '\n')
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.equal(entries.length, 1)
  await appendFile(file(root), ownerTurn(route, 'later', 'changed'))
  await appendFile(usage, JSON.stringify(ownerRow(route, 'myag', 'changed')) + '\n')
  assert.equal(await continueSubagents(home, request, options), 'cancelled')
  assert.equal(entries.length, 0)
  assert.equal(calls.filter(c => c.method === 'thread/queue/start').length, 0)
  assert.equal(await status(home, child), 'cancelled')
})

for (const cap of [100, 140])
test(`a ${cap}-call refusal asks the parent to continue in an independent Codex session`, async t => {
  const route = 'p2/' + model
  const {home} = await setup(t, {[root]: rootMeta + ownerTurn(route, 'root', 'ok'), [child]: failedThread(child)})
  const usage = path.join(home, 'usage.jsonl')
  await writeFile(usage, JSON.stringify(ownerRow(route, 'p2', 'ok')) + '\n')
  const allowed = async (id = provider) => [provider, 'p2'].includes(id)
  const {options, added} = harness({usage, allowed})
  const err = `pirten: 本会话累计调用已达 ${cap} 次上限，跨日不清零，重发也可能计次。请新开会话继续。`
  const failure = childCandidate({...row, err}, +time, provider)
  assert.equal(await continueSubagents(home, failure, options), 'subagent-queued')
  const text = added()[0].params.input[0].text
  assert.match(text, /独立的新 Codex 会话/)
  assert.doesNotMatch(text, cap === 100 ? /140 次/ : /100 次/)
  assert.doesNotMatch(text, /请派新的子代理/)
  assert.ok(text.includes(child + '.brief.json'))
  const [recovered] = await recoverSubagents(home, new Set([provider]), 0, +time + 3000)
  assert.equal(recovered.sharedLimit, true)
  assert.equal(await continueSubagents(home, recovered, options), 'subagent-queued')
  assert.equal(added().length, 1)
})

test('a child success under the same session cannot supply a missing parent receipt', async t => {
  const {home} = await setup(t, {[root]: rootMeta + ownerTurn(request.model, 'root', 'main'), [child]: failedThread(child)})
  const usage = path.join(home, 'usage.jsonl')
  await writeFile(usage, JSON.stringify({...ownerRow(request.model, provider, 'main'), kind: 'collab_spawn'}) + '\n')
  const {options, calls} = harness({usage})
  assert.equal(await continueSubagents(home, request, options), 'parent-unselected')
  assert.deepEqual(calls, [])
})

test('independent subagent scope, custom notices and recovery from the child record alone', async t => {
  // Older pending requests omit the shared limit. The failed turn still has the supplier message.
  const {home} = await setup(t, {[root]:rootMeta + started('root') + spawned(child) + completed('root', false, 900),
    [child]:failedThread(child).replace(limit, '本会话累计调用已达100次上限，请新开会话继续。')})
  const {options, added} = harness()
  const skipped = {...request, preferences:continuation({targets:['cli']})}
  assert.equal(await continueSubagents(home, skipped, options), 'out-of-scope')
  assert.deepEqual(await failedChildren(home, {...request, preferences:continuation({triggers:['context']})}), [])
  const preferences = continuation({targets:['subagent'], triggers:['turn'], progressMessages:0,
    subagentPrompt:'核对 {source} 的 {count} 项失败任务\n{children} 供应商 {provider}'})
  assert.equal(await continueSubagents(home, {...request, preferences}, options), 'subagent-queued')
  const brief = path.join(home, 'pirten-handoff', 'children', child + '.brief.json')
  assert.deepEqual(JSON.parse(await readFile(brief, 'utf8')).progress, [])
  assert.equal(added()[0].params.input[0].text,
    '【Pirten 子代理接续】核对 ' + root + ' 的 1 项失败任务\n「Ada」见「' + brief + '」 供应商 pirten')
  const [pending] = await recoverSubagents(home, new Set([provider]), 0, +time + 1000)
  assert.equal(pending.trigger, 'turn')
  assert.equal(pending.sharedLimit, true)
  assert.equal(await continueSubagents(home, {...pending, preferences}, options), 'subagent-queued')
  assert.equal(added().length, 1)
  assert.deepEqual(await recoverSubagents(home, new Set([provider]), +time, +time + 1000), [])
})

for (const modelProvider of ['magpie', 'openai'])
test('an idle shared parent runs the exact queued notice once via ' + modelProvider, async t => {
  const desktop = modelProvider === 'openai'
  const client = {model_provider: modelProvider, originator: 'codex_work_desktop'}
  const parent = desktop ? meta(root, {...client, source:'vscode', thread_source:'user'}) : rootMeta
  const task = desktop ? meta(child, {...client, thread_source:'subagent', session_id:root,
    source:{subagent:{thread_spawn:{parent_thread_id:root}}}}) + started('work') + context('work') +
    message('user', '检查支付模块') + completed('work', true) : failedThread(child)
  const failure = desktop ? childCandidate({...row, ep:'/backend-api/codex/responses'}, +time, provider) : request
  const {home, file} = await setup(t, {
    [root]: parent + started('root') + context('root') + spawned(child) + completed('root', false, 900),
    [child]: task
  })
  assert.deepEqual((await failedChildren(home, failure)).map(item => item.child), [child])
  await mkdir(path.join(home, 'thread-writer-locks', root + '.lock'), {recursive:true})
  const {options, added, entries} = harness({deliveryMode:'background'})
  const start = options.start, runs = []
  let busy = true
  let ownerProvider = modelProvider
  options.start = (_cmd, _env, _timeout, shared) => {
    const app = start()
    if (!shared) return app
    return {...app, async call(method, params) {
      if (method === 'thread/read') return {thread:{id:root, modelProvider:ownerProvider, model:request.model,
        status:{type:busy ? 'active' : 'idle'}, canAcceptDirectInput:true}}
      if (method === 'thread/turns/list') return {data:[{id:'root',status:'completed'}]}
      if (method === 'thread/queue/start') {
        runs.push(params)
        await appendFile(file(root), message('user', entries.shift().input[0].text, 2500))
        return {}
      }
      return app.call(method, params)
    }}
  }
  assert.equal(await continueSubagents(home, failure, options), 'subagent-queued')
  busy = false
  ownerProvider = desktop ? 'magpie' : 'openai'
  assert.equal(await continueSubagents(home, failure, options), 'subagent-queued')
  ownerProvider = modelProvider
  entries.push({id:'another',clientUserMessageId:'user-input'})
  assert.equal(await continueSubagents(home, failure, options), 'subagent-queued')
  entries.pop()
  assert.deepEqual(runs, [])
  assert.equal(await continueSubagents(home, failure, options), 'subagent-resumed')
  assert.deepEqual(runs, [{threadId:root,queuedSubmissionId:'q0'}])
  assert.equal(added().length, 1)
})

test('a child notice can wake its unattended plugin successor after the writer leaves', async t => {
  const {home, file} = await setup(t, {
    [root]:meta(root, {source:'vscode', originator:'pirten_guard'}) + started('root') +
      record('turn_context', {turn_id:'root', model:request.model, cwd:'C:/work', approval_policy:'never'}) +
      message('user', promptFor(next, 'brief.json')) + spawned(child) + completed('root', false, 900),
    [child]:failedThread(child)
  })
  await mkdir(path.dirname(surfaceFile(home, root)), {recursive:true})
  await writeFile(surfaceFile(home, root), JSON.stringify({source:next, surface:'cli'}))
  const {options, added, entries} = harness({deliveryMode:'background'})
  options.wake = async (dir, {thread, beforeResume}) => {
    assert.equal(thread, root)
    const server = {call: async method => ({data:method === 'thread/queue/list' ? entries : [{id:'root',status:'completed'}]})}
    entries.push({clientUserMessageId:'other'})
    assert.equal(await beforeResume(server), false)
    entries.pop()
    assert.equal(await beforeResume(server), true)
    await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
    return true
  }
  assert.equal(await continueSubagents(home, request, options), 'subagent-resumed')
  assert.equal(added().length, 1)
})

test('Mac 只唤醒本插件的空闲接续线程，持有写锁时不启动 Windows 共享通道',async t=>{
  const r=childCandidate(row,+time,provider,60000,false,{target:'codexhost',desktop:false})
  const parent=meta(root,{source:'vscode',originator:'pirten_guard',cwd:'/work'})+started('root')+
    record('turn_context',{turn_id:'root',model:r.model,cwd:'/work',approval_policy:'never',sandbox_policy:{type:'danger-full-access'}})+
    message('user',promptFor(next,'brief.json'))+spawned(child)+completed('root',false,900)
  const {home,file}=await setup(t,{[root]:parent,[child]:failedThread(child)})
  await mkdir(path.dirname(surfaceFile(home,root)),{recursive:true})
  await writeFile(surfaceFile(home,root),JSON.stringify({source:next,surface:'cli'}))
  const lock=path.join(home,'thread-writer-locks',root+'.lock')
  await mkdir(path.dirname(lock));await writeFile(lock,'held')
  const {options,added,entries}=harness({mac:{desktop:false},deliveryMode:'background'})
  const start=options.start;let shared=0,wakes=0
  options.start=(...args)=>{if(args[3])shared++;return start()}
  options.wake=async(dir,{beforeResume})=>{
    wakes++
    const app={call:async method=>({data:method==='thread/queue/list'?entries:[{id:'root',status:'completed'}]})}
    assert.equal(await beforeResume(app),true)
    await appendFile(file(root),message('user',entries[0].input[0].text,2500))
    return true
  }
  assert.equal(await continueSubagents(home,r,options),'subagent-queued')
  assert.equal(shared,0);assert.equal(wakes,0)
  await rm(lock)
  assert.equal(await continueSubagents(home,r,options),'subagent-resumed')
  assert.equal(wakes,1);assert.equal(shared,0);assert.equal(added().length,1)
})

test('a re-tasked subagent gets no message', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900) + started('later', 950),
    [child]: failedThread(child)
  })
  const {calls, options} = harness()
  // Retried by the parent while the message was still waiting for its turn.
  options.pause = async () => {
    await appendFile(file(child), started('again', 600))
    await appendFile(file(root), completed('later', false, 1000))
  }
  assert.equal(await continueSubagents(home, request, options), 'handled')
  assert.equal(await status(home, child), 'parent-handled')
  assert.equal(calls.length, 0)
})

test('the message waits for the parent turn; a pause cancels it and withdraws a queued one', async t => {
  const threads = {[root]: rootMeta + started('root') + spawned(child), [child]: failedThread(child)}
  const {home, file} = await setup(t, threads)
  const first = harness()
  let waits = 0
  first.options.pause = async () => { if (++waits === 3) await appendFile(file(root), completed('root', false, 900)) }
  assert.equal(await continueSubagents(home, request, first.options), 'subagent-queued')
  assert.ok(waits > 3)
  await withdrawSubagents(home, ['codex'], undefined, first.options.start)
  assert.deepEqual(first.entries, [])
  assert.equal(await status(home, child), 'cancelled')

  const paused = await setup(t, threads)
  const second = harness({allowed: async () => false})
  assert.equal(await continueSubagents(paused.home, request, second.options), 'cancelled')
  assert.deepEqual(second.calls, [])

  const checked = await setup(t, {...threads, [root]:threads[root] + completed('root', false, 900)})
  const last = harness()
  last.options.allowed = async () => !last.calls.some(call => call.method === 'thread/queue/list')
  assert.equal(await continueSubagents(checked.home, request, last.options), 'cancelled')
  assert.equal(await status(checked.home, child), 'cancelled')
  assert.deepEqual(last.added(), [])
})

test('a root that hit its own limit gets the message on its continuation, never on itself', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + context('root') + message('user', '修复支付') + spawned(child) +
      completed('root', true, 900),
    [child]: failedThread(child)
  })
  const {options, added} = harness()
  let waits = 0
  options.pause = async () => {
    if (++waits === 3) {
      await mkdir(path.join(home, 'pirten-handoff', root + '.abc'), {recursive: true})
      await writeFile(path.join(home, 'pirten-handoff', root + '.abc', 'successor.json'), JSON.stringify({thread: next}))
      await writeFile(file(next), meta(next, {source: 'cli', originator: 'codex-tui'}) +
        message('user', promptFor(root, 'brief.json'), 1500))
    }
  }
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.ok(waits >= 3)
  assert.deepEqual(added().map(call => call.params.threadId), [next])
  // The rejected turn never finished with the notice, so the successor gets it.
  await appendFile(file(root), started('later', 3000) + context('later') +
    message('user', added()[0].params.input[0].text, 3100) + completed('later', true, 3200))
  const result = await readHandoff(home, file(root),
    {id: root, model: request.model, startedAt: +time + 3100, ended: +time + 3200})
  assert.deepEqual(result.brief.user.map(item => item.text), ['修复支付', added()[0].params.input[0].text])
})

test('an app server failure is retried by a later attempt or after a restart', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900),
    [child]: failedThread(child)
  })
  const broken = harness({start: () => ({notify() {}, async call() { throw new Error('app-server-timeout') }, async close() {}})})
  assert.equal(await continueSubagents(home, request, broken.options), 'app-server-failed')
  assert.equal(await status(home, child), 'pending')
  const working = harness()
  assert.equal(await continueSubagents(home, request, working.options), 'subagent-queued')
  assert.equal(working.added().length, 1)
})

test('only replacements that keep failing are limited', async t => {
  for (const [sentBefore, replies, expected, error = 'ordinary 400'] of [
    [1, 0, 'subagent-early-limit'], [3, 5, 'subagent-loop-guard'], [2, 5, 'subagent-queued'],
    [1, 0, 'subagent-queued', limit], [3, 0, 'subagent-loop-guard', limit],
    [3, 130, 'subagent-queued', limit], [3, 15, 'subagent-queued', '本会话累计调用已达 140 次上限'],
    [3, 15, 'subagent-queued', '当前会话输入上下文已达 400K 上限']
  ]) {
    const {home} = await setup(t, {
      [root]: rootMeta + started('root') + message('user', '修复支付', -9000) + spawned(child) +
        completed('root', false, 900),
      [child]: childMeta(child, root, 1, {}, -100) + started('work') + context('work') +
        record('token_usage_record', {thread_id:root,response_id:'copied'}, -90).repeat(4) +
        Array.from({length:replies}, (_,i) => record('token_usage_record',
          {thread_id:child,response_id:'resp-'+i}, -90)).join('') + completed('work', true).replace(limit, error)
    })
    const children = path.join(home, 'pirten-handoff', 'children')
    await mkdir(children, {recursive: true})
    for (let n = 0; n < sentBefore; n++) {
      await writeFile(path.join(children, uuid(6 + n) + '.json'),
        JSON.stringify({child: uuid(6 + n), root, status: 'queued', notified: +time - 5000, clientId: 'c' + n}))
    }
    const {options} = harness()
    assert.equal(await continueSubagents(home, request, options), expected)
    assert.equal(await status(home, child), expected === 'subagent-queued' ? 'queued' : expected)
    assert.ok((await readdir(children)).includes(child + '.brief.json'))
  }
})

test('a root that failed for another reason still gets the message after a minute', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', true, 900),
    [child]: failedThread(child)
  })
  let clock = +time + 2000
  const {options, added} = harness({now: () => clock})
  options.pause = async ms => { clock += ms }
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.ok(clock >= +time + 60_000)
  assert.deepEqual(added().map(call => call.params.threadId), [root])
})

test('a parent that stays busy is tried again later instead of being given up', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child), [child]: failedThread(child)})
  let clock = +time + 2000
  const {options, added} = harness({now: () => clock})
  options.pause = async () => { clock += 10 * 60_000 }
  assert.equal(await continueSubagents(home, request, options), 'subagent-waiting')
  assert.equal(await status(home, child), 'pending')
  await appendFile(file(root), completed('root', false, 900))
  assert.equal(await continueSubagents(home, request, {...options, pause: async () => {}}), 'subagent-queued')
  assert.equal(added().length, 1)
})

test('a waiting subagent failure survives a host restart in the usage cursor', async t => {
  const {home} = await setup(t, {})
  const usage = path.join(home, 'usage.jsonl')
  await writeFile(usage, '')
  const boot = () => {
    const seen = []
    const read = followUsage(usage, item => seen.push(item), undefined, undefined, home, {durable: true})
    return {seen, read}
  }
  const first = boot()
  await first.read(+time, new Set([provider]))
  const rejected = {...row, err: '本会话累计调用已达 100 次上限，请新开会话继续。'}
  await appendFile(usage, JSON.stringify(rejected) + '\n')
  await first.read(+time, new Set([provider]))
  assert.deepEqual(first.seen, [childCandidate(rejected, +time, provider)])
  assert.equal(first.seen[0].sharedLimit, true)
  // Much later, with no newer traffic, a new host still has it until it completes.
  const second = boot()
  await second.read(+time + 3600_000, new Set([provider]))
  assert.equal(second.seen.length, 1)
  assert.equal(second.seen[0].child, true)
  assert.equal(second.seen[0].sharedLimit, true)
  second.read.complete(second.seen[0])
  await second.read(+time + 3600_000, new Set([provider]))
  const third = boot()
  await third.read(+time + 3600_000, new Set([provider]))
  assert.deepEqual(third.seen, [])
})

test('a lost queue reply never repeats a notice the parent already has', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  const first = harness()
  const lossy = () => {
    const app = first.options.start()
    return {...app, async call(method, params) {
      const result = await app.call(method, params)
      if (method === 'thread/queue/add') {
        await appendFile(file(root), message('user', params.input[0].text, 1500))
        first.entries.length = 0
        throw new Error('app-server-timeout')
      }
      return result
    }}
  }
  assert.equal(await continueSubagents(home, request, {...first.options, start: lossy}), 'app-server-failed')
  assert.equal(await continueSubagents(home, request, first.options), 'handled')
  assert.equal(first.added().length, 1)
  assert.equal(await status(home, child), 'delivered')
})

test('a subagent re-tasked and rejected again gets one more message, not a third', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  const {options, added, entries} = harness()
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  entries.length = 0 // the parent ran the first notice
  for (const [turn, offset, expected] of [['again', 100_000, 'subagent-queued'], ['third', 200_000, 'duplicate']]) {
    await appendFile(file(child), started(turn, offset) + context(turn) + completed(turn, true, offset + 100))
    const at = new Date(+time + offset)
    const next = childCandidate({...row, t: at.toISOString(), ms: 100}, +at + 100, provider)
    assert.equal(await continueSubagents(home, next, {...options, now: () => +at + 2000}), expected)
  }
  assert.equal(added().length, 2)
})

// Two subagents that fail further apart than one request covers.
const later = (id, offset) => failedThread(id) + started('more', offset - 5000) + context('more') +
  completed('more', true, offset)
const requestAt = offset => childCandidate({...row, t: new Date(+time + offset - 100).toISOString()}, +time + offset, provider)
const record0 = async (home, id) =>
  JSON.parse(await readFile(path.join(home, 'pirten-handoff', 'children', id + '.json'), 'utf8'))
const named = (call, ids) => ids.map(id => call.params.input[0].text.includes(id))
const stale = new Date(Date.now() - 3600_000)

test('a job that gives up or fails leaves no other subagent behind', async t => {
  for (const mode of ['busy', 'refused']) {
    const {home, file} = await setup(t, {
      [root]: rootMeta + started('root') + spawned(child) + spawned(sibling),
      [child]: failedThread(child), [sibling]: later(sibling, 30_000)
    })
    let clock = +time + 31_000, broken = mode === 'refused', second
    const {options, added} = harness({now: () => clock})
    const working = options.start
    options.start = () => {
      const app = working()
      return {...app, async call(method, params) {
        if (broken && method === 'thread/queue/add') {
          broken = false
          throw new Error('app-server-timeout')
        }
        return app.call(method, params)
      }}
    }
    options.pause = async () => {
      // The second failure arrives while the first job still waits.
      if (!second) {
        second = continueSubagents(home, requestAt(30_000), options)
        await new Promise(resolve => setTimeout(resolve, 200))
        if (mode === 'refused') await appendFile(file(root), completed('root', false, 31_000))
      } else if (mode === 'busy') clock += 10 * 60_000
    }
    const first = await continueSubagents(home, requestAt(0), options)
    assert.equal(first, mode === 'busy' ? 'subagent-waiting' : 'app-server-failed')
    assert.equal(await second, mode === 'busy' ? 'subagent-waiting' : 'subagent-queued')
    if (mode === 'busy') await appendFile(file(root), completed('root', false, 31_000))
    assert.equal(await continueSubagents(home, requestAt(0), {...options, pause: async () => {}}), 'subagent-queued')
    assert.equal(added().length, 1, mode)
    assert.deepEqual(named(added()[0], [child, sibling]), [true, true], mode)
    for (const id of [child, sibling]) assert.equal(await status(home, id), 'queued', mode)
  }
})

test('a passing error releases the claim so the retry can send', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  let checks = 0
  const {options, added} = harness({allowed: async () => {
    if (!checks++) throw Object.assign(new Error('busy'), {code: 'EBUSY'})
    return true
  }})
  await assert.rejects(continueSubagents(home, request, options), /busy/)
  assert.equal((await record0(home, child)).owner, 0)
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.equal(added().length, 1)
})

test('a lost reply is matched by the subagent it names, not by the message id', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + spawned(sibling) + completed('root', false, 900),
    [child]: failedThread(child)
  })
  const {options, added} = harness()
  const working = options.start
  let lost = true
  options.start = () => {
    const app = working()
    return {...app, async call(method, params) {
      const result = await app.call(method, params)
      if (lost && method === 'thread/queue/add') {
        lost = false
        throw new Error('app-server-timeout')
      }
      return result
    }}
  }
  assert.equal(await continueSubagents(home, request, options), 'app-server-failed')
  await writeFile(file(sibling), failedThread(sibling))
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.deepEqual(added().map(call => named(call, [child, sibling])), [[true, false], [false, true]])
})

test('a desktop thread is opened again until the message arrives, also after a lost reply', async t => {
  const desktopMeta = meta(root, {source: 'vscode', originator: 'Codex Desktop', thread_source: 'user'})
  for (const arrivesOn of [2, 0]) {
    const {home, file} = await setup(t, {
      [root]: desktopMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
    let opens = 0, lost = true
    const {options, added} = harness({desktop: async () => {
      if (++opens === arrivesOn) await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
    }})
    const working = options.start
    options.start = () => {
      const app = working()
      return {...app, async call(method, params) {
        const result = await app.call(method, params)
        if (lost && method === 'thread/queue/add') {
          lost = false
          throw new Error('app-server-timeout')
        }
        return result
      }}
    }
    assert.equal(await continueSubagents(home, request, options), 'app-server-failed')
    assert.equal(opens, 0)
    assert.equal(await continueSubagents(home, request, options), arrivesOn ? 'subagent-resumed' : 'subagent-queued')
    assert.equal(opens, arrivesOn || 3)
    // A later retry of the same host does not take the window again.
    assert.equal(await continueSubagents(home, request, options), arrivesOn ? 'duplicate' : 'subagent-queued')
    assert.equal(opens, arrivesOn || 3)
    assert.equal(added().length, 1)
  }
})

test('an earlier notice in the history does not stand for the next failure', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  const {options, added, entries} = harness()
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
  entries.length = 0
  await appendFile(file(child), started('again', 100_000) + context('again') + completed('again', true, 100_100))
  const next = requestAt(100_100)
  assert.equal(await continueSubagents(home, next, {...options, now: () => +time + 101_000}), 'subagent-queued')
  assert.equal(added().length, 2)
  assert.equal(await status(home, child), 'queued')
})

test('nothing is sent while the user has the parent stopped', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + event({type: 'turn_aborted', turn_id: 'root'}, 800),
    [child]: failedThread(child)
  })
  const {options, calls, added} = harness()
  for (let n = 0; n < 2; n++) assert.equal(await continueSubagents(home, request, options), 'subagent-interrupted')
  assert.deepEqual(calls, [])
  assert.equal((await record0(home, child)).status, 'pending')
  await appendFile(file(root), started('next', 3000) + completed('next', false, 4000))
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.equal(added().length, 1)
})

test('the turn of a killed process does not keep the message waiting', async t => {
  for (const lock of ['left', 'held', 'none']) {
    const {home} = await setup(t, {[root]: rootMeta + started('root') + spawned(child), [child]: failedThread(child)})
    const locks = path.join(home, 'thread-writer-locks')
    await mkdir(locks)
    // A locked file cannot be read; a directory stands in for one here.
    if (lock === 'left') await writeFile(path.join(locks, root + '.lock'), '')
    if (lock === 'held') await mkdir(path.join(locks, root + '.lock'))
    let clock = +time + 2000
    const {options} = harness({now: () => clock})
    options.pause = async () => { clock += 10 * 60_000 }
    assert.equal(await continueSubagents(home, request, options),
      lock === 'left' ? 'subagent-queued' : 'subagent-waiting', lock)
  }
})

test('a message the user removed from the queue is no longer waited for', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  await mkdir(path.join(home, 'thread-writer-locks', root + '.lock'), {recursive: true})
  const {options, added, entries} = harness()
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  entries.length = 0
  await appendFile(file(root), started('next', 5000) + completed('next', false, 6000))
  assert.equal(await continueSubagents(home, request, options), 'handled')
  assert.equal(await status(home, child), 'withdrawn')
  assert.equal(added().length, 1)
})

test('one thread that refuses does not keep the other messages queued', async t => {
  const {home} = await setup(t, {})
  const children = path.join(home, 'pirten-handoff', 'children')
  await mkdir(children, {recursive: true})
  const archived = uuid(6), gone = uuid(7), open = uuid(8)
  await mkdir(path.join(home, 'archived_sessions'))
  await writeFile(path.join(home, 'archived_sessions', 'rollout-x-' + archived + '.jsonl'), '')
  for (const [id, thread] of [[child, archived], [sibling, gone], [grandchild, open]]) {
    await writeFile(path.join(children, id + '.json'),
      JSON.stringify({child: id, root, status: 'queued', thread, clientId: 'pirten-child-' + id, stoppedAt: +time}))
  }
  const deleted = []
  let refusing = true
  const start = () => ({notify() {}, async close() {}, async call(method, params) {
    if (method === 'thread/queue/list') {
      if (refusing && params.threadId !== open) throw new Error('app-server-refused')
      return {data: [{id: 'q-' + params.threadId,
        clientUserMessageId: 'pirten-child-' + (params.threadId === open ? grandchild : child), input: []}]}
    }
    if (method === 'thread/queue/delete') deleted.push(params.threadId)
    return {}
  }})
  await withdrawSubagents(home, ['codex'], undefined, start)
  assert.deepEqual(deleted, [open])
  assert.deepEqual(await Promise.all([child, sibling, grandchild].map(id => status(home, id))),
    ['cancelling', 'cancelled', 'cancelled'])
  // Restored from the archive: the next withdrawal removes it, whatever is kept.
  refusing = false
  await withdrawSubagents(home, ['codex'], () => true, start)
  assert.deepEqual(deleted, [open, archived])
  assert.equal(await status(home, child), 'cancelled')
})

test('a claim of another live host is kept for later, an abandoned one is taken over', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  const file = path.join(home, 'pirten-handoff', 'children', child + '.json')
  await mkdir(path.dirname(file), {recursive: true})
  const claimed = {child, root, parent: root, provider, status: 'pending', stoppedAt: +time, owner: process.ppid}
  const {options, added} = harness()
  await writeFile(file, JSON.stringify(claimed))
  assert.equal(await continueSubagents(home, request, options), 'subagent-waiting')
  // The same PID long after: it belongs to some other process by now.
  await utimes(file, stale, stale)
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  // A record cut short by a crash.
  await writeFile(file, '{"child":')
  await utimes(file, stale, stale)
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.equal(added().length, 1)
  assert.equal((await record0(home, child)).status, 'queued')
})

test('a replayed failure is dropped once the user has moved on', async t => {
  const moved = message('user', '这部分我自己做完了', 3000)
  for (const [followed, expected] of [[false, 'continued'], [true, 'subagent-queued']]) {
    const {home} = await setup(t, {
      [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900) + moved,
      [child]: failedThread(child)
    })
    if (followed) {
      // A host was still waiting for the parent a moment before the restart.
      await mkdir(path.join(home, 'pirten-handoff', 'children'), {recursive: true})
      await writeFile(path.join(home, 'pirten-handoff', 'children', child + '.json'),
        JSON.stringify({child, root, parent: root, provider, status: 'pending', stoppedAt: +time, owner: 0}))
    }
    const {options, added} = harness()
    assert.equal(await continueSubagents(home, {...request, late: true}, options), expected)
    assert.equal(added().length, followed ? 1 : 0)
  }
})

test('another Codex is tried when the first cannot queue the message', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  const {options, added} = harness()
  const working = options.start, used = []
  options.start = command => {
    used.push(command[0])
    const app = working()
    if (command[0] !== 'old') return app
    return {...app, async call(method) {
      if (method !== 'initialize') throw new Error('app-server-refused')
    }}
  }
  options.codex = surface => [async () => (surface === 'cli' ? ['old'] : ['app']), () => ['new']]
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.deepEqual(used, ['old', 'new'])
  assert.equal(added().length, 1)
  assert.deepEqual((await record0(home, child)).codex, ['new'])
  const none = await setup(t, {
    [root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900), [child]: failedThread(child)})
  assert.equal(await continueSubagents(none.home, request, {...options, codex: () => []}), 'codex-missing')
})

test('a given-up replacement is reported also when another message gets through', async t => {
  const {home, file} = await setup(t, {
    [root]: rootMeta + started('root') + message('user', '修复支付', -9000) + spawned(child) + spawned(sibling) +
      completed('root', false, 900),
    [child]: childMeta(child, root, 1, {}, -100) + started('work') + context('work') + completed('work', true).replace(limit, 'ordinary 400'),
    [sibling]: failedThread(sibling, root, 1, -8000)
  })
  const children = path.join(home, 'pirten-handoff', 'children')
  await mkdir(children, {recursive: true})
  await writeFile(path.join(children, uuid(6) + '.json'),
    JSON.stringify({child: uuid(6), root, status: 'delivered', notified: +time - 5000, clientId: 'c0'}))
  const {options, added} = harness()
  options.pause = async () => {
    if (added().length) await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
  }
  assert.equal(await continueSubagents(home, request, options), 'subagent-early-limit')
  assert.deepEqual([await status(home, child), await status(home, sibling)], ['subagent-early-limit', 'delivered'])
})

test('a closed conversation keeps the message queued until it is opened, whatever its access', async t => {
  // Nobody would have to approve anything here, and still nothing is run for it.
  const settings = {approval_policy: 'never', permission_profile: {type: 'disabled'}, cwd: 'C:/work',
    model: request.model, model_provider_id: 'magpie', collaboration_mode: {mode: 'default'}}
  for (const [source, originator] of [['cli', 'codex-tui'], ['vscode', 'Codex Desktop']]) {
    const {home, file} = await setup(t, {
      [root]: meta(root, {source, originator, thread_source: 'user', cli_version: '0.180.0'}) + started('root') +
        record('turn_context', {turn_id: 'root', model: request.model, cwd: 'C:/work', approval_policy: 'never',
          sandbox_policy: {type: 'danger-full-access'}, permission_profile: {type: 'disabled'}}) +
        event({type: 'thread_settings_applied', thread_id: root, thread_settings: settings}) + spawned(child) +
        completed('root', false, 900),
      [child]: failedThread(child)
    })
    const opens = []
    const {options, calls, added} = harness({desktop: async thread => { opens.push(thread) }})
    for (let n = 0; n < 2; n++) assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
    assert.deepEqual(calls.map(call => call.method), ['initialize', 'thread/queue/list', 'thread/queue/add'])
    assert.deepEqual(opens, source === 'cli' ? [] : [root, root, root])
    // Nothing marks the thread, so it is seen as the same window's later.
    await assert.rejects(stat(surfaceFile(home, root)), {code: 'ENOENT'})
    await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
    assert.equal(await continueSubagents(home, request, options), 'subagent-resumed')
    assert.equal(await status(home, child), 'delivered')
  }
})

test('a forwarded record leads to its successor, however old that thread is', async t => {
  const hourAgo = (+time - 3600_000).toString(16).padStart(12, '0')
  const successor = hourAgo.slice(0, 8) + '-' + hourAgo.slice(8) + '-7000-8000-000000000008'
  // Written after the failure it forwards, or left from an earlier one.
  for (const [written, expected] of [[+time + 1500, successor], [+time - 60_000, root]]) {
    const {home} = await setup(t, {
      [root]: rootMeta + started('root') + message('user', '修复支付') + spawned(child) + completed('root', true, 900),
      [child]: failedThread(child),
      // Its own handoff names a thread in between, not the root.
      [successor]: meta(successor, {source: 'cli', originator: 'codex-tui'}) +
        message('user', promptFor(uuid(7), 'brief.json'), -3000_000)
    })
    const folder = path.join(home, 'pirten-handoff', root + '.def')
    await mkdir(folder, {recursive: true})
    await writeFile(path.join(folder, 'successor.json'), JSON.stringify({thread: successor, forwarded: true}))
    await utimes(path.join(folder, 'successor.json'), new Date(written), new Date(written))
    let clock = +time + 2000
    const {options, added} = harness({now: () => clock})
    options.pause = async ms => { clock += ms }
    assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
    assert.deepEqual(added().map(call => call.params.threadId), [expected])
  }
})

// A rewound or forked thread names the record that holds its earlier part.
const earlier = (thread, body) => ({history_base: {thread_id: thread, end_byte_offset: Buffer.byteLength(body)}})

test('a rewound root keeps the subagents spawned before; a fork does not take them over', async t => {
  const kept = rootMeta + started('root') + message('user', '修复支付') + spawned(child) + completed('root', false, 900)
  const {home, file} = await setup(t, {
    [root]: kept + started('two') + message('user', '撤回的话') + completed('two', false, 950),
    [child]: failedThread(child)
  })
  const user = {source: 'cli', originator: 'codex-tui', thread_source: 'user'}
  const branch = path.join(path.dirname(file(root)), 'rollout-2026-01-01T12-00-05-' + root + '_' + uuid(9) + '.jsonl')
  await writeFile(branch, meta(root, {...user, ...earlier(root, kept)}) + started('three') +
    completed('three', false, 990))
  assert.deepEqual((await failedChildren(home, request)).map(item => item.child), [child])
  const {options, added} = harness()
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.deepEqual(added().map(call => call.params.threadId), [root])

  // The fork's history lists the parent's subagent next to its own.
  const fork = uuid(6), own = uuid(7)
  await writeFile(file(fork), meta(fork, {...user, ...earlier(root, kept)}) + started('four') + spawned(own) +
    completed('four', false, 990))
  await writeFile(file(own), meta(own, {thread_source: 'subagent', session_id: fork,
    source: {subagent: {thread_spawn: {parent_thread_id: fork, depth: 1}}}}) + started('work') + context('work') +
    completed('work', true))
  assert.deepEqual((await failedChildren(home, {...request, id: fork})).map(item => item.child), [own])
})

test('Mac CLI queues child replacement through the active parent without a terminal helper', async t => {
  const r = childCandidate(row, +time, provider, 60000, false, {target:'codexhost', desktop:false})
  const parent = (rootMeta + started('root') + context('root') + spawned(child) + completed('root',false,900))
    .replaceAll('C:/work', '/work')
  const {home,file} = await setup(t, {[root]:parent,[child]:failedThread(child)})
  const {options,added} = harness({mac:{desktop:false}, goal:null})
  options.pause = async () => {
    if (added().length) await appendFile(file(root), message('user',added()[0].params.input[0].text,2500))
  }
  assert.equal(await continueSubagents(home,r,options),'subagent-resumed')
  assert.equal(added().length,1)
  assert.equal(added()[0].params.threadId,root)
})

test('Mac 桌面主会话有目标、已有排队消息或用户已继续时不补派子任务',async t=>{
  for(const reason of ['goal','queue','user']) {
    const r=childCandidate(row,+time,provider,60000,false,{target:'codexhost',desktop:true})
    const parent=meta(root,{source:'vscode',originator:'Codex Desktop',thread_source:'user',model_provider:'openai',cwd:'/work'})+
      started('root')+record('turn_context',{turn_id:'root',cwd:'/work',model:r.model,sandbox_policy:{type:'danger-full-access'},approval_policy:'never'})+
      spawned(child)+completed('root',false,800)+(reason==='user'?message('user','已自行处理',900):'')
    const {home}=await setup(t,{[root]:parent,[child]:failedThread(child)})
    const {options,added,entries}=harness({mac:{desktop:true},goal:reason==='goal'?{status:'active'}:null})
    if(reason==='queue') entries.push({id:'user',clientUserMessageId:'user'})
    assert.equal(await continueSubagents(home,r,options),'parent-changed',reason)
    assert.equal(added().length,0)
  }
})

test('Mac 子任务只从匹配的主会话通知，Belay 与 CodexHost 使用各自客户端且不重复发送', async t=>{
  for(const host of ['belay','codexhost','desktop']) {
    const agent=host==='belay'?'belay':'codex'
    const originator={belay:'belay',codexhost:'codexhost_identity_reader',desktop:'Codex Desktop'}[host]
    const mac={desktop:true,belay:true,children:true}
    const r=childCandidate({...row,agent,ep:'/backend-api/codex/responses'},+time,provider,60000,false,
      {target:host==='belay'?'belay':'codexhost',desktop:true})
    assert.ok(r)
    const parent=meta(root,{source:'vscode',originator,thread_source:'user',model_provider:'openai',cwd:'/work'})+
      started('root')+record('turn_context',{turn_id:'root',cwd:'/work',model:r.model,sandbox_policy:{type:'danger-full-access'},approval_policy:'never'})+
      spawned(child)+completed('root',false,800)
    const {home,file}=await setup(t,{[root]:parent,[child]:failedThread(child)})
    const calls=[]
    const run=async args=>{
      if(args[1]==='read')return {threadId:root,cwd:'/work',harnessId:'codex',status:'completed',turn:{turnId:'root',status:'completed'},pendingQuestions:[]}
      assert.equal(args[1],'send');calls.push(args.at(-1));return {threadId:root,turnId:'new',harnessId:'codex'}
    }
    const api={workspaces:async()=>[{id:'ws',sessions:1}],sessions:async()=>[{provider_session_id:root,id:'00000000-0000-4000-8000-000000000001',
      status:'idle',provider:'codex',mode:'solo',cwd:'/work',settings:{model:r.model,approvals:'full'},last_turn:{status:'completed'}}],
      entries:async()=>[{turn:1,body:{type:'user',provider_turn:'root'}},{turn:1,body:{type:'turn',status:'completed'}}],
      send:async(ws,id,text)=>{calls.push(text);return {session_id:id,id:'sent',body:{type:'user',text}}}}
    const {options,added}=harness({mac,run,belayConnect:async()=>api,connect:async()=>({queueEmpty:async()=>true,getGoal:async()=>null})})
    options.pause=async()=>{if(added().length)await appendFile(file(root),message('user',added()[0].params.input[0].text,2500))}
    assert.equal(await continueSubagents(home,r,options),'subagent-resumed',host)
    assert.equal(await continueSubagents(home,r,options),'duplicate')
    assert.equal(added().length,host==='desktop'?1:0)
    assert.equal(calls.length,host==='desktop'?0:1)
    const text = calls[0] || added()[0].params.input[0].text
    assert.match(text, childNotice)
    assert.ok(text.includes(path.join(home, 'pirten-handoff', 'children', child + '.brief.json')))
  }
})

test('an index entry or hook recovers a missing spawn event, but never another root or a success', async t => {
  const {home} = await setup(t, {
    [root]: rootMeta + started('root') + completed('root', false, 900),
    [child]: failedThread(child),
    [sibling]: failedThread(sibling).replace('"session_id":"' + root, '"session_id":"' + next),
    [grandchild]: childMeta(grandchild, root, 1) + started('work') + context('work') + completed('work', false)
  })
  const children = [child, sibling, grandchild]
  const rows = children.map(id => ({id, source: JSON.stringify({subagent:{thread_spawn:{parent_thread_id:root}}})}))
  assert.deepEqual((await failedChildren(home, request, async () => rows)).map(item => item.child), [child])
  for (const id of children) {
    const metadata = {'x-codex-turn-metadata': JSON.stringify({thread_id:id, session_id:root})}
    assert.equal(observeChild({client_metadata:metadata}, {session:next}, +time - 100), false)
    assert.equal(observeChild({client_metadata:metadata}, {session:root}, +time - 100), true)
  }
  assert.deepEqual((await failedChildren(home, request)).map(item => item.child), [child])
  const {added, options} = harness()
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  assert.deepEqual(named(added()[0], children), [true, false, false])
})

test('the completed gateway hook disambiguates parallel children on the same model and root', async t => {
  const {home} = await setup(t, {
    [root]:rootMeta + started('root') + spawned(child) + spawned(sibling) + completed('root', false, 900),
    [child]:failedThread(child).replaceAll('"work"', '"' + uuid(6) + '"'),
    [sibling]:failedThread(sibling).replaceAll('"work"', '"' + uuid(7) + '"')
  })
  for (const [thread, turn] of [[child, uuid(6)], [sibling, uuid(7)]]) {
    const state = {}
    observeChild({metadata:{thread_id:thread,turn_id:turn}}, {session:root,kind:'collab_spawn',state}, +time-100)
    if (thread === child) state.guardChild.failedAt = +time
  }
  const file = path.join(home, 'usage.jsonl')
  const found = []
  const read = followUsage(file, item => found.push(item), undefined, undefined, home, {durable:true})
  await writeFile(file, JSON.stringify(row)+'\n')
  await read(+time,new Set([provider]))
  assert.deepEqual(found[0].hint, {thread:child,turn:uuid(6)})
  assert.deepEqual((await failedChildren(home, found[0])).map(item => item.child), [child])
})

test('a compaction tagged only by the request hook retains its exact child and turn across a restart', async t => {
  const turn = uuid(9), target = uuid(7)
  const {home} = await setup(t, {
    [root]:rootMeta + started('root') + completed('root', false, 900),
    [target]:failedThread(target).replaceAll('"work"', '"' + turn + '"')
  })
  const client = {'x-codex-turn-metadata':JSON.stringify({thread_id:target, session_id:root, turn_id:turn})}
  observeChild({client_metadata:client}, {session:root,kind:'compact'}, +time - 100)
  const usage = path.join(home, 'usage.jsonl')
  await writeFile(usage, JSON.stringify({...row, kind:'compact'}) + '\n')
  const seen = []
  const read = () => followUsage(usage, item => seen.push(item), undefined, undefined, home, {durable:true})
  await read()(+time, new Set([provider]))
  await read()(+time + 60000, new Set([provider]))
  assert.deepEqual(seen.map(item => item.hint), [{thread:target, turn}, {thread:target, turn}])
  assert.deepEqual((await failedChildren(home, seen[1])).map(item => item.child), [target])
  assert.deepEqual(await failedChildren(home, {...seen[1], hint:{thread:target, turn:uuid(8)}}), [])
})

test('nested children beyond three levels are followed without looping over repeated spawn events', async t => {
  const threads = {[root]: rootMeta + started('root') + spawned(child) + completed('root', false, 900)}
  const chain = [root, child, sibling, grandchild, next]
  for (let i = 1; i < 4; i++) {
    threads[chain[i]] = childMeta(chain[i], chain[i - 1], i) + spawned(chain[i + 1]) + spawned(child)
  }
  threads[next] = failedThread(next, grandchild, 4)
  const {home} = await setup(t, threads)
  assert.deepEqual((await failedChildren(home, request)).map(item => [item.child, item.depth]), [[next, 4]])
})

test('background mode queues a child notice without a desktop link, then verifies the same message', async t => {
  const {home, file} = await setup(t, {
    [root]: meta(root, {source:'vscode', originator:'Codex Desktop'}) + started('root') + spawned(child) +
      completed('root', false, 900),
    [child]: failedThread(child)
  })
  const {options, added} = harness({deliveryMode: 'background', desktop: () => assert.fail('unexpected link')})
  assert.equal(await continueSubagents(home, request, options), 'subagent-queued')
  await appendFile(file(root), message('user', added()[0].params.input[0].text, 2500))
  assert.equal(await continueSubagents(home, request, options), 'subagent-resumed')
  assert.equal(added().length, 1)
})
