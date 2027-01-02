import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {branchPrompt, candidate, cleanupReadBrief, findRollout, promptFor, readHandoff} from '../handoff.mjs'
import {archiveQueue, createGuard} from '../pirten.hooks.mjs'
import {onProvider} from '../privacy.middleware.mjs'
import {transfer} from '../launch.mjs'

const date = new Date(2026,11,30,13)
const stamp = date.getTime().toString(16).padStart(12,'0')
const id = stamp.slice(0,8)+'-'+stamp.slice(8)+'-7000-8000-000000000011'
const reader = id.slice(0,-1)+'2'
const model = 'pirten/gpt-6.3-astra'
const limit = 'pirten: 当前会话已达 100 轮上限，请新开会话继续'
const compact = 'pirten: 本站不支持上下文压缩，请直接新开一个会话继续'
const row = {agent:'belay',session:id,native_session:id,t:date,ms:0,req:model,provider:'pirten',
  ep:'/backend-api/codex/responses',status:400,upstream_status:400,client_ip:'127.0.0.1',err:limit}
const request = {target:'belay',id,model,provider:'pirten',ended:+date}
const record = (type,payload)=>JSON.stringify({timestamp:date,type,payload})+'\n'
const user = text=>record('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]})
const meta = (id,cwd)=>record('session_meta',{id,session_id:id,cwd,source:'vscode',originator:'belay',model_provider:'openai'})
const turn = (cwd,turn_id)=>record('event_msg',{type:'task_started',turn_id})+
  record('turn_context',{cwd,turn_id,model,effort:'max',approval_policy:'never',sandbox_policy:{type:'danger-full-access'}})
const end = (message=limit)=>record('event_msg',{type:'task_complete',turn_id:'first',error:{message}})
const worker = id.slice(0,-1)+'5'
const spawn = record('event_msg',{type:'item_completed',turn_id:'first',item:{type:'CollabAgentToolCall',
  tool:'spawn_agent',status:'completed',sender_thread_id:id,receiver_thread_ids:[worker]}})
function notification(agent=worker,message=limit,origin='tool'){
  return record('response_item',{type:'message',role:'user',
    internal_chat_message_metadata_passthrough:{turn_id:'auto-compact-1',content_item_kinds:['multi_agent.subagent_notification'],
      content_item_metadata:[{provenance:{type:origin,namespace:'multi_agent_v1'}}]},
    content:[{type:'input_text',text:'<subagent_notification>\n'+JSON.stringify({agent_path:agent,status:{errored:message}})+'\n</subagent_notification>'}]})
}

async function fixture(t){
  const home=await mkdtemp(path.join(await realpath(os.tmpdir()),'pirten-belay-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const dir=path.join(home,'sessions','2026','12','30'),cwd=path.join(home,'中文 工作树')
  await mkdir(dir,{recursive:true});await mkdir(cwd)
  const file=path.join(dir,'rollout-2026-12-30T13-00-00-'+id+'.jsonl')
  const log=meta(id,cwd)+turn(cwd,'first')+user('保留我的修改')
  const saved=path.join(home,'pirten-handoff',id,'brief.json')
  await writeFile(file,log+end())
  return {home,dir,cwd,file,log,saved}
}

test('Belay 只处理选中线路的本地 Codex 会话，拒绝无会话探测、占位符拦截及跨客户端记录',()=>{
  const pick=(change={},target='belay')=>candidate({...row,...change},+date,'pirten',target)
  assert.deepEqual(pick(),request)
  assert.deepEqual(pick({ep:'/v1/responses',kind:'compact',err:compact}),{...request,kind:'compact'})
  for(const change of [{agent:'codex'},{client_ip:'10.1.1.1'},{session:undefined},{native_session:reader},
    {kind:'thread_sample'},{kind:'compact'},{provider:'other'},{upstream_status:429},{status:502},
    {err:'本站仅支持带工具调用的编程 Agent 客户端'},{err:'请关闭脱敏代理后新开会话'},{err:'请新开会话'}]){
    assert.equal(pick(change),undefined)
  }
  for(const target of ['codexhost','cli'])assert.equal(pick({},target),undefined)
})

test('Belay 识别百次上限后的跨日提示，核对实际失败轮次并且只接续一次',async t=>{
  const err='pirten: 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。'
  const pick=(text,extra={})=>candidate({...row,err:text,...extra},+date,'pirten','belay')
  assert.deepEqual(pick(err),request)
  assert.deepEqual(pick(err.replaceAll('，',', ').replace('。','. ')),request)
  for(const invalid of [err.replace('100','10'),err.split('请新开')[0],err.slice(err.indexOf('跨日')),
    err.replace('请新开会话继续','请稍后重试'),err.replace('跨日不清零','跨日可重试')])assert.equal(pick(invalid),undefined)
  for(const extra of [{kind:'compact'},{kind:'collab_spawn'},{upstream_status:429},{status:503}])assert.equal(pick(err,extra),undefined)
  const {home,file,cwd,saved}=await fixture(t)
  const {api,writes,threads}=server(cwd)
  const fault=err+' (HTTP 400, invalid_request_error)'
  const wrapped=JSON.stringify({error:{message:fault,code:'invalid_request_error'}})
  const prior=meta(id,cwd)+turn(cwd,'prior')+user('保留我的修改')+
    record('event_msg',{type:'task_complete',turn_id:'prior',error:{message:wrapped}})
  await writeFile(file,prior+turn(cwd,'first')+user('继续')+end(wrapped))
  threads[0].last_turn.fault.text=fault
  const invoke=()=>transfer(home,{...pick(err),askBranch:true,belayConnect:async()=>api})
  assert.equal(await invoke(),'belay-started')
  assert.equal(await invoke(),'duplicate')
  assert.deepEqual(writes.filter(x=>x[0]==='send').map(x=>x[2]),[branchPrompt,promptFor(id,saved,false,undefined,'接续原会话')])
  assert.equal(JSON.parse(await readFile(saved,'utf8')).user.at(-1).text,'继续')
})

test('Belay 恢复时使用新的分段记录，不能把后缀当成另一条会话',async t=>{
  const {home,file,log}=await fixture(t)
  const resumed=file.replace('13-00-00','13-00-04').replace('.jsonl','_'+reader+'.jsonl')
  await writeFile(resumed,log.replace('保留我的修改','接着做')+end(compact))
  const found=await findRollout(home,id,'belay')
  assert.equal(found,resumed)
  assert.equal(await findRollout(home,reader,'belay'),undefined)
  assert.equal(await findRollout(home,id,'codexhost'),file)
  const parsed=await readHandoff(home,found,{...request,kind:'compact'})
  assert.equal(parsed.brief.user[0].text,'接着做')
  for(const next of [log.replace('belay','codexhost_identity_reader'),log.replace('never','ask'),log.replace('danger-full-access','read-only')]){
    await writeFile(resumed,next+end())
    assert.equal(await readHandoff(home,resumed,request),undefined)
  }
})

test('选中 Belay 时同样保护工具输出，保留原生脱敏标记和用户正文',()=>{
  for(const enabled of [false,true]){
    const marker='{{LOCAL_SAMPLE_67abcdef}}'
    const text='pirten_ref:v1:'+'xyz'.repeat(12)+' '+marker
    const body={input:[{type:'message',role:'user',content:text},{type:'function_call_output',output:text}]}
    onProvider(body,{agent:'belay',protocol:'responses',provider:{id:'pirten'},options:{providers:['pirten'],belay:enabled}})
    assert.equal(body.input[0].content,text)
    assert.equal(body.input[1].output,enabled?'[已移除历史引用] '+marker:text)
  }
})

function server(cwd) {
  const settings={model,effort:'max',approvals:'full',extended_context:true,speed:'priority'}
  const original={id:'00000000-0000-4000-8000-000000000001',provider_session_id:id,cwd,settings,
    provider:'codex',mode:'solo',status:'error',last_turn:{status:'failed',fault:{kind:'provider',text:limit}}}
  const sourceLog=[{turn:7,body:{type:'user',provider_turn:'first'}},{turn:7,body:{type:'turn',status:'failed'}}]
  const nextLog=[],writes=[],threads=[original]
  const api={
    workspaces:async()=>[{id:'project-a',root:'/project',sessions:threads.length}],
    sessions:async ws=>{assert.equal(ws,'project-a');return structuredClone(threads)},
    entries:async (_,thread)=>thread===original.id?sourceLog:nextLog,
    create:async (ws,data)=>{
      writes.push(['create',ws,data])
      const child={...data,id:'00000000-0000-4000-8000-000000000002',status:'idle'}
      threads.push(child);return child
    },
    title:async (_,thread,title)=>{
      writes.push(['title',thread,title]);return Object.assign(threads[1],{title,provider_session_id:reader})
    },
    send:async (_,thread,text)=>{
      writes.push(['send',thread,text])
      const turn=nextLog.length/2
      const entry={session_id:thread,id:'e'+nextLog.length,turn,body:{type:'user',text}}
      nextLog.push({...entry,body:{...entry.body,provider_turn:'handoff'}},{turn,body:{type:'turn',status:'completed'}})
      threads[1].last_turn={status:'completed'}
      return entry
    },
    deleteSession:async (ws,thread)=>{
      writes.push(['delete',ws,thread])
      assert.equal(ws,'project-a');assert.equal(thread,original.id)
      threads.splice(threads.indexOf(original),1)
    }
  }
  return {api,original,sourceLog,nextLog,writes,threads}
}

test('在 Belay 原工作区的新会话接续，保留工作树和模型设置，确认读取后才清理摘要',async t=>{
  for(const askBranch of [false,true]){
    const {home,dir,cwd,saved}=await fixture(t)
    const {api,writes,original}=server(cwd)
    const invoke=()=>transfer(home,{...request,askBranch,belayConnect:async()=>api},undefined,()=>assert.fail('不应连接 CodexHost'))
    assert.equal(await invoke(),'belay-started')
    assert.equal(writes[0][1],'project-a')
    assert.equal(writes[0][2].cwd,cwd)
    assert.deepEqual(writes[0][2].settings,original.settings)
    assert.deepEqual(writes.filter(x=>x[0]==='send').map(x=>x[2]),[...(askBranch?[branchPrompt]:[]),promptFor(id,saved,false,undefined,'接续原会话')])
    assert.equal(await invoke(),'duplicate')
    const body=await readFile(saved,'utf8')
    const file=path.join(dir,'rollout-test-'+reader+'.jsonl')
    await writeFile(file,meta(reader,cwd)+(askBranch?user(branchPrompt):'')+turn(cwd,'next')+user(promptFor(id,saved,false,undefined,'接续原会话'))+
      record('response_item',{type:'custom_tool_call_output',output:body}))
    assert.equal(await cleanupReadBrief(home,reader,'belay'),'waiting')
    await appendFile(file,record('token_usage_record',{thread_id:reader,turn_id:'next'}))
    let receipt
    assert.equal(await cleanupReadBrief(home,reader,'belay',value=>{receipt=value},0),'removed')
    assert.equal(receipt.readerTurn,'next')
    assert.equal(receipt.belayDigest,JSON.parse(await readFile(path.dirname(saved)+'/launch.lock')).digest)
    await assert.rejects(readFile(saved),{code:'ENOENT'})
    assert.equal(JSON.parse(await readFile(path.join(path.dirname(saved),'launch.lock'))).reader,reader)
  }
})

test('Belay 的活动、权限、服务、轮次和发送结果不明时不误接、不重复提交',async t=>{
  for(const reason of ['working','non-codex','multiple','wrong-turn','team','goal','resume','permissions','model','queued',
    'inaccessible','other-turn','create-lost','send-lost','changed','interrupted','branch-failed','child-message','new-segment']){
    const {home,file,cwd,log}=await fixture(t)
    const {api,writes,original,sourceLog,nextLog,threads}=server(cwd)
    if(reason==='working')original.status='working'
    if(reason==='non-codex')original.provider='claude'
    if(reason==='multiple')threads.push({...original,id:reader})
    if(reason==='wrong-turn')sourceLog[0].body.provider_turn='other'
    if(reason==='team')original.mode='team'
    if(reason==='goal')original.goal={status:'active'}
    if(reason==='resume')original.failure_resume={at:date}
    if(reason==='permissions')original.settings.approvals='ask'
    if(reason==='model')original.settings.model='elsewhere/gpt-6.3-astra'
    if(reason==='queued')original.queue=[{}]
    if(reason==='inaccessible')api.workspaces=async()=>{throw Error('private detail')}
    if(reason==='other-turn')sourceLog.push({turn:8,body:{type:'user'}})
    if(reason==='create-lost')api.create=async()=>{writes.push(['create']);throw Error('timeout')}
    const send=api.send
    api.send=async(...args)=>{
      const entry=await send(...args)
      if(reason==='send-lost')throw Error('timeout')
      if(reason==='changed')await appendFile(file,user('停止'))
      if(reason==='interrupted')original.status='working'
      if(reason==='branch-failed')threads[1].status='error'
      if(reason==='child-message')nextLog.push({turn:1,body:{type:'user',text:'先停下'}})
      if(reason==='new-segment')await writeFile(file.replace('13-00-00','13-00-01').replace('.jsonl','_'+reader+'.jsonl'),log)
      return entry
    }
    const invoke=()=>transfer(home,{...request,askBranch:true,belayConnect:async()=>api})
    const status=await invoke()
    assert.notEqual(status,'belay-started',reason)
    assert.doesNotMatch(status,/private detail/)
    if(['create-lost','send-lost'].includes(reason))assert.equal(await invoke(),'duplicate',reason)
    const handed=['send-lost','changed','interrupted','branch-failed','child-message','new-segment'].includes(reason)
    assert.deepEqual(writes.filter(x=>x[0]==='send').map(x=>x[2]),handed?[branchPrompt]:[],reason)
    if(!handed&&reason!=='create-lost')assert.deepEqual(writes,[],reason)
  }
})

test('Magpie 在 Belay 首次请求时从日志末尾监控，关闭或恢复原任务时取消，接续不调用 CodexHost', {timeout:5000},async t=>{
  const {home,dir,cwd,saved}=await fixture(t)
  const {api,writes}=server(cwd)
  const usage=path.join(home,'usage.jsonl'),line=JSON.stringify(row)+'\n'
  await writeFile(usage,line)
  const sent=Promise.withResolvers(),send=api.send
  api.send=async(...args)=>{const answer=await send(...args);sent.resolve();return answer}
  const guard=createGuard({home,usage,platform:'darwin',belayConnect:async()=>api,
    connect:()=>assert.fail('Belay 不能调用 CodexHost')})
  t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:+date})
  const start=(belay,session=id)=>guard.onRequest({}, {agent:'belay',session,protocol:'responses',
    options:{belay,providers:['pirten'],enabled:true,handoffRetentionHours:0,continueGoal:true,archiveOriginal:true}})
  const tick=async ms=>{t.mock.timers.tick(ms);await guard.poll()}
  start(false);await appendFile(usage,line);await tick(4000)
  start(true);await tick(4000)
  await appendFile(usage,line);await tick(1000);start(true);await tick(4000)
  await appendFile(usage,line);await tick(1000);start(false,reader);await tick(4000)
  assert.equal(writes.length,0)
  start(true);await appendFile(usage,line);await tick(1000);await tick(3000);await sent.promise
  assert.deepEqual(writes.map(x=>x[0]),['create','title','send'])
  start(true,reader)
  await writeFile(path.join(dir,'rollout-reader-'+reader+'.jsonl'),meta(reader,cwd)+turn(cwd,'handoff')+
    user(promptFor(id,saved,false,undefined,'接续原会话'))+record('response_item',{type:'custom_tool_call_output',output:await readFile(saved,'utf8')})+
    record('token_usage_record',{thread_id:reader,turn_id:'handoff'}))
  await appendFile(usage,JSON.stringify({...row,status:200,upstream_status:200,session:reader,native_session:reader})+'\n')
  await tick(1000);await tick(1600)
  for(let n=0;n<200;n++){
    if (!await readFile(saved).catch(()=>null)) break
    await new Promise(resolve=>setImmediate(resolve))
  }
  await assert.rejects(readFile(saved),{code:'ENOENT'})
  guard.onRequest({},{agent:'codex',protocol:'responses',options:{enabled:false}})
})

test('Belay 只在独立授权并核实摘要、原失败轮次和接手回执后删除一次', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks', timeout:15000},async t=>{
  const realTimer=setTimeout
  t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:+date})
  const logs=[]
  t.mock.method(console,'info',(...args)=>logs.push(args.at(-1)))
  const commands=state=>record('response_item',{type:'message',role:'developer',content:[{type:'input_text',
    text:'<command_sessions>'+state+'</command_sessions>'}]})
  const tick=async (guard,ms)=>{t.mock.timers.tick(ms);await guard.poll()}
  async function until(fn,reason){
    for(let i=0;i<300;i++){
      if(await fn())return
      await new Promise(resolve=>realTimer(resolve,1))
    }
    assert.fail(reason+' '+logs.join(','))
  }
  const delayed=['late-exit','belay-only','long-wait','reload','race','cancel-wait','config-changed','reader-continued','reader-missing',
    'idle-done','idle-unrelated','idle-working','idle-unknown','idle-revoked','idle-busy','idle-restarted','idle-new-message',
    'lag-clear','lag-cancel','lag-reader','lag-unknown','lag-change',
    'chain','wrong-chain','no-chain','prior-turn','wrong-owner',
    'rebound-chain','rebound-entry-chain','rebound-turn-chain','rebound-digest-chain',
    'middle-limit','middle-compact','middle-fault','middle-unconfirmed','middle-queued','middle-wrong-prompt','middle-resumed','middle-cycle']
  for(const reason of ['ok','working',...delayed,'branch','default','disable','disabled-at-launch','config-off',
    'cancel','manual','resume','changed','new-segment','queued','questions','goal','background','unknown','belay-unrelated','belay-wrong-turn',
    'failed-child','later-turn','wrong-child-turn','changed-entry','other-reader','changed-prompt','changed-brief','wrong-token',
    'lost-response','not-deleted','expired']){
    logs.length=0
    const {home,dir,cwd,file,log,saved}=await fixture(t)
    const {api,threads,writes,original,nextLog,sourceLog}=server(cwd)
    if(delayed.includes(reason)||reason==='unknown')await writeFile(file,log+commands(reason==='unknown'?'?':'running 77')+end())
    if(reason.startsWith('belay-')){
      // 自动压缩可能紧跟工具调用，Codex 来不及再写一条 command_sessions。
      await writeFile(file,log+commands('none')+end())
      const task={kind:'shell',name:'commandExecution',entry:'command',seq:44}
      original.background_tasks=[task]
      sourceLog.splice(1,0,{session_id:original.id,id:reason==='belay-unrelated'?'unknown':task.entry,
        seq:task.seq,turn:reason==='belay-wrong-turn'?6:7,body:{type:'tool',name:task.name,kind:task.kind,
          status:'running',input:{type:task.name,processId:'77',status:'inProgress'}}})
    }
    const earlier=reason==='prior-turn'||reason==='wrong-owner'
    if(earlier)await writeFile(file,meta(id,cwd)+turn(cwd,'earlier')+user('启动测试')+commands('running 77')+
      record('event_msg',{type:'task_complete',turn_id:'earlier'})+turn(cwd,'first')+user('继续验证')+commands('running 77')+end())
    const usage=path.join(home,'usage.jsonl')
    await writeFile(usage,'')
    const config=path.join(home,'plugins.json')
    await writeFile(config,'{}')
    const queue=archiveQueue(home,config)
    const monitor=()=>createGuard({home,usage,platform:'darwin',queue,belayConnect:async()=>api,
      verifyDelete:()=>reason!=='config-off',verifyIdle:()=>reason!=='idle-revoked',finish:()=>assert.fail('Belay 不能调用 CodexHost')})
    let guard=monitor()
    const options={enabled:true,belay:true,providers:['pirten'],handoffRetentionHours:0,archiveOriginal:!delayed.includes(reason)&&reason!=='ok',askBranch:reason==='branch',
      deleteBelayOriginal:!['default','disabled-at-launch'].includes(reason)}
    if(reason==='default')delete options.deleteBelayOriginal
    if(reason.startsWith('idle-'))options.belayIdleMinutes=5
    const start=session=>guard.onRequest({},{agent:'belay',protocol:'responses',session,options})
    const success=()=>appendFile(usage,JSON.stringify({...row,t:new Date(),status:200,upstream_status:200,session:reader,native_session:reader})+'\n')
    t.mock.timers.setTime(+date)
    start(id);await appendFile(usage,JSON.stringify(row)+'\n');await tick(guard,1000);await tick(guard,3000)
    await until(()=>logs.includes('belay-started'),reason)
    assert.equal(writes.filter(x=>x[0]==='delete').length,0)
    const summary=JSON.parse(await readFile(saved,'utf8'))
    if(delayed.includes(reason))assert.match(summary.backgroundNote,/1 项.*原授权.*其他会话/)
    else assert.equal(summary.backgroundNote,undefined)
    const child=threads[1]
    if(reason==='disable')options.deleteBelayOriginal=false
    if(reason==='disabled-at-launch')options.deleteBelayOriginal=true
    if(reason==='cancel')start(id)
    if(reason==='manual')threads.shift()
    if(reason==='resume')sourceLog.push({turn:8,body:{type:'user'}})
    if(reason==='changed')await appendFile(file,user('等等'))
    if(reason==='new-segment')await writeFile(file.replace('13-00-00','14-00-00').replace('.jsonl','_'+reader+'.jsonl'),log+end())
    if(reason==='queued')original.queue=[{}]
    if(reason==='questions')original.questions=[{}]
    if(reason==='goal')original.goal={status:'active'}
    if(reason==='background')original.background_tasks=[{entry:'busy'}]
    if(reason==='working'){child.status='working';nextLog.pop()}
    if(reason==='failed-child')child.status='error'
    if(reason==='later-turn'){
      child.status='working';child.last_turn={status:'failed'}
      nextLog.at(-1).body.status='failed'
      nextLog.push({turn:1,id:'later',body:{type:'user',provider_turn:'resumed'}})
    }
    if(reason==='wrong-child-turn')nextLog[0].body.provider_turn='different'
    if(reason==='changed-entry')nextLog[0].id='another'
    if(reason==='other-reader')child.provider_session_id=id
    if(reason==='changed-brief')await writeFile(saved,(await readFile(saved,'utf8')).replace('保留我的修改','替换后的内容'))
    if(['lost-response','not-deleted'].includes(reason))api.deleteSession=async(ws,sid)=>{
      writes.push(['delete',ws,sid]);if(reason==='lost-response')throw new Error('timeout')
    }
    if(reason==='expired')await tick(guard,1200001)
    start(reader)
    const dest=path.join(dir,'rollout-test-'+reader+'.jsonl')
    await writeFile(dest,meta(reader,cwd)+(options.askBranch?user(branchPrompt):'')+turn(cwd,'handoff')+
      user(promptFor(id,saved,false,undefined,'接续原会话')+(reason==='changed-prompt'?'改了':''))+
      record('response_item',{type:'custom_tool_call_output',output:await readFile(saved,'utf8')}))
    await success();await tick(guard,1000);await tick(guard,1600)
    assert.equal(await cleanupReadBrief(home,reader,'belay'),'waiting')
    await new Promise(resolve=>realTimer(resolve,4))
    assert.ok(writes.every(x=>x[0]!=='delete'))
    await appendFile(dest,record('token_usage_record',{thread_id:reader,turn_id:reason==='wrong-token'?'other':'handoff'}))
    await success();await tick(guard,1000);await tick(guard,1600)
    await until(async()=>!(await readFile(saved).catch(()=>null)),reason)
    const first=guard
    if(delayed.includes(reason)){
      await until(()=>logs.includes('belay-delete-waiting'),reason)
      assert.equal(threads.length,2)
      const [job]=await queue.pending()
      assert.ok(job?.belay,reason)
      if(earlier)assert.deepEqual(job.commandTurns,{'77':'earlier'})
      if(reason.startsWith('idle-')){
        assert.equal(job.idleMinutes,5)
        const bg={kind:'shell',name:'commandExecution',entry:'process',seq:33}
        original.background_tasks=[bg]
        sourceLog.unshift({id:bg.entry,session_id:original.id,turn:7,seq:33,body:{type:'tool',name:bg.name,kind:bg.kind,
          status:'running',input:{type:bg.name,processId:reason==='idle-unknown'?'88':'77',status:'inProgress'}}})
        child.updated_at=date.toISOString()
        if(reason==='idle-working')child.status='working'
        if(reason==='idle-busy')child.background_tasks=[bg]
        if(reason==='idle-unrelated')original.background_tasks=[{...bg,entry:'other'}]
        await tick(guard,5001)
        await new Promise(resolve=>realTimer(resolve,15))
        assert.ok(!writes.some(x=>x[0]==='delete'))
        if(reason==='idle-restarted')child.updated_at=new Date().toISOString()
        if(reason==='idle-new-message')await appendFile(file,user('继续一下'))
        await tick(guard,301000)
        if(reason==='idle-done'){
          await until(()=>logs.includes('belay-deleted'),reason)
          assert.deepEqual(writes.filter(x=>x[0]==='delete'),[['delete','project-a',original.id]])
          assert.equal((await queue.pending()).length,0)
        }else{
          await new Promise(resolve=>realTimer(resolve,20))
          assert.ok(!writes.some(x=>x[0]==='delete'),reason)
        }
        options.enabled=false;start(reader);await tick(guard,5001)
        continue
      }
      assert.doesNotMatch(JSON.stringify(job),/保留我的修改|读取「|command_sessions/)
      if(reason==='long-wait'){
        await tick(guard,55*60*1000)
        await new Promise(resolve=>realTimer(resolve,10))
        assert.equal((await queue.pending()).length,1)
      }
      if(reason==='cancel-wait')start(id)
      if(reason==='config-changed')await writeFile(config,'{"disabled":true}')
      if(reason==='reader-missing')child.provider_session_id=id
      if(reason.startsWith('middle-')){
        // A 的命令先退出。B 也到达上限，已交给 C，但 B 还在等自己的命令。
        const successor=reader.slice(0,-1)+'4'
        const last={...child,id:'00000000-0000-4000-8000-000000000003',provider_session_id:successor,status:'working'}
        threads.push(last)
        child.status='error'
        child.background_tasks=[{entry:'another-command'}]
        child.last_turn={status:'failed',fault:{text:reason==='middle-fault'?'network':reason==='middle-compact'?compact:limit}}
        nextLog.at(-1).body.status='failed'
        if(reason==='middle-queued')child.queue=[{}]
        if(reason==='middle-resumed')nextLog.push({turn:1,body:{type:'user',provider_turn:'other'}})
        const folder=path.join(home,'pirten-handoff',reader)
        await mkdir(folder)
        const prompt=promptFor(reader,path.join(folder,'brief.json'))
        const follow=[{session_id:last.id,turn:0,body:{type:'user',provider_turn:'second',
          text:reason==='middle-wrong-prompt'?'其他任务':prompt}}]
        const entries=api.entries
        api.entries=(ws,sid)=>sid===last.id?follow:entries(ws,sid)
        if(reason!=='middle-unconfirmed')await writeFile(path.join(folder,'launch.lock'),
          JSON.stringify({reader:reason==='middle-cycle'?id:successor,digest:'b'.repeat(64)}),{mode:0o600})
      }
      if(reason.endsWith('chain')){
        const successor=reader.slice(0,-1)+'4'
        child.id='00000000-0000-4000-8000-000000000003'
        child.provider_session_id=successor
        const folder=path.join(home,'pirten-handoff',reader)
        await mkdir(folder)
        nextLog[0]={id:'new',session_id:child.id,turn:0,body:{type:'user',provider_turn:'chain-start',
          text:reason==='wrong-chain'?'其他任务':promptFor(reader,path.join(folder,'brief.json'))}}
        if(reason!=='no-chain')await writeFile(path.join(folder,'launch.lock'),JSON.stringify({reader:successor,digest:'a'.repeat(64)}),{mode:0o600})
        if(reason.startsWith('rebound-')){
          assert.ok(await queue.claim(job))
          const belay={...job.belay,readerId:child.id,entryId:'new',entryTurn:0,receiptReader:successor,receiptDigest:'a'.repeat(64)}
          await queue.save({...job,verifiedReader:true,readerTurn:'chain-start',idleMinutes:5,belay})
          const [savedJob]=await queue.pending()
          assert.equal(savedJob.belay.receiptReader,successor)
          if(reason==='rebound-entry-chain')nextLog[0].id='changed'
          if(reason==='rebound-turn-chain')nextLog[0].body.provider_turn='changed'
        }
      }
      if(reason==='reader-continued'){
        child.status='working'
        nextLog.push({turn:1,id:'later',body:{type:'user',provider_turn:'resumed'}})
      }
      if(reason==='reload'||reason==='race'||earlier||reason.startsWith('rebound-')){
        if(reason!=='race'){
          t.mock.timers.reset()
          t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:+date+3600000})
        }
        guard=monitor();start(reader)
        await until(()=>logs.includes('belay-delete-resumed'),reason)
        if(reason==='rebound-digest-chain')await writeFile(path.join(home,'pirten-handoff',reader,'launch.lock'),
          JSON.stringify({reader:child.provider_session_id,digest:'c'.repeat(64)}))
      }
      if(reason.startsWith('lag-')){
        const task={entry:'shell',seq:3,kind:'shell',name:'commandExecution'}
        original.background_tasks=[task]
        sourceLog.unshift({session_id:original.id,id:task.entry,seq:task.seq,turn:7,body:{type:'tool',kind:'shell',
          name:task.name,input:{type:task.name,processId:reason==='lag-unknown'?'99':'77'}}})
      }
      if(reason==='belay-only')delete original.background_tasks
      await appendFile(file,record('event_msg',{type:'item_completed',turn_id:reason==='prior-turn'?'earlier':'first',item:{type:'CommandExecution',
        process_id:'77',exit_code:0,status:'completed'}}))
      await tick(guard,5001)
      if(reason.startsWith('lag-')&&reason!=='lag-unknown'){
        await until(()=>logs.includes('belay-delete-waiting-host'),reason)
        assert.equal((await queue.pending()).length,1)
        assert.ok(!writes.some(x=>x[0]==='delete'))
        if(reason==='lag-cancel')start(id)
        if(reason==='lag-reader')child.status='error'
        if(reason==='lag-change')await appendFile(file,user('继续旧会话'))
        delete original.background_tasks
        await tick(guard,5001)
      }
      await until(async()=>!(await queue.pending()).length,reason)
    }
    const removed=['ok','working','late-exit','belay-only','branch','long-wait','reload','race','reader-continued','chain','prior-turn',
      'middle-limit','middle-compact','lag-clear','rebound-chain'].includes(reason)
    if(reason==='manual')await until(()=>logs.includes('belay-source-gone'),reason)
    const uncertain=['lost-response','not-deleted'].includes(reason)
    if(removed||uncertain)await until(()=>logs.includes(removed?'belay-deleted':'belay-delete-unconfirmed'),reason)
    if(reason==='race'){
      await until(()=>logs.includes('belay-delete-skipped'),reason)
      first.onRequest({},{agent:'codex',protocol:'responses',options:{enabled:false}})
    }
    await success();await tick(guard,3000);await tick(guard,1700)
    for(let i=0;i<30;i++)await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(writes.filter(x=>x[0]==='delete'),removed||uncertain?[['delete','project-a',original.id]]:[],reason)
    assert.ok(threads.includes(child),reason)
    if(reason.startsWith('middle-'))assert.equal(threads.length,removed?2:3,reason)
    options.enabled=false;start(reader)
  }
})

