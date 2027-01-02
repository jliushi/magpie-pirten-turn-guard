import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {createNativeGuard} from '../codex-watcher.mjs'
import {cleanupReadBrief, digest, expireRetainedBriefs, handoffFolder, readHandoff, selectedProviders, surfaceFile, turnKey} from '../handoff.mjs'
import {recoverPending, transfer, watchRuns} from '../launch.mjs'
import {indexedFile, magpieUsage, nativeFailure, readTail, terminalEvent} from '../native-failures.mjs'
import {readPluginOptions, savedSwitch} from '../pirten.hooks.mjs'
import {onProvider} from '../privacy.middleware.mjs'
import {isStopped, recordStop} from '../stop.mjs'
import {successorFor} from '../successor.mjs'
import {xingchiProviders} from '../config.mjs'
import {compactPrompt, xingchiFailure} from '../xingchi.mjs'
import {compactXingchi, reconcileCompactions} from '../xingchi-compact.mjs'

const source = '019a8888-1111-7000-8000-000000000001'
const reader = '019a8888-1111-7000-8000-000000000002'
const provider = 'xc', model = 'xc/gpt-5.4', modelProvider = 'magpie'
const time = Date.parse('2026-12-31T12:00:00Z')
const message = '当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话。'
const limit = {message: JSON.stringify({error:{type:'invalid_request_error', message}}), codex_error_info:'other'}
const blocked = {message:'session history turn regression detected; history-rewriting proxies are not supported, please use /compact'}
const context = {routes: new Set([provider]), providers: new Set(['pirten','p2','group','auto']), since: time - 60000, now: time}
const meta = {id:source, originator:'Codex Desktop', name:'整理工作区', model_provider:modelProvider, source:'vscode', thread_source:'user', model}
const record = (type, payload, at = time) => JSON.stringify({type,payload,timestamp:new Date(at).toISOString()}) + '\n'
const event = (type, data = {}, at) => record('event_msg', {type, ...data}, at)
const input = text => record('response_item',{type:'message', role:'user', content:[{type:'input_text', text}]})
const end = (error = limit, turn_id = 'failed', at) => event('task_complete', {turn_id,error}, at)
const failure = (row = meta, text = end()) => nativeFailure(row,terminalEvent(text),context)
const xingchi = failure()
const binaries = () => [['offline']]
const forbidden = () => assert.fail('unexpected delivery')
const json = async file => JSON.parse(await readFile(file,'utf8'))

test('Magpie is the only guard entry and both settings pages remain usable', async () => {
  const pkg = await json(new URL('../package.json', import.meta.url))
  assert.equal(pkg.magpie.hooks, './pirten.hooks.mjs')
  assert.deepEqual(pkg.bin, {'codex-guard':'./bin/codex-guard'})
  assert.deepEqual(pkg.files.filter(name => name.startsWith('bin/')), ['bin/codex-guard'])
  assert.equal(pkg.magpie.options.xingchiEnabled, false)
  assert.deepEqual(pkg.magpie.options.xingchiProviders, [])
  assert.deepEqual(pkg.magpie.options.xingchiProviderSince, {})
  assert.equal(pkg.magpie.options.xingchiStrategy, 'compact')
  assert.equal(pkg.magpie.options.xingchiContinue, true)
  assert.equal(pkg.magpie.options.xingchiFallback, false)
  assert.equal(pkg.magpie.options.nativeFailures, true)
  assert.deepEqual(await readFile(new URL('../page/index.html', import.meta.url)),
    await readFile(new URL('../page/providers.html', import.meta.url)))
})

async function fixture(t, row = meta, error = limit) {
  const base = await realpath(os.tmpdir())
  const home = await mkdtemp(path.join(base, 'pirten-xingchi-test-'))
  t.after(async () => {
    assert.equal(path.dirname(await realpath(home)),base)
    assert.ok(path.basename(home).startsWith('pirten-xingchi-test-'))
    await rm(home,{recursive:true,force:true,maxRetries:3})
  })
  const dir = path.join(home,'sessions','2026','12','31')
  await mkdir(dir,{recursive:true})
  const file = path.join(dir,'rollout-test-' + source + '.jsonl')
  const data = record('session_meta',{...row,cwd:home}) + event('task_started',{turn_id:'failed'}) +
    record('turn_context',{turn_id:'failed',model:row.model,cwd:home,approval_policy:'on-request',sandbox_policy:{type:'read-only'}}) +
    input('保留任务最初的要求') + record('response_item',{type:'message',role:'assistant',phase:'commentary',
      content:[{type:'output_text',text:'改好了第一处'}]}) + input('补充第二个要求') + end(error)
  await writeFile(file,data)
  const folder = handoffFolder(home,source,await turnKey(home,source,'failed'))
  return {home,file,row:{...row,rollout_path:file},target:file.replace(source,reader),folder,data}
}

test('two Magpie selections support custom IDs and reserve Xingchi suppliers while paused', () => {
  const settings = {providers:['p2', 'pirten', 'xc', 'my-xc'], xingchiProviders:['xc','my-xc','xc','invalid/path']}
  assert.deepEqual([...selectedProviders(settings)], ['p2','pirten'])
  assert.deepEqual([...xingchiProviders(settings)], ['xc','my-xc'])
  assert.deepEqual([...selectedProviders({providers:['p2', 'xc']})], ['p2','xc'])
  assert.deepEqual([...selectedProviders({provider:'legacy'})], ['legacy'])
  assert.deepEqual([...xingchiProviders({xingchiEnabled:true})], [])
  for (const id of ['xc', 'my-xc']) {
    const body = {input:[{type:'function_call_output',output:'pirten_ref:v1:abcdefghij'}]}
    const before = structuredClone(body)
    onProvider(body,{protocol:'responses',agent:'codex',provider:{id},options:{...settings, protectMagpie:true}})
    assert.deepEqual(body,before)
  }
})

