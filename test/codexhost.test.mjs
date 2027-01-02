import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { branchPrompt, candidate, cleanupReadBrief, expireRetainedBriefs, digest, promptFor } from '../handoff.mjs'
import { createGuard, followUsage } from '../pirten.hooks.mjs'
import { transfer } from '../launch.mjs'

const date = new Date(2026, 11, 29, 11)
const stamp = (+date).toString(16).padStart(12,'0')
const id = stamp.slice(0,8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
const child = id.slice(0,-1) + '2'
const ep = '/backend-api/codex/responses'
const model = 'pirten/gpt-6.3-astra'
const row = {session:id, native_session:id, agent:'codex', t:date.toISOString(), ms:0, ep, provider:'pirten',
  req:model, model:'gpt-6.3-astra', status:400, upstream_status:400, client_ip:'127.0.0.1'}
const request = {id, model, provider:'pirten', ended:+date, target:'codexhost'}
const limit = 'pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响） (HTTP 400, invalid_request_error)'
const cap = '当前会话上下文已接近 250K 上限，请直接新开一个会话继续'
const compactError = 'pirten: 本站不支持上下文压缩，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）'
const compactRow = {...row,kind:'compact',err:compactError}
const compactRequest = {...request,kind:'compact'}
const event = (type, payload) => JSON.stringify({timestamp:date, type, payload}) + '\n'
const msg = text => event('response_item',{type:'message', role:'user', content:[{type:'input_text',text}]})
const stop = message => event('event_msg',{type:'task_complete',turn_id:'t1',error:{message}})
const compactStop = stop('Error running remote compact task: '+JSON.stringify({
  error:{code:'invalid_request_error',message:'compaction: summary request 400 Bad Request: '+compactError},status:400}))
const flag = (args, key) => args[args.indexOf(key)+1]
const objective = '完成示例检查，保留用户现有文件'
const goalStart = event('event_msg',{type:'task_started',turn_id:'t1',turn_attribution:{turn_trigger:'goal'}})
const goalRecord = (owner,status='active') => event('event_msg',{type:'thread_goal_updated',threadId:owner,
  goal:{threadId:owner,status,objective,tokenBudget:200,tokensUsed:170,timeUsedSeconds:83}})
const internal = tag => msg('<codex_internal_context source="'+tag+'">\ninternal goal metadata\n</codex_internal_context>')

async function fixture(t) {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pirten-codexhost-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  const cwd = path.join(home, '中文 项目; 保留')
  const dir = path.join(home,'sessions','2026','12','29')
  await mkdir(cwd)
  await mkdir(dir,{recursive:true})
  const file = path.join(dir,'rollout-demo-'+id+'.jsonl')
  const meta = {id, cwd, originator:'codexhost_identity_reader',source:'vscode',model_provider:'openai'}
  const turn = {turn_id:'t1',cwd,model,effort:'max',sandbox_policy:{type:'danger-full-access'},approval_policy:'never'}
  const log = event('session_meta',meta) + event('event_msg',{type:'task_started',turn_id:'t1'}) +
    event('turn_context',turn) + msg('# AGENTS.md instructions\n\n<INSTRUCTIONS>old rules') +
    msg('保留已有修改，不要推送') + event('response_item',{type:'custom_tool_call_output',output:'secret tool result'})
  const saved = path.join(home,'pirten-handoff',id,'brief.json')
  await writeFile(file, log + stop(limit))
  return {home,cwd,dir,file,meta,turn,log,saved}
}

test('手动接续只列出已选供应商的未接手失败轮次，核对新活动、目标、暂停和交接锁',async t=>{
  const {manualCandidates}=await import('../manual.mjs')
  const {home,file,log,saved}=await fixture(t),usage=path.join(home,'usage.jsonl')
  const settings={providers:new Set(['pirten']),enabled:true,desktop:true,stopOnRejection:true}
  const read=(patch={},now=+date+3600000)=>manualCandidates(home,usage,{...settings,...patch},now)
  const put=patch=>writeFile(usage,JSON.stringify({...row,err:limit,...patch})+'\n')
  await put({})
  const hits=await read();assert.equal(hits.length,1)
  const {choice}=hits[0]
  assert.equal(choice.client,'codexhost');assert.equal(choice.suffix,id.slice(-6));assert.match(choice.key,/^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(choice).includes(home));assert.doesNotMatch(JSON.stringify(choice),/secret|已有修改|已达/)
  for(const change of [{enabled:false},{providers:new Set(['other'])},{resumeAfterStop:+date+1}]) assert.deepEqual(await read(change),[])
  assert.deepEqual(await read({},+date+86400001),[])
  for(const patch of [{kind:'collab_spawn'},{kind:'memory_consolidation'},{status:429},{err:'检测到敏感违规内容'},{agent:'belay'}]) {
    await put(patch);assert.deepEqual(await read(),[])
  }
  await put({});await appendFile(file,msg('手动继续了'));assert.deepEqual(await read(),[])
  await writeFile(file,log+goalRecord(id)+stop(limit));assert.deepEqual(await read(),[])
  await writeFile(file,log+stop(limit));await mkdir(path.dirname(saved),{recursive:true})
  await writeFile(path.join(path.dirname(saved),'launch.lock'),'123');assert.deepEqual(await read(),[])
})

test('手动补接校验选中的轮次，重载和双击只调度一次，过期操作不派发',async t=>{
  const {manualCandidates,claimManual}=await import('../manual.mjs')
  const {home,file}=await fixture(t),usage=path.join(home,'usage.jsonl'),now=+date+600000
  const settings={providers:new Set(['pirten']),enabled:true,desktop:true,stopOnRejection:true}
  await writeFile(usage,JSON.stringify({...row,err:limit})+'\n')
  const [{choice}]=await manualCandidates(home,usage,settings,now)
  const action={key:choice.key,at:now}
  const claim=async(patch={},time=now)=>claimManual(home,usage,settings,{...action,...patch},time)
  assert.equal((await claim({},now+180000)).status,'expired')
  assert.equal((await claim({key:'b'.repeat(64)})).status,'changed')
  const both=await Promise.all([claim(),claim()]);assert.equal(both.filter(x=>x.request).length,1)
  const won=both.find(x=>x.request);assert.equal(won.request.id,id);assert.equal(won.request.manualTurn,'t1')
  await won.finish('codexhost-started');assert.equal((await claim()).status,'started')
  await appendFile(file,msg('已接手'));assert.equal((await claim({at:now+1},now+2)).status,'changed')
})

async function goalFixture(t,{sourceStatus='blocked',trigger=true,sourceObjective=objective,enabled=true}={}){
  const data=await fixture(t)
  const {home,cwd,file,meta,turn,saved}=data
  const begin=trigger?goalStart:event('event_msg',{type:'task_started',turn_id:'t1'})
  await writeFile(file,event('session_meta',meta)+internal('user_goal')+goalRecord(id)+begin+
    event('turn_context',turn)+(trigger?internal('goal'):msg('普通消息'))+stop(limit))
  const state={source:sourceStatus?{objective:sourceObjective,status:sourceStatus}:null,reader:null,queued:false,active:true}
  const actions=[]
  const client={
    async queueEmpty(tid){return !state.queued},
    async getGoal(tid){return tid===id?state.source:state.reader},
    async createGoal(tid,text){
      actions.push(['create',tid,text])
      if(state.timeout)throw new Error('unknown outcome')
      const created={status:'active',objective:text}
      if(!state.lost)state.reader=created
      return created
    },
    async archive(tid){actions.push(['archive',tid])},
    async confirmed(tid){return tid===id}
  }
  const channel=async()=>client
  const run=async args=>{
    const source=args[2]===id
    const status=source?'failed':state.readerStatus||'completed'
    return {harnessId:'codex',threadId:source?id:child,cwd,status,pendingQuestions:[],
      turn:{turnId:source?'t1':state.readerTurn||'delivered',status}}
  }
  let ticket,brief
  const invoke=()=>transfer(home,{...request,continueGoal:enabled,onHandoff:v=>{ticket=v}},
    async (_turn,b,_saved,opts)=>{
      brief=b
      assert.equal(opts.claimTab(),true)
      opts.onHandoff(child,'delivered')
      return 'codexhost-started'
    },channel)
  return {...data,state,actions,channel,run,invoke,getTicket:()=>ticket,getBrief:()=>brief}
}

test('a native goal stopped by the provider can hand off without normal user messages, counters or internal prompts',async t=>{
  const data=await goalFixture(t)
  assert.equal(await data.invoke(),'codexhost-started')
  const brief=JSON.parse(await readFile(data.saved,'utf8'))
  assert.equal(brief.goalHandoff,true)
  assert.deepEqual(brief.user,[])
  assert.doesNotMatch(JSON.stringify(brief),/internal goal metadata|tokenBudget|tokensUsed|timeUsedSeconds|完成示例检查/)
  assert.equal(data.getTicket().goal.objective,objective)
  assert.deepEqual(data.actions,[])
  assert.match(promptFor(id,data.saved,true,undefined,'接续原会话'),/只读取.*不要执行/)
  const reader=path.join(data.dir,'rollout-demo-'+child+'.jsonl')
  await writeFile(reader,event('session_meta',{...data.meta,id:child})+event('turn_context',{turn_id:'delivered'})+
    msg(promptFor(id,data.saved,true,undefined,'接续原会话'))+event('response_item',{type:'custom_tool_call_output',output:await readFile(data.saved,'utf8')})+
    event('token_usage_record',{thread_id:child,turn_id:'delivered'}))
  const receipts=[]
  assert.equal(await cleanupReadBrief(data.home,child,'codexhost',r=>receipts.push(r),0),'removed')
  assert.equal(receipts[0].readerTurn,'delivered')
  assert.equal(await data.invoke(),'duplicate')
})

test('ordinary messages mentioning a goal stay ordinary even with native handoff enabled',async t=>{
  for (const unavailable of [false,true]) {
    const {home,file,log}=await fixture(t)
    await writeFile(file,log+msg('说明一下 /goal 的用法')+stop(limit))
    const connect=async()=>{
      if(unavailable)throw new Error('offline')
      return {getGoal:async()=>null}
    }
    assert.equal(await transfer(home,{...request,continueGoal:true},(_turn,brief,_file,options)=>{
      assert.equal(brief.goalHandoff,undefined)
      assert.equal(brief.user.at(-1).text,'说明一下 /goal 的用法')
      options.claimTab()
      return 'codexhost-started'
    },connect),'codexhost-started')
  }
})

test('paused, unrelated blocks, completed, removed, changed and disabled goals do not auto-resume',async t=>{
  for(const options of [{sourceStatus:'paused'},{sourceStatus:'complete'},{sourceStatus:'budgetLimited'},
    {sourceStatus:'usageLimited'},{sourceStatus:null},{sourceObjective:'changed'},{enabled:false},{trigger:false}]){
    const data=await goalFixture(t,options)
    assert.equal(await data.invoke(),'codexhost-goal-stopped',JSON.stringify(options))
    assert.equal(data.getTicket(),undefined)
    await assert.rejects(stat(data.saved),{code:'ENOENT'})
  }
})

test('native goal transfer rechecks both threads, creates once, reads back, then optionally archives',async t=>{
  const {finishHandoff}=await import('../codexhost.mjs')
  for(const mode of ['archive','no-archive','existing','paused','queued','changed','resume','timeout','lost','inactive','reader-failed','first-request-failed','user-instead']){
    const data=await goalFixture(t,{sourceStatus:mode==='archive'?'active':'blocked'})
    assert.equal(await data.invoke(),'codexhost-started')
    const {state,home,actions,channel,run,file}=data
    const receiver=path.join(data.dir,'rollout-demo-'+child+'.jsonl')
    const readerStart=event('session_meta',{...data.meta,id:child})+
      event('turn_context',{turn_id:'delivered'})+event('event_msg',{type:'task_complete',turn_id:'delivered'})
    await writeFile(receiver,readerStart)
    const client=await channel()
    const createGoal=client.createGoal
    client.createGoal=async (...args)=>{
      const reply=await createGoal(...args)
      state.readerTurn='new-turn'
      state.readerStatus='running'
      const turn_id=state.readerTurn
      await appendFile(receiver,event('event_msg',{type:'task_started',turn_id,
        turn_attribution:{turn_trigger:mode==='user-instead'?'queue':'goal'}})+
        (mode==='first-request-failed'?event('event_msg',{type:'task_complete',turn_id,error:{message:limit}}):
          event('token_usage_record',{thread_id:child,turn_id})))
      return reply
    }
    if(mode==='existing')state.reader={objective:'other',status:'active'}
    if(mode==='paused')state.source.status='paused'
    if(mode==='queued')state.queued=true
    if(mode==='changed')state.source.objective='another goal'
    if(mode==='resume')await appendFile(file,msg('user continued'))
    if(mode==='inactive')state.active=false
    if(mode==='reader-failed')state.readerStatus='failed'
    state.timeout=mode==='timeout'
    state.lost=mode==='lost'
    const result=await finishHandoff(home,{...data.getTicket(),archive:mode!=='no-archive'},()=>state.active,run,channel)
    const create=['create',child,objective]
    if(mode==='archive'){
      assert.equal(result,'codexhost-archived')
      assert.deepEqual(actions,[create,['archive',id]])
    }else if(['first-request-failed','user-instead'].includes(mode)){
      assert.equal(result,'archive-skipped')
      assert.deepEqual(actions,[create])
    }else if(mode==='no-archive'){
      assert.equal(result,'codexhost-goal-restored')
      assert.deepEqual(actions,[create])
    }else if(['timeout','lost'].includes(mode)){
      assert.equal(result,'codexhost-goal-unconfirmed')
      assert.deepEqual(actions,[create])
    }else{
      assert.equal(result,'codexhost-goal-stopped',mode)
      assert.deepEqual(actions,[])
    }
  }
})

test('a restored goal cannot open another chat on immediate failure, but can after a real model response',async t=>{
  const data=await goalFixture(t)
  assert.equal(await data.invoke(),'codexhost-started')
  const {home,saved,dir,meta,turn,channel}=data
  const reader=path.join(dir,'rollout-demo-'+child+'.jsonl')
  const receipt=event('session_meta',{...meta,id:child})+event('turn_context',{turn_id:'delivery'})+
    msg(promptFor(id,saved,true,undefined,'接续原会话'))+event('response_item',{type:'custom_tool_call_output',output:await readFile(saved,'utf8')})+
    event('token_usage_record',{thread_id:child,turn_id:'delivery'})
  await writeFile(reader,receipt)
  assert.equal(await cleanupReadBrief(home,child,'codexhost',undefined,0),'removed')
  const first=receipt+internal('user_goal')+goalRecord(child)+goalStart+event('turn_context',turn)+internal('goal')
  data.state.reader={status:'blocked',objective}
  const retry=()=>transfer(home,{...request,id:child,continueGoal:true},(_t,brief,_s,opts)=>{
    assert.equal(brief.goalHandoff,true)
    assert.deepEqual(brief.user,[])
    opts.claimTab()
    return 'codexhost-started'
  },channel)
  await writeFile(reader,first+stop(limit))
  assert.equal(await retry(),'skipped')
  await writeFile(reader,first+event('token_usage_record',{thread_id:child,turn_id:'t1'})+stop(limit))
  assert.equal(await retry(),'codexhost-started')
})

test('Mac watches new Responses failures, excluding background work, other providers and old rows', async t => {
  const {home} = await fixture(t)
  const usage = path.join(home,'usage.jsonl')
  await writeFile(usage,JSON.stringify(row)+'\n')
  const found = []
  const read = followUsage(usage, hit => found.push(hit), undefined, 'codexhost')
  for (const change of [{kind:'composer_predictions'},{kind:'memory_consolidation'},{status:429},
    {ep:ep+'/compact'},{provider:'other'},{client_ip:'192.0.2.99'},{native_session:child},{}]) {
    await appendFile(usage,JSON.stringify({...row,...change})+'\n')
  }
  await read(+date,new Set(['pirten']))
  assert.deepEqual(found,[request])
  // Codex Desktop uses the same endpoint on Windows, without a Mac target.
  assert.equal(candidate(row,+date,'pirten')?.id,id)
  assert.deepEqual(candidate({...row,ep:'/v1/responses'},+date,'pirten','codexhost'),request)
})

test('only an explicit unsupported compression refusal from the selected local Mac route is a compact candidate',async t=>{
  const {home}=await fixture(t)
  const usage=path.join(home,'usage.jsonl')
  await writeFile(usage,JSON.stringify(compactRow)+'\n')
  const found=[]
  const read=followUsage(usage,hit=>found.push(hit),undefined,'codexhost')
  for(const change of [{err:''},{err:'本站不支持上下文压缩'},{err:'普通请求错误，请直接新开一个会话继续'},
    {kind:'composer_predictions'},{kind:'memory_consolidation'},{status:200},{upstream_status:503},
    {provider:'other'},{client_ip:'10.1.1.1'},{native_session:child},{ep:ep+'/predict'},{}]){
    await appendFile(usage,JSON.stringify({...compactRow,...change})+'\n')
  }
  await read(+date,new Set(['pirten']))
  assert.deepEqual(found,[compactRequest])
  assert.equal(candidate({...compactRow,ep:'/v1/responses'},+date,'pirten','cli'),undefined)
  assert.equal(candidate(compactRow,+date+61000,'pirten','codexhost'),undefined)
})

test('a compact failure needs the matching terminal error and cannot start again after new activity',async t=>{
  const {home,file,log}=await fixture(t)
  const noLaunch=()=>assert.fail('unexpected launch')
  for(const suffix of [stop(limit),stop('Error running remote compact task: network timeout'),
    compactStop+event('event_msg',{type:'task_started',turn_id:'next'}),compactStop+msg('already continued')]){
    await writeFile(file,log+suffix)
    assert.equal(await transfer(home,compactRequest,noLaunch),'skipped')
  }
  await writeFile(file,log+compactStop)
  assert.equal(await transfer(home,request,noLaunch),'skipped')
  assert.equal(await transfer(home,{...compactRequest,ended:+date-11000},noLaunch),'skipped')
  assert.equal(await transfer(home,compactRequest,async (_turn,brief,_saved,opts)=>{
    assert.equal(brief.source,id)
    assert.ok(opts.claimTab())
    return 'codexhost-started'
  }),'codexhost-started')
  assert.equal(await transfer(home,compactRequest,noLaunch),'duplicate')
})

test('a previously handed-off conversation can hand off again on compact and carry its latest request',async t=>{
  const {home,dir,meta,turn,saved}=await fixture(t)
  assert.equal(await transfer(home,request,(_t,_b,_p,options)=>{options.claimTab();return 'launched'}),'launched')
  const receiver=path.join(dir,'rollout-demo-'+child+'.jsonl')
  const body=await readFile(saved,'utf8')
  await writeFile(receiver,event('session_meta',{...meta,id:child})+msg(branchPrompt)+msg(promptFor(id,saved,false,undefined,'接续原会话'))+
    event('response_item',{type:'custom_tool_call_output',output:body})+event('token_usage_record',{}))
  assert.equal(await cleanupReadBrief(home,child,'codexhost',undefined,0),'removed')
  await appendFile(receiver,event('event_msg',{type:'task_started',turn_id:'t1'})+event('turn_context',turn)+
    msg('只写计划，等我审核')+compactStop)
  const result=await transfer(home,{...compactRequest,id:child},(_turn,brief,_file,opts)=>{
    assert.equal(brief.source,child)
    assert.equal(brief.parent,id)
    assert.deepEqual(brief.user.map(u=>u.text),['保留已有修改，不要推送','只写计划，等我审核'])
    assert.ok(opts.claimTab())
    return 'codexhost-started'
  })
  assert.equal(result,'codexhost-started')
})

test('host-specific checks reject CLI, unrelated editors, newer turns, restricted work and errors without a limit', async t => {
  const {home, file, log} = await fixture(t)
  const noLaunch = () => assert.fail('unexpected handoff')
  for (const text of [log.replace('codexhost_identity_reader','other')+stop(limit),
    log.replace('vscode','cli')+stop(limit), log.replace('openai','unknown')+stop(limit),
    log.replace('"source":"vscode"', '"source":"vscode","thread_source":"subagent"')+stop(limit),
    log.replace(model,'other/gpt-6.3-astra')+stop(limit),
    log.replace('danger-full-access','workspace-write')+stop(limit), log.replace('never','on-request')+stop(limit),
    log+stop('invalid request'),log+stop(limit)+event('event_msg',{type:'task_started',turn_id:'t2'}),
    log+stop(limit)+event('event_msg',{type:'turn_aborted'}),
    log.replace('保留已有修改，不要推送',branchPrompt)+stop(limit)]) {
    await writeFile(file,text)
    assert.equal(await transfer(home,request,noLaunch),'skipped')
  }
})

test('Mac recognizes either limit and saves only a local handoff with source restrictions', async t => {
  for (const message of [limit,cap]) {
    const {home,file,log,saved} = await fixture(t)
    await writeFile(file,log+stop(message))
    const invoke = () => transfer(home,request,async (turn,brief,filename,options) => {
      assert.equal(filename,saved)
      assert.equal(brief.user.length,1)
      assert.equal(brief.user[0].text,'保留已有修改，不要推送')
      assert.doesNotMatch(await readFile(saved,'utf8'),/old rules|secret tool result/)
      if (process.platform !== 'win32') assert.equal((await stat(saved)).mode & 0o777,0o600)
      assert.equal(options.claimTab(),true)
      return 'codexhost-started'
    })
    assert.deepEqual((await Promise.all([invoke(),invoke()])).sort(),['codexhost-started','duplicate'])
    assert.equal(await invoke(),'duplicate')
  }
})

test('Mac cleanup needs a full matching brief and a subsequent model response', async t => {
  const {home,cwd,dir,meta,saved} = await fixture(t)
  assert.equal(await transfer(home,request,()=>'launched'),'launched')
  const receiver = path.join(dir,'rollout-demo-'+child+'.jsonl')
  const body = await readFile(saved,'utf8')
  await writeFile(receiver,event('session_meta',{...meta,id:child})+msg(branchPrompt)+msg(promptFor(id,saved,false,undefined,'接续原会话'))+
    event('response_item',{type:'custom_tool_call_output',output:body}))
  assert.equal(await cleanupReadBrief(home,child,'codexhost'),'waiting')
  await appendFile(receiver,event('token_usage_record',{}))
  assert.equal(await cleanupReadBrief(home,child,'codexhost',undefined,0),'removed')
  await assert.rejects(stat(saved),{code:'ENOENT'})
  assert.equal(JSON.parse(body).cwd,cwd)
})

// A local stand-in for the only external side effect, creating/sending a real CodexHost turn.
async function hostFixture(t, changes = {}) {
  const data = await fixture(t)
  const {cwd,home} = data
  const calls = []
  const source = {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
  const started = {threadId:child,parentThreadId:'client:local-cli',harnessId:'codex',turnId:'t2',cwd,status:'running'}
  const result = {threadId:child,harnessId:'codex',cwd,status:'completed',turn:{turnId:'t2',status:'completed'},
    pendingQuestions:[],totalTurns:1,turns:[{turnNumber:1,turnId:'t2',status:'completed',messages:[
      {role:'user',text:branchPrompt},{role:'agent',text:'main'}]}]}
  const run = async args => {
    calls.push(args)
    switch (args.slice(0,2).join(' ')) {
      case 'thread read': return {...source,...changes.source}
      case 'thread list':
        assert.equal(flag(args,'--ref'),'codex://threads/'+id)
        return {threads:changes.references||[],nextCursor:null}
      case 'delegate start':
        if (changes.uncertain) throw new Error('timeout')
        if (changes.startError) throw changes.startError
        return {...started,...changes.started}
      case 'thread wait':
        await changes.duringWait?.(data)
        return {...result,...changes.result}
      case 'thread send':
        if (changes.sendError) throw changes.sendError
        return {threadId:child,harnessId:'codex',turnId:'t3',status:'running'}
      default: assert.fail('unexpected host operation')
    }
  }
  const invoke = async (askBranch=false,onHandoff) => {
    const { launchCodexHost } = await import('../codexhost.mjs')
    return transfer(home,{...request,askBranch,onHandoff,manualTurn:changes.manualTurn,followHost:changes.followHost},(...args) => launchCodexHost(...args,run),changes.connect)
  }
  return {...data,calls,invoke}
}

test('CodexHost 在交接消息确认后才跳转，导航故障不重复发送也不丢失归档回执',async t=>{
  for(const mode of ['no-branch','success','uncertain','branch-failed','send-failed','navigation-failed']) {
    const events=[],receipts=[]
    const {invoke,calls}=await hostFixture(t,{
      uncertain:mode==='uncertain',result:mode==='branch-failed'?{status:'failed'}:{},
      sendError:mode==='send-failed'?new Error('timeout'):undefined,
      followHost:async (source,reader)=>{
        events.push([source,reader,calls.at(-1)[1]])
        if (mode==='navigation-failed') throw new Error('offline')
      }
    })
    const status=await invoke(mode!=='no-branch',ticket=>receipts.push(ticket))
    const done=['no-branch','success','navigation-failed'].includes(mode)
    assert.equal(status==='codexhost-started',done,mode)
    assert.deepEqual(events,done?[[id,child,mode==='no-branch'?'start':'send']]:[],mode)
    assert.equal(receipts.length,done?1:0,mode)
    assert.equal(calls.filter(c=>c[1]==='start').length,1)
  }
})

test('手动补接复用只查分支的唯一 Host 会话，核实双方后只发送一次',async t=>{
  const {manualCandidates}=await import('../manual.mjs')
  const {notify}=await import('../runtime.mjs')
  for(const mode of ['ok','uncertain','duplicate','new-work','queue','goal','multiple','takeover','wrong-model','sent','group','no-meta','later-input']) {
    const data=await hostFixture(t,{result:{status:'failed'}})
    const {home,file,saved,meta,cwd,dir,turn}=data
    assert.equal(await data.invoke(true),'codexhost-branch-stopped')
    await notify(home,id,mode==='sent'?'handoff-unconfirmed':'handoff-stopped',{surface:'codexhost',event:+date})
    const receiver=path.join(dir,'rollout-demo-'+child+'.jsonl'),usage=path.join(home,'usage.jsonl')
    await writeFile(usage,JSON.stringify({...row,err:limit})+'\n')
    await writeFile(receiver,(mode==='no-meta'?'':event('session_meta',{...meta,id:child}))+event('event_msg',{type:'task_started',turn_id:'t2'})+
      event('turn_context',{...turn,model:mode==='wrong-model'?'pirten/other':model,turn_id:'t2'})+msg(branchPrompt)+
      event('event_msg',{type:'task_complete',turn_id:'t2'})+(mode==='later-input'?msg('我自己处理'):''))
    const refs=['codex://threads/'+id],title=flag(data.calls.find(args=>args.includes('--task-name')),'--task-name')
    assert.equal(title,'接续原会话')
    const target={threadId:child,harnessId:'codex',cwd,title,refs,status:'completed',turn:{turnId:'t2',status:'completed'},pendingQuestions:[]}
    const calls=[],tickets=[]
    const run=async args=>{
      if(args[0]==='group')return {rooms:mode==='group'&&args.at(-1)===child?[{}]:[]}
      if(args[1]==='list')return {threads:mode==='multiple'?[target,target]:[target],nextCursor:null}
      if(args[1]==='read')return args[2]===id?{...target,threadId:id,status:'failed',turn:{turnId:'t1',status:'failed'}}:target
      if(args[1]==='wait')return {...target,totalTurns:mode==='takeover'?2:1,turns:[{turnNumber:1,turnId:'t2',status:'completed',
        messages:[{role:'user',text:branchPrompt},{role:'agent',text:'main'}]}]}
      calls.push(args)
      if(mode==='uncertain')throw Error('no response')
      return {threadId:child,harnessId:'codex',turnId:'sent'}
    }
    const settings={enabled:true,providers:new Set(['pirten']),askBranch:true}
    const candidates=()=>manualCandidates(home,usage,settings,+date+3600000,run)
    const [match]=await candidates()
    if(['sent','multiple','wrong-model','no-meta','later-input'].includes(mode)){assert.equal(match,undefined,mode);continue}
    assert.equal(match?.choice.reuse,true,mode)
    const connect=async()=>({queueEmpty:async key=>key!==child||mode!=='queue',getGoal:async key=>key===child&&mode==='goal'?{status:'active'}:null})
    const invoke=()=>transfer(home,{...match.request,askBranch:true,onHandoff:r=>tickets.push(r)},undefined,connect,undefined,undefined,{runHost:run})
    if(mode==='new-work')await appendFile(file,msg('我已接手'))
    const results=await Promise.all(mode==='duplicate'?[invoke(),invoke()]:[invoke()])
    const sent=['ok','uncertain','duplicate'].includes(mode)
    assert.equal(calls.length,sent?1:0,mode)
    if(!sent)continue
    assert.deepEqual(calls[0].slice(0,3),['thread','send',child])
    assert.equal(flag(calls[0],'--message'),promptFor(id,saved,false,undefined,title))
    assert.equal(tickets.length,mode==='uncertain'?0:1)
    if(tickets.length)assert.equal(tickets[0].readerTurn,'sent')
    assert.ok(results.includes(mode==='uncertain'?'codexhost-unconfirmed':'codexhost-started'))
    assert.deepEqual(await candidates(),[])
    await invoke();assert.equal(calls.length,1)
  }
})

test('CodexHost 手动接续核实同轮、无排队、无目标、无问题且没有其他接手会话',async t=>{
  for(const mode of ['different','queue','goal','question','reference','offline','ok']) {
    const {invoke,calls}=await hostFixture(t,{
      manualTurn:mode==='different'?'t2':'t1',
      connect:async()=>({queueEmpty:async()=>mode!=='queue',getGoal:async()=>{
        if(mode==='offline')throw Error('unavailable')
        return mode==='goal'?{status:'active'}:null
      }}),
      source:{pendingQuestions:mode==='question'?[{}]:[]},references:mode==='reference'?[{threadId:child}]:[]
    })
    const result=await invoke(true)
    assert.equal(result,mode==='ok'?'codexhost-started':mode==='reference'?'duplicate':mode==='offline'?'codexhost-unavailable':'session-changed',mode)
    assert.deepEqual(calls.filter(c=>c[1]==='start'||c[1]==='send').map(c=>c[1]),mode==='ok'?['start','send']:[],mode)
  }
})

test('an external launch references the failed thread without requiring it to have an active parent runtime', async t => {
  const {invoke,calls,cwd,saved} = await hostFixture(t)
  assert.equal(await invoke(),'codexhost-started')
  assert.deepEqual(calls.map(a=>a[1]),['read','start'])
  const start = calls[1]
  assert.equal(start.includes('--parent-thread'),false)
  assert.equal(flag(start,'--ref'),'codex://threads/'+id)
  assert.equal(flag(start,'--harness'),'codex')
  assert.equal(flag(start,'--cwd'),cwd)
  assert.equal(flag(start,'--model'),model)
  assert.equal(flag(start,'--thinking'),'max')
  assert.equal(flag(start,'--watch'),'false')
  assert.ok(flag(start,'--request-id').includes(id))
  assert.equal(flag(start,'--task'),promptFor(id,saved,false,undefined,'接续原会话'))
  assert.doesNotMatch(start.join(' '),/不要推送|secret tool result/)
  assert.equal(await invoke(),'duplicate')
})

async function accepted(t, branch = false, extra = '') {
  const data = await hostFixture(t)
  if (extra) await writeFile(data.file,data.log+extra+stop(limit))
  const tickets = []
  assert.equal(await data.invoke(branch, ticket => tickets.push(ticket)),'codexhost-started')
  assert.equal(tickets.length,1)
  const ticket = tickets[0]
  const readerTurn = branch ? 't3' : 't2'
  assert.deepEqual([ticket.source,ticket.sourceTurn,ticket.reader,ticket.readerTurn],[id,'t1',child,readerTurn])
  const {dir,saved,meta} = data
  const receiver = path.join(dir,'rollout-demo-'+child+'.jsonl')
  const body = await readFile(saved,'utf8')
  const prefix = event('session_meta',{...meta,id:child}) + (branch ? msg(branchPrompt) : '') +
    event('turn_context',{turn_id:readerTurn}) + msg(promptFor(id,saved,false,undefined,'接续原会话'))
  const read = event('response_item',{type:'custom_tool_call_output',output:body})
  const usage = event('token_usage_record',{thread_id:child,turn_id:readerTurn})
  return {...data,ticket,readerTurn,receiver,prefix,read,usage}
}

test('only the actual handoff turn can authorize archive, after the full brief and next response',async t => {
  for(const branch of [true,false]){
    const {home,receiver,prefix,read,usage,ticket,saved} = await accepted(t,branch)
    const receipts = []
    const clean = () => cleanupReadBrief(home,child,'codexhost',async receipt => {
      await assert.rejects(stat(saved),{code:'ENOENT'})
      receipts.push(receipt)
    },0)
    await writeFile(receiver,prefix+usage)
    assert.equal(await clean(),'waiting')
    await appendFile(receiver,read)
    assert.equal(await clean(),'waiting')
    assert.deepEqual(receipts,[])
    await appendFile(receiver,usage)
    assert.equal(await clean(),'removed')
    assert.equal(await clean(),'absent')
    assert.deepEqual(receipts,[{source:id,reader:child,readerTurn:ticket.readerTurn,cwd:ticket.cwd,sourceBytes:ticket.sourceBytes}])
  }
})

test('retention sends a single receipt immediately and a second read cannot extend the deadline',async t=>{
  const {home,receiver,prefix,read,usage,ticket,saved}=await accepted(t)
  const receipts=[]
  const collect=receipt=>receipts.push(receipt)
  await writeFile(receiver,prefix+read+usage)
  assert.equal(await cleanupReadBrief(home,child,'codexhost',collect,2,+date),'retained')
  assert.equal(receipts.length,1)
  assert.equal(receipts[0].readerTurn,ticket.readerTurn)
  const body=await readFile(saved,'utf8')
  assert.equal(await cleanupReadBrief(home,child,'codexhost',collect,24,+date+3_600_000),'retained')
  assert.equal(receipts.length,1)
  assert.equal(await expireRetainedBriefs(home,+date+7_199_999),0)
  await writeFile(saved,body.replace('"cwd"', '"different"'))
  assert.equal(await expireRetainedBriefs(home,+date+7_200_000),0)
  await writeFile(saved,body)
  assert.equal(await expireRetainedBriefs(home,+date+7_200_000),1)
  await assert.rejects(readFile(saved),{code:'ENOENT'})
})

test('unconfirmed sends, unrelated usage and later turns cannot authorize an archive',async t=>{
  for(const changes of [{uncertain:true},{result:{status:'failed'}},{sendError:new Error('unknown')}]){
    const {invoke} = await hostFixture(t,changes)
    const tickets=[]
    await invoke(true,x=>tickets.push(x))
    assert.deepEqual(tickets,[])
  }
  for(const receipt of [{turn_id:'old',thread_id:child},{turn_id:'t3',thread_id:id},{}]){
    const {home,receiver,prefix,read} = await accepted(t,true)
    await writeFile(receiver,prefix+read+event('token_usage_record',receipt))
    const results=[]
    await cleanupReadBrief(home,child,'codexhost',x=>results.push(x))
    assert.deepEqual(results,[])
  }
})

const commandSessions = text => event('response_item',{type:'message',role:'developer',
  content:[{type:'input_text',text:'<command_sessions>'+text+'</command_sessions>'}]})
const commandDone = (turn='t1',fields={}) => event('event_msg',{type:'item_completed',turn_id:turn,
  item:{type:'CommandExecution',process_id:'17',status:'completed',exit_code:0,aggregated_output:'private data',...fields}})

function hostSettings(cwd, effort, patch={}, owner=id) {
  return event('event_msg',{type:'thread_settings_applied',thread_id:owner,thread_settings:{
    model,cwd,approval_policy:'never',permission_profile:{id:'full'},reasoning_effort:effort,
    collaboration_mode:{mode:'default',settings:{model,reasoning_effort:effort,developer_instructions:null}},...patch}})
}

const posix = {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}

test('CodexHost 分支完成前只调整思考强度仍派发一次，接手回执进入归档', posix, async t=>{
  const data=await hostFixture(t,{duringWait:({file,cwd})=>appendFile(file,hostSettings(cwd,'max'))})
  const {home,file,log,cwd,calls,saved,dir,meta}=data
  await writeFile(file,log+hostSettings(cwd,'persistent')+commandSessions('running 17')+stop(limit))
  let ticket
  assert.equal(await data.invoke(true,x=>{ticket=x}),'codexhost-started')
  assert.equal(calls.filter(a=>a[1]==='send').length,1)
  assert.equal(ticket.sourceBytes,(await stat(file)).size)
  assert.equal(ticket.readerTurn,'t3')
  const receiver=path.join(dir,'rollout-demo-'+child+'.jsonl')
  await writeFile(receiver,event('session_meta',{...meta,id:child})+msg(branchPrompt)+hostSettings(cwd,'max',{},child))
  assert.equal(await cleanupReadBrief(home,child,'codexhost'),'waiting')
  await appendFile(receiver,event('turn_context',{turn_id:'t3'})+msg(flag(calls.at(-1),'--message'))+
    event('response_item',{type:'custom_tool_call_output',output:await readFile(saved,'utf8')})+
    event('token_usage_record',{thread_id:child,turn_id:'t3'}))
  const receipts=[]
  assert.equal(await cleanupReadBrief(home,child,'codexhost',r=>receipts.push(r),0),'removed')
  assert.equal(receipts[0].sourceBytes,ticket.sourceBytes)
  const {archiveQueue}=await import('../mac-guard.mjs')
  const config=path.join(home,'plugins.json')
  await writeFile(config,'{}')
  const queue=archiveQueue(home,config)
  await queue.save({...ticket,archive:true})
  const [resumed]=await queue.pending()
  assert.match(resumed.hostSettingsDigest,/^[a-f0-9]{64}$/)
  await appendFile(file,hostSettings(cwd,'persistent')+commandDone())
  const {archiveOriginal}=await import('../codexhost.mjs')
  const run=async args=>({threadId:args[2],harnessId:'codex',cwd,status:args[2]===id?'failed':'running',pendingQuestions:[],
    turn:args[2]===id?{turnId:'t1',status:'failed'}:{turnId:'t3',status:'running'}})
  const archived=[]
  const channel=async()=>({getGoal:async()=>null,queueEmpty:async()=>true,archive:async tid=>archived.push(tid),confirmed:async()=>true})
  assert.equal(await archiveOriginal(home,resumed,()=>true,run,channel),'codexhost-archived')
  assert.deepEqual(archived,[id])
})

test('CodexHost 不放行其他会话、权限、模型、模式、未知强度和真实用户活动',async t=>{
  for (const change of [cwd=>hostSettings(cwd,'max',{},child),cwd=>hostSettings(cwd,'max',{model:'pirten/other'}),
    cwd=>hostSettings(cwd,'max',{permission_profile:{id:'read-only'}}),cwd=>hostSettings(cwd,'max',{approval_policy:'on-request'}),
    cwd=>hostSettings(cwd,'max',{collaboration_mode:{mode:'plan'}}),cwd=>hostSettings(cwd,'unknown'),
    cwd=>hostSettings(cwd,'max',{reasoning_effort:'high'}),cwd=>hostSettings(cwd,'max')+msg('停止')]) {
    const data=await hostFixture(t,{duringWait:({file,cwd})=>appendFile(file,change(cwd))})
    await writeFile(data.file,data.log+hostSettings(data.cwd,'persistent')+stop(limit))
    assert.equal(await data.invoke(true),'codexhost-branch-stopped')
    assert.ok(!data.calls.some(a=>a[1]==='send'))
  }
})

test('CodexHost 没有后台命令时也核对交接后设置变化和原记录指纹',async t=>{
  const {sourceSnapshot}=await import('../handoff.mjs')
  const {home,file,cwd,log,invoke}=await hostFixture(t)
  const initial=log+hostSettings(cwd,'persistent')+stop(limit)
  await writeFile(file,initial)
  let ticket
  assert.equal(await invoke(false,x=>{ticket=x}),'codexhost-started')
  const valid=hostSettings(cwd,'max')
  for(const [suffix,allowed] of [[valid,true],[valid+msg('继续'),false],[hostSettings(cwd,'max',{cwd:'/tmp'}),false],
    [hostSettings(cwd,'max',{model:'pirten/other'}),false],[valid+commandDone(),false],[valid+goalRecord(id),false]]){
    await writeFile(file,initial+suffix)
    assert.equal(!!await sourceSnapshot(home,ticket,()=>true,true),allowed)
  }
  await writeFile(file,initial.replace('保留已有','移除已有')+valid)
  assert.equal(await sourceSnapshot(home,ticket,()=>true,true),false)
})

test('a handoff may start with running commands, but archival must leave them alone',async t=>{
  const {archiveOriginal}=await import('../codexhost.mjs')
  for(const [marker,extra,suffix,expected] of [
    ['running 17','','',false],['running 17 (in use)','','',false],['running 17 18','',commandDone(),false],
    ['running 17 18','',commandDone()+commandDone('t1',{process_id:18}),true],
    ['running 17 | exited; poll to collect 15','',commandDone(),true],['running 17',commandDone(),'',true],
    ['running 17',commandDone('t1',{status:'failed',exit_code:1}),'',true],
    ['running 17',commandDone('t1',{status:'completed',exit_code:1}),'',false],
    ['running 17',commandSessions('none'),'',true],['exited; poll to collect 17','','',true],
    ['running ???','','',false],['none','',commandDone(),false],['running 17','',commandDone('t1',{process_id:99}),false]
  ]){
    const {home,ticket,cwd,file,readerTurn,saved}=await accepted(t,true,commandSessions(marker)+extra)
    assert.doesNotMatch(await readFile(saved,'utf8'),/command_sessions|runningCommands|private data|sourceDigest/)
    if(suffix)await appendFile(file,suffix)
    const run=async args=>{
      const original=args[2]===id,status=original?'failed':'running'
      return {threadId:args[2],harnessId:'codex',cwd,status,turn:{turnId:original?'t1':readerTurn,status},pendingQuestions:[]}
    }
    const calls=[]
    const channel=async()=>({getGoal:async()=>null,queueEmpty:async()=>true,
      archive:async thread=>calls.push(thread),confirmed:async()=>true})
    const result=await archiveOriginal(home,ticket,()=>true,run,channel)
    assert.equal(result,expected?'codexhost-archived':'archive-skipped',marker)
    assert.deepEqual(calls,expected?[id]:[],marker)
  }
})

test('late successful commands from the failed turn allow archive only with an intact source and no new work',async t=>{
  const {archiveOriginal} = await import('../codexhost.mjs')
  const {home,ticket,cwd,file,readerTurn,saved} = await accepted(t,true,commandSessions('running 17'))
  const before = await readFile(file,'utf8')
  const source = {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
  const reader = {...source,threadId:child,status:'running',turn:{turnId:readerTurn,status:'running'}}
  const done = commandDone
  assert.ok(!Object.hasOwn(JSON.parse(await readFile(saved,'utf8')),'sourceDigest'))
  for(const [mode,suffix] of [['ok',done()],['duplicate',done()+done()],['nonzero',done('t1',{exit_code:1})],
    ['failed',done('t1',{status:'failed'})],['file',done('t1',{type:'FileChange'})],['wrong-turn',done('other')],
    ['new-turn',done()+event('event_msg',{type:'task_started',turn_id:'t2'})],['message',msg('停止')+done()],
    ['partial',done().trimEnd()],['invalid',done()+'{\n'],['rewrite',done()],['queued',done()],
    ['question',done()],['new-goal',done()],['missing-digest',done()],['race',done()]]){
    const prefix = mode==='rewrite'?before.replace('保留','删除'):before
    assert.equal(Buffer.byteLength(prefix),ticket.sourceBytes)
    await writeFile(file,prefix+suffix)
    const calls=[]
    const run=async args=>args[2]===child?reader:{...source,pendingQuestions:mode==='question'?[{}]:[]}
    const channel=async()=>({getGoal:async()=>mode==='new-goal'?{objective,status:'active'}:null,
      queueEmpty:async()=>{if(mode==='race')await appendFile(file,msg('停止'));return mode!=='queued'},
      archive:async thread=>calls.push(thread),confirmed:async()=>true})
    const attempt={...ticket}
    if(mode==='missing-digest')delete attempt.sourceDigest
    const allowed=mode==='ok'
    const result=await archiveOriginal(home,attempt,()=>true,run,channel)
    assert.equal(result,allowed?'codexhost-archived':'archive-skipped',mode)
    assert.deepEqual(calls,allowed?[id]:[],mode)
  }
})

test('deferred archive waits for every known command, including a nonzero exit, and rechecks the source',async t=>{
  const {archiveOriginal} = await import('../codexhost.mjs')
  for (const mode of ['ok','failed','new-message','changed','queue','question','goal','cancel','manual','unknown','partial','timeout']) {
    const {home,ticket,cwd,file,readerTurn} = await accepted(t,true,commandSessions('running 17 18'))
    let checks=0,active=true
    const calls=[]
    const run=async args=>{
      const original=args[2]===id,status=original?'failed':'running'
      return {threadId:args[2],harnessId:'codex',cwd,status,turn:{turnId:original?'t1':readerTurn,status},
        pendingQuestions:original && checks && mode==='question'?[{}]:[]}
    }
    const channel=async()=>({getGoal:async()=>checks&&mode==='goal'?{status:'active',objective}:null,
      queueEmpty:async()=>!(checks&&mode==='queue'),archive:async thread=>{
        calls.push(thread)
        if(mode==='timeout')throw new Error('unknown response')
      },confirmed:async()=>true})
    const last=commandDone('t1',{process_id:18,...(mode==='failed'?{status:'failed',exit_code:1}:{})})
    ticket.waitForCommands=async()=>{
      assert.equal(calls.length,0)
      if(++checks===1) return appendFile(file,commandDone())
      if(checks>3)throw new Error('unexpected retry')
      if(mode==='cancel')active=false
      if(mode==='manual')return rm(file)
      if(mode==='new-message')await appendFile(file,msg('继续'))
      if(mode==='changed')await writeFile(file,(await readFile(file,'utf8')).replace('保留','删除'))
      if(mode==='unknown')return appendFile(file,commandDone('t1',{process_id:99}))
      if(mode==='partial')return appendFile(file,checks===2?last.slice(0,-5):last.slice(-5))
      await appendFile(file,last)
    }
    const result=await archiveOriginal(home,ticket,()=>active,run,channel)
    const allowed=['ok','failed','partial','timeout'].includes(mode)
    assert.equal(result,mode==='timeout'?'archive-unconfirmed':allowed?'codexhost-archived':'archive-skipped',mode)
    assert.deepEqual(calls,allowed?[id]:[],mode)
    assert.equal(checks,mode==='partial'?3:2,mode)
  }
})

test('archive one failed original, verify it, and never retry a mutation with unknown outcome', async t=>{
  const {archiveOriginal} = await import('../codexhost.mjs')
  const {home,ticket,cwd} = await accepted(t,true)
  const source = {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
  const reader = {...source,threadId:child,status:'running',turn:{turnId:'t3',status:'running'}}
  for(const expected of ['codexhost-archived','archive-unconfirmed','timeout']){
    const calls=[]
    const run = async args => args[2]===child ? reader : source
    const channel = async () => ({
      queueEmpty:async thread=>{calls.push(['queue',thread]);return true},
      archive:async thread=>{calls.push(['archive',thread]);if(expected==='timeout')throw new Error('sensitive')},
      confirmed:async thread=>{calls.push(['confirmed',thread]);return expected==='codexhost-archived'}
    })
    assert.equal(await archiveOriginal(home,ticket,()=>true,run,channel),expected==='timeout'?'archive-unconfirmed':expected)
    assert.deepEqual(calls.filter(x=>x[0]==='archive'),[['archive',id]])
    if(expected!=='timeout') assert.deepEqual(calls.at(-1),['confirmed',id])
  }
})

for (const mode of ['enabled','off','late-enabled','disabled','resumed','different-reader','expired','restart',
  'goal-no-archive','goal-disable','goal-archive','goal-disable-archive']) {
  test('Mac watcher archives only a fresh confirmed handoff: '+mode,{timeout:5000},async t=>{
    const withGoal=mode.startsWith('goal-')
    const {home,dir,meta,saved,channel} = withGoal ? await goalFixture(t) : await fixture(t)
    const usage = path.join(home,'usage.jsonl')
    await writeFile(usage,'')
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:+date})
    const launched = Promise.withResolvers()
    const finished = Promise.withResolvers()
    const archiveCalls = []
    const setup = () => createGuard({home,usage,platform:'darwin',connect:channel,
      launch:async (_turn,_brief,_file,opts)=>{
        opts.claimTab()
        opts.onHandoff(mode==='different-reader'?id.slice(0,-1)+'4':child,'assigned')
        launched.resolve()
        return 'codexhost-started'
      },
      finish:async (_home,ticket,active)=>{
        archiveCalls.push([ticket.source,ticket.reader,active(),ticket.goal?.objective,ticket.archive])
        finished.resolve()
        return 'codexhost-archived'
      }})
    let guard=setup()
    const request = (session,archiveOriginal) => guard.onRequest({}, {session,agent:'codex',protocol:'responses',
      options:{providers:['pirten'],archiveOriginal,handoffRetentionHours:0,continueGoal:withGoal && !(session===child && mode==='goal-disable')}})
    const tick=async ms=>{t.mock.timers.tick(ms);await guard.poll()}
    request(id,!['off','late-enabled','goal-no-archive'].includes(mode))
    await appendFile(usage,JSON.stringify(row)+'\n')
    await tick(1000)
    await tick(3000)
    await launched.promise
    if(mode==='restart'){
      guard.onRequest({},{protocol:'responses',options:{enabled:false}})
      guard=setup()
    }
    if(mode==='expired') await tick(21*60*1000)
    if(mode==='resumed')request(id,true)
    request(child,!['off','disabled','goal-no-archive','goal-disable-archive'].includes(mode))
    const receiver = path.join(dir,'rollout-demo-'+child+'.jsonl')
    await writeFile(receiver,event('session_meta',{...meta,id:child})+
      event('turn_context',{turn_id:'assigned'})+msg(promptFor(id,saved,withGoal,undefined,'接续原会话'))+
      event('response_item',{type:'custom_tool_call_output',output:await readFile(saved,'utf8')})+
      event('token_usage_record',{turn_id:'assigned',thread_id:child}))
    const ok=JSON.stringify({...row,session:child,native_session:child,status:200,upstream_status:200})+'\n'
    await appendFile(usage,ok+ok)
    await tick(1000)
    await tick(1500)
    const unlinkDeadline=performance.now()+4000
    while(performance.now()<unlinkDeadline){
      if(!await stat(saved).catch(()=>null))break
      await new Promise(resolve=>setImmediate(resolve))
    }
    await assert.rejects(stat(saved),{code:'ENOENT'})
    await new Promise(resolve=>setImmediate(resolve))
    const expected=mode==='enabled'||(withGoal&&mode!=='goal-disable')
    // unlink can be visible to stat before its completion callback runs.
    if (expected) await finished.promise
    assert.deepEqual(archiveCalls,expected?[[id,child,true,withGoal?objective:undefined,
      mode==='enabled'||mode==='goal-archive']]:[])
    guard.onRequest({},{protocol:'responses',options:{enabled:false}})
  })
}

for (const mode of ['idle','resumed','disabled','stop','manual','changed','unconfirmed']) {
  test('live watcher handles late command exits without another model request: '+mode,{skip: process.platform === 'win32' && 'requires POSIX owner and mode checks', timeout:8000},async t=>{
    const {archiveOriginal}=await import('../codexhost.mjs')
    const {home,dir,meta,cwd,saved,file,log}=await fixture(t)
    const {archiveQueue}=await import('../pirten.hooks.mjs')
    const config=path.join(home,'plugins.json')
    await writeFile(config,'{}')
    const queue=archiveQueue(home,config)
    const queued=Promise.withResolvers()
    await writeFile(file,log+commandSessions('running 17 18')+stop(limit))
    const usage=path.join(home,'usage.jsonl')
    await writeFile(usage,'')
    const launched=Promise.withResolvers(), finished=Promise.withResolvers()
    let polls=0,hostReads=0
    const mutations=[]
    const run=async args=>{
      hostReads++
      const status=args[2]===id?'failed':'running'
      return {threadId:args[2],cwd,harnessId:'codex',status,pendingQuestions:[],
        turn:{turnId:args[2]===id?'t1':'assigned',status}}
    }
    const channel=async()=>({getGoal:async()=>null,queueEmpty:async()=>true,
      archive:async thread=>mutations.push(thread),confirmed:async()=>mode!=='unconfirmed'})
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:+date})
    const guard=createGuard({home,usage,platform:'darwin',connect:channel,
      queue:{...queue,save:async ticket=>{
        const record=await queue.save(ticket)
        queued.resolve(record)
        return record
      }},
      launch:async(_turn,_brief,_file,opts)=>{
        opts.claimTab();opts.onHandoff(child,'assigned');launched.resolve()
        return 'codexhost-started'
      },finish:async (_home,ticket,active)=>{
        const pause=ticket.waitForCommands
        if (pause) ticket.waitForCommands=()=>{polls++;return pause()}
        const result=await archiveOriginal(home,ticket,active,run,channel)
        finished.resolve(result)
        return result
      }})
    const request=(session,options={})=>guard.onRequest({},{session,protocol:'responses',agent:'codex',
      options:{providers:['pirten'],archiveOriginal:true,...options}})
    const tick=async ms=>{t.mock.timers.tick(ms);await guard.poll()}
    // Condition wait with a real-time deadline: a fixed count of
    // setImmediate turns can expire before async file work lands under
    // load, which made this assertion flaky (polls still 0).
    const until=async n=>{
      const deadline=performance.now()+4000
      while(polls<n && performance.now()<deadline)
        await new Promise(resolve=>setImmediate(resolve))
      assert.equal(polls,n,mode)
    }
    request(id)
    await appendFile(usage,JSON.stringify(row)+'\n')
    await tick(1000);await tick(3000);await launched.promise
    request(child)
    await writeFile(path.join(dir,'rollout-demo-'+child+'.jsonl'),event('session_meta',{...meta,id:child})+
      event('turn_context',{turn_id:'assigned'})+msg(promptFor(id,saved,false,undefined,'接续原会话'))+
      event('response_item',{type:'custom_tool_call_output',output:await readFile(saved,'utf8')})+
      event('token_usage_record',{turn_id:'assigned',thread_id:child}))
    const ok=JSON.stringify({...row,session:child,native_session:child,status:200,upstream_status:200})+'\n'
    await appendFile(usage,ok+ok)
    await tick(1000);await tick(1500);await until(1)
    const job=await queued.promise
    assert.deepEqual(await queue.pending(),[job])
    await tick(5000);await until(2)
    await appendFile(file,commandDone())
    await tick(5000);await until(3)
    assert.deepEqual(mutations,[])
    assert.equal(hostReads,1)
    if(mode==='idle')await tick(55*60*1000)
    if(mode==='resumed')request(id)
    if(mode==='disabled')request(child,{archiveOriginal:false})
    if(mode==='stop')request(child,{enabled:false})
    if(mode==='changed')await appendFile(file,msg('先不要继续'))
    if(mode==='manual')await rm(file)
    else await appendFile(file,commandDone('t1',{process_id:'18',status:'failed',exit_code:1}))
    if(mode==='idle')await until(4)
    await tick(5000)
    const result=await finished.promise
    assert.equal(result,mode==='idle'?'codexhost-archived':mode==='unconfirmed'?'archive-unconfirmed':'archive-skipped')
    await tick(10000)
    assert.deepEqual(mutations,['idle','unconfirmed'].includes(mode)?[id]:[])
    const pendingDeadline=performance.now()+4000
    while((await queue.pending()).length && performance.now()<pendingDeadline)
      await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(await queue.pending(),[])
    request(child,{enabled:false})
  })
}

