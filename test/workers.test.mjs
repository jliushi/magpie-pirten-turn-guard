import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { Workers } from '../workers.mjs'
import { logPosition, measure } from '../worker-session.mjs'
import { workerRequest, workerResponse } from '../worker-gateway.mjs'
import { recordStop } from '../stop.mjs'

const uuid = n => '01a22222-aaaa-7000-8000-' + String(n).padStart(12,'0')
const model = 'pirten/model'
const answer = text => ({type:'agentMessage', phase:'final_answer', text})
const progress = text => ({type:'agentMessage', phase:'commentary', text})
const lines = rows => rows.map(row => JSON.stringify(row) + '\n').join('')

async function setup(t) {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pirten-workers-test-'))
  const cwd = path.join(home,'project')
  await mkdir(cwd)
  const usage = path.join(home, 'usage.jsonl')
  const config = {providers:['pirten'], workerRoot:cwd}
  const ops = [], threads = new Map()
  let n = 0, emit, exit
  const server = {
    onEvent(fn) { emit = fn },
    exited:new Promise(resolve => { exit = resolve }),
    close() { exit() },
    async call(method, arg) {
      ops.push({method,...arg})
      if (method === 'config/read') return {config:{mcp_servers:{other:{enabled:true}}}}
      if (method === 'thread/start' || method === 'thread/fork') {
        const id = uuid(++n)
        const thread = {id, sessionId:id, attachedToThreadId:arg.threadId, forkedFromId:arg.threadId,
          originator:'pirten_guard', canAcceptDirectInput:true, cwd, threadSource:arg.threadSource,
          status:{type:'idle'}, turns:[]}
        const response = {thread, approvalPolicy:'never', modelProvider:'magpie', model, cwd,
          sandbox:{type:arg.permissions === ':workspace' ? 'workspaceWrite':'readOnly', networkAccess:false}}
        if (arg.threadId) this.mutate?.(response)
        threads.set(id,response)
        return response
      }
      if (method === 'thread/resume' || method === 'thread/read') return threads.get(arg.threadId)
      if (method === 'thread/unsubscribe') return {}
      if (method === 'thread/inject_items') return {}
      const thread = threads.get(arg.threadId)?.thread
      if (method === 'turn/start') {
        const turn = {id:uuid(++n), status:'inProgress',
          items:[{type:'userMessage', clientId:arg.clientUserMessageId, content:arg.input}]}
        thread.turns.push(turn)
        thread.status.type = 'active'
        if (this.lost) throw new Error('timeout')
        if (this.fast) finish(thread.id,'completed',[answer('先完成了')])
        return {turn:{...turn,status:'inProgress',items:[]}}
      }
      if (method === 'turn/interrupt') {
        assert.equal(thread.turns.at(-1).id,arg.turnId)
        finish(thread.id, 'interrupted')
        return {}
      }
      if (method === 'turn/steer') {
        assert.equal(thread.turns.at(-1).id,arg.expectedTurnId)
        return {turnId:arg.expectedTurnId}
      }
      assert.fail(method)
    }
  }
  function finish(id, status = 'completed', items = []) {
    const thread = threads.get(id).thread
    const turn = thread.turns.at(-1)
    turn.status = status
    turn.items.push(...items)
    thread.status.type = 'idle'
    emit('turn/completed', {threadId:id, turn})
  }
  const settings = async () => config
  let opens = 0
  const options = {home, usage, settings, open:async () => { opens++; return server }, metrics:async () => undefined}
  const workers = new Workers(options)
  t.after(async () => { await workers.close(); await rm(home,{recursive:true,force:true}) })
  return {home, cwd, config, usage, server, options, workers, finish, threads, opens:() => opens,
    calls:name => ops.filter(op => op.method === name),
    event:(id, item, turn = threads.get(id).thread.turns.at(-1).id) =>
      emit('item/completed',{threadId:id,turnId:turn,item}),
    task:(patch = {}) => ({cwd, model, task:'审查订单流程', id:randomUUID(), ...patch})}
}

test('one package exposes the joint dispatch tool and the six existing tools with the gateway entry', async t => {
  // Loading a configured plugin also recovers live workers. Keep this test
  // independent of both the user's Magpie configuration and their jobs.
  const {home} = await setup(t)
  const config = path.join(home,'.config','magpie')
  await mkdir(config,{recursive:true})
  await writeFile(path.join(config,'plugins.json'), JSON.stringify({plugins:[]}))
  t.mock.method(os, 'homedir', () => home)
  const {default:plugin} = await import('../worker-tools.mjs')
  const pkg = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
  assert.equal(pkg.main,'./worker-tools.mjs')
  assert.equal(pkg.magpie.hooks,'./pirten.hooks.mjs')
  assert.equal(pkg.magpie.middleware,'./privacy.middleware.mjs')
  assert.equal(pkg.magpie.options.workerRoot,'')
  for (const name of ['workers.mjs','worker-session.mjs','worker-tools.mjs','worker-gateway.mjs']) assert.ok(pkg.files.includes(name))
  const {tool} = await plugin()
  assert.equal((await tool.worker_status.execute({})).configured, false)
  assert.deepEqual(Object.keys(tool).sort(),['cancel_worker','close_worker','run_workers','send_worker','spawn_worker','wait_workers','worker_status'])
  assert.match((await tool.worker_status.execute({id:'../other'})).error,/UUID/)
})