test('the explicit limit survives Codex JSON formatting, while a stripped 429 or a compact suggestion is inconclusive', () => {
  for (const error of [limit, message, message.replace('100','105'), {message:'xc: '+message},
    {message:'unexpected status 400 Bad Request: '+message},
    {message:JSON.stringify({code:'session_turn_limit_exceeded'})},
    {message:'unexpected status 400 Bad Request: '+limit.message+', request id omitted'},
    {message, codexErrorInfo:{httpStatusCode:429}}]) assert.equal(xingchiFailure(error),'turn')
  for (const error of [blocked,{message:JSON.stringify({error:blocked})},{code:'account_banned'},'账号已永久停用 API 调用']) {
    assert.equal(xingchiFailure(error),'blocked')
  }
  for (const error of ['use /compact or /new','剩余 1 轮','HTTP 400','当前会话模型已回复 85 轮，接近上限',
    {message:'exceeded retry limit, last status: 429',codex_error_info:{response_too_many_failed_attempts:{http_status_code:429}}},
    {message:'too many requests',status:429}, ...[401,403,409,500,503].map(status=>({...limit,status}))]) {
    assert.equal(xingchiFailure(error),undefined)
  }
})

test('only the final failed event qualifies, including late bookkeeping but never a partial write', async t => {
  const note = event('item_completed',{turn_id:'failed',item:{type:'CommandExecution',exit_code:0}})
  assert.deepEqual(terminalEvent(end()+note+event('token_count')), {turn:'failed',ended:time,error:limit})
  for (const next of [input('继续'),event('task_started'),event('task_complete'),event('turn_aborted'),
    event('error',{will_retry:true}),record('compacted',{}),'{','bad\n']) assert.equal(terminalEvent(end()+next),undefined)
  assert.equal(terminalEvent(end().trim()),undefined)
  assert.equal(terminalEvent(event('task_complete',{error:limit})),undefined)
  const {home,row,file} = await fixture(t)
  await appendFile(file,note)
  assert.equal((await readHandoff(home,file,xingchi)).turn.xingchi.provider,provider)
  const root = path.join(home,'sessions')
  assert.equal(indexedFile(root,row),file)
  assert.equal(indexedFile(root,{...row,rollout_path:path.join(home,path.basename(file))}),undefined)
  assert.equal(indexedFile(root,{...row,id:reader}),undefined)
  await writeFile(file,'x'.repeat(250000)+'\n'+end())
  const tail = await readTail(file)
  assert.ok(tail.length<=192*1024)
  assert.deepEqual(terminalEvent(tail),terminalEvent(end()))
})

test('native signals bind to a known provider, client, user turn and time', () => {
  assert.ok(xingchi.xingchi && xingchi.provider===provider && xingchi.nativeError === digest(JSON.stringify(limit)))
  assert.equal(failure(meta,end(blocked)).blocked,true)
  for (const patch of [{model_provider:'xc'},{model_provider:'openai'},{model_provider:'unknown'},{source:'subagent'},
    {thread_source:'subagent'},{originator:'unrecognized'},{model:'unselected/example'},{model:'gpt-5.4'}]) assert.equal(failure({...meta,...patch}),undefined)
  assert.equal(failure(meta,end(limit,'failed',time-61000)),undefined)
  assert.equal(failure(meta,end(limit,'failed',time+6000)),undefined)
  assert.equal(failure(meta,end({message:'权限不足',code:'session_turn_limit_exceeded'})),undefined)
  const gateway = {...meta, model_provider:'magpie',model:'p2/example'}
  const cause = '本会话累计调用已达 140 次上限，请新开会话继续'
  const local = end({message:'unexpected status 400: ' + cause})
  const request = failure(gateway,local)
  assert.equal(request.provider,'p2')
  assert.equal(request.trigger,'turn')
  assert.equal(request.xingchi,undefined)
  for (const body of [{status:400,error:{message:cause}}, {error:{message:cause,status_code:400}}]) {
    assert.equal(failure(gateway,end({message:JSON.stringify(body),codex_error_info:'other'}))?.trigger,'turn')
  }
  for (const body of [{error:{message:cause}}, {status:403,error:{message:cause,status:400}}]) {
    assert.equal(failure(gateway,end({message:JSON.stringify(body),codex_error_info:'other'})),undefined)
  }
  for (const model of ['group/a','auto/a','xc/a','other/a','example']) assert.equal(failure({...gateway,model},local),undefined)
  for (const error of [{message:cause},{message:'HTTP 400'},{message:cause,status:429},limit]) assert.equal(failure(gateway,end(error)),undefined)
})

const stripped429 = {message:'exceeded retry limit, last status: 429',
  codex_error_info:{response_too_many_failed_attempts:{http_status_code:429}}}
const usageRow = {session:source, t:new Date(time-500).toISOString(), ms:500, agent:'codex', provider,
  ep:'/backend-api/codex/responses', req:model, model:'gpt-5.4', status:429, upstream_status:429, err:message}