test('a waiting archive can be recovered only from its own receipt and unchanged plugin configuration', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}, async t=>{
  const {archiveQueue}=await import('../pirten.hooks.mjs')
  const {home,ticket,receiver,prefix,read,usage,saved}=await accepted(t,true,commandSessions('running 17'))
  await writeFile(receiver,prefix+read+usage)
  await cleanupReadBrief(home,child,'codexhost')
  const config=path.join(home,'plugins.json')
  await writeFile(config,'{}')
  const queue=archiveQueue(home,config)
  assert.deepEqual(await queue.pending(),[])
  const original={...ticket,archive:true,expires:Infinity,private:'never persist arbitrary values'}
  const job=await queue.save(original)
  const [recovered]=await archiveQueue(home,config).pending()
  assert.equal(recovered.source,id)
  assert.equal(recovered.reader,child)
  assert.deepEqual(recovered.runningCommands,['17'])
  assert.equal(recovered.private,undefined)
  const claims=await Promise.all(Array.from({length:12},()=>archiveQueue(home,config).claim(job)))
  assert.equal(claims.filter(Boolean).length,1)
  assert.equal(await queue.claim(recovered),false)
  assert.deepEqual(await queue.pending(),[])
  await queue.save(original)
  await writeFile(config,'{"changed":true}')
  assert.deepEqual(await archiveQueue(home,config).pending(),[])
  const next=archiveQueue(home,config)
  await next.save(original)
  await writeFile(path.join(path.dirname(saved),'launch.lock'),'{}')
  assert.deepEqual(await next.pending(),[])
})