test('the public tools pass through progress revisions, wait mode and optional history', async t => {
  const {home} = await setup(t)
  const config = path.join(home, '.config', 'magpie')
  const jobs = path.join(home, 'pirten-handoff', 'workers')
  await mkdir(config, {recursive:true})
  await mkdir(jobs, {recursive:true})
  await writeFile(path.join(config, 'plugins.json'), JSON.stringify({plugins:[]}))
  t.mock.method(os, 'homedir', () => home)
  const original = process.env.CODEX_HOME
  const {default:plugin} = await import('../worker-tools.mjs?test-wait')
  let tool
  try {
    process.env.CODEX_HOME = home
    tool = (await plugin()).tool
  } finally {
    if (original === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
  }
  const ids = [randomUUID(), randomUUID()]
  const messages = [{kind:'result', text:'已核对门牌'}]
  const completed = {id:ids[0], state:'completed', revision:4, messages}
  const waiting = {id:ids[1], state:'review-wait', revision:8}
  for (const job of [completed, waiting]) {
    await writeFile(path.join(jobs, job.id + '.json'), JSON.stringify(job))
  }
  const args = {ids, timeoutMs:0}
  assert.equal((await tool.wait_workers.execute(args)).timedOut, true)
  assert.equal((await tool.wait_workers.execute({...args, mode:'any'})).timedOut, false)
  const update = revisions => tool.wait_workers.execute({...args, mode:'update', revisions})
  assert.equal((await update([4,8])).timedOut, true)
  assert.equal((await update([4,7])).timedOut, false)
  assert.match((await update([4])).error, /revision/)
  assert.equal((await tool.worker_status.execute({id:ids[0]})).messages, undefined)
  assert.deepEqual((await tool.worker_status.execute({id:ids[0], history:true})).messages, messages)
  const group = await tool.run_workers.execute({jobs:ids.map(id => ({id})), timeoutMs:0})
  assert.deepEqual(group.waitingIds, [ids[1]])
  assert.equal(group.jobs[0].state, 'completed')
})

test('joint dispatch wakes only the caller, answers the matching question once and joins siblings', async t => {
  const {workers,task,calls,finish} = await setup(t)
  const a = task(), b = task(), other = await workers.spawn(task())
  const started = await workers.run([a,b], 0)
  assert.equal(started.timedOut, true)
  assert.deepEqual(started.waitingIds, [a.id,b.id])
  const watching = workers.run([{id:a.id},{id:b.id}], 4000)
  const unrelated = workers.run([{id:other.id}], 150)
  await new Promise(resolve => setTimeout(resolve, 25))
  finish(started.jobs[0].thread, 'completed', [answer('【请主代理确认】金额变化如何处理？')])
  const question = await watching
  assert.equal(question.timedOut, false)
  assert.equal(question.jobs[0].question, '金额变化如何处理？')
  assert.deepEqual(question.waitingIds, [b.id])
  assert.equal((await unrelated).timedOut, true)
  const reply = {id:a.id, replyTo:question.jobs[0].turn, requestId:randomUUID(), text:'刷新明细，要求再次点击'}
  const resumed = await workers.run([reply,{id:b.id}], 0)
  assert.equal(resumed.jobs[0].thread, question.jobs[0].thread)
  assert.notEqual(resumed.jobs[0].turn, reply.replyTo)
  await workers.run([reply], 0)
  const stale = await workers.run([{...reply, requestId:randomUUID()}], 0)
  assert.match(stale.jobs[0].error, /待答问题/)
  assert.equal(calls('turn/start').length, 4)
  assert.equal(calls('turn/steer').length, 0)
  finish(resumed.jobs[0].thread, 'completed', [answer('金额已核实')])
  finish(resumed.jobs[1].thread, 'completed', [answer('地址已核实')])
  const done = await workers.run([{id:a.id},{id:b.id}], 0)
  assert.deepEqual(done.jobs.map(j => j.result), ['金额已核实','地址已核实'])
  assert.deepEqual(done.waitingIds, [])
  assert.equal(workers.waiters.size, 0)
})

test('reloading rechecks old totals for the page without restarting or extending a job', async t => {
  const {workers,task,opens} = await setup(t)
  const id = task().id
  await workers.save({id, thread:uuid(2), state:'completed', counts:{replies:15,met:true}})
  const old = await workers.read(id)
  const changed = []
  workers.change = job => changed.push(job.counts)
  workers.metrics = async () => ({counts:{replies:14,firstTurnReplies:9,confirmed:true,met:false}})
  await workers.recover()
  assert.deepEqual(changed,[{replies:14,firstTurnReplies:9,confirmed:true,met:false}])
  assert.equal(opens(),0)
  assert.deepEqual(await workers.read(id),old)
})

test('gateway recovers a missed Codex question and result only on the bound worker and turn', async t => {
  const {workers, task, threads, calls} = await setup(t)
  const a = await workers.spawn(task())
  const b = await workers.spawn(task())
  const body = {model, tools:[{type:'function',name:'exec'}], input:[
    '# AGENTS.md instructions for project', '<environment_context>', '检查扣款金额'
  ].map(content => ({type:'message', role:'user', content}))}
  function request(patch = {}) {
    const ctx = {state:{}, protocol:'responses', agent:'pirten_guard', model, success:true, ...patch}
    workerRequest(body, ctx, a.thread)
    return ctx
  }
  const silent = text => {
    const {thread} = threads.get(a.thread)
    const turn = thread.turns.at(-1)
    turn.status = 'completed'
    turn.items.push(answer(text))
    thread.status.type = 'idle'
  }
  const message = {status:'completed', id:'second', output:[{type:'message'}]}
  for (const patch of [{agent:'codex'}, {model:'myag/model'}, {protocol:'chat'}]) {
    const ctx = request(patch)
    assert.equal(ctx.state.worker, undefined)
  }
  const first = request({kind:'subagent'})
  workerResponse({status:'completed',id:'first',output:[{type:'function_call'}]}, first)
  assert.equal(first.state.worker.route.timer, undefined)
  const waiting = workers.run([{id:a.id},{id:b.id}], 3000)
  silent('【请主代理确认】使用哪个金额？')
  const old = request()
  workerResponse(message, old)
  const result = await waiting
  assert.equal(result.timedOut, false)
  assert.equal(result.jobs[0].question, '使用哪个金额？')
  assert.deepEqual(result.waitingIds, [b.id])
  assert.deepEqual((await workers.read(a.id)).firstRequest, {responseId:'first',rules:true,tasks:1,tools:true})
  await workers.run([{id:a.id,text:'核对订单金额',requestId:randomUUID(),replyTo:a.turn}],0)
  workerResponse(message, old)
  assert.equal((await workers.act(a.id, 'status')).state, 'running')
  silent('已核对')
  workerResponse(message, request())
  const done = await workers.wait([a.id],3000)
  assert.equal(done.jobs[0].result, '已核对')
  assert.equal(calls('thread/read').length, 2)
  assert.equal(calls('turn/start').length, 3)
  assert.equal(calls('thread/queue/add').length, 0)
  assert.equal(request().state.worker, undefined)
})

test('a missed completion still wakes the parent when the first local thread read fails', async t => {
  const {workers, task, threads, server, calls} = await setup(t)
  const job = await workers.spawn(task())
  const ctx = {state:{},protocol:'responses',agent:'pirten_guard',model,success:true}
  workerRequest({model},ctx,job.thread)
  let reads = 0
  const call = server.call.bind(server)
  server.call = async (method, args) => {
    if (method === 'thread/read' && ++reads === 1) throw new Error('busy')
    return call(method, args)
  }
  const {thread} = threads.get(job.thread)
  const turn = thread.turns.at(-1)
  turn.items.push(answer('【请主代理确认】订单口径？'))
  turn.status = 'completed'
  thread.status.type = 'idle'
  workerResponse({id:'reply',status:'completed',output:[{type:'message'}]},ctx)
  const result = await workers.wait([job.id],5000)
  assert.equal(result.timedOut,false)
  assert.equal(result.jobs[0].question,'订单口径？')
  assert.equal(reads,2)
  assert.equal(calls('turn/start').length,1)
  assert.equal(calls('thread/queue/add').length,0)
})

test('a verified local completion wakes a waiting tool even without a gateway callback', async t => {
  const {workers, task, threads, calls} = await setup(t)
  const job = await workers.spawn(task())
  const {thread} = threads.get(job.thread)
  const turn = thread.turns.at(-1)
  turn.items.push(answer('核对完成'))
  turn.status = 'completed'
  thread.status.type = 'idle'
  workers.metrics = async (_home,_file,current,cache) => {
    if (cache) cache.terminalTurn = current.turn
    return {review:{turn:current.turn,thread:current.thread},counts:{confirmed:true,firstTurnReplies:15,met:true}}
  }
  const result = await workers.run([{id:job.id}],2000)
  assert.equal(result.timedOut,false)
  assert.equal(result.jobs[0].result,'核对完成')
  assert.equal(calls('turn/start').length,1)
  assert.equal(calls('thread/read').length,1)
  assert.equal(calls('thread/queue/add').length,0)
})

for (const [status, expected, end] of [
  ['failed','failed',{type:'task_complete',error:{message:'HTTP 502'}}],
  ['interrupted','cancelled',{type:'turn_aborted',reason:'interrupted'}]
])
test(status + ' turn with no gateway receipt reaches the waiting caller without a replay', async t => {
  const {home,workers,task,threads,calls} = await setup(t)
  workers.metrics = measure
  const job = await workers.spawn(task())
  const {thread} = threads.get(job.thread)
  const turn = thread.turns.at(-1)
  const folder = path.join(home,'sessions','2027','01','02')
  await mkdir(folder,{recursive:true})
  const file = path.join(folder,'rollout-2027-01-02T12-00-00-'+job.thread+'.jsonl')
  const records = [
    {type:'session_meta',payload:{id:job.thread,session_id:job.thread,thread_source:'pirten_worker',
      originator:'pirten_guard',model_provider:'magpie'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:turn.id}},
    {type:'event_msg',payload:{...end,turn_id:turn.id}}
  ]
  await writeFile(file,lines(records))
  turn.status = status
  thread.status.type = 'idle'
  const result = await workers.wait([job.id],2500)
  assert.equal(result.timedOut,false)
  assert.equal(result.jobs[0].state,expected)
  assert.equal(calls('thread/read').length,1)
  assert.equal(calls('turn/start').length,1)
  assert.equal(calls('thread/queue/add').length,0)
})

test('cancelling a worker rechecks the interrupted turn when the completion event was lost', async t => {
  const {workers,task,threads,server,calls} = await setup(t)
  const job = await workers.spawn(task())
  const {thread} = threads.get(job.thread)
  const call = server.call.bind(server)
  server.call = async (method,args) => {
    if (method !== 'turn/interrupt') return call(method,args)
    assert.equal(args.turnId,job.turn)
    thread.turns.at(-1).status = 'interrupted'
    thread.status.type = 'idle'
    return {}
  }
  await workers.act(job.id,'cancel')
  const result = await workers.wait([job.id],1500)
  assert.equal(result.timedOut,false)
  assert.equal(result.jobs[0].state,'cancelled')
  assert.equal(calls('turn/start').length,1)
  assert.equal(calls('thread/read').length,1)
})

for (const reload of [false,true])
test('a missing notification recovers the recorded 140-call refusal exactly once ' +
    (reload ? 'after a host reload' : 'on a fresh thread'), async t => {
  const {home,usage,workers,task,threads,calls,finish,options,server} = await setup(t)
  workers.metrics = options.metrics = measure
  const job = await workers.spawn(task())
  const {thread} = threads.get(job.thread)
  const turn = thread.turns.at(-1)
  const folder = path.join(home,'sessions','2027','01','02')
  await mkdir(folder,{recursive:true})
  const file = path.join(folder,'rollout-2027-01-02T12-00-00-'+job.thread+'.jsonl')
  const err = 'pirten: GPT 本会话累计调用已达 140 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。'
  const row = {t:new Date().toISOString(),ms:20,provider:'pirten',req:model,session:job.thread,
    native_session:job.thread,agent:'pirten_guard',kind:'pirten_worker',ep:'/v1/responses'}
  const records = [
    {type:'session_meta',payload:{id:job.thread,session_id:job.thread,thread_source:'pirten_worker',
      originator:'pirten_guard',model_provider:'magpie'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:turn.id}},
    {type:'response_item',payload:{type:'message',role:'user',content:'# AGENTS.md instructions'}},
    {type:'response_item',payload:{type:'message',role:'user',content:'审查订单流程'}},
    {type:'response_item',payload:{type:'function_call',call_id:'cmd'}}
  ]
  const log = []
  for (let i = 0; i < 15; i++) {
    if (i === 1) records.push({type:'response_item',payload:{type:'function_call_output',call_id:'cmd'}})
    const response_id = 'success-'+i
    records.push({type:'token_usage_record',payload:{thread_id:job.thread,session_id:job.thread,
      turn_id:turn.id,model,response_id}})
    log.push({...row,response_id,out:30,up_parts:{tools:1},status:200,upstream_status:200,stop:'completed'})
  }
  log.push({...row,status:400,upstream_status:400,err_type:'invalid_request_error',out:0,err})
  records.push({type:'event_msg',payload:{type:'task_complete',turn_id:turn.id,error:{message:err}}})
  await writeFile(file,lines(records))
  await writeFile(usage,lines(log))
  turn.status = 'failed'
  thread.status.type = 'idle'
  const current = reload ? new Workers(options) : workers
  if (reload) {
    await workers.close()
    server.exited = new Promise(resolve => { server.close = resolve })
    t.after(() => current.close())
    await current.recover()
  }
  const update = await current.wait([job.id],3000,undefined,{mode:'update',revisions:[job.revision]})
  assert.equal(update.timedOut,false)
  const next = await current.act(job.id,'status')
  assert.equal(next.state,'running')
  assert.equal(next.previous.thread,job.thread)
  assert.equal(next.previous.counts.met,true)
  assert.equal(next.thread,threads.get(next.thread).thread.sessionId)
  assert.notEqual(next.thread,job.thread)
  assert.equal(calls('turn/start').length,2)
  assert.equal(calls('thread/queue/add').length,0)
  finish(job.thread,'failed')
  finish(next.thread,'completed',[answer('订单已核实')])
  const result = await current.wait([job.id],1000)
  assert.equal(result.jobs[0].result,'订单已核实')
  assert.equal(calls('turn/start').length,2)
})

test('a reload never restarts a cancelled, unacknowledged or already continued task', async t => {
  const {workers,task,options,server,calls,threads} = await setup(t)
  const ids = []
  for (const state of ['cancelling','pending','continued']) {
    const {id,thread} = await workers.spawn(task())
    const job = await workers.read(id)
    const current = threads.get(thread).thread
    const turn = current.turns.at(-1)
    if (state === 'cancelling') job.state = 'cancelling'
    if (state === 'pending') job.pending = turn.items[0].clientId
    if (state === 'continued') job.previous = {thread:uuid(100)}
    turn.status = 'failed'
    current.status.type = 'idle'
    await workers.save(job)
    ids.push(id)
  }
  await workers.close()
  server.exited = new Promise(resolve => { server.close = resolve })
  options.metrics = async () => ({counts:{replies:20},limit:true,trigger:'turn'})
  const current = new Workers(options)
  t.after(() => current.close())
  await current.recover()
  for (const id of ids) assert.equal((await current.act(id,'status')).state,'failed')
  assert.equal(calls('turn/start').length,ids.length)
  assert.equal(calls('thread/queue/add').length,0)
})

test('joint dispatch validates before writes and preserves successful siblings on a rejected assignment', async t => {
  const {workers,task,calls} = await setup(t)
  const job = task()
  await assert.rejects(workers.run([job,job], 0), /不同/)
  await assert.rejects(workers.run([job,{id:randomUUID(),text:'答复'}], 0), /轮次/)
  assert.equal(calls('turn/start').length, 0)
  const rejected = task({write:true})
  const first = await workers.run([job,rejected], 1000)
  assert.match(first.jobs[1].error, /只读/)
  assert.deepEqual(first.waitingIds, [job.id])
  const retry = await workers.run([job,rejected], 1000)
  assert.equal(retry.jobs[0].thread, first.jobs[0].thread)
  assert.equal(calls('turn/start').length, 1)
})

test('four siblings use one Codex, one blank manager, four different session IDs and independent results',async t => {
  const {workers,opens,calls,finish,event,task} = await setup(t)
  const list = await Promise.all([1,2,3,4].map(i => workers.spawn(task({task:'审查模块 '+i}))))
  assert.equal(opens(),1)
  assert.equal(calls('thread/start').length,1)
  assert.equal(calls('thread/inject_items')[0].items[0].role, 'developer')
  assert.equal(new Set(list.map(row => row.thread)).size,4)
  assert.ok(calls('thread/fork').every(arg => arg.attachToSource && arg.threadSource === 'pirten_worker' &&
    arg.config['mcp_servers.other.enabled'] === false))
  assert.ok(calls('turn/start').every(arg => arg.permissions === ':read-only' && arg.approvalPolicy === 'never'))
  const ids = list.map(x => x.id)
  event(list[1].thread,progress('处理订单'))
  event(list[1].thread,progress('别的轮次'),uuid(900))
  const before = await workers.wait(ids,0)
  assert.equal(before.timedOut,true)
  assert.equal(before.jobs[1].progress,'处理订单')
  assert.equal(before.jobs[0].progress,undefined)
  for (const i of [3,0,2,1]) finish(list[i].thread,'completed',[answer('结果'+i)])
  const result = await workers.wait(ids,2000)
  assert.equal(result.timedOut,false)
  assert.deepEqual(result.jobs.map(x => x.result),['结果0','结果1','结果2','结果3'])
})

test('progress waits see changes, not count polling, and any returns without cancelling siblings', async t => {
  const {workers,task,event,finish} = await setup(t)
  const a = await workers.spawn(task())
  const b = await workers.spawn(task())
  const ids = [a.id,b.id]
  const revisions = [a.revision,b.revision]
  await assert.rejects(workers.wait(ids,0,undefined,{mode:'update',revisions:[1]}),/revision/)
  const check = mode => workers.wait(ids,0,undefined,{mode,revisions})
  assert.equal((await check('update')).timedOut,true)
  event(b.thread,progress('第一处'))
  event(b.thread,progress('第二处'))
  const update = await check('update')
  assert.equal(update.timedOut,false)
  assert.equal(update.jobs[0].revision,a.revision)
  assert.ok(update.jobs[1].revision > b.revision)
  assert.equal(update.jobs[1].progress,'第二处')
  assert.deepEqual((await workers.act(b.id,'status',{history:true})).messages.map(m => m.text),['第一处','第二处'])
  assert.equal((await check('any')).timedOut,true)
  finish(b.thread,'completed',[answer('已完成复核')])
  const any = await check('any')
  assert.equal(any.timedOut,false)
  assert.deepEqual(any.jobs.map(j => j.state),['running','completed'])
  assert.equal((await check('all')).timedOut,true)
})

test('waiting for a busy worker respects the timeout and does not hold up completed siblings', async t => {
  const {workers,task,finish,server} = await setup(t)
  const a = await workers.spawn(task())
  const b = await workers.spawn(task())
  finish(b.thread, 'completed', [answer('复核完成')])
  await workers.act(b.id, 'status')
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const call = server.call.bind(server)
  server.call = async (method, args) => {
    if (method === 'turn/steer') {
      started.resolve()
      await release.promise
    }
    return call(method, args)
  }
  const send = workers.act(a.id, 'send', {requestId:randomUUID(), text:'确认门牌号'})
  await started.promise
  const safety = setTimeout(release.resolve, 2000)
  try {
    const any = await workers.wait([a.id,b.id], 1000, undefined, {mode:'any'})
    assert.equal(any.timedOut, false)
    assert.equal(any.jobs[1].result, '复核完成')
    assert.equal(any.jobs[0].delivery, 'unconfirmed')
    const all = await workers.wait([a.id,b.id], 50)
    assert.equal(all.timedOut, true)
    assert.equal(all.jobs[0].delivery, 'unconfirmed')
    const aborted = await workers.wait([a.id], 1000, AbortSignal.timeout(50))
    assert.equal(aborted.timedOut, true)
    assert.equal(aborted.jobs[0].state, 'running')
  } finally {
    clearTimeout(safety)
    release.resolve()
    await send
  }
  assert.equal((await workers.act(a.id,'status')).delivery, undefined)
})

test('a question wakes the parent before review, survives reload and resumes on one answer',async t => {
  const {workers,task,calls,config,options,server,finish,event} = await setup(t)
  Object.assign(config,{idleReview:true,reviewSince:1})
  const a = await workers.spawn(task())
  const b = await workers.spawn(task())
  event(a.thread,progress('已检查地址簿'))
  finish(a.thread,'completed',[answer('【请主代理确认】门牌如何匹配？')])
  const {timedOut,jobs} = await workers.wait([a.id,b.id],0)
  assert.equal(timedOut,false)
  assert.equal(jobs[0].state,'needs-input')
  assert.equal(jobs[0].question,'门牌如何匹配？')
  assert.equal(jobs[0].result,undefined)
  assert.equal(jobs[1].state,'running')
  assert.equal(workers.reviewTimers.size,0)
  await workers.act(b.id,'cancel')
  await workers.close()
  server.exited = new Promise(resolve => { server.close = resolve })
  const fresh = new Workers(options)
  t.after(() => fresh.close())
  await fresh.recover()
  const pending = await fresh.act(a.id,'status',{history:true})
  assert.equal(pending.question,jobs[0].question)
  assert.deepEqual(pending.messages.map(m => m.kind),['progress','question'])
  const reply = {text:'核对完整门牌',requestId:randomUUID()}
  const resumed = await fresh.act(a.id,'send',reply)
  await fresh.act(a.id,'send',reply)
  assert.equal(resumed.thread,a.thread)
  assert.notEqual(resumed.turn,a.turn)
  assert.equal(resumed.lastRequestId,reply.requestId)
  assert.equal(resumed.question,undefined)
  assert.equal(calls('turn/start').length,3)
  assert.equal(calls('turn/start').at(-1).input[0].text,reply.text)
  assert.equal(calls('turn/steer').length,0)
  fresh.metrics = async () => ({counts:{met:true}})
  finish(a.thread,'completed',[answer('核对完成')])
  const result = await fresh.act(a.id,'status',{history:true})
  assert.equal(result.state,'completed')
  assert.equal(result.result,'核对完成')
  assert.deepEqual(result.messages.map(m => m.kind),['progress','question','input','result'])
  await fresh.act(a.id,'close')
  assert.deepEqual((await fresh.act(a.id,'status',{history:true})).messages,[])
})

test('history is bounded, excludes private items and a pending question can be cancelled',async t => {
  const {workers,task,calls,finish,event} = await setup(t)
  const job = await workers.spawn(task())
  for (let i=1; i<=21; i++) event(job.thread,progress(String(i)))
  event(job.thread,{type:'reasoning',text:'私有内容'})
  event(job.thread,{type:'commandExecution',text:'命令输出'})
  finish(job.thread,'completed',[answer('【请主代理确认】是否继续？')])
  const state = await workers.act(job.id,'status',{history:true})
  assert.equal(state.messages.length,20)
  assert.equal(state.messages[0].text,'3')
  assert.doesNotMatch(JSON.stringify(state),/私有内容|命令输出/)
  assert.equal((await workers.act(job.id,'cancel')).state,'cancelled')
  assert.equal(calls('turn/interrupt').length,0)
})

test('duplicate start, steering, follow-up, cancellation and closing never repeat work',async t => {
  const {workers,task,calls,finish} = await setup(t)
  const args = task()
  const [a,b] = await Promise.all([workers.spawn(args),workers.spawn(args)])
  assert.equal(a.thread,b.thread)
  assert.equal(calls('turn/start').length,1)
  await assert.rejects(workers.spawn({...args,task:'别的任务'}),/另一项/)
  const change = {text:'只看价格',requestId:randomUUID()}
  await workers.act(a.id,'send',change)
  await workers.act(a.id,'send',change)
  assert.equal(calls('turn/steer').length,1)
  await assert.rejects(workers.act(a.id,'close'),/先等待/)
  finish(a.thread,'completed',[answer('已审查')])
  assert.equal((await workers.act(a.id,'status')).result,'已审查')
  await workers.act(a.id,'send',{text:'补查优惠',requestId:randomUUID()})
  assert.deepEqual(calls('turn/start').map(op => op.threadId),[a.thread,a.thread])
  await workers.act(a.id,'cancel')
  assert.equal((await workers.act(a.id,'status')).state,'cancelled')
  await workers.act(a.id,'close')
  assert.equal((await workers.spawn(args)).state,'closed')
  assert.doesNotMatch(await readFile(workers.file(a.id),'utf8'), /审查|补查|价格/)
})

test('a fast completion before start acknowledgement is captured, and masked results stay masked',async t => {
  const {workers,server,task,finish} = await setup(t)
  server.fast = true
  const first = await workers.spawn(task())
  assert.equal((await workers.act(first.id,'status')).result,'先完成了')
  server.fast = false
  const sample = ['offline','private','value'].join('-')
  const job = await workers.spawn(task({task:'检查配置\napi_key='+sample}))
  finish(job.thread,'completed',[answer('已完成\ntoken='+sample)])
  const state = await workers.act(job.id,'status')
  assert.ok(state.result.includes('已完成'))
  assert.ok(!state.result.includes(sample))
  assert.ok(!(await readFile(workers.file(job.id),'utf8')).includes(sample))
})

test('uncertain delivery and a restart reconcile the existing turn without replaying it',async t => {
  const {workers,server,task,options,finish,calls} = await setup(t)
  server.lost = true
  const job = await workers.spawn(task())
  assert.equal(job.delivery,'unconfirmed')
  const fresh = new Workers(options)
  t.after(() => fresh.close())
  await fresh.recover()
  assert.equal((await fresh.act(job.id,'status')).state,'running')
  finish(job.thread,'completed',[answer('只执行一次')])
  assert.equal((await fresh.act(job.id,'status')).result,'只执行一次')
  assert.equal(calls('turn/start').length,1)
})

test('only explicitly authorized workspaces and selected routes may run, including after a stop',async t => {
  const {workers,home,task,calls,config} = await setup(t)
  await assert.rejects(workers.spawn(task({cwd:home})),/超出/)
  await assert.rejects(workers.spawn(task({model:'myag/model'})),/勾选/)
  await assert.rejects(workers.spawn(task({write:true})),/只读/)
  assert.equal(calls('thread/start').length,0)
  config.workerWrite = true
  const running = await workers.spawn(task({write:true}))
  assert.equal(calls('turn/start')[0].permissions,':workspace')
  await recordStop(home,{category:'safety-violation'})
  await assert.rejects(workers.spawn(task()),/暂停派遣/)
  await workers.act(running.id,'cancel')
  assert.equal((await workers.act(running.id,'status')).state,'cancelled')
  assert.equal(calls('turn/start').length,1)
})

test('a burst of concurrent dispatches cannot exceed capacity and a completed task frees a slot',async t => {
  const {workers,task,calls,finish} = await setup(t)
  const burst = await Promise.allSettled(Array.from({length:10},()=>workers.spawn(task())))
  assert.equal(burst.filter(r=>r.status === 'rejected').length,2)
  assert.equal(calls('turn/start').length,8)
  const first = burst.find(r=>r.status === 'fulfilled').value
  finish(first.thread)
  assert.equal((await workers.act(first.id,'status')).state,'completed')
  assert.equal((await workers.spawn(task())).state,'running')
})

test('lost acknowledgement in the same host is reconciled using the message id',async t => {
  const {workers,server,task,calls,finish} = await setup(t)
  server.lost = true
  const arg = task()
  const original = await workers.spawn(arg)
  assert.equal(original.delivery,'unconfirmed')
  assert.equal((await workers.spawn(arg)).state,'running')
  assert.equal(calls('turn/start').length,1)
  finish(original.thread,'completed',[answer('完成')])
  assert.equal((await workers.act(arg.id,'status')).result,'完成')
})

test('shared session, wrong attachment, expanded permissions or a changed model block dispatch',async t => {
  const {workers,server,calls,task} = await setup(t)
  for (const change of [r => r.thread.sessionId = r.thread.forkedFromId, r => r.thread.attachedToThreadId = null,
    r => r.sandbox.networkAccess = true, r => r.model = 'p2/other']) {
    server.mutate = change
    assert.equal((await workers.spawn(task())).state,'interrupted')
  }
  assert.equal(calls('turn/start').length,0)
})

test('one confirmed quota failure continues once, carrying the original task, updates and latest progress',async t => {
  const {workers,task,calls,finish,event} = await setup(t)
  workers.metrics = async () => ({counts:{replies:20}, limit:true, trigger:'turn'})
  const job = await workers.spawn(task())
  await workers.act(job.id,'send',{text:'只读',requestId:randomUUID()})
  event(job.thread, progress('已检查退款'))
  finish(job.thread,'failed')
  const next = await workers.act(job.id,'status')
  assert.equal(next.previous.thread,job.thread)
  assert.notEqual(next.thread,job.thread)
  assert.match(calls('turn/start')[1].input[0].text,/审查订单流程[\s\S]*只读[\s\S]*已检查退款/)
  finish(next.thread,'failed')
  assert.equal((await workers.act(job.id,'status')).state,'failed')
  assert.equal(calls('turn/start').length,2)
})

async function reviewProject(t) {
  const project = await setup(t)
  const {workers,config,cwd,options} = project
  const git = (...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=NUL',
    '-c', 'user.name=Offline', '-c', 'user.email=offline@example.invalid', ...args], {windowsHide:true, encoding:'utf8'})
  git('init','-q')
  await writeFile(path.join(cwd,'price.js'), 'export const total = amount => amount')
  git('add','price.js')
  git('commit','-q','--no-gpg-sign','-m','pricing')
  Object.assign(config, {workerWrite:true, idleReview:true, reviewSince:1, reviewRepo:cwd})
  workers.metrics = options.metrics = async (home,usage,job) => ({counts:{met:false}, review:{
    thread:job.thread, turn:job.turn, parent:job.parent, provider:'pirten', finished:Date.now()-31000,
    direct:true, missingReplies:1, missingQuestions:0, tools:true, pair:true, replies:14, replyLimit:130}})
  return {...project, git}
}