test('only a matching Magpie failure identifies a built-in desktop route or supplies a missing limit reason', () => {
  const desktop = {...meta,model_provider:'openai'}
  const match = (patch, row = desktop, error = stripped429) => {
    const usage = magpieUsage({...usageRow,...patch},context.since,time)
    return nativeFailure(row,terminalEvent(end(error)),{...context,usageBySession:new Map([[source,usage]])})
  }
  const request = match({})
  assert.equal(request.xingchi,true)
  assert.equal(request.provider,provider)
  assert.equal(request.trigger,'turn')
  assert.doesNotMatch(JSON.stringify(request),/当前会话模型|exceeded retry limit/)
  assert.equal(match({req:undefined})?.provider,provider)
  assert.equal(match({}, {...desktop,model:'gpt-5.4'})?.provider,provider)
  assert.equal(match({req:undefined}, {...desktop,model:'gpt-5.4'})?.provider,provider)
  assert.equal(match({err:'too many requests',err_code:'session_turn_limit_exceeded'}).trigger,'turn')
  for (const patch of [{provider:'p2'},{session:reader},{thread_id:reader},{native_session:reader},
    {req:'group/demo'}, {req:'other/gpt-5.4'}, {req:'xc/another'}, {kind:'compact'}, {kind:'collab_spawn'},
    {agent:'magpie'}, {ep:'/v1/models'}, {err:'ordinary rate limit'}, {err_type:'agent_canceled'},
    {status:400,upstream_status:400}, {upstream_status:400}, {status:200,upstream_status:200},
    {t:new Date(time-12_000).toISOString()}, {t:new Date(time+1).toISOString()}]) {
    assert.equal(match(patch),undefined,JSON.stringify(patch))
  }
  assert.equal(match({},desktop,{message:'network disconnected'}),undefined)
  assert.equal(match({}, {...desktop,model_provider:'xc'},limit),undefined)
  assert.equal(match({err:'history turn regression'}).blocked,true)
})

// All queue operations use a temporary home. Only the simulated client below
// can consume a queued user message. A model request from the guard would fail.
function app({home,target}, route = () => model, onQueued) {
  const calls = [], queue = []
  const open = async (_, env, work) => work({async call(method,params) {
    calls.push({method,params})
    switch (method) {
      case 'thread/read': return {thread:{id:source,cwd:home,modelProvider,model:route(),name:'整理工作区'}}
      case 'thread/start':
      case 'thread/resume':
        return {thread:{id:reader,source:'vscode',originator:'pirten_guard'}, model,modelProvider,cwd:home,
          approvalPolicy:'on-request',activePermissionProfile:{id:':read-only'},sandbox:{type:'readOnly',networkAccess:false}}
      case 'thread/name/set':
        return writeFile(target,record('session_meta',{...meta,id:reader,originator:'pirten_guard',cwd:home}))
      case 'thread/settings/update':
        return appendFile(target,event('thread_settings_applied',{thread_id:reader,thread_settings:{model,
          model_provider_id:modelProvider,approval_policy:params.approvalPolicy}}))
      case 'thread/queue/list': return {data:queue}
      case 'thread/queue/add':
        queue.push({...params,id:'queued'})
        await onQueued?.()
        return {}
      case 'thread/queue/delete': {
        const at = queue.findIndex(item => item.id === params.queuedSubmissionId)
        if (at >= 0) queue.splice(at,1)
        return {}
      }
      default: throw new Error('unexpected-rpc')
    }
  }})
  const prepare = (dir, data, bin) => successorFor(dir,data,bin,open)
  const go = (request = xingchi, desktop = forbidden) => transfer(home,{deliveryMode:'background',...request},forbidden,
    prepare,desktop,async () => {},{binaries})
  return {calls,queue,go,open}
}

test('Xingchi handoff queues one ordinary user prompt, verifies receipt and carries the original task across another limit', async t => {
  const f = await fixture(t)
  const server = app(f)
  const {home,file,folder,target} = f
  const open = async (_,brief,id,controls) => {
    assert.equal(id,reader)
    assert.equal(controls.attempts,1)
    assert.ok(controls.claim())
    return 'desktop-not-opened'
  }
  assert.equal(await server.go({...xingchi,deliveryMode:'auto'},open),'needs-open')
  assert.equal(await server.go(),'duplicate')
  assert.equal(server.queue.length,1)
  assert.equal(server.calls.some(c=>['thread/inject_items','turn/start','thread/compact/start'].includes(c.method)),false)
  const start = server.calls.find(c=>c.method==='thread/start').params
  assert.equal(start.modelProvider,modelProvider)
  assert.equal(start.model,model)
  assert.equal(start.allowProviderModelFallback,false)
  assert.equal(start.approvalPolicy,'on-request')
  assert.equal(start.sandbox,'read-only')
  assert.equal(server.calls.find(c=>c.method==='thread/name/set').params.name,'接续整理工作区')
  const prompt = server.queue[0].input[0].text
  assert.ok(prompt.startsWith('接续整理工作区\n【星驰 自动接续 '+source+'】'))
  assert.ok(!prompt.includes('保留任务最初'))
  const saved = path.join(folder,'brief.json')
  const body = await readFile(saved,'utf8')
  assert.equal(JSON.parse(body).user[1].text,'补充第二个要求')
  assert.equal(JSON.parse(body).progress[0].text,'改好了第一处')
  assert.equal((await json(surfaceFile(home,reader))).promptDigest,digest(prompt))
  assert.deepEqual(await recoverPending(home,context.routes,0,true),[])
  await appendFile(target,event('task_started',{turn_id:'takeover'}) + record('turn_context',{turn_id:'takeover',model,cwd:home,
    approval_policy:'on-request',sandbox_policy:{type:'read-only'}}) + input(prompt))
  const check = () => cleanupReadBrief(home,reader,{xingchiProvider:provider})
  assert.equal(await check(),'waiting')
  await appendFile(target,record('response_item',{type:'function_call_output',output:body}) +
    record('token_usage_record',{thread_id:reader,turn_id:'takeover'}))
  assert.equal(await check(),'retained')
  assert.equal(await check(),'retained')
  const receipt = await json(path.join(folder,'launch.lock'))
  assert.equal(receipt.readerTurn,'takeover')
  await expireRetainedBriefs(home,receipt.verifiedAt+23*3600_000)
  assert.ok(existsSync(saved))
  await expireRetainedBriefs(home,receipt.verifiedAt+24*3600_000)
  assert.ok(!existsSync(saved))
  const again = end(limit,'takeover')
  await appendFile(target,again)
  const next = await readHandoff(home,target,failure({...meta,id:reader,originator:'pirten_guard'},again))
  assert.equal(next.brief.user[0].text,'保留任务最初的要求')
  assert.equal(next.earlyLimit,false)
  assert.equal(await readFile(file,'utf8'),f.data)
})