test('升级后只恢复配置文件仍原样保留的旧版等待记录', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}, async t=>{
  const {archiveQueue}=await import('../pirten.hooks.mjs')
  const {home,ticket,receiver,prefix,read,usage}=await accepted(t,true,commandSessions('running 17'))
  await writeFile(receiver,prefix+read+usage)
  await cleanupReadBrief(home,child,'codexhost')
  const config=path.join(home,'plugins.json'),spec='github:jliushi/magpie-pirten-turn-guard'
  await writeFile(config,JSON.stringify({plugins:[{spec,options:{archiveOriginal:true}}]}))
  const queue=archiveQueue(home,config),info=await stat(config)
  const record=await queue.save({...ticket,archive:true})
  record.version=[info.ino,info.size,info.mtimeMs].join('/')
  await writeFile(path.join(home,'pirten-handoff',id+'.archive-wait.json'),JSON.stringify(record))
  assert.equal(queue.current(record),true)
  assert.equal((await queue.pending())[0]?.source,id)
  await writeFile(config,JSON.stringify({plugins:[{spec,options:{archiveOriginal:false}}]}))
  assert.equal(queue.current(record),false)
  assert.deepEqual(await queue.pending(),[])
})

test('切换只读回看、跳转或手动补接不影响已确认的归档等待，关闭自动归档时撤销等待', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}, async t=>{
  const {archiveQueue}=await import('../pirten.hooks.mjs')
  const {home,ticket,receiver,prefix,read,usage}=await accepted(t,true,commandSessions('running 17'))
  await writeFile(receiver,prefix+read+usage)
  await cleanupReadBrief(home,child,'codexhost')
  const config=path.join(home,'plugins.json')
  const spec='github:jliushi/magpie-pirten-turn-guard'
  const put=options=>writeFile(config,JSON.stringify({plugins:[{spec,options}]}))
  await put({archiveOriginal:true})
  const queue=archiveQueue(home,config)
  await queue.save({...ticket,archive:true})
  await put({archiveOriginal:true,followCodexHost:true})
  assert.equal((await queue.pending()).length,1)
  await put({archiveOriginal:true,historyViewer:true})
  assert.equal((await queue.pending()).length,1)
  await put({archiveOriginal:true,manualHandoff:{key:'b'.repeat(64),at:Date.now()}})
  assert.equal((await queue.pending()).length,1)
  await put({archiveOriginal:false})
  assert.deepEqual(await queue.pending(),[])
})