test('a sibling claiming the selected commit before dispatch leaves the next commit available', async t => {
  const {workers,config,home,git,task,finish,calls} = await reviewProject(t)
  const older = git('rev-parse','HEAD').trim()
  git('commit','-q','--allow-empty','--no-gpg-sign','-m','newer')
  const newer = git('rev-parse','HEAD').trim()
  const first = await workers.spawn(task())
  finish(first.thread, 'completed', [answer('原任务结果')])
  const job = await workers.act(first.id, 'status')
  const ledger = path.join(home, 'pirten-handoff', 'reviews')
  const taken = path.join(ledger, newer + '.commit')
  // A different worker wins the race while we recheck settings before claiming.
  workers.settings = async () => {
    if (existsSync(ledger) && !existsSync(taken)) await writeFile(taken, 'sibling', {flag:'wx'})
    return config
  }
  await workers.review(job.id, job.turn)
  const starts = calls('turn/start')
  assert.equal(starts.length, 2)
  assert.ok(starts[1].input[0].text.startsWith('review ' + older))
  assert.equal(await readFile(taken, 'utf8'), 'sibling')
  assert.equal(await readFile(path.join(ledger, job.thread + '-' + job.turn + '.turn'), 'utf8'), older)
})

test('a short worker reviews a real commit on its own thread after restart, without replacing the task result', async t => {
  const {workers,git,task,finish,calls,options,server} = await reviewProject(t)
  const first = await workers.spawn(task({write:true}))
  finish(first.thread, 'completed', [answer('原任务结果')])
  assert.equal((await workers.act(first.id,'status')).state,'review-wait')
  const job = await workers.read(first.id)
  assert.ok(job.reviewAt >= job.started + 30000)
  await workers.close()
  // Reuse the fake persisted thread store, with a new process lifetime.
  server.exited = new Promise(resolve => { server.close = resolve })
  const fresh = new Workers(options)
  t.after(() => fresh.close())
  await fresh.recover()
  assert.equal((await fresh.wait([job.id],0)).timedOut,true)
  await fresh.review(job.id, job.turn)
  await fresh.review(job.id, job.turn)
  const starts = calls('turn/start')
  assert.equal(starts.length,2)
  assert.equal(starts[1].threadId,first.thread)
  assert.equal(starts[1].permissions,':read-only')
  assert.ok(starts[1].input[0].text.startsWith('review '+git('rev-parse','HEAD').trim()))
  fresh.metrics = async () => ({counts:{met:true}})
  finish(first.thread, 'completed', [answer('补审结果')])
  const final = await fresh.act(first.id,'status')
  assert.equal(final.state,'completed')
  assert.equal(final.result,'原任务结果')
  assert.deepEqual(final.reviews,['补审结果'])
  assert.equal(fresh.reviewTimers.size,0)
})