test('no new work starts on a stale turn, route change, paused guard, or misattributed failure', async t => {
  const f = await fixture(t)
  const server = app(f,()=> 'another/gpt-5.4')
  assert.equal(await server.go(),'app-server-profile')
  assert.equal(server.calls.some(c=>c.method==='thread/start'),false)
  for (const patch of [{nativeError:digest('different')},{ended:time+1},{turn:'different'},{provider:'another'}]) {
    assert.equal(await readHandoff(f.home,f.file,{...xingchi,...patch}),undefined)
  }
  await recordStop(f.home,{session:source,category:'rejected'},time,true)
  assert.equal(await server.go(),'continued')
  assert.equal(await isStopped(f.home,0,false),false)
  assert.equal(await isStopped(f.home,0,true),true)
  assert.equal(await isStopped(f.home,time,true),false)
  await appendFile(f.file,event('task_started',{turn_id:'later'}))
  assert.equal(await server.go({...xingchi,resumeAfterStop:time}),'continued')
  assert.equal(server.queue.length,0)
})

test('an unconsumed Xingchi prompt is withdrawn if the source starts another turn or /compact', async t => {
  const f = await fixture(t)
  const server = app(f)
  assert.equal(await server.go(),'needs-open')
  assert.equal(server.queue.length,1)
  await appendFile(f.file,event('task_started',{turn_id:'compact'}))
  const removed = []
  const watch = xingchi => watchRuns(f.home,context.routes,{xingchi,now:()=>time+8000,binaries,
    withdraw:async (_,__,thread,source) => { removed.push([thread,source]); return 1 }})
  assert.equal(await watch(false),false)
  assert.equal(await watch(true),true)
  assert.deepEqual(removed,[[reader,source]])
  assert.equal((await json(path.join(f.folder,'successor.json'))).cancelled,true)
})

test('a changed effective provider after preparation prevents queuing any input', async t => {
  const f = await fixture(t)
  let reads = 0
  const server = app(f,()=>++reads > 2 ? 'pirten/gpt-5.4' : model)
  assert.equal(await server.go(),'app-server-profile')
  assert.equal(server.calls.filter(c=>c.method==='thread/start').length,1)
  assert.equal(server.calls.filter(c=>c.method==='thread/queue/add').length,0)
  assert.deepEqual(server.queue,[])
})

test('a Magpie host reload recovers an interrupted Xingchi delivery only through its Xingchi queue', async t => {
  const f = await fixture(t)
  const broken = async () => { throw new Error('app-server-closed') }
  const failed = await transfer(f.home, xingchi, forbidden, broken, forbidden, async () => {}, {binaries})
  assert.equal(failed,'app-server-failed')
  assert.deepEqual(await recoverPending(f.home,context.routes),[])
  const [pending] = await recoverPending(f.home,context.routes,0,true)
  assert.equal(pending.xingchi,true)
  assert.equal(pending.nativeError,xingchi.nativeError)
  assert.equal(pending.turn,xingchi.turn)
  const server = app(f)
  let delivery
  const guard = createNativeGuard(f.home,{options:()=>({xingchiEnabled:true,xingchiProviders:[provider],xingchiStrategy:'handoff',deliveryMode:'background'}),
   index:async()=>[],now:()=>time+300000,
    deliver(_,request) { delivery = server.go(request); return delivery }})
  t.after(()=>guard.close())
  await guard.poll()
  assert.equal(await delivery,'needs-open')
  assert.equal(server.queue.length,1)
  await guard.poll()
  assert.equal(server.queue.length,1)
})

test('a late-indexed file is checked again at the deadline and a new turn cancels the pending failure', async t => {
  const f = await fixture(t)
  let now = time, first = true
  const found = []
  const guard = createNativeGuard(f.home,{options:()=>({xingchiEnabled:true,xingchiProviders:[provider],xingchiStrategy:'handoff',xingchiSince:time-1,delaySeconds:3}),
    index:async(_,__,ids)=>{
      if (!first && !ids.includes(source)) return []
      first = false
      return [f.row]
    },now:()=>now,deliver:async(_,request)=>{found.push(request.turn);return 'desktop'}})
  t.after(()=>guard.close())
  await guard.poll()
  now += 3500
  await guard.poll()
  assert.deepEqual(found,['failed'])
  first = true
  await appendFile(f.file,end(limit,'another',now))
  await guard.poll()
  await appendFile(f.file,input('我已经继续了'))
  now += 3500
  await guard.poll()
  assert.deepEqual(found,['failed'])
})