for (const mode of ['reloaded','source-active','revoked','duplicate','malformed']) {
  test('recover only an authorized, unattended deferred archive: '+mode,{skip: process.platform === 'win32' && 'requires POSIX owner and mode checks', timeout:6000},async t=>{
    const {archiveQueue}=await import('../pirten.hooks.mjs')
    const {archiveOriginal}=await import('../codexhost.mjs')
    const {home,cwd,ticket,file,receiver,prefix,read,usage}=await accepted(t,true,commandSessions('running 17'))
    await writeFile(receiver,prefix+read+usage)
    const config=path.join(home,'plugins.json'),log=path.join(home,'usage.jsonl')
    await writeFile(config,'{}')
    await writeFile(log,'')
    const queue=archiveQueue(home,config)
    const receipts=[]
    await cleanupReadBrief(home,child,'codexhost',receipt=>receipts.push(receipt))
    assert.equal(receipts[0].readerTurn,ticket.readerTurn)
    const job=await queue.save({...ticket,archive:true})
    if(mode==='malformed'){
      await writeFile(path.join(home,'pirten-handoff',id+'.archive-wait.json'),JSON.stringify({...job,runningCommands:'17'}))
      assert.deepEqual(await queue.pending(),[])
      return
    }
    const calls=[],reads=[]
    const run=async args=>{
      reads.push(args[2])
      return {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
    }
    const channel=async()=>({getGoal:async()=>null,queueEmpty:async()=>true,
      archive:async source=>calls.push(source),confirmed:async()=>true})
    const done=Promise.withResolvers(),waiting=Promise.withResolvers()
    const guard=createGuard({home,usage:log,platform:'darwin',queue:{...queue,
      claim:async record=>{const ok=await queue.claim(record);if(mode==='source-active')done.resolve('cancelled');return ok}},
      finish:async (_home,ticket,active)=>{
        const wait=ticket.waitForCommands
        ticket.waitForCommands=()=>{waiting.resolve();return wait()}
        const result=await archiveOriginal(home,ticket,active,run,channel)
        waiting.resolve();done.resolve(result)
        return result
      }})
    t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:+date})
    guard.onRequest({},{session:mode==='source-active'?id:child,protocol:'responses',
      options:{providers:['pirten'],archiveOriginal:true}})
    if(mode!=='source-active'){
      await waiting.promise
      assert.deepEqual(reads,[],'a previously verified reader may have advanced or been archived')
      assert.deepEqual(calls,[])
      if(mode==='revoked')await writeFile(config,'{"changed":true}')
      if(mode==='duplicate')assert.equal(await queue.claim(job),true)
      await appendFile(file,commandDone())
      t.mock.timers.tick(5000)
    }
    const result=await done.promise
    assert.equal(result,mode==='reloaded'?'codexhost-archived':mode==='source-active'?'cancelled':'archive-skipped')
    assert.deepEqual(calls,mode==='reloaded'?[id]:[])
    assert.deepEqual(await queue.pending(),[])
    guard.onRequest({},{protocol:'responses',options:{enabled:false}})
  })
}