test('an early timer rechecks the actual idle deadline without dropping the pending review', async t => {
  const {workers,task,finish,calls} = await reviewProject(t)
  const original = workers.metrics
  const job = await workers.spawn(task())
  finish(job.thread,'completed',[answer('任务结果')])
  assert.equal((await workers.act(job.id,'status')).state,'review-wait')
  const finished = Date.now()-20000
  workers.metrics = async (...args) => {
    const info = await original(...args)
    info.review.finished = finished
    return info
  }
  await workers.review(job.id,job.turn)
  const waiting = await workers.read(job.id)
  assert.equal(waiting.state,'review-wait')
  assert.equal(waiting.reviewAt,finished+30000)
  assert.ok(workers.reviewTimers.has(job.id))
  assert.equal(calls('turn/start').length,1)
  workers.metrics = original
  await workers.review(job.id,job.turn)
  assert.equal(calls('turn/start').length,2)
  assert.equal(calls('turn/start')[1].threadId,job.thread)
})

test('closing, cancelling, new instructions or deselecting a provider prevents a delayed review', async t => {
  const {workers,config,cwd,task,finish,calls} = await setup(t)
  Object.assign(config,{idleReview:true,reviewSince:1,reviewRepo:cwd})
  for (const action of ['close','cancel','send','disable']) {
    const job = await workers.spawn(task())
    finish(job.thread,'completed',[answer('原始结果')])
    assert.equal((await workers.act(job.id,'status')).state,'review-wait')
    const {turn} = await workers.read(job.id)
    if (action === 'disable') config.providers = ['p2']
    else await workers.act(job.id,action,{requestId:randomUUID(),text:'改查折扣'})
    await workers.review(job.id,turn)
    assert.ok(!workers.reviewTimers.has(job.id))
  }
  assert.equal(calls('turn/start').length,5)
  assert.equal(calls('turn/steer').length,0)
})