test('watcher honors enable time, delay and repeat polling, and pauses Xingchi independently on rejection', async t => {
  const f = await fixture(t)
  let now = time, settings = {enabled:true,xingchiEnabled:false,xingchiProviders:[provider],xingchiStrategy:'handoff',providers:[],delaySeconds:3}
  const deliveries = [], states = []
  const guard = createNativeGuard(f.home,{options:()=>settings, now:()=>now,
    index:async()=>[f.row], status:s=>states.push(s), deliver:async (_,req)=>{ deliveries.push(req); return 'desktop' }})
  t.after(()=>guard.close())
  await guard.poll()
  settings = {...settings,xingchiEnabled:true,xingchiProviders:[provider],xingchiSince:time}
  now += 4000
  await guard.poll()
  assert.equal(deliveries.length,0)
  await appendFile(f.file,end(limit,'enabled',now))
  await guard.poll()
  assert.equal(deliveries.length,0)
  now += 4000
  await Promise.all([guard.poll(),guard.poll()])
  await guard.poll()
  assert.deepEqual(deliveries.map(d=>d.turn),['enabled'])
  await appendFile(f.file,end(blocked,'blocked',now))
  await guard.poll()
  assert.equal(await isStopped(f.home,0,true),true)
  assert.equal(await isStopped(f.home,0),false)
  assert.equal(states.at(-1),'blocked')
  now += 5000
  settings.xingchiSince = now
  await guard.poll()
  assert.equal(states.at(-1),'blocked','toggling a switch cannot clear a platform stop')
  settings.xingchiResumeAfter = now
  await guard.poll()
  assert.equal(states.at(-1),'listening')
  assert.equal(deliveries.length,1)
})

test('an existing Magpie assignment stays active while a newly selected one skips its older failure', async t => {
  const f = await fixture(t)
  const settings = {providers:['pirten','p2'],xingchiEnabled:true,xingchiSince:time-1000,
    xingchiProviders:[provider,'second'],xingchiStrategy:'handoff',xingchiProviderSince:{xc:time,second:time-500}}
  const second = {...f.row,id:reader,model:'second/example',rollout_path:f.target}
  await writeFile(f.target,f.data.replaceAll(source,reader).replaceAll(model,second.model))
  const found = []
  const guard = createNativeGuard(f.home,{options:()=>settings,now:()=>time+4000,
    index:async()=>[f.row,second],gateway:forbidden,deliver:async(_,r)=>{found.push(r.provider);return 'desktop'}})
  t.after(()=>guard.close())
  await guard.poll()
  assert.deepEqual(found,['second'])
  await appendFile(f.file,end(limit,'fresh',time+10))
  await guard.poll()
  assert.deepEqual(found,['second',provider])
})

test('native Pirten fallback is independent of Xingchi and is disabled by the saved switch', async t => {
  const row = {...meta,model_provider:'magpie',model:'pirten/example'}
  const f = await fixture(t,row,{message:'HTTP 400: 本会话已达 130 轮上限，请新开会话继续'})
  const settings = {nativeFailures:false,providers:['pirten']}
  const found = []
  const guard = createNativeGuard(f.home,{options:()=>settings, index:async()=>[f.row],
    gateway:r=>found.push(r), deliver:forbidden, now:()=>time+4000})
  t.after(()=>guard.close())
  await guard.poll()
  assert.equal(found.length,0)
  settings.nativeFailures = true
  await guard.poll()
  await guard.poll()
  assert.equal(found.length,1)
  assert.equal(found[0].provider,'pirten')
  assert.equal((await readHandoff(f.home,f.file,found[0])).turn.turn_id,'failed')
  assert.equal(savedSwitch([], f.home)('pirten',found[0]),false)
})

async function pluginSettings(f) {
  const file = path.join(f.home, 'plugins.json')
  const options = {enabled:true, xingchiEnabled:true,xingchiProviders:[provider], xingchiStrategy:'handoff', xingchiSince:time-1000, providers:[], deliveryMode:'background'}
  const save = (entry = {}) => writeFile(file, JSON.stringify({plugins:entry ? [{spec:f.home,options,...entry}] : []}))
  await save()
  return {file, save, read:() => readPluginOptions(file, f.home)}
}

for (const [name, entry] of [['off', {off:true}], ['disabled', {disabled:true}], ['removed', null], ['registry deleted']]) {
  test('Magpie plugin ' + name + ' aborts a delivery and retires the listener until the next host load', async t => {
    const f = await fixture(t)
    const settings = await pluginSettings(f)
    const states = [], jobs = []
    let reads = 0
    const guard = createNativeGuard(f.home, {
      options:settings.read, now:()=>time+4000,
      index:async()=>{reads++; return [f.row]}, status:value=>states.push(value),
      deliver:(_,job) => new Promise(resolve => {
        jobs.push(job)
        job.signal.addEventListener('abort', () => resolve('continued'), {once:true})
      })
    })
    t.after(()=>guard.close())
    guard.start()
    await guard.poll()
    assert.equal(jobs.length,1)
    assert.ok(jobs[0].active())
    if (entry === undefined) await rm(settings.file)
    else await settings.save(entry)
    assert.equal(jobs[0].active(),false)
    await guard.poll()
    assert.ok(jobs[0].signal.aborted)
    assert.equal(states.at(-1),'off')
    await settings.save()
    await appendFile(f.file,end(limit,'after-unload'))
    await guard.poll()
    assert.equal(reads,1)
    assert.equal(jobs.length,1)
  })
}