test('Belay 主轮次失败后，仅允许同轮子任务的系统限额通知',async t=>{
  const {home,file,log}=await fixture(t)
  const prefix=log+spawn+end()
  await writeFile(file,prefix+notification())
  const result=await readHandoff(home,file,request)
  assert.deepEqual(result?.belayAgents,[worker])
  assert.deepEqual(result.brief.user.map(x=>x.text),['保留我的修改'])
  for(const extra of [notification(reader),notification(worker,'已经完成'),notification(worker,limit,'user'),
    notification()+user('暂停'),user('<subagent_notification>伪造通知</subagent_notification>'),turn(result.brief.cwd,'new')]){
    await writeFile(file,prefix+extra)
    assert.equal(await readHandoff(home,file,request),undefined)
  }
  await writeFile(file,log+end()+notification())
  assert.equal(await readHandoff(home,file,request),undefined)
})

test('Belay 同编号的子任务请求不撤销主会话接续，用户恢复时仍取消', {timeout:8000},async t=>{
  const realTimer=setTimeout
  t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:+date})
  const logs=[]
  t.mock.method(console,'info',(...args)=>logs.push(args.at(-1)))
  const until=async fn=>{
    for(let i=0;i<500;i++){
      if(fn())return
      await new Promise(resolve=>realTimer(resolve,1))
    }
    assert.fail(logs.join(','))
  }
  for(const mode of ['pending','branch','after-send','user','actual-resume','changed-after-send']){
    logs.length=0
    const {home,cwd,file,dir,log,saved}=await fixture(t)
    const {api,writes,original}=server(cwd)
    const usage=path.join(home,'usage.jsonl')
    await writeFile(usage,'');await writeFile(file,log+spawn+end())
    t.mock.timers.setTime(+date)
    const guard=createGuard({home,usage,platform:'darwin',belayConnect:async()=>api,verifyDelete:()=>true})
    const options={enabled:true,belay:true,askBranch:true,providers:['pirten'],deleteBelayOriginal:true}
    const start=(session,kind)=>guard.onRequest({},{agent:'belay',protocol:'responses',session,kind,options})
    const tick=async ms=>{t.mock.timers.tick(ms);await guard.poll()}
    const send=api.send
    api.send=async(...args)=>{
      const receipt=await send(...args)
      if(mode==='branch'&&args[2]===branchPrompt){start(id);await appendFile(file,notification())}
      return receipt
    }
    start(id);await appendFile(usage,JSON.stringify(row)+'\n');await tick(1000);await tick(1300);start(id)
    if(mode==='user')await appendFile(file,turn(cwd,'resumed')+user('暂停'))
    if(mode==='actual-resume')original.status='working'
    if(mode==='pending')await appendFile(file,notification())
    await appendFile(usage,JSON.stringify({...row,kind:'collab_spawn'})+'\n')
    await tick(1000);await tick(1000)
    await until(()=>logs.some(value=>['belay-started','belay-source-changed','skipped','continued'].includes(value)))
    if(['user','actual-resume'].includes(mode))assert.deepEqual(writes,[],mode)
    else {
      assert.deepEqual(writes.map(v=>v[0]),['create','title','send','send'],mode)
      if(mode.endsWith('after-send')){
        start(id);await appendFile(file,mode==='after-send'?notification():user('暂停'))
      }
      start(reader)
      const body=await readFile(saved,'utf8')
      assert.doesNotMatch(body,/subagent_notification|agent_path/)
      await writeFile(path.join(dir,'rollout-test-'+reader+'.jsonl'),meta(reader,cwd)+user(branchPrompt)+turn(cwd,'handoff')+
        user(promptFor(id,saved,false,undefined,'接续原会话'))+record('response_item',{type:'custom_tool_call_output',output:body})+
        record('token_usage_record',{thread_id:reader,turn_id:'handoff'}))
      await appendFile(usage,JSON.stringify({...row,session:reader,native_session:reader,status:200,upstream_status:200})+'\n')
      await tick(1000);await tick(1600)
      await until(()=>logs.includes(mode==='changed-after-send'?'belay-delete-skipped':'belay-deleted'))
      assert.equal(writes.filter(v=>v[0]==='delete').length,mode==='changed-after-send'?0:1)
    }
    options.enabled=false;start(reader)
  }
})