test('new activity, queued input, failed reader, stale IDs, cancellation and unavailable Host leave the original alone',async t=>{
  const {archiveOriginal} = await import('../codexhost.mjs')
  const {home,ticket,cwd,file} = await accepted(t)
  const source = {threadId:id,harnessId:'codex',cwd,status:'failed',turn:{turnId:'t1',status:'failed'},pendingQuestions:[]}
  const reader = {...source,threadId:child,status:'completed',turn:{turnId:'t2',status:'completed'}}
  const calls=[]
  for(const change of [{reader:{status:'failed'}},{reader:{turn:{turnId:'other',status:'completed'}}},
    {reader:{cwd:'/'}},{source:{status:'running'}},{source:{pendingQuestions:[{}]}},
    {source:{turn:{turnId:'new',status:'failed'}}},{source:{harnessId:'other'}},
    {ticket:{reader:id}},{ticket:{sourceBytes:0}},{ticket:{sourceMtime:0}},
    {queued:true},{offline:true},{cancel:true},{append:true}]){
    let active=true
    const run = async args => args[2]===child ? {...reader,...change.reader} : {...source,...change.source}
    const channel = async () => {
      if(change.offline)throw new Error('private error')
      return {queueEmpty:async()=>{
        if(change.cancel)active=false
        if(change.append)await appendFile(file,msg('continued'))
        return !change.queued
      }, archive:async thread=>calls.push(thread)}
    }
    assert.equal(await archiveOriginal(home,{...ticket,...change.ticket},()=>active,run,channel),'archive-skipped')
    assert.deepEqual(calls,[])
  }
})