test('disabling the Magpie plugin during queue submission withdraws the handoff and preserves other messages', {timeout:5000}, async t => {
  const f = await fixture(t)
  const settings = await pluginSettings(f)
  const queued = Promise.withResolvers()
  const ack = Promise.withResolvers()
  const server = app(f, undefined, () => {
    queued.resolve()
    return ack.promise
  })
  let signal
  const guard = createNativeGuard(f.home, {options:settings.read, now:()=>time+5000,
    binaries, open:server.open, index:async()=>[f.row], deliver:(_,job)=>{
      signal = job.signal
      return server.go(job)
    }})
  t.after(async()=>{ack.resolve(); await guard.close()})
  await guard.poll()
  await queued.promise
  const userMessage = {id:'user-draft',clientUserMessageId:'from-the-user',input:[{type:'text',text:'留下这条'}]}
  server.queue.push(userMessage)
  await settings.save({off:true})
  const shutdown = guard.poll()
  assert.equal(signal.aborted,true)
  ack.resolve()
  await shutdown
  assert.deepEqual(server.queue,[userMessage])
  assert.equal(server.calls.filter(c=>c.method==='thread/queue/delete').length,1)
  assert.equal(existsSync(path.join(f.folder,'pending.json')),false)
  assert.equal(await readFile(f.file,'utf8'),f.data)
})

test('Magpie settings changes withdraw only unconsumed Xingchi messages, even with no index', async t => {
  for (const entry of [{off:true},{disabled:true},null,{options:{enabled:false}},{options:{xingchiEnabled:false}}]) {
    const f = await fixture(t)
    const settings = await pluginSettings(f)
    const server = app(f)
    const states = []
    let indexed = true
    const guard = createNativeGuard(f.home, {options:settings.read, now:()=>time+5000,
      binaries, open:server.open, status:value=>states.push(value), index:async()=>indexed ? [] : undefined,
      gateway:forbidden, deliver:forbidden})
    t.after(()=>guard.close())
    assert.equal(await server.go(),'needs-open')
    await guard.poll()
    assert.equal(server.queue.length,1)
    await writeFile(settings.file, '{')
    await guard.poll()
    assert.equal(states.at(-1),'unavailable')
    assert.equal(server.queue.length,1)
    indexed = false
    await settings.save(entry)
    await guard.poll()
    assert.equal(states.at(-1),'off')
    assert.equal(server.queue.length,0)
    assert.deepEqual(server.calls.filter(c=>c.method==='thread/queue/delete').map(c=>c.params.queuedSubmissionId),['queued'])
    assert.equal(existsSync(path.join(f.folder,'pending.json')),false)
    assert.equal((await json(path.join(f.folder,'successor.json'))).cancelled,true)
    assert.equal(await readFile(f.file,'utf8'),f.data)
  }
})

test('without a saved enable time a newly loaded Magpie plugin only accepts new Xingchi failures', async t => {
  const f = await fixture(t)
  let now = time+1000
  const turns = []
  const guard = createNativeGuard(f.home, {options:()=>({xingchiEnabled:true,xingchiProviders:[provider],xingchiStrategy:'handoff'}),
    now:()=>now, index:async()=>[f.row], deliver:async(_,job)=>{turns.push(job.turn); return 'desktop'}})
  t.after(()=>guard.close())
  await guard.poll()
  assert.deepEqual(turns,[])
  await appendFile(f.file,end(limit,'fresh',now+1))
  now += 4000
  await guard.poll()
  assert.deepEqual(turns,['fresh'])
})

// The guard never talks to a provider in these tests. The App Server mock
// owns the append-only rollout and may report a result after the RPC ack.
async function compactApp(t, {cold = false, error, stalled, after, route, permissions} = {}) {
  const f = await fixture(t)
  if (!cold) {
    const dir = path.join(f.home, 'app-server-control')
    await mkdir(dir)
    await writeFile(path.join(dir, 'app-server-control.sock'), '')
  }
  const settings = {xingchiEnabled:true,xingchiProviders:[provider], xingchiSince:time-1000, deliveryMode:'background'}
  const calls = [], queue = [], phases = [], history = [{id:xingchi.turn,status:'failed',error:limit,items:[{type:'userMessage'}]}]
  const receipt = path.join(f.folder,'compact.json')
  const task = {...xingchi,deliveryMode:'background',active:()=>settings.xingchiEnabled}
  const thread = {id:source,cwd:f.home,modelProvider,model:route || model,threadSource:'user'}
  async function finish() {
    const turn_id = 'compact'
    const items = error ? [] : [{type:'contextCompaction'}]
    history.unshift({id:turn_id,status:error?'failed':'completed',items,error})
    await appendFile(f.file,event('task_started',{turn_id},time+1) + (error ? '' :
      record('compacted', {message:'官方摘要'},time+2) + event('item_completed',{turn_id,item:{type:'ContextCompaction'}},time+2)) +
      event('task_complete',{turn_id,error},time+3))
    await after?.({settings,queue,history,thread,f})
  }
  const open = async (_,env,work,shared) => {
    let loaded = Boolean(shared)
    return work({async call(method,params) {
      calls.push({method,params,shared})
      switch (method) {
        case 'thread/read': return {thread:{status:{type:loaded?'idle':'notLoaded'},canAcceptDirectInput:loaded,...thread}}
        case 'thread/turns/list': return {data:history.slice(0,params.limit)}
        case 'thread/queue/list': return {data:queue.slice()}
        case 'thread/queue/add': queue.push({...params,id:'ours'}); return {}
        case 'thread/queue/delete': queue.splice(queue.findIndex(item=>item.id===params.queuedSubmissionId),1); return {}
        case 'thread/resume':
          loaded = true
          return {thread,model,modelProvider,cwd:f.home,approvalPolicy:'on-request',
            sandbox:{type:'readOnly',networkAccess:false},...permissions}
        case 'thread/compact/start':
          if (!stalled) await finish()
          return {}
        case 'turn/start': return {turn:{id:'continuation'}}
        default: throw new Error('unexpected-rpc')
      }
    }})
  }
  const count = name => calls.filter(item=>item.method===name).length
  const deps = {binaries,open,options:()=>settings,deliver:forbidden,phase:value=>phases.push(value),waitMs:0}
  const go = (extra,changes) => compactXingchi(f.home,{...task,...extra},{...deps,...changes})
  return {f,settings,task,calls,count,history,phases,queue,receipt,finish,go,open,thread}
}