test('live worker polls rejoin late replies, reject a partial turn and follow a rewind', async t => {
  const {home, usage} = await setup(t)
  const thread = uuid(2), turn = uuid(3), started = Date.now()-1000
  const folder = path.join(home,'sessions','2027','01','02')
  await mkdir(folder,{recursive:true})
  const file = path.join(folder,'rollout-2027-01-02T12-00-00-'+thread+'.jsonl')
  const event = (type,payload) => ({type,payload,timestamp:new Date().toISOString()})
  const token = response_id => event('token_usage_record',{thread_id:thread,session_id:thread,turn_id:turn,model,response_id})
  const row = {session:thread,provider:'pirten',agent:'pirten_guard',kind:'pirten_worker',req:model,
    ep:'/v1/responses',status:200,upstream_status:200,stop:'completed',out:17,up_parts:{tools:1},
    response_id:'a',t:new Date().toISOString(),ms:10}
  await writeFile(usage,lines([{...row, req:'pirten/old'}]))
  const job = {thread,turn,model,started,cursor:await logPosition(usage)}
  const initial = [event('session_meta',{id:thread,session_id:thread,originator:'pirten_guard',
    thread_source:'pirten_worker',source:'vscode',model_provider:'magpie'}),
    event('event_msg',{type:'task_started',turn_id:turn}),
    event('response_item',{type:'message',role:'user',content:'project task body'}),
    event('response_item',{type:'function_call',call_id:'call',arguments:'command body'}),token('a')]
  await writeFile(file,lines(initial))
  await appendFile(usage,lines([row]))
  const cache = {}
  async function check() {
    const result = await measure(home,usage,job,cache)
    assert.deepEqual(result,await measure(home,usage,job))
    return result
  }
  const first = await check()
  assert.equal(first.counts.replies,1)
  first.counts.replies = 99
  assert.equal((await check()).counts.replies,1)
  const offset = cache.log.cursor.offset
  await appendFile(file,lines([event('response_item',{type:'function_call_output',call_id:'call',output:'private output'}),token('b')]))
  const reply = lines([{...row,response_id:'b'}])
  await appendFile(usage,reply.slice(0,-2))
  assert.equal((await check()).counts.confirmed,false)
  assert.equal(cache.log.cursor.offset,offset)
  await appendFile(usage,reply.slice(-2))
  const updated = await check()
  assert.equal(updated.counts.replies,2)
  assert.equal(updated.counts.pair,true)
  assert.ok(cache.log.cursor.offset > offset)
  assert.doesNotMatch(JSON.stringify(cache.history),/project task body|command body|private output/)
  const end = lines([event('event_msg',{type:'task_complete',turn_id:turn})])
  await appendFile(file,end.slice(0,-3))
  await assert.rejects(measure(home,usage,job,cache),/incomplete-record/)
  await appendFile(file,end.slice(-3))
  assert.equal((await check()).review.replies,2)
  const branch = file.slice(0,-6)+'_'+uuid(20)+'.jsonl'
  await writeFile(branch,lines(initial)+end)
  assert.equal((await check()).counts.replies,1)
  await appendFile(usage,lines([{...row,req:'pirten/other'}]))
  assert.equal((await check()).counts,undefined)
  assert.equal((await check()).review,undefined)
  await writeFile(usage,'')
  assert.equal((await check()).counts,undefined)
})