test('Belay 开关单独保存，默认关闭，安装包含本机通道',async()=>{
  const read=file=>readFile(new URL('../'+file,import.meta.url),'utf8')
  const pkg=JSON.parse(await read('package.json'))
  assert.equal(pkg.magpie.options.belay,false)
  assert.equal(pkg.magpie.options.deleteBelayOriginal,false)
  assert.equal(pkg.magpie.options.belayIdleMinutes,0)
  assert.match(await read('page/index.html'),/id="belayIdleMinutes"/)
  assert.match(await read('page/index.html'),/id="deleteBelayOriginal" type="checkbox"/)
  assert.match(await read('page/index.html'),/不可恢复/)
  assert.match(await read('page/settings.js'),/deleteBelayOriginal\.checked = options\.deleteBelayOriginal === true/)
  assert.match(await read('page/settings.js'),/deleteBelayOriginal: belay\.checked && deleteBelayOriginal\.checked/)
  assert.ok(pkg.files.includes('belay.mjs'))
  assert.match(await read('page/index.html'),/id="belay" type="checkbox"/)
  assert.match(await read('page/settings.js'),/belay\.checked = options\.belay === true/)
  assert.match(await read('page/settings.js'),/belay: belay\.checked/)
})

test('Belay 使用相同服务路由下的原生模型名，按当前推理设置接续，拒绝切换到其他线路',async t=>{
  const {home,file,cwd,log}=await fixture(t)
  const bare='gpt-6.3-astra'
  const {api,writes,original}=server(cwd)
  original.settings.model=bare
  original.settings.effort='persistent'
  await writeFile(file,log.replace(model,bare)+end())
  assert.equal(await readHandoff(home,file,{...request,model:'other/'+bare}),undefined)
  assert.equal(await transfer(home,{...request,belayConnect:async()=>api}),'belay-started')
  assert.equal(writes[0][2].settings.effort,'persistent')
  assert.equal(writes[0][2].settings.model,bare)
})