test('default Xingchi watcher dispatches one native compact and one same-thread continuation, with no brief', {timeout:5000}, async t => {
  const s = await compactApp(t)
  const {home,file,folder,row,data} = s.f
  assert.equal(await isStopped(home,0,true),false)
  const state = [], done = Promise.withResolvers()
  const guard = createNativeGuard(home,{options:()=>s.settings, now:()=>time+4000,
    index:async()=>[row], binaries,open:s.open,deliver:forbidden,status:value=>state.push(value),report:(_,result)=>done.resolve(result)})
  t.after(()=>guard.close())
  await guard.poll()
  assert.equal(await done.promise,'compact-resumed')
  await guard.poll()
  assert.deepEqual(state,['listening','compacting','resuming','listening'])
  assert.equal(s.count('thread/compact/start'),1)
  assert.equal(s.count('turn/start'),1)
  assert.deepEqual(s.calls.find(c=>c.method==='thread/compact/start').params,{threadId:source})
  const resume = s.calls.find(c=>c.method==='turn/start')
  assert.equal(resume.shared,'control')
  assert.equal(resume.params.threadId,source)
  assert.match(resume.params.clientUserMessageId,/^pirten-compact-/)
  assert.equal(resume.params.input[0].text,compactPrompt)
  assert.equal(resume.params.approvalPolicy,undefined)
  for (const method of ['thread/start','thread/queue/add','thread/inject_items','thread/resume']) assert.equal(s.count(method),0)
  assert.ok((await readFile(file,'utf8')).startsWith(data))
  assert.equal(existsSync(path.join(folder,'brief.json')),false)
  assert.equal((await json(s.receipt)).continuationTurn,'continuation')
  assert.doesNotMatch(await readFile(s.receipt,'utf8'),/官方摘要|保留任务|invalid_request_error/)
})

test('late Magpie usage resolves a cached failure once, without a Pirten handoff', {timeout:5000}, async t => {
  const s = await compactApp(t)
  const {home,file,row,data} = s.f
  const usage = path.join(home,'usage.jsonl')
  await writeFile(file,data.replace(end(),end(stripped429)))
  const reports = []
  const done = Promise.withResolvers()
  Object.assign(s.settings,{providers:['pirten','p2'],nativeFailures:false,xingchiProviderSince:{xc:time-1}})
  const guard = createNativeGuard(home,{options:()=>s.settings,now:()=>time+4000,usage,
    index:async()=>[row], binaries,open:s.open,gateway:forbidden,deliver:forbidden,
    report:(_,value)=>{reports.push(value);done.resolve(value)}})
  t.after(()=>guard.close())
  await guard.poll()
  await writeFile(usage,JSON.stringify({...usageRow,provider:'p2'})+'\n')
  await guard.poll()
  const saved = JSON.stringify(usageRow)
  await appendFile(usage,saved.slice(0,-1))
  await guard.poll()
  assert.equal(reports.length,0)
  assert.equal(s.calls.length,0)
  await appendFile(usage,saved.slice(-1)+'\n')
  await guard.poll()
  assert.equal(await done.promise,'compact-resumed')
  await guard.poll()
  assert.deepEqual(reports,['compact-resumed'])
  assert.equal(s.count('thread/compact/start'),1)
  assert.equal(s.count('turn/start'),1)
})

test('concurrent hosts, repeated events and a failed automated continuation cannot request another compact', async t => {
  const s = await compactApp(t)
  const results = await Promise.all([s.go(),s.go()])
  assert.equal(results.filter(value=>value==='compact-resumed').length,1)
  assert.equal(await s.go(),'duplicate')
  const turn_id = 'continuation'
  await appendFile(s.f.file, event('task_started',{turn_id}) + record('turn_context',{turn_id,model,cwd:s.f.home}) +
    input(compactPrompt) + end(limit,turn_id,time+4))
  assert.equal(await s.go(failure(meta,end(limit,turn_id,time+4))),'compact-resume-failed')
  assert.equal(s.count('thread/compact/start'),1)
  assert.equal(s.count('turn/start'),1)
})

test('native compression alone is selectable and an RPC acknowledgement alone never resumes the task', async t => {
  const only = await compactApp(t)
  only.settings.xingchiContinue = false
  assert.equal(await only.go(),'compact-ready')
  assert.equal(only.count('turn/start'),0)
  const waiting = await compactApp(t,{stalled:true})
  waiting.settings.xingchiFallback = true
  assert.equal(await waiting.go(),'compact-unconfirmed')
  assert.equal(await waiting.go(),'duplicate')
  assert.equal(waiting.count('thread/compact/start'),1)
  assert.equal(waiting.count('turn/start'),0)
  const missing = await compactApp(t,{after:({history})=>{history[0].items=[]}})
  assert.equal(await missing.go(),'compact-unconfirmed')
  assert.equal(missing.count('turn/start'),0)
})