test('an independent worker keeps its 15 verified replies across live log rotation and reload', async t => {
  const {home,usage} = await setup(t)
  const thread = uuid(2), turn = uuid(3), started = Date.now()-2000
  const folder = path.join(home,'sessions','2027','01','02')
  const archived = path.join(home,'usage-archive')
  await mkdir(folder,{recursive:true})
  await mkdir(archived)
  const file = path.join(folder,'rollout-2027-01-02T12-00-00-'+thread+'.jsonl')
  const event = (type,payload) => ({type,payload,timestamp:new Date().toISOString()})
  const input = content => event('response_item',{type:'message',role:'user',content})
  const events = [event('session_meta',{id:thread,session_id:thread,originator:'pirten_guard',
    thread_source:'pirten_worker',source:'vscode',model_provider:'magpie'}),
    event('event_msg',{type:'task_started',turn_id:turn}),input('# AGENTS.md instructions'),input('复核订单金额'),
    event('response_item',{type:'function_call',call_id:'a'})]
  const rows = Array.from({length:15},(_,i)=>({session:thread,provider:'pirten',agent:'pirten_guard',
    kind:'pirten_worker',req:model,ep:'/v1/responses',status:200,upstream_status:200,stop:'completed',
    out:30,up_parts:{tools:1},response_id:'reply-'+i,t:new Date().toISOString(),ms:10}))
  for (const row of rows) {
    if (row === rows[1]) events.push(event('response_item',{type:'function_call_output',call_id:'a'}))
    events.push(event('token_usage_record',{thread_id:thread,session_id:thread,turn_id:turn,model,response_id:row.response_id}))
  }
  await writeFile(file,lines([...events,event('event_msg',{type:'task_complete',turn_id:turn})]))
  await writeFile(usage,lines([{...rows[0],session:uuid(9)}]))
  const job = {thread,turn,started,model,cursor:await logPosition(usage)}, cache = {}
  await appendFile(usage,lines(rows.slice(0,14)))
  assert.equal((await measure(home,usage,job,cache)).counts.replies,14)
  const old = path.join(archived,'usage-000001.jsonl')
  await rename(usage,old)
  const duringRotation = await measure(home,usage,job,cache)
  assert.equal(duringRotation.counts.replies,14)
  assert.equal(duringRotation.counts.confirmed,false)
  assert.equal(duringRotation.limit,false)
  await writeFile(usage,lines(rows.slice(14)))
  const rotated = await measure(home,usage,job,cache)
  assert.equal(rotated.counts.met,true)
  assert.equal(rotated.review.replies,15)
  assert.deepEqual(await measure(home,usage,job),rotated)
  // A worker can start between rotating the previous file and creating the next one.
  assert.deepEqual(await measure(home,usage,{...job,cursor:{size:0}}),rotated)
  const compressed = gzipSync(await readFile(old))
  await rm(old)
  const short = await measure(home,usage,job,cache)
  assert.equal(short.counts.replies,1)
  assert.equal(short.counts.confirmed,false)
  assert.equal(short.review,undefined)
  await writeFile(old+'.gz',compressed)
  assert.deepEqual(await measure(home,usage,job,cache),rotated)
  await writeFile(path.join(archived,'usage-000000.jsonl.gz'),'damaged historical file')
  assert.deepEqual(await measure(home,usage,job,cache),rotated)
  await writeFile(path.join(archived,'usage-000002.jsonl'),lines([{...rows[0],req:'pirten/other'}]))
  assert.equal((await measure(home,usage,job,cache)).counts.confirmed,false)
})