test('branch query finishes before the one non-interrupting follow-up to the new thread', async t => {
  const {invoke,calls,saved} = await hostFixture(t)
  assert.equal(await invoke(true),'codexhost-started')
  assert.deepEqual(calls.map(a=>a[1]),['read','start','wait','send'])
  assert.equal(flag(calls[1],'--task'),branchPrompt)
  assert.equal(calls[2][2],child)
  assert.equal(calls[3][2],child)
  assert.equal(flag(calls[3],'--message'),promptFor(id,saved,false,undefined,'接续原会话'))
  assert.equal(calls[3].some(v => ['--interrupt','--steer','--mailbox'].includes(v)),false)
})

const openQuestion = {kind:'requestUserInputAsync',turnId:'old',request:{threadId:id,turnId:'old',
  itemId:'call_example',title:'待定事项是否保留？',options:['选项不应自动选中']}}

async function withOldQuestion(t,changes={}) {
  const source = {pendingQuestions:[openQuestion]}
  const connect = async () => ({getGoal:async()=>null,queueEmpty:async()=>true})
  const data = await hostFixture(t,{source,connect,...changes})
  const {file,meta,log} = data
  const old = event('event_msg',{type:'task_started',turn_id:'old'}) + msg('还有另一项工作') +
    event('response_item',{type:'function_call',name:'request_user_input_async',call_id:'call_example',arguments:'private-arguments'}) +
    event('event_msg',{type:'task_complete',turn_id:'old'})
  await writeFile(file, log.replace(event('session_meta',meta),event('session_meta',meta)+old) + stop(limit))
  return data
}

test('a verified older async question travels with a later user turn without answering or archiving it',async t=>{
  for(const branch of [false,true]){
    const {invoke,calls,saved,dir,meta,home,turn} = await withOldQuestion(t)
    const tickets=[]
    assert.equal(await invoke(branch,ticket=>tickets.push(ticket)),'codexhost-started-with-questions')
    assert.deepEqual(calls.map(args=>args[1]),branch?['read','start','wait','read','send']:['read','start'])
    assert.deepEqual(tickets,[])
    const body = await readFile(saved,'utf8')
    assert.deepEqual(JSON.parse(body).pendingQuestions,[openQuestion.request.title])
    assert.doesNotMatch(body,/private-arguments|选项不应|call_example/)
    const prompt = flag(calls.at(-1),branch?'--message':'--task')
    assert.match(prompt,/pendingQuestions.*未答/)
    assert.doesNotMatch(calls.flat().join(' '),/待定事项/)
    assert.equal(await invoke(branch),'duplicate')
    const receiver = path.join(dir,'rollout-demo-'+child+'.jsonl')
    await writeFile(receiver,event('session_meta',{...meta,id:child}) + (branch?msg(branchPrompt):'') +
      event('event_msg',{type:'task_started',turn_id:'t1'}) + event('turn_context',turn) + msg(prompt) +
      event('response_item',{type:'custom_tool_call_output',output:body}) + event('token_usage_record',{}) + stop(limit))
    assert.equal(await cleanupReadBrief(home,child,'codexhost',undefined,0),'removed')
    let carried
    await transfer(home,{...request,id:child},(_turn,brief)=>{carried=brief.pendingQuestions})
    assert.deepEqual(carried,[openQuestion.request.title])
  }
})

test('current, blocking, mismatched or unverified questions, goals and queued input still stop handoff',async t=>{
  const q = openQuestion
  const changed = fields=>({...q,request:{...q.request,...fields}})
  for(const questions of [[{...q,kind:'requestUserInput'}],[{...q,kind:'approval'}],
    [{...changed({turnId:'t1'}),turnId:'t1'}],[changed({threadId:child})],[changed({itemId:'wrong'})],
    [changed({turnId:'other'})],[changed({title:''})],[q,{}],[null]]){
    const {invoke,calls,saved} = await withOldQuestion(t,{source:{pendingQuestions:questions}})
    assert.equal(await invoke(),'codexhost-question-pending')
    assert.deepEqual(calls.map(args=>args[1]),['read'])
    await assert.rejects(stat(saved),{code:'ENOENT'})
  }
  for(const mode of ['goal','queue','offline','no-user','same-turn']){
    const connect = async()=>{
      if(mode==='offline')throw new Error('unavailable')
      return {getGoal:async()=>mode==='goal'?{status:'active',objective}:null,queueEmpty:async()=>mode!=='queue'}
    }
    const {invoke,calls,file}=await withOldQuestion(t,{connect})
    if(mode==='no-user')await writeFile(file,(await readFile(file,'utf8')).replace(msg('保留已有修改，不要推送'),internal('context')))
    if(mode==='same-turn')await writeFile(file,(await readFile(file,'utf8')).replaceAll('"old"','"t1"'))
    assert.equal(await invoke(),'codexhost-question-pending',mode)
    assert.deepEqual(calls.map(args=>args[1]),['read'])
  }
})

test('a question or queue change during the branch check cancels delivery',async t=>{
  for(const mode of ['answered','queued']){
    const source={pendingQuestions:[openQuestion]}
    let queued=false
    const connect=async()=>({getGoal:async()=>null,queueEmpty:async()=>!queued})
    const duringWait=()=>{if(mode==='answered')source.pendingQuestions=[];else queued=true}
    const {invoke,calls}=await withOldQuestion(t,{source,connect,duringWait})
    assert.equal(await invoke(true),'codexhost-branch-stopped')
    assert.equal(calls.some(args=>args[1]==='send'),false)
  }
})

test('a live, changed or mismatched source is never handed off', async t => {
  for (const source of [{status:'running'},{threadId:child},{cwd:'/'},{harnessId:'other'},
    {turn:{turnId:'new',status:'failed'}},{pendingQuestions:null}]) {
    const {invoke,calls,saved} = await hostFixture(t,{source})
    assert.equal(await invoke(),'session-changed')
    assert.deepEqual(calls.map(a=>a[1]),['read'])
    await assert.rejects(stat(saved),{code:'ENOENT'})
  }
})

test('interruption, a new user turn, a pending question or a changed original cancels the second message', async t => {
  for (const changes of [{result:{totalTurns:2}},{result:{status:'interrupted'}},{result:{timedOut:true}},
    {result:{turns:[]}},{result:{pendingQuestions:[{}]}},{result:{threadId:id}},
    {result:{turn:{turnId:'new',status:'completed'}}},{started:{cwd:'/'}},
    {started:{parentThreadId:'other-thread'}},
    {duringWait:({file})=>appendFile(file,event('event_msg',{type:'task_started',turn_id:'new'}))}]) {
    const {invoke,calls} = await hostFixture(t,changes)
    assert.notEqual(await invoke(true),'codexhost-started')
    assert.equal(calls.some(a=>a[1]==='send'),false)
    assert.equal(await invoke(true) === 'codexhost-started',false)
    assert.equal(calls.filter(a=>a[1]==='start').length,1)
  }
})

test('unknown submission outcome keeps the one-shot lock and brief for manual recovery', async t => {
  const {invoke,calls,saved} = await hostFixture(t,{uncertain:true})
  assert.equal(await invoke(),'codexhost-unconfirmed')
  assert.equal(await invoke(),'duplicate')
  assert.ok((await stat(saved)).isFile())
  assert.equal(calls.filter(a=>a[1]==='start').length,1)
})

function cliError(code, message='sensitive host detail') {
  return Object.assign(new Error('contains private task text'),{code:1,stderr:JSON.stringify({error:{code,message}})})
}