test('a crashed Magpie owner can finish a verified compaction, without reissuing it', {timeout:5000}, async t => {
  const s = await compactApp(t)
  await mkdir(s.f.folder,{recursive:true})
  await writeFile(path.join(s.f.folder,'compact.lock'), JSON.stringify({...xingchi,at:time+1,pid:0,state:'compacting',surface:'desktop'}))
  await s.finish()
  const done = Promise.withResolvers()
  const guard = createNativeGuard(s.f.home,{options:()=>s.settings, now:()=>time+4000,
    index:async()=>[],binaries,open:s.open,deliver:forbidden,report:(_,value)=>done.resolve(value)})
  t.after(()=>guard.close())
  await guard.poll()
  assert.equal(await done.promise,'compact-resumed')
  assert.equal(s.count('thread/compact/start'),0)
  assert.equal(s.count('turn/start'),1)
})

test('a rejected native compression pauses only Xingchi, and a repeated turn limit needs explicit fallback consent', async t => {
  const denied = await compactApp(t,{error:blocked})
  denied.settings.xingchiFallback = true
  assert.equal(await denied.go(),'blocked')
  assert.equal(await isStopped(denied.f.home,0,true),true)
  assert.equal(await isStopped(denied.f.home,0),false)
  const limited = await compactApp(t,{error:limit})
  assert.equal(await limited.go(),'compact-failed')
  assert.equal(limited.count('turn/start'),0)
  assert.equal(await limited.go(failure(meta,end(limit,'compact',time+3))),'continued')
  assert.equal(limited.count('thread/compact/start'),1)
  const retry = await compactApp(t,{error:limit})
  retry.settings.xingchiFallback = true
  const receiver = app(retry.f)
  assert.equal(await retry.go({}, {deliver:(_,task)=>receiver.go(task)}),'needs-open')
  assert.equal(receiver.queue.length,1)
  assert.equal(retry.count('thread/compact/start'),1)
  assert.equal(retry.count('turn/start'),0)
  assert.equal((await readFile(retry.f.file,'utf8')).includes('官方摘要'),false)
  const transient = await compactApp(t,{error:{message:'HTTP 429 Too Many Requests'}})
  transient.settings.xingchiFallback = true
  assert.equal(await transient.go(),'compact-failed')
})

test('manual progress, user queues, permission changes and stop switches win at each write boundary', async t => {
  const moved = await compactApp(t)
  await appendFile(moved.f.file,input('我接手了'))
  assert.equal(await moved.go(),'continued')
  assert.equal(moved.count('thread/compact/start'),0)
  const pending = await compactApp(t)
  pending.queue.push({id:'user'})
  assert.equal(await pending.go(),'continued')
  assert.equal(pending.count('thread/compact/start'),0)
  const permission = await compactApp(t,{cold:true,permissions:{approvalPolicy:'never'}})
  assert.equal(await permission.go(),'compact-settings')
  assert.equal(permission.count('thread/compact/start'),0)
  const mismatch = await compactApp(t,{route:'pirten/gpt-5.4'})
  mismatch.settings.xingchiFallback = true
  assert.equal(await mismatch.go(),'compact-settings')
  assert.equal(mismatch.count('thread/compact/start'),0)
  for (const after of [({settings})=>{settings.xingchiEnabled=false}, ({queue})=>queue.push({id:'user'}),
      ({thread})=>{thread.modelProvider='openai'}, ({thread})=>{thread.model='pirten/gpt-5.4'},
      ({settings})=>{settings.xingchiProviders=[]}, ({history})=>{history[0].items=[{type:'userMessage'}]},
      ({f})=>appendFile(f.file,input('用户发来了新要求'))]) {
    const s = await compactApp(t,{after})
    assert.equal(await s.go(),'continued')
    assert.equal(s.count('turn/start'),0)
    assert.equal(s.count('thread/queue/add'),0)
  }
})

test('the private client releases its writer before queuing for approval and removes only its own exact message', async t => {
  const s = await compactApp(t,{cold:true})
  assert.equal(await s.go(),'compact-queued')
  assert.equal(s.count('turn/start'),0)
  assert.equal(s.count('thread/resume'),1)
  assert.deepEqual(s.calls.find(c=>c.method==='thread/resume').params,{threadId:source,excludeTurns:true})
  assert.equal(s.queue[0].threadId,source)
  const draft = {...s.queue[0],id:'user',input:[{type:'text',text:'用户修改过'}]}
  s.queue.push(draft)
  await reconcileCompactions(s.f.home,()=>false,async()=>['offline'],s.open)
  assert.deepEqual(s.queue,[draft])
  assert.equal(s.count('thread/queue/delete'),1)
})

test('the exclusive-window path checks permission twice and never puts slash commands in RPC user messages', async t => {
  const s = await compactApp(t,{cold:true})
  const sent = []
  s.settings.deliveryMode = 'auto'
  const action = async (_,job,file,text,allow) => {
    assert.equal(file,s.f.file)
    assert.equal(await allow('ready',42),true)
    assert.equal(await allow('confirm',42),true)
    assert.equal(job.owner,42)
    sent.push(text)
    if (text==='/compact') await s.finish()
    else s.history.unshift({id:'continued',status:'inProgress',items:[{type:'userMessage',content:[{type:'text',text}]}]})
    return 'submitted'
  }
  assert.equal(await s.go({deliveryMode:'auto'}, {held:async()=>true,action}),'compact-resumed')
  assert.deepEqual(sent,['/compact',compactPrompt])
  assert.equal((await json(s.receipt)).continuationTurn,'continued')
  assert.equal(s.count('thread/compact/start')+s.count('turn/start')+s.count('thread/resume'),0)
  const other = await compactApp(t,{cold:true})
  assert.equal(await other.go({}, {held:async()=>true,action:forbidden}),'compact-locked')
  assert.equal(await other.go({deliveryMode:'auto'},{held:async()=>true,action:async()=> 'busy'}),'compact-window')
  assert.equal(existsSync(other.receipt),false)
})