test('own response IDs count task, AGENTS once, 15 replies and complete tool exchange; a 404 or another turn never continues',async t => {
  const {home,usage} = await setup(t)
  const thread = uuid(2), turn = uuid(3), started = Date.now()-3000
  const job = {thread,turn,model,started}
  const folder = path.join(home,'sessions','2027','01','02')
  await mkdir(folder,{recursive:true})
  const file = path.join(folder,'rollout-2027-01-02T12-00-00-'+thread+'.jsonl')
  const event = (type,payload) => ({type,payload,timestamp:new Date().toISOString()})
  const rules = event('response_item',{type:'message',role:'user',content:'# AGENTS.md instructions for project'})
  const events = [event('session_meta',{id:thread,session_id:thread,originator:'pirten_guard',
    thread_source:'pirten_worker',source:'vscode',model_provider:'magpie'}),
    event('event_msg',{type:'task_started',turn_id:turn}),rules,rules,
    event('response_item',{type:'message',role:'user',content:'检查订单流程'}),
    event('response_item',{type:'function_call',call_id:'x'})]
  const rows = []
  const row = {t:new Date().toISOString(),ms:10,session:thread,provider:'pirten',agent:'pirten_guard',req:model,
    ep:'/v1/responses',status:200,upstream_status:200,stop:'completed',out:17,up_parts:{tools:1}}
  for (let i=1; i<=15; i++) {
    const response_id = 'reply-'+i
    if (i===2) events.push(event('response_item',{type:'function_call_output',call_id:'x'}))
    events.push(event('token_usage_record',{thread_id:thread,session_id:thread,turn_id:turn,model,response_id}))
    rows.push({...row,response_id})
  }
  await writeFile(file,lines([...events,event('event_msg',{type:'task_complete',turn_id:turn})]))
  await writeFile(usage,lines([...rows,rows[2],{...row,session:uuid(20),response_id:'other'}]))
  const {counts} = await measure(home,usage,job)
  assert.deepEqual([counts.questions,counts.replies,counts.met,counts.confirmed],[2,15,true,true])
  const firstRequest = {responseId:'reply-1',rules:false,tasks:1,tools:true}
  const omitted = (await measure(home,usage,{...job,firstRequest})).counts
  assert.deepEqual([omitted.questions,omitted.initialQuestions,omitted.met],[1,1,false])
  const wrong = {...firstRequest,responseId:'reply-2'}
  assert.equal((await measure(home,usage,{...job,firstRequest:wrong})).counts.initialQuestions,undefined)
  for (const change of [{usage_unknown:true},{out:0},{stop:'incomplete'},{stop:null},{upstream_status:null},
    {agent:'codex'},{err_type:'agent_canceled'}]) {
    await writeFile(usage,lines([...rows.slice(0,-1),{...rows.at(-1),...change}]))
    const invalid = (await measure(home,usage,job)).counts
    assert.deepEqual([invalid.replies,invalid.confirmed,invalid.met],[14,false,false])
  }
  const later = uuid(45)
  const split = [...events.slice(0,-3),event('event_msg',{type:'task_started',turn_id:later}),
    event('response_item',{type:'message',role:'user',content:'继续检查订单流程'}),
    ...events.slice(-3).map(item => event(item.type,{...item.payload,turn_id:later})),
    event('event_msg',{type:'task_complete',turn_id:later})]
  await writeFile(file,lines(split))
  await writeFile(usage,lines(rows))
  const resumed = (await measure(home,usage,{...job,turn:later,firstRequest:{...firstRequest,rules:true}})).counts
  assert.deepEqual([resumed.firstTurnReplies,resumed.initialQuestions,resumed.questions,resumed.replies,resumed.met],
    [12,2,3,15,true])
  const failure = {...row,status:400,upstream_status:400,err:'本会话累计调用已达 140 次上限，请新开会话继续'}
  await writeFile(file,lines([...events,event('event_msg',{type:'task_complete',turn_id:turn,error:{message:failure.err}})]))
  for (const [patch,limit] of [[{status:404,upstream_status:404},false],[{provider:'myag'},false],
    [{err:'权限不足'},false],[{session:uuid(40)},false],[{},true]]) {
    await writeFile(usage,lines([...rows,{...failure,...patch}]))
    assert.equal((await measure(home,usage,job)).limit,limit)
  }
  assert.equal((await measure(home,usage,{...job,turn:uuid(123)})).limit,false)
  // A paginated Codex fork references the preamble. The actual Magpie log
  // tags it as pirten_worker and may omit up_parts entirely.
  const parent = uuid(1)
  const manager = path.join(folder,'rollout-2027-01-02T11-59-58-'+parent+'.jsonl')
  const prefix = lines([event('session_meta',{id:parent,session_id:parent,model_provider:'magpie',
    originator:'pirten_guard',thread_source:'pirten_manager'}),
    event('response_item',{type:'additional_tools',role:'developer',tools:[{type:'function',name:'exec_command'}]})])
  await writeFile(manager,prefix+lines([rules]))
  const base = {thread_id:parent,end_byte_offset:Buffer.byteLength(prefix+lines([rules]))}
  Object.assign(events[0].payload,{forked_from_id:parent,history_base:base})
  const own = events.filter(item => item !== rules)
  const tagged = rows.map(item => ({...item,kind:'pirten_worker',up_parts:undefined}))
  const fork = {...job,parent}
  const end = event('event_msg',{type:'task_complete',turn_id:turn})
  await writeFile(file,lines([...own,end]))
  await writeFile(usage,lines(tagged))
  const cache = {}
  const stats = await measure(home,usage,fork,cache)
  assert.equal(stats.counts.met,true)
  assert.equal(stats.counts.questions,2)
  assert.equal(stats.review.thread,thread)
  await writeFile(manager,prefix)
  assert.equal((await measure(home,usage,fork,cache)).counts.met,false)
  await writeFile(manager,prefix+lines([rules]))
  assert.equal((await measure(home,usage,fork,cache)).counts.met,true)
  assert.equal((await measure(home,usage,{...fork,parent:uuid(8)})).counts.met,false)
  // A WebSocket may return HTTP 200 and an ID without a completed Codex reply.
  // The gateway saw 15 IDs, but only 14 reached the worker.
  const partial = {...tagged.at(-1),ws:true,usage_unknown:true,in:0,out:0}
  await writeFile(file,lines([...own.slice(0,-1),end]))
  await writeFile(usage,lines([...tagged.slice(0,-1),partial]))
  const short = (await measure(home,usage,fork)).counts
  assert.deepEqual([short.replies,short.missingReplies,short.met],[14,1,false])
  await writeFile(usage,lines(tagged))
  base.end_byte_offset = Buffer.byteLength(prefix)
  await writeFile(file,lines([...own,end]))
  assert.equal((await measure(home,usage,fork)).counts.questions,1)
  await writeFile(usage,lines([...tagged,{...failure,kind:'pirten_worker'}]))
  end.payload.error = {message:failure.err}
  await writeFile(file,lines([...own,end]))
  assert.equal((await measure(home,usage,fork,cache)).limit,true)
  const expired = Date.now() + 61000
  t.mock.method(Date,'now',() => expired)
  assert.equal((await measure(home,usage,fork,cache)).limit,false)
})