test('a rejected creation reports the host stage and error without leaking details or locking the source forever', async t => {
  const changes = {startError:cliError('INVALID_ARGUMENT','Official Thinking option is unavailable for the selected Model')}
  const {invoke,saved} = await hostFixture(t,changes)
  assert.equal(await invoke(true),'codexhost-start-rejected-INVALID_ARGUMENT')
  await assert.rejects(stat(path.join(path.dirname(saved),'launch.lock')),{code:'ENOENT'})
  delete changes.startError
  assert.equal(await invoke(true),'codexhost-started')
})

test('a possible start, request ID conflict, or later send failure must keep the guard',async t => {
  for (const [changes,expected] of [
    [{startError:cliError('DELEGATION_FAILED')},'codexhost-start-unconfirmed-DELEGATION_FAILED'],
    [{startError:cliError('INVALID_ARGUMENT','Request ID is already associated with another Delegation configuration')},'codexhost-start-unconfirmed-INVALID_ARGUMENT'],
    [{sendError:cliError('THREAD_BUSY')},'codexhost-send-unconfirmed-THREAD_BUSY'],
    [{startError:cliError('bad untrusted text')},'codexhost-unconfirmed']
  ]) {
    const {invoke,saved} = await hostFixture(t,changes)
    assert.equal(await invoke(true),expected)
    assert.equal(await invoke(true),'duplicate')
    assert.ok((await stat(saved)).isFile())
  }
})

test('an external response without parentThreadId is accepted, an ambiguous runtime is actionable', async t => {
  const changes={startError:cliError('PARENT_THREAD_AMBIGUOUS','Parent Thread is not owned by exactly one active Host Runtime session')}
  const {invoke,calls} = await hostFixture(t,changes)
  assert.equal(await invoke(true),'codexhost-start-rejected-PARENT_THREAD_AMBIGUOUS')
  delete changes.startError
  changes.started={parentThreadId:undefined}
  assert.equal(await invoke(true),'codexhost-started')
  assert.equal(calls.filter(a=>a[1]==='send').length,1)
})

// 与真实工具记录同形。额外的工作不能靠超时结束。
function holding(id='17', extra='', inUse=false) {
  const script='python3 -u -c \'\nimport tempfile\nwith tempfile.TemporaryDirectory(prefix="check.",dir="/private/tmp") as d:\n    print("output="+d)\n    '+extra+'input()\n\''
  return holderLog(id,script,'output=/private/tmp/check.abcdefgh',inUse)
}

function holderLog(id,script,output,inUse) {
  const call=event('response_item',{type:'custom_tool_call',name:'exec',call_id:'hold',
    input:'const r=await tools.exec_command({cmd:'+String.fromCharCode(96)+script+String.fromCharCode(96)+',tty:true,yield_time_ms:350})'})
  const result=event('response_item',{type:'custom_tool_call_output',call_id:'hold',output:[{type:'input_text',
    text:JSON.stringify({session_id:Number(id),output:output+'\r\n'})}]})
  return call+result+event('world_state',{full:false,state:{command_sessions:{sessions:{
    [id]:{session_id:Number(id),status:'Running',in_use:inUse}}}}})
}

function finishHolder(extra='',inUse=false) {
  const script=["exec 2>&1","python3 -u -B -c '",'import sys,signal,tempfile','def end(*_):raise SystemExit(130)',
    'for s in (signal.SIGINT,signal.SIGTERM,signal.SIGHUP):signal.signal(s,end)',
    'with tempfile.TemporaryDirectory(prefix="check.",dir="/private/tmp") as temp:',
    '    print(temp)','    for line in sys.stdin:', '        '+extra+'if line.strip()=="finish":break',
    'print("已清理本轮临时目录")',"'"].join('\n')
  return holderLog('17',script,'/private/tmp/check.abcdefgh',inUse)
}

test('CodexHost 核实等待 finish 的临时目录命令及其返回路径',async t=>{
  const {onlyIdleHolders}=await import('../codexhost.mjs')
  const {home,file}=await fixture(t)
  for(const [log,allowed] of [[finishHolder(),true],[finishHolder('',true),false],[finishHolder('build(); '),false],
    [finishHolder().replace('check.abcdefgh','other.abcdefgh'),false],[finishHolder().replace('finish','deploy'),false],
    [finishHolder().replace('print(temp)','print(temp); work()'),false]]){
    await writeFile(file,log)
    assert.equal(await onlyIdleHolders(home,file,new Set(['17'])),allowed)
  }
})

test('CodexHost 仅在最终接手方连续空闲五分钟且旧线程只剩临时目录占位时归档', posix, async t=>{
  const {archiveOriginal}=await import('../codexhost.mjs')
  for(const mode of ['ok','finish','chain','busy','pending','goal','stop','changed','in-use','build','unknown','interrupted','recheck','reader-job']){
    const job=await accepted(t,true,(mode==='finish'?finishHolder():holding('17',mode==='build'?'build(); ':'',mode==='in-use'))+
      commandSessions(mode==='unknown'?'running 17 18':'running 17'))
    const {home,ticket,cwd,receiver,prefix,read,usage,readerTurn,file}=job
    await writeFile(receiver,prefix+read+usage+event('event_msg',{type:'task_complete',turn_id:readerTurn}))
    assert.equal(await cleanupReadBrief(home,child,'codexhost',undefined,0),'removed')
    if(mode==='reader-job') await appendFile(receiver,event('world_state',{state:{command_sessions:{sessions:{22:{session_id:22,status:'Running',in_use:false}}}}}))
    const tail=id.slice(0,-1)+'3'
    if(mode==='chain'){
      const folder=path.join(home,'pirten-handoff',child)
      await mkdir(folder)
      await writeFile(path.join(folder,'launch.lock'),JSON.stringify({reader:tail,digest:'f'.repeat(64)}),{mode:0o600})
      await writeFile(receiver.replace(child,tail),event('session_meta',{...job.meta,id:tail})+event('turn_context',{turn_id:'last'})+
        msg(promptFor(child,path.join(folder,'brief.json')))+event('event_msg',{type:'task_complete',turn_id:'last'}))
      await rm(receiver)
    }
    let clock=+date,checks=0,active=true,reads=0
    const calls=[]
    const run=async args=>{
      const key=args[2],root=key===id
      if(!root) reads++
      const status=root || (mode==='chain' && key===child)?'failed':mode==='busy' || (mode==='recheck' && reads>=3)?'running':mode==='interrupted'?'interrupted':'completed'
      return {threadId:key,harnessId:'codex',cwd,status,turn:{turnId:root?'t1':key===tail?'last':readerTurn,status},
        refs:['codex://threads/'+(key===tail?child:id)],pendingQuestions:mode==='pending'?[{}]:[]}
    }
    const channel=async()=>({getGoal:async key=>mode==='goal' && key!==id?{status:'active'}:null,
      queueEmpty:async()=>true,archive:async key=>calls.push(key),confirmed:async()=>true})
    Object.assign(ticket,{archive:true,verifiedReader:true,claimArchive:async()=>true,allowIdleClose:()=>mode!=='stop',
      waitForCommands:async()=>{
        assert.equal(calls.length,0)
        checks++;clock+=checks===2?299000:30000
        if(checks===2 && mode==='changed')await appendFile(file,msg('我已经继续'))
        if(checks>=5)active=false
      }})
    const status=await archiveOriginal(home,ticket,()=>active,run,channel,()=>clock)
    if(['ok','finish','chain'].includes(mode)) {
      assert.equal(status,'codexhost-archived',mode);assert.deepEqual(calls,[id]);assert.equal(checks,3)
    } else assert.deepEqual(calls,[],mode)
  }
})

// 两个席位共用一个群，消息序号全群递增，交接进度按成员独立保存。
async function roomFixture(t){
  const {home,cwd,dir,meta,turn}=await fixture(t)
  const uid=n=>id.slice(0,-2)+String(n).padStart(2,'0'),roomId=uid(50)
  const seats=['reviewer','core-engineer'].map((roleSlug,i)=>({roleSlug,displayName:['审查','开发'][i],handle:roleSlug,
    memberId:uid(20+i),threadId:uid(i+1),harnessId:'codex',status:'active'}))
  const file=key=>path.join(dir,'rollout-demo-'+key+'.jsonl')
  const header=key=>event('session_meta',{...meta,id:key})
  const start=turn_id=>event('event_msg',{type:'task_started',turn_id})+event('turn_context',{...turn,turn_id})
  const wake=(i,seqs,extra='')=>msg('<codexhost_group room="开发" you="'+seats[i].displayName+'">\n<messages>\n'+
    seqs.map(seq=>'<msg seq="'+seq+'" from="user" sender_type="user"'+extra+'>任务 '+seq+'</msg>\n').join('')+'</messages>\n</codexhost_group>')
  const done=(thread_id,turn_id)=>event('token_usage_record',{turn_id,thread_id})+event('event_msg',{type:'task_complete',turn_id})
  const calls=[],states=new Map(),tasks=new Map(),archived=[],messages=[]
  const state=(threadId,m,turnId,status)=>({threadId,roleSlug:m.roleSlug,harnessId:'codex',cwd,turn:{turnId,status},status,pendingQuestions:[]})
  const post=(seq,i)=>messages.push({seq,senderType:'user',mentionAll:i===undefined,mentionedMemberIds:i===undefined?[]:[seats[i].memberId],recipientMemberIds:i===undefined?undefined:[seats[i].memberId]})
  const source=(i,extra='',add='')=>writeFile(file(uid(i+1)),header(uid(i+1))+start('t1')+wake(i,[100+i],extra)+add+stop(limit))
  for(const [i,m] of seats.entries()){
    post(100+i,i);states.set(m.threadId,state(m.threadId,m,'t1','failed'));await source(i)
  }
  let lost=false,multiple=false,relayPaused=false
  const run=async args=>{
    const key=args.slice(0,2).join(' ');calls.push(args)
    if(key==='thread read')return states.get(args[2])
    if(key==='thread list')return {threads:[]}
    if(key==='group list'){
      const rooms=seats.filter(m=>m.threadId===flag(args,'--thread')).map(member=>({roomId,title:'开发',relayPaused,member:{...member}}))
      return {rooms:multiple?rooms.concat(rooms):rooms}
    }
    if(key==='group read')return {roomId,totalSeq:messages.at(-1).seq,messages:messages.filter(m=>m.seq>=Number(flag(args,'--from')))}
    if(key==='delegate start'){
      const m=seats.find(m=>m.roleSlug===flag(args,'--role'));assert.ok(m)
      const reader=uid(5+seats.indexOf(m));tasks.set(reader,flag(args,'--task'))
      states.set(reader,state(reader,m,'ack','running'))
      return {threadId:reader,turnId:'ack',cwd,harnessId:'codex',parentThreadId:'client:local-cli'}
    }
    if(key==='group member'){
      assert.equal(args[2],'rebind');assert.equal(args[3],roomId)
      const m=seats.find(m=>m.memberId===flag(args,'--member'));const previousThreadId=m.threadId
      m.threadId=flag(args,'--thread');states.set(m.threadId,state(m.threadId,m,'work','running'))
      if(lost)throw Error('lost reply')
      return {member:m,previousThreadId,awakened:true,room:{roomId,lastSeq:messages.at(-1).seq}}
    }
    throw Error('unexpected call '+key)
  }
  const connect=async()=>({getGoal:async()=>null,queueEmpty:async()=>true,archive:async id=>archived.push(id),confirmed:async()=>true})
  const {archiveOriginal,launchCodexHost}=await import('../codexhost.mjs')
  const {watchGroups}=await import('../group.mjs')
  const options={run,connect,active:async()=>true,archive:archiveOriginal,canArchive:()=>true}
  const launch=(i,extra={})=>transfer(home,{...request,id:uid(i+1),groupHandoff:true,archiveOriginal:true,askBranch:true,...extra},
    (...args)=>launchCodexHost(...args,run),connect)
  async function acknowledge(i,prefix='',cleanup=true){
    const reader=uid(i+5),saved=path.join(home,'pirten-handoff',uid(i+1),'brief.json')
    const body=await readFile(saved,'utf8');assert.match(tasks.get(reader),/不要执行/)
    await writeFile(file(reader),header(reader)+start('ack')+msg(prefix+tasks.get(reader))+
      event('response_item',{type:'function_call_output',output:body})+done(reader,'ack'))
    states.set(reader,state(reader,seats[i],'ack','completed'))
    if (cleanup) assert.equal(await cleanupReadBrief(home,reader,'codexhost'),'removed')
  }
  async function accept(i,seqs){
    const reader=uid(i+5)
    await appendFile(file(reader),start('work')+wake(i,seqs)+done(reader,'work'))
    states.set(reader,state(reader,seats[i],'work','completed'))
  }
  async function again(i,change='limit'){
    const thread=uid(i+1),n=messages.at(-1).seq+1,turn='t'+n
    post(n,i)
    const input=change==='human'?msg('暂停，先不要做'):wake(i,[n])
    const result=change==='success'?done(thread,turn):stop(limit).replace('"t1"',JSON.stringify(turn))
    await appendFile(file(thread),start(turn)+input+(change==='progress'?event('token_usage_record',{thread_id:thread,turn_id:turn}):'')+result)
    states.set(thread,state(thread,seats[i],turn,change==='success'?'completed':'failed'))
  }
  return {uid,home,states,calls,file,seats,launch,acknowledge,accept,archived,post,options,source,again,pause(){relayPaused=true},
    loseReply(){lost=true},multiple(v){multiple=v},watch:()=>watchGroups(home,options),rebinds:()=>calls.filter(a=>a[1]==='member')}
}

test('群聊两人同时撞限，按各自起点补投，收到追加指令和全体暂停后分别确认归档', posix, async t=>{
  const f=await roomFixture(t)
  assert.deepEqual(await Promise.all([f.launch(0),f.launch(1)]),['group-preparing','group-preparing'])
  f.post(102,0);f.post(103,1);f.post(104)
  await f.watch();assert.equal(f.rebinds().length,0)
  await Promise.all([f.acknowledge(0),f.acknowledge(1)])
  await Promise.all([f.watch(),f.watch()]);await f.watch()
  assert.deepEqual(f.rebinds().map(a=>[flag(a,'--member'),flag(a,'--redeliver-from')]).sort(),[[f.uid(20),'100'],[f.uid(21),'101']])
  assert.deepEqual(f.archived,[])
  await f.accept(0,[100,102,104]);await f.watch();assert.deepEqual(f.archived,[f.uid(1)])
  await f.accept(1,[101,103,104]);await f.watch();await f.watch()
  assert.deepEqual(f.archived,[f.uid(1),f.uid(2)]);assert.equal(f.rebinds().length,2)
  assert.ok(!f.calls.some(a=>a[1]==='post'||a[1]==='send'))
})

test('群聊绑定回包遗失时按实际成员恢复，漏掉追加消息不归档，不二次补投', posix, async t=>{
  const f=await roomFixture(t);await f.launch(0);await f.acknowledge(0);f.post(102,0);f.loseReply()
  await f.watch();await f.accept(0,[100]);await f.watch();await f.watch()
  assert.equal(f.rebinds().length,1);assert.deepEqual(f.archived,[])
})

test('群聊重绑回执晚到时只复核原提交，超过两分钟保留原对话并提示', posix, async t=>{
  for (const late of [false,true]) {
    const f=await roomFixture(t),reports=[]
    let now=Date.now()
    f.options.now=()=>now
    f.options.report=(_,status)=>reports.push(status)
    await f.launch(0);await f.acknowledge(0);f.loseReply();await f.watch()
    f.seats[0].threadId=f.uid(1)
    now+=75000;await f.watch()
    assert.deepEqual(reports,['group-confirming'])
    if(late){now+=46000;await f.watch()}
    f.seats[0].threadId=f.uid(5);await f.accept(0,[100]);await f.watch()
    assert.equal(f.rebinds().length,1)
    assert.deepEqual(f.archived,late?[]:[f.uid(1)])
    assert.equal(reports.at(-1),late?'group-check-needed':'codexhost-archived')
  }
})

test('群聊接力暂停、席位变更、未确认插话时不使用本机缓存替代实际绑定', posix, async t=>{
  const {localGroupList}=await import('../group.mjs'),f=await roomFixture(t)
  const [room]=(await f.options.run(['group','list','--thread',f.uid(1)])).rooms
  for(const [patch,member,blocked] of [[{}, {},false],[{relayPaused:true},{},true],[{},{threadId:f.uid(8)},true],[{},{steeredSeqs:[103]},true]]){
    const value={roomId:room.roomId,title:room.title,relayPaused:false,members:[{...room.member,...member}],...patch}
    await writeFile(path.join(f.home,room.roomId+'.json'),JSON.stringify(value),{mode:0o600})
    assert.equal(!!(await localGroupList({rooms:[room]},f.home)).rooms[0].relayPaused,blocked)
  }
})

test('群聊禁用、私密、移出成员或同一线程跨群时不派发独立任务',async t=>{
  const f=await roomFixture(t);await f.launch(0,{groupHandoff:false})
  f.multiple(true);await f.launch(0);f.multiple(false)
  await f.source(0,' private="true"');await f.launch(0);f.seats[1].status='removed';await f.launch(1)
  assert.ok(!f.calls.some(a=>a[0]==='delegate'))
})

test('群聊准备时旧成员又被唤醒并反复撞限，保留最早起点和最新失败轮次', posix, async t=>{
  const f=await roomFixture(t)
  await f.launch(0);await f.again(0);await f.again(0)
  assert.equal(await f.launch(0),'duplicate')
  await f.acknowledge(0);await f.watch();await f.watch()
  assert.deepEqual(f.rebinds().map(a=>flag(a,'--redeliver-from')),['100'])
  await f.accept(0,[100,102,103]);await f.watch()
  assert.deepEqual(f.archived,[f.uid(1)])
  assert.equal(f.calls.filter(a=>a[0]==='delegate').length,1)
})

test('群聊先后两次失败在守护启动前发生，仍从第一条未完成的消息补投', posix, async t=>{
  const f=await roomFixture(t);await f.again(0)
  await f.launch(0);await f.acknowledge(0);await f.watch()
  assert.deepEqual(f.rebinds().map(a=>flag(a,'--redeliver-from')),['100'])
})

test('群聊发现人工接手、原角色成功或有新进展、群接力暂停时停止并提示', posix, async t=>{
  for(const reason of ['human','success','progress','pause']){
    const f=await roomFixture(t),reports=[]
    f.options.report=(_,status)=>reports.push(status)
    await f.launch(0);await f.acknowledge(0)
    if(reason==='pause')f.pause();else await f.again(0,reason)
    await f.watch();await f.watch()
    assert.deepEqual(f.rebinds(),[],reason);assert.deepEqual(f.archived,[])
    assert.deepEqual(reports,['group-check-needed'],reason)
  }
})

test('群聊原成员仍有后台命令时独立等待，另一个角色先完成归档', posix, async t=>{
  const f=await roomFixture(t);await f.source(0,'',commandSessions('running 17'))
  for(const i of [0,1]){await f.launch(i);await f.acknowledge(i)}
  await f.watch();await f.accept(0,[100]);await f.accept(1,[101]);await f.watch();await f.watch()
  assert.deepEqual(f.archived,[f.uid(2)])
  await appendFile(f.file(f.uid(1)),commandDone());await f.watch();await f.watch()
  assert.deepEqual(f.archived,[f.uid(2),f.uid(1)])
  assert.equal(f.rebinds().length,2)
})

test('群聊成员没有可信的群指令时不降级为独立会话',async t=>{
  const f=await roomFixture(t),file=f.file(f.uid(1))
  await writeFile(file,(await readFile(file,'utf8')).replace(/<codexhost_group .*?<\/codexhost_group>/,'其他输入'))
  assert.equal(await f.launch(0),'group-check-needed')
  assert.ok(!f.calls.some(a=>a[0]==='delegate'))
})

test('群聊角色和技能前缀不进入摘要，实际模型和推理强度沿用原成员', posix, async t=>{
  const f=await roomFixture(t),file=f.file(f.uid(1))
  const prefix='<codexhost_role slug="reviewer" name="审查">\n角色说明\n</codexhost_role>\n\n<codexhost_skills>\n工具说明\n</codexhost_skills>\n\n'
  await writeFile(file,(await readFile(file,'utf8')).replace('<codexhost_group ',JSON.stringify(prefix).slice(1,-1)+'<codexhost_group ').replace('"effort":"max"','"effort":"persistent"'))
  assert.equal(await f.launch(0),'group-preparing')
  const args=f.calls.find(a=>a[0]==='delegate')
  assert.equal(flag(args,'--model'),model);assert.equal(flag(args,'--role'),'reviewer');assert.equal(flag(args,'--thinking'),'persistent')
  assert.doesNotMatch(await readFile(path.join(f.home,'pirten-handoff',f.uid(1),'brief.json'),'utf8'),/角色说明|工具说明/)
  await f.acknowledge(0,prefix,false);await f.watch();await f.accept(0,[100]);await f.watch()
  assert.deepEqual(f.archived,[f.uid(1)])
})

test('群聊常驻监听收到100轮上限才接续，两次重载不重复重绑或归档', posix, async t=>{
  const {launchCodexHost}=await import('../codexhost.mjs')
  const f=await roomFixture(t),home=f.home,usage=path.join(home,'usage.jsonl'),source=f.uid(1)
  const at=new Date(Date.now()-5000).toISOString()
  const guardOptions={providers:['pirten'],enabled:true,groupHandoff:true,askBranch:true,archiveOriginal:true,delaySeconds:1}
  const ready=async condition=>{
    const until=Date.now()+3500
    while (Date.now()<until) {
      if (await condition()) return
      await new Promise(resolve=>setTimeout(resolve,15))
    }
    assert.fail('群聊守护没有按时进入下一步')
  }
  const root=path.join(home,'pirten-handoff'),ticket=path.join(root,'groups',source+'.json')
  let guard
  const boot=async()=>{
    guard?.dispose()
    guard=createGuard({home,usage,platform:'darwin',durable:true,groupRun:f.options.run,connect:f.options.connect,
      launch:(...args)=>launchCodexHost(...args,f.options.run),statusPublisher:()=>()=>{}})
    await guard.start(guardOptions)
  }
  t.after(()=>guard?.dispose())
  await writeFile(f.file(source),(await readFile(f.file(source),'utf8')).replaceAll(date.toISOString(),at))
  const logs=Array.from({length:99},(_,i)=>JSON.stringify({...row,t:new Date(+new Date(at)-99000+i*1000),ms:0,status:200,upstream_status:200}))
  await writeFile(usage,logs.join('\n')+'\n');await boot()
  assert.ok(!f.calls.some(a=>a[0]==='delegate'))
  await appendFile(usage,JSON.stringify({...row,t:at,err:limit})+'\n');await guard.poll()
  await ready(()=>readFile(ticket,'utf8').then(s=>s.endsWith('}')).catch(()=>false))
  assert.doesNotMatch(await readFile(ticket,'utf8'),/任务 100|<codexhost_group|开发|审查|不要执行/)
  f.post(102,0);await f.acknowledge(0,'',false);f.loseReply();await boot()
  await ready(()=>f.rebinds().length===1)
  await f.accept(0,[100,102]);await boot()
  await ready(()=>f.archived.length===1)
  await ready(()=>stat(ticket).then(()=>false,err=>err.code==='ENOENT'))
  assert.equal(f.calls.filter(a=>a[0]==='delegate').length,1)
  assert.equal(f.rebinds().length,1);assert.deepEqual(f.archived,[source])
})

test('群聊忽略旧版提前接续记录，成功响应仍用原席位',async t=>{
  const f=await roomFixture(t),source=f.uid(1),file=f.file(source)
  const token=event('token_usage_record',{thread_id:source,turn_id:'t1',response_id:'last'})
  await writeFile(file,(await readFile(file,'utf8')).replace(stop(limit),token+event('event_msg',{type:'task_complete',turn_id:'t1'})))
  const previous=f.states.get(source)
  f.states.set(source,{...previous,status:'completed',turn:{turnId:'t1',status:'completed'}})
  const status=await f.launch(0,{turn:'t1',startedAt:+date,trigger:'turn',limit:true,preemptive:{rounds:99,calls:99,response:digest('last')}})
  assert.equal(status,'skipped');assert.deepEqual(f.rebinds(),[]);assert.ok(!f.calls.some(a=>a[0]==='delegate'))
})
