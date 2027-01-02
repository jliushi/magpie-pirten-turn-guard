import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,writeFile,rm,realpath,appendFile} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {candidate,readHandoff,cleanupReadBrief,branchPrompt,promptFor,surfaceFile,desktopWriter} from '../handoff.mjs'
import {launchDesktop,transfer,watchMacRuns} from '../launch.mjs'
import {archiveQueue,createGuard,followUsage} from '../pirten.hooks.mjs'
import {createMacDesktop,openMacThread} from '../desktop.mjs'
import {followUsage as monitor,cursorFile} from '../usage.mjs'
import {readNotices} from '../runtime.mjs'
import {supplierStop} from '../stop.mjs'

const date=new Date(2026,11,25,15), start=date.getTime().toString(16).padStart(12,'0')
const id=start.slice(0,8)+'-'+start.slice(8)+'-7000-8000-000000000001',reader=id.slice(0,-1)+'2'
const model='pirten/example',err='pirten: 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续。'
const usage={t:date,ms:0,ep:'/backend-api/codex/responses',status:400,upstream_status:400,agent:'codex',session:id,provider:'pirten',req:model,err}
const request={...candidate(usage,+date,'pirten','codexhost'),desktop:true}
const mac={desktop:true,belay:true,children:true}
const row={...usage,err:''}
for (const failure of [
  '当前会话已达 130 轮上限，建议整理交接摘要后在新会话中继续。',
  '本会话累计调用已达 140 次上限，跨日不清零，重发也可能计次。请新开会话继续。',
  '当前会话输入上下文已达 400K 上限，请直接新开一个会话继续。',
  '当前会话已达 100 轮上限，建议整理交接摘要后在新会话中继续。',
  '本会话累计调用已达 100 次上限，请新开会话继续。',
  '当前会话输入上下文已达 1M 上限，请直接新开一个会话继续。',
  '当前会话已达 80 轮上限，请新开会话继续。',
  '当前会话已达 80 轮上限，建议整理交接摘要后在新会话中继续。',
  '本会话累计调用已达 95 次上限，请新开会话继续。'
])
test(failure + '三种 Mac 客户端均核对上限和新开会话指令',async t=>{
  for(const [originator,target,surface] of [['Codex Desktop','codexhost','desktop'],['codexhost_identity_reader','codexhost','codexhost'],['belay','belay','belay']]) {
    const {home,file,log}=await fixture(t,{originator})
    const event={...usage,agent:target==='belay'?'belay':'codex',err:failure}
    const r=candidate(event,+date,'pirten',target,true,{extended:true})
    assert.equal(r.limit,true)
    assert.equal(r.kind,undefined)
    await writeFile(file,log.replace(err,failure))
    assert.equal((await readHandoff(home,file,{...r,desktop:true}))?.surface,surface)
    await writeFile(file,log.replace(err,'当前会话已达 80 轮上限，等待用户确认'))
    assert.equal(await readHandoff(home,file,{...r,desktop:true}),undefined)
  }
})

test('Mac 只在上游拒绝时接续，跳过旧版提前接续游标和成功预警',async t=>{
  const {home}=await fixture(t),found=[],gateway=path.join(home,'usage.jsonl')
  const boot=()=>monitor(gateway,r=>found.push(r),undefined,undefined,home,{durable:true,mac})
  await boot()(+date,'pirten')
  const state=JSON.parse(await readFile(cursorFile(home),'utf8'))
  state.pending=[{...request,startedAt:+date,trigger:'turn',turn:'old',preemptive:{rounds:70,calls:70}}]
  await writeFile(cursorFile(home),JSON.stringify(state))
  const poll=boot()
  await writeFile(gateway,Array.from({length:130},(_,i)=>JSON.stringify({...usage,err:'111 轮 / 119 次调用 / 340K 输入预警',
    status:200,upstream_status:200,response_id:'r'+i})+'\n').join(''))
  await poll(+date,'pirten')
  assert.equal(found.length,0)
  await appendFile(gateway,JSON.stringify({...usage,err:'当前会话已达 130 轮上限，请新开会话继续。'})+'\n')
  await poll(+date,'pirten')
  assert.equal(found.length,1)
  assert.equal(found[0].limit,true)
})

test('Mac 游标在重载后恢复两种路径的主任务和子任务，不保存报错正文，完成后不重放',async t=>{
  const {home}=await fixture(t),found=[],log=path.join(home,'usage.jsonl')
  const boot=()=>monitor(log,r=>found.push(r),undefined,undefined,home,{durable:true,mac})
  const first=boot()
  await first(+date,'pirten')
  await writeFile(log,[row,{...row,agent:'belay',kind:'collab_spawn',ep:'/v1/responses',err:'不保存的报错原文'}].map(x=>JSON.stringify(x)+'\n').join(''))
  await first(+date,'pirten')
  assert.deepEqual(found.map(x=>x.target),['codexhost','belay'])
  assert.equal(found[0].kind,'other400');assert.equal(found[1].child,true)
  assert.doesNotMatch(await readFile(cursorFile(home),'utf8'),/不保存的报错原文/)
  const next=boot();await next(+date+90000,'pirten')
  assert.equal(found.length,4);assert.equal(found.at(-1).child,true)
  for(const r of found)next.complete(r)
  await next(+date+91000,'pirten');await boot()(+date+92000,'pirten')
  assert.equal(found.length,4)
})

test('Mac 手动停用后再开启时不补发待处理任务或停用期间的错误',async t=>{
  const {home}=await fixture(t),log=path.join(home,'usage.jsonl')
  const boot=()=>createGuard({home,usage:log,platform:'darwin',durable:true,macDesktop:{}})
  const set=(guard,enabled)=>guard.onRequest(null,{protocol:'responses',kind:'startup',options:{enabled,providers:['pirten'],delaySeconds:30}})
  const pending=async()=>JSON.parse(await readFile(cursorFile(home),'utf8')).pending.map(r=>r.id)
  const add=session=>appendFile(log,JSON.stringify({...row,session,t:new Date()})+'\n')
  const a=boot(),b=boot();t.after(()=>{a.dispose();b.dispose()})
  await writeFile(log,'');set(a,true);await a.poll();await add(id);await a.poll()
  assert.deepEqual(await pending(),[id])
  set(a,false);await a.poll();await add(reader)
  set(b,true);await b.poll();assert.deepEqual(await pending(),[])
  await add(reader);await b.poll();assert.deepEqual(await pending(),[reader])
})

test('Mac 桌面排队回执不明时保留摘要供同一个接手会话读取',async t=>{
  const {home,saved}=await fixture(t)
  const macDesktop={start:async()=> 'desktop-unconfirmed'}
  assert.equal(await transfer(home,{...request,macDesktop}),'desktop-unconfirmed')
  assert.equal(JSON.parse(await readFile(saved,'utf8')).source,id)
})

test('Mac 普通 400 核对同轮失败，排除取消、权限、风控拒绝和用户新消息',async t=>{
  const {home,file,log}=await fixture(t)
  const ordinary={...candidate(row,+date,'pirten','codexhost',true,{extended:true}),desktop:true}
  await writeFile(file,log.replace(err,''));assert.equal((await readHandoff(home,file,ordinary)).surface,'desktop')
  for(const change of [log.replace(err,'权限不足'),log.replace(err,'敏感违规'),log+user('新的要求')]){
    await writeFile(file,change);assert.equal(await readHandoff(home,file,ordinary),undefined)
  }
  for(const fields of [{err_type:'agent_canceled'},{err:'密钥泄露'},{client_ip:'192.0.2.1'},{upstream_status:502},{err_type:'content_filter'}]){
    assert.equal(candidate({...row,...fields},+date,'pirten','codexhost',true,{extended:true}),undefined)
  }
  assert.equal(supplierStop({...row,agent:'belay',err:'检测到敏感违规内容'},new Set(['pirten']),0,mac)?.category,'sensitive-content')
})

for (const upgrading of [true,false])
test('Mac '+(upgrading?'升级时撤回旧版提前接续':'停用时撤回交接')+'，保留用户排队消息',async t=>{
  const {home,saved}=await fixture(t),folder=path.dirname(saved)
  await mkdir(folder,{recursive:true});await mkdir(path.dirname(surfaceFile(home,reader)),{recursive:true})
  await writeFile(surfaceFile(home,reader),JSON.stringify({surface:'desktop',source:id}))
  await writeFile(path.join(folder,'successor.json'),JSON.stringify({macProvider:'pirten',thread:reader,submitted:true,turn:'one'}))
  const entry=(key,client,text)=>({id:key,clientUserMessageId:client,input:[{type:'text',text}]})
  const queued=[entry('user','other','用户消息'),entry('branch','pirten-branch-'+id,branchPrompt),entry('handoff','pirten-'+id,promptFor(id,saved))]
  const server=async(_bin,_env,work)=>work({call:async(method,p)=>{
    assert.equal(p.threadId,reader)
    if(method==='thread/queue/list')return {data:queued}
    assert.equal(method,'thread/queue/delete');queued.splice(queued.findIndex(e=>e.id===p.queuedSubmissionId),1);return {}
  }})
  const desktop=createMacDesktop(home,{codex:['test'],server})
  await desktop.withdraw(p=>p==='pirten');assert.equal(queued.length,3)
  if(upgrading) await writeFile(path.join(folder,'handoff.json'),JSON.stringify({turn:'one',preemptive:true}))
  await desktop.withdraw(()=>upgrading)
  assert.deepEqual(queued.map(e=>e.id),['user'])
  assert.equal(JSON.parse(await readFile(path.join(folder,'successor.json'))).cancelled,true)
})
const line=(type,payload)=>JSON.stringify({timestamp:date,type,payload})+'\n'
const user=text=>line('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]})
async function fixture(t,meta={}){
  const home=await mkdtemp(path.join(await realpath(os.tmpdir()),'mac-desktop-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const dir=path.join(home,'sessions','2026','12','25'),file=path.join(dir,'rollout-test-'+id+'.jsonl')
  const dest=path.join(dir,'rollout-test-'+reader+'.jsonl'),saved=path.join(home,'pirten-handoff',id,'brief.json')
  await mkdir(dir,{recursive:true})
  const header=(key,originator,extra={})=>line('session_meta',{id:key,cwd:home,originator,source:'vscode',thread_source:'user',model_provider:'openai',...extra})
  const turn=turn_id=>line('event_msg',{type:'task_started',turn_id})+line('turn_context',{turn_id,cwd:home,model,effort:'max',approval_policy:'never',sandbox_policy:{type:'danger-full-access'}})
  const log=header(id,'Codex Desktop',meta)+turn('old')+user('继续当前任务')+line('event_msg',{type:'task_complete',turn_id:'old',error:{message:err}})
  await writeFile(file,log)
  const response=async()=>{
    const body=await readFile(saved,'utf8')
    await writeFile(dest,header(reader,'pirten_guard')+user('<environment_context>')+turn('branch')+user(branchPrompt)+turn('next')+
      user(promptFor(id,saved,false,undefined,'接续原会话'))+line('response_item',{type:'function_call_output',output:body})+line('token_usage_record',{thread_id:reader,turn_id:'next'}))
  }
  return {home,dir,file,log,dest,saved,response}
}

test('Mac 桌面端只接收已启用的桌面主会话，拒绝编辑器、其他客户端和没有接续记录的来源',async t=>{
  for(const [meta,want] of [[{},true],[{model_provider:'magpie',originator:'codex_work_desktop'},true],
    [{originator:'codex_vscode'},false],[{originator:'belay'},false],[{originator:'pirten_guard'},false],
    [{thread_source:'subagent'},false],[{model_provider:'other'},false],[{source:'cli'},false]]){
    const {home,file}=await fixture(t,meta)
    const result=await readHandoff(home,file,request)
    assert.equal(result?.surface,want?'desktop':undefined)
    assert.equal(await readHandoff(home,file,{...request,desktop:false}),undefined)
  }
})

test('Mac 原生后台终端接手后只按已登记的 CLI 来源续接和清理摘要，不触发桌面归档',async t=>{
  const {home,file,dest,saved,response}=await fixture(t,{originator:'codex-tui',source:'cli',model_provider:'magpie'})
  const route={...request,desktop:false,cli:true}
  const result=await readHandoff(home,file,route)
  assert.equal(result?.surface,'cli')
  await mkdir(path.dirname(saved),{recursive:true})
  await writeFile(saved,JSON.stringify(result.brief,null,2))
  await writeFile(path.join(path.dirname(saved),'launch.lock'),'1')
  await response()
  await writeFile(dest,(await readFile(dest,'utf8')).replaceAll('"model_provider":"openai"','"model_provider":"magpie"')+
    line('event_msg',{type:'task_complete',turn_id:'next',error:{message:err}}))
  const next={...route,id:reader,background:true}
  assert.equal(await readHandoff(home,dest,next),undefined)
  assert.equal(await cleanupReadBrief(home,reader,'cli'),'unrelated')
  await mkdir(path.dirname(surfaceFile(home,reader)),{recursive:true})
  await writeFile(surfaceFile(home,reader),JSON.stringify({surface:'cli',source:id}))
  assert.equal(await cleanupReadBrief(home,reader,'desktop'),'unrelated')
  assert.equal(await cleanupReadBrief(home,reader,'cli',()=>assert.fail('终端不能触发归档'),0),'removed')
  assert.equal(await readHandoff(home,dest,{...next,cli:false}),undefined)
  assert.equal((await readHandoff(home,dest,next))?.surface,'cli')
})

test('Mac 监控只为已启用的桌面线程接受无前缀的模型名',async t=>{
  const {home,file,log}=await fixture(t)
  const row={...usage,req:'example'}
  assert.equal(candidate(row,+date,'pirten','codexhost'),undefined)
  const pathName=path.join(home,'usage.jsonl'),pending=[]
  const poll=followUsage(pathName,r=>pending.push(r),undefined,'codexhost',false,undefined,true)
  await writeFile(pathName,JSON.stringify(row)+'\n')
  await poll(+date,new Set(['pirten']))
  assert.equal(pending.length,1)
  for (const [origin,expected] of [['Codex Desktop','desktop'],['codexhost_identity_reader',undefined],['codex_vscode',undefined]]){
    await writeFile(file,log.replace(model,row.req).replace('Codex Desktop',origin))
    assert.equal((await readHandoff(home,file,{...pending[0],desktop:true}))?.surface,expected)
  }
})

test('桌面接续线程只有对应来源记录时可以继续，后台命令按实际启动轮次核对',async t=>{
  const {home,file,log}=await fixture(t,{originator:'pirten_guard'})
  const route=candidate({...usage,agent:'pirten_guard'},+date,'pirten','codexhost',true)
  const input={...route,desktop:true}
  assert.equal(await readHandoff(home,file,input),undefined)
  const marker=surfaceFile(home,id)
  await mkdir(path.dirname(marker),{recursive:true})
  await writeFile(marker,JSON.stringify({surface:'desktop',source:reader}))
  const commands=line('response_item',{type:'message',role:'developer',content:[{type:'input_text',text:'<command_sessions>running 17</command_sessions>'}]})
  const first=line('event_msg',{type:'task_started',turn_id:'earlier'})+commands
  await writeFile(file,log.replace(line('event_msg',{type:'task_started',turn_id:'old'}),first+line('event_msg',{type:'task_started',turn_id:'old'})+commands))
  const result=await readHandoff(home,file,input)
  assert.deepEqual(result.commandTurns,{'17':'earlier'})
  await appendFile(file,line('event_msg',{type:'item_completed',turn_id:'earlier',item:{type:'CommandExecution',process_id:'17',status:'completed',exit_code:0}}))
  assert.deepEqual((await readHandoff(home,file,input)).runningCommands,[])
})

test('Mac 只向指定的桌面应用传入已校验的线程链接，慢启动和分段文件都不重复打开',async t=>{
  const {home,dest}=await fixture(t)
  const codex=['/Applications/ChatGPT.app/Contents/Resources/codex']
  const calls=[]
  const open=thread=>openMacThread(thread,codex,async(...args)=>{calls.push(args)})
  await assert.rejects(open(reader+'&bad'),/desktop-invalid-target/)
  let polls=0
  const options={current:async()=>true,claim:()=>true,opened:()=>polls>0}
  const result=await launchDesktop(home,{source:id},reader,options,open,async()=>{
    if(++polls===22) await writeFile(dest.replace('.jsonl','_'+id+'.jsonl'),user(promptFor(id,'brief.json')))
  })
  assert.equal(result,'desktop')
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].slice(0,2),['/usr/bin/open',['-a','/Applications/ChatGPT.app','codex://threads/'+reader]])
  assert.equal(calls[0][2].shell,false)
})

test('Orca 创建的会话只有同一桌面进程持有写锁且正在写入该记录才可改道',{skip:process.platform==='win32'},async t=>{
  const {home,file}=await fixture(t,{originator:'orca_desktop'})
  const lock=path.join(home,'thread-writer-locks',id+'.lock')
  await mkdir(path.dirname(lock));await writeFile(lock,'')
  const {lstat}=await import('node:fs/promises')
  const fd=async f=>{const s=await lstat(f);return ['f4','au','D0x'+s.dev.toString(16),'i'+s.ino].join('\n')+'\n'}
  const held=await fd(lock),writing=await fd(file)
  const app='/Applications/ChatGPT.app/Contents/'
  const cli=app+'Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
  const owner=async (list,exe=cli,parent=app+'Frameworks/Codex Helper')=>desktopWriter(home,id,file,Date.now()+5000,
    async (command,args)=>({stdout:command.endsWith('lsof')?list:args.includes('123')?'44 '+exe+'\n':parent+'\n'}))
  const valid='p123\n'+held+writing
  assert.ok(await owner(valid))
  for(const bad of ['p123\n'+held,'p123\n'+held+'p124\n'+writing,valid+'p456\n'+held,valid.replaceAll('au','ar')])
    assert.ok(!await owner(bad))
  assert.ok(!await owner(valid,'/tmp/codex'))
  assert.ok(!await owner(valid,cli,'/usr/bin/python3'))
  assert.ok(!await desktopWriter(home,id,file,+date-86400000,async()=>({stdout:valid})))
  const route={...request,orca:true,desktopWriter:async()=>'verified'}
  assert.equal(await readHandoff(home,file,{...route,desktop:false}),undefined)
  let checks=0
  const status=await transfer(home,{...route,desktopWriter:async()=>++checks===1?'first':'changed',
    macDesktop:{start:()=>assert.fail('已换写入方，不能启动')}})
  assert.equal(status,'continued')
})

test('Orca 工作树转到桌面主目录只认可同仓库和失败轮次确认的新目录',{skip:process.platform==='win32'},async t=>{
  const {home,file,log}=await fixture(t,{originator:'orca_desktop'})
  const work=path.join(home,'linked'),other=path.join(home,'other')
  const git=(...args)=>execFileSync('git',['-C',home,...args],{stdio:'pipe'})
  git('init','-q');git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','--allow-empty','-m','fixture')
  git('-c','core.hooksPath=/dev/null','worktree','add','--detach',work)
  git('init','-q',other)
  const route={...request,orca:true,desktopWriter:async()=>'verified'}
  const write=async (cwd,settings=cwd)=>{
    const events=log.trim().split('\n').map(raw=>JSON.parse(raw))
    events[0].payload.cwd=work
    events[2].payload.cwd=cwd
    if(settings) events.splice(3,0,{type:'event_msg',payload:{type:'thread_settings_applied',thread_id:id,thread_settings:{model,cwd:settings}},timestamp:date})
    await writeFile(file,events.map(e=>JSON.stringify(e)+'\n').join(''))
  }
  await write(home)
  const hit=await readHandoff(home,file,route)
  assert.equal(hit?.surface,'desktop');assert.equal(hit.brief.cwd,home)
  assert.equal(await readHandoff(home,file,{...route,desktopWriter:async()=>undefined}),undefined)
  for(const args of [[other],[home,work],[home,null],[path.join(home,'sessions')]]){
    await write(...args);assert.equal(await readHandoff(home,file,route),undefined)
  }
})

test('Orca 单个问题仅接受同轮原样引用并选择了明确选项的用户答复',async t=>{
  const {home,file,log}=await fixture(t,{originator:'orca_desktop'})
  const route={...request,orca:true,desktopWriter:async()=>'verified'}
  const ask=(id,n=1)=>line('response_item',{type:'function_call',name:'request_user_input_async',call_id:id,
    arguments:JSON.stringify({questions:Array(n).fill({title:'是否测试？',options:['仅做离线检查','开始测试']})})})
  const reply=user('> 是否测试？\n\n仅做离线检查')
  const check=async inserted=>{
    await writeFile(file,log.replace(user('继续当前任务'),user('继续当前任务')+inserted))
    return readHandoff(home,file,route)
  }
  const ok=await check(ask('a')+reply)
  assert.ok(ok);assert.match(ok.brief.user.at(-1).text,/仅做离线检查/)
  for(const input of [ask('a'),ask('a',2)+reply,ask('a')+ask('b')+reply,ask('a')+user('> 别的问题\n\n仅做离线检查'),
    ask('a')+user('> 是否测试？\n\n不确定'),ask('a')+reply+ask('b')])assert.equal(await check(input),undefined)
})

for(const migrated of [false,true])
test((migrated?'Orca 转到桌面后':'Mac 桌面端')+'核实来源、交接回执和接手轮次，等待写入锁释放后归档一次', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}, async t=>{
  const originator=migrated?'orca_desktop':'Codex Desktop'
  const {home,file,dest,saved,response}=await fixture(t,{originator})
  const opened=[],archived=[],queued=[]
  const source={id,source:'vscode',originator,modelProvider:'openai',threadSource:'user',cwd:home,model,path:file,projectId:'project'}
  const child={...source,id:reader,originator:'pirten_guard',path:dest}
  const state={archived:false,readerStatus:'completed',pending:[]}
  const api=async(_cmd,_env,run)=>run({call:async(method,p)=>{
    const old=p.threadId===id
    switch(method){
      case 'thread/read':return {thread:old?source:child}
      case 'thread/goal/get':return {goal:null}
      case 'thread/queue/list':return {data:old?state.pending:queued,nextCursor:null}
      case 'thread/turns/list':return {data:old?[{id:'old',status:'failed',error:{message:err}}]:[{id:'next',status:state.readerStatus}]}
      case 'thread/start':
        assert.equal(p.modelProvider,'openai');assert.equal(p.projectId,'project');assert.equal(p.model,model)
        return {thread:child,model,modelProvider:'openai',approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},cwd:home,reasoningEffort:'max'}
      case 'thread/resume':
        assert.equal(queued.length,0)
        return {thread:child,model,modelProvider:'openai',approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},cwd:home,reasoningEffort:'max',activePermissionProfile:{id:':danger-full-access'}}
      case 'thread/settings/update':
        await writeFile(dest,line('event_msg',{type:'thread_settings_applied',thread_id:reader,thread_settings:{
          model,model_provider_id:'openai',approval_policy:'never',reasoning_effort:'max'}}))
        return {}
      case 'thread/inject_items':case 'thread/name/set':return {}
      case 'thread/queue/add':queued.push(p);return {queuedSubmission:p}
      case 'thread/archive':archived.push(p.threadId);state.archived=true;return {}
      default:assert.fail(method)
    }
  }})
  const lookup=async()=>({id,cwd:home,rollout_path:file,source:'vscode',originator:source.originator,thread_source:'user',archived:+state.archived,is_pinned:0})
  const desktop=createMacDesktop(home,{codex:['test'],server:api,lookup,open:async thread=>{opened.push(thread);await response();queued.splice(0)},pause:async()=>{}})
  let ticket,proof
  const invoke=()=>transfer(home,{...request,askBranch:true,macDesktop:desktop,onHandoff:t=>{ticket=t},
    desktopWriter:async()=>{assert.ok(migrated);return 'verified'}},()=>assert.fail('不应调用 CodexHost'))
  assert.equal(await invoke(),'desktop');assert.deepEqual(opened,[reader]);assert.equal(ticket.reader,reader)
  assert.equal(await invoke(),'duplicate')
  assert.equal(await cleanupReadBrief(home,reader,'desktop',r=>{proof=r}),'retained')
  assert.equal(proof.readerTurn,'next');assert.equal(proof.desktopDigest,ticket.desktop.briefDigest)
  const config=path.join(home,'config');await writeFile(config,'{}');const queue=archiveQueue(home,config)
  const locks=path.join(home,'thread-writer-locks'),lock=path.join(locks,id+'.lock')
  await mkdir(locks)
  Object.assign(ticket,{archive:true,readerTurn:proof.readerTurn})
  state.pending=[{}]
  assert.equal(await desktop.archive(ticket,()=>true),'desktop-archive-skipped')
  state.pending=[]
  state.readerStatus='interrupted'
  await writeFile(path.join(locks,reader+'.lock'),'')
  const before=await readFile(dest,'utf8')
  for(const event of [{type:'turn_aborted',turn_id:'next'},{type:'task_complete',turn_id:'next',error:{message:'failed'}}]){
    await writeFile(dest,before+line('event_msg',event))
    assert.equal(await desktop.archive(ticket,()=>true),'desktop-archive-skipped')
  }
  await writeFile(dest,before)
  await writeFile(lock,'')
  let waiting
  ticket.waitForCommands=async reason=>{
    assert.equal(reason,'desktop');assert.deepEqual(archived,[])
    await queue.save(ticket);[waiting]=await queue.pending();assert.ok(waiting?.desktop)
    assert.equal(!!waiting.desktop.adopted,migrated);await rm(lock)
  }
  ticket.claimArchive=()=>queue.claim(waiting)
  assert.equal(await desktop.archive(ticket,()=>true),'desktop-archived')
  assert.deepEqual(archived,[id]);assert.deepEqual(await queue.pending(),[])
})

async function backgroundFixture(t,tries=0) {
  const fx=await fixture(t)
  const {home,file,dest,saved,response}=fx
  const folder=path.dirname(saved),runs=path.join(home,'pirten-handoff','desktop-runs')
  const result=await readHandoff(home,file,request)
  await mkdir(folder,{recursive:true});await mkdir(runs)
  await writeFile(saved,JSON.stringify({...result.brief,sourceBytes:result.version.size},null,2))
  await writeFile(path.join(folder,'launch.lock'),'1')
  await writeFile(path.join(folder,'successor.json'),JSON.stringify({thread:reader,turn:'old',macProvider:request.provider,acked:true}))
  await mkdir(path.dirname(surfaceFile(home,reader)))
  await writeFile(surfaceFile(home,reader),JSON.stringify({source:id,surface:'desktop'}))
  await response()
  assert.equal(await cleanupReadBrief(home,reader,'desktop',undefined,0),'removed')
  const run=path.join(runs,id+'.json')
  await writeFile(run,JSON.stringify({...request,thread:reader,turn:'old',sourceDigest:result.sourceDigest,last:'next',tries,at:+date}))
  const calls=[]
  const macDesktop={reuse:async(_result,_file,thread,action)=>{
    assert.equal(thread,reader);assert.ok(await action.current());calls.push(action);return true
  }}
  return {...fx,run,macDesktop,calls,watch:async(now=61000)=>watchMacRuns(home,macDesktop,async()=>true,+date+now)}
}

test('仅后台转发在原项目唤醒已核对的队列，队列发生变化时保留消息且不打开窗口',async t=>{
  const {home,file,dest}=await backgroundFixture(t)
  const result=await readHandoff(home,file,request)
  const source={id,source:'vscode',originator:'Codex Desktop',modelProvider:'openai',threadSource:'user',cwd:home,model,path:file,projectId:'project'}
  const child={...source,id:reader,originator:'pirten_guard',path:dest}
  for (const changed of [false,true]) {
    const events=[],queue=[]
    const server=async(_cmd,_env,run)=>run({holdForTurn(){},call:async(method,p)=>{
      const old=p.threadId===id
      switch(method){
        case 'thread/read':return {thread:old?source:child}
        case 'thread/goal/get':return {goal:null}
        case 'thread/turns/list':return {data:old?[{id:'old',status:'failed',error:{message:err}}]:[{id:'next',status:'completed'}]}
        case 'thread/queue/list':return {data:queue,nextCursor:changed && queue.length?'more':null}
        case 'thread/queue/add':events.push('add');queue.push(p);return {}
        case 'thread/resume':events.push('resume');return {thread:child,model,modelProvider:'openai',approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},cwd:home}
        default:throw new Error(method)
      }
    }})
    const client=createMacDesktop(home,{codex:['test'],server,open:async()=>events.push('open')})
    const status=await client.reuse(result,file,reader,{backgroundOnly:true,forward:true,clientId:'pirten-followup-test',
      input:[{type:'text',text:'补充'}],last:'next',current:async()=>true})
    assert.deepEqual(events,changed?['add']:['add','resume'])
    assert.equal(status,changed?'needs-open':true)
  }
})

test('Mac 后台只恢复已确认被中断的同一轮，双重轮询和重载不重复派发',async t=>{
  const {watch,calls,run}=await backgroundFixture(t,2)
  assert.equal(await watch(59000),false)
  await Promise.all([watch(),watch()])
  assert.equal(calls.length,1);assert.equal(calls[0].last,'next')
  assert.match(calls[0].input[0].text,/^【Pirten 接续恢复】/)
  assert.equal(JSON.parse(await readFile(run,'utf8')).tries,3)
  await watch(130000);assert.equal(calls.length,1)
})

test('Mac 后台遵守三次上限、写入锁、主动停止和两端用户的新活动',async t=>{
  for(const condition of ['max','lock','stop','user','source','finished']) {
    const {home,dest,file,calls,watch}=await backgroundFixture(t,condition==='max'?3:0)
    if(condition==='lock'){
      const dir=path.join(home,'thread-writer-locks');await mkdir(dir);await writeFile(path.join(dir,reader+'.lock'),'')
    }
    if(condition==='stop') await appendFile(dest,line('event_msg',{type:'turn_aborted',turn_id:'next'}))
    if(condition==='finished') await appendFile(dest,line('event_msg',{type:'task_complete',turn_id:'next'}))
    if(condition==='source' || condition==='user') await appendFile(condition==='source'?file:dest,user('我已经继续了'))
    await watch()
    assert.equal(calls.length,0,condition)
    const [notice]=await readNotices(home)
    if(condition==='finished') assert.equal(notice.done,true)
    else if(condition!=='lock') assert.equal(notice.status,'run-stopped',condition)
  }
})

test('Mac 原会话再次撞限只补发新增指令，并阻止成功、取消或接手端新活动后的转发',async t=>{
  for(const condition of ['limited','answered','interrupted','reader','unsafe','other-provider']) {
    const {home,dest,file,calls,macDesktop,log}=await backgroundFixture(t)
    await appendFile(dest,line('event_msg',{type:'task_complete',turn_id:'next'}))
    if(condition==='reader') await appendFile(dest,user('已接管'))
    if(condition==='answered' || condition==='interrupted') await appendFile(file,
      line('event_msg',{type:'task_started',turn_id:'middle'})+user('手动操作')+
      line('event_msg',{type:condition==='answered'?'task_complete':'turn_aborted',turn_id:'middle'}))
    const extra=log.split('\n').slice(1).join('\n').replaceAll('"old"','"later"').replace('继续当前任务','只做增量')
    await appendFile(file,condition==='unsafe'?extra.replace('danger-full-access','read-only'):extra)
    const invoke=()=>transfer(home,{...request,macDesktop,provider:condition==='other-provider'?'else':request.provider})
    if(condition==='limited') {
      assert.equal(await invoke(),'forwarded');assert.equal(await invoke(),'duplicate')
      assert.equal(calls.length,1);assert.match(calls[0].input[0].text,/只做增量/)
      assert.doesNotMatch(calls[0].input[0].text,/继续当前任务/)
    } else {
      assert.equal(await invoke(),'forward-refused',condition);assert.equal(calls.length,0)
    }
  }
})

test('Mac 桌面端只带已发送的图片，拒图时不发送，摘要不写入图像数据',async t=>{
  const {home,file,log}=await fixture(t)
  const urls=Array.from({length:8},(_,i)=>'data:image/png;base64,'+Buffer.from('test'+i).toString('base64'))
  const images=line('response_item',{type:'message',role:'user',content:urls.map(image_url=>({type:'input_image',image_url}))})
  const body=log.replace(user('继续当前任务'),images)
  await writeFile(file,body)
  const read=()=>readHandoff(home,file,request)
  const result=await read()
  assert.deepEqual(result.turn.attachments.map(i=>i.url),[urls[0],...urls.slice(-5)])
  assert.equal(result.brief.omittedImages,2);assert.ok(!JSON.stringify(result.brief).includes('base64'))
  await writeFile(file,body.replace(err,'只收文本。'+err))
  assert.equal((await read()).turn.attachments,undefined)
})

// 桌面接手者只收到安全的任务线索。输出没有原脚本、环境变量或可误用的系统 PID。
function desktopPending(log,kind='build'){
  const script=kind==='holder' ? "python3 -u -c '\nimport tempfile\nwith tempfile.TemporaryDirectory(prefix=\"check.\",dir=\"/private/tmp\") as d:\n    print(\"output=\"+d)\n    input()\n'" :
    'SENSITIVE_EXAMPLE=never-copy ./gradlew :hosts:sample:assembleDebugAndroidTest'
  const body=line('response_item',{type:'custom_tool_call',name:'exec',call_id:'job',
    input:'await tools.exec_command({cmd:'+String.fromCharCode(96)+script+String.fromCharCode(96)+',tty:true})'})+
    line('response_item',{type:'custom_tool_call_output',call_id:'job',output:[{type:'input_text',
      text:JSON.stringify({session_id:17,output:kind==='holder'?'output=/private/tmp/check.abcdefgh\r\n':''})}]})+
    line('world_state',{full:true,state:{command_sessions:{sessions:{17:{session_id:17,status:'Running',in_use:false}}}}})+
    line('response_item',{type:'message',role:'developer',content:[{type:'input_text',text:'<command_sessions>running 17</command_sessions>'}]})
  const split=log.trimEnd().lastIndexOf('\n')+1
  return log.slice(0,split)+body+log.slice(split)
}

test('Mac 桌面摘要交给接手者判断旧任务，限已开启归档的桌面端且兼容自定义提示',async t=>{
  for(const archive of [true,false]){
    const {file,log,home,saved}=await fixture(t)
    await writeFile(file,desktopPending(log))
    let prompt,brief
    const macDesktop={start:async(_r,_f,text)=>{
      prompt=text;brief=JSON.parse(await readFile(saved,'utf8'));return 'desktop-unconfirmed'
    }}
    const {continuation}=await import('../config.mjs')
    await transfer(home,{...request,macDesktop,archiveOriginal:archive,preferences:continuation({handoffPrompt:'接着做 {brief}'})})
    assert.match(prompt,/接着做/)
    if(!archive){assert.equal(brief.desktopArchive,undefined);assert.doesNotMatch(prompt,/desktopArchive/);continue}
    assert.match(prompt,/desktopArchive/)
    assert.equal(brief.desktopArchive.source,id)
    assert.equal(brief.desktopArchive.commands[0].session,'17')
    assert.match(brief.desktopArchive.commands[0].kind,/Gradle/)
    assert.doesNotMatch(JSON.stringify(brief.desktopArchive),/never-copy|SENSITIVE_EXAMPLE/)
    assert.match(brief.desktopArchive.check,/desktop-review\.mjs/)
    assert.match(brief.desktopArchive.rules,/继续等待/)
    assert.match(brief.desktopArchive.rules,/不需要/)
  }
})

async function idleDesktop(t,kind='build'){
  const {home,file,dest,saved,log}=await fixture(t)
  const folder=path.dirname(saved),digest='a'.repeat(64)
  await mkdir(folder,{recursive:true})
  await mkdir(path.dirname(surfaceFile(home,reader)),{recursive:true})
  await writeFile(path.join(folder,'launch.lock'),JSON.stringify({reader,digest}),{mode:0o600})
  await writeFile(surfaceFile(home,reader),JSON.stringify({source:id,surface:'desktop'}))
  await writeFile(file,desktopPending(log,kind))
  const result=await readHandoff(home,file,request)
  const end=line('event_msg',{type:'task_complete',turn_id:'next'})
  const reading=line('session_meta',{id:reader,source:'vscode',originator:'pirten_guard',cwd:home,model_provider:'openai'})+
    line('event_msg',{type:'task_started',turn_id:'next'})+line('token_usage_record',{thread_id:reader,turn_id:'next'})
  await writeFile(dest,reading+end)
  const state={time:0,active:true,lock:true,queue:[],goal:null,child:'completed',archived:false,claims:0,calls:[],reports:[],owner:true,pauses:0}
  const common={cwd:home,source:'vscode',threadSource:'user',model,modelProvider:'openai'}
  const server=async(_bin,_env,run,shared)=>run({call:async(method,p)=>{
    const old=p.threadId===id
    if(method==='thread/read')return {thread:{...common,id:p.threadId,originator:old?'Codex Desktop':'pirten_guard',path:old?file:dest}}
    if(method==='thread/turns/list')return {data:[old?{id:'old',status:'failed',error:{message:err}}:{id:'next',status:state.child}]}
    if(method==='thread/queue/list')return {data:state.queue}
    if(method==='thread/goal/get')return {goal:state.goal}
    if(method==='thread/loaded/list')return {data:shared && state.owner?[id]:[]}
    if(method==='thread/backgroundTerminals/list')return {data:state.terminals??[{processId:'17'}]}
    if(method==='thread/archive'){
      assert.equal(p.threadId,id);assert.equal(!!shared,state.lock);state.calls.push(state.time);state.archived=true;return {}
    }
    throw Error('unexpected method '+method)
  }})
  const ticket={archive:true,source:id,reader,sourceTurn:'old',readerTurn:'next',cwd:home,provider:'pirten',
    sourceBytes:result.version.size,sourceMtime:result.version.mtimeMs,sourceDigest:result.sourceDigest,
    runningCommands:result.runningCommands,desktop:{model,originator:'Codex Desktop',modelProvider:'openai',sourceFile:file,briefDigest:digest},
    allowIdleClose:()=>state.active,onArchiveWait:s=>state.reports.push(s),claimArchive:async()=>++state.claims===1,
    waitForCommands:async()=>{state.time+=30000;state.pauses++;await state.tick?.();if(state.pauses>15)state.active=false}}
  const desktop=createMacDesktop(home,{codex:['mock'],server,locked:k=>k===id && state.lock,now:()=>state.time,
    lookup:async()=>({id,cwd:home,source:'vscode',originator:'Codex Desktop',rollout_path:file,
      archived:+state.archived,is_pinned:state.pinned?1:0})})
  return {state,desktop,ticket,home,file,dest,reading,end,active:()=>state.active}
}

test('桌面接手者复核归档仅限原轮次，未决命令须逐一明确决定，复核不改变会话',async t=>{
  const {state,desktop,ticket,active,file}=await idleDesktop(t)
  const check=(ids=[])=>desktop.review(ticket,active,ids)
  const waiting=await check()
  assert.deepEqual(waiting.remaining,['17'])
  assert.equal(waiting.status,'wait')
  assert.equal((await check(['17'])).status,'native-ready')
  assert.equal((await check(['17','18'])).status,'wait')
  for(const [key,value] of [['pinned',true],['queue',[{}]],['goal',{}],['child','failed'],['active',false]]){
    const before=state[key];state[key]=value
    assert.notEqual((await check(['17'])).status,'native-ready',key)
    state[key]=before
  }
  await appendFile(file,user('手动接管'))
  assert.notEqual((await check(['17'])).status,'native-ready')
  assert.deepEqual(state.calls,[]);assert.equal(state.claims,0)
})

test('桌面端读取简写编号，遇到未列出或使用中的终端即使给出放弃编号也不能归档',async t=>{
  const {desktopArchiveNote}=await import('../desktop-review.mjs')
  const {home,file,log}=await fixture(t)
  const raw=desktopPending(log).replace('"text":"{\\"session_id\\":17','"text":"{\\"session\\":17')
  await writeFile(file,raw)
  assert.equal((await desktopArchiveNote(home,file,id,['17'])).commands[0].kind,'Gradle 构建')
  for (const extra of [{17:{session_id:17,status:'Running',in_use:true}},
      {22:{session_id:22,status:'Running',in_use:false}}]) {
    const fx=await idleDesktop(t)
    const text=await readFile(fx.file,'utf8'),before=text.trimEnd().lastIndexOf('\n')+1
    await writeFile(fx.file,text.slice(0,before)+line('world_state',{state:{command_sessions:{sessions:extra}}})+text.slice(before))
    const r=await readHandoff(fx.home,fx.file,request)
    Object.assign(fx.ticket,{sourceBytes:r.version.size,sourceMtime:r.version.mtimeMs,sourceDigest:r.sourceDigest})
    assert.equal((await fx.desktop.review(fx.ticket,fx.active,['17'])).status,'hold')
  }
})

test('复核绑定唯一接手者和配置，调用参数不得伪造、重复或在中途失效',async t=>{
  const {checkDesktopArchive}=await import('../desktop-review.mjs')
  const {home,desktop,ticket,state}=await idleDesktop(t)
  let changed=false
  const queue={current:()=>!changed,desktopRecord:async(source,caller)=>source===id && caller===reader?ticket:undefined}
  const check=(args,caller=reader)=>checkDesktopArchive(home,caller,args,queue,desktop)
  assert.equal((await check([id])).status,'wait')
  assert.equal((await check([id,'--unneeded','17'])).threadId,id)
  for(const bad of [[id,'--unneeded','17','17'],[id,'--unneeded'],[id,'17'],['../'+id]]) {
    assert.equal((await check(bad)).status,'hold')
  }
  assert.equal((await check([id],reader.slice(0,-1)+'3')).status,'hold')
  changed=true
  assert.equal((await check([id,'--unneeded','17'])).status,'hold')
  assert.equal(state.claims,0)
})

test('桌面端 5 分钟只放行已证实的占位或已无写入方的残留记录，活跃编译不按时长终止',async t=>{
  for(const mode of ['holder','build','unlocked','busy','stop','new-command','changed','no-owner','pending','restart','reader-job','natural']){
    const fx=await idleDesktop(t,mode==='build'||mode==='natural'||mode==='unlocked'?'build':'holder')
    const {desktop,ticket,state,file,dest,active,reading,end}=fx
    if(mode==='unlocked')state.lock=false
    if(mode==='busy')state.child='inProgress'
    if(mode==='pending')state.queue=[{}]
    if(mode==='new-command')state.terminals=[{processId:'17'},{processId:'33'}]
    if(mode==='no-owner')state.owner=false
    if(mode==='reader-job')await writeFile(dest,reading+line('world_state',{state:{command_sessions:{sessions:{22:{session_id:22,status:'Running'}}}}})+end)
    state.tick=async()=>{
      if(mode==='stop' && state.pauses===11)state.active=false
      if(mode==='changed' && state.pauses===10)await appendFile(file,user('不要关闭'))
      if(mode==='restart' && state.pauses===8)await appendFile(dest,'\n')
      if(mode==='natural' && state.pauses===3){
        await appendFile(file,line('event_msg',{type:'item_completed',turn_id:'old',item:{type:'CommandExecution',process_id:'17',status:'failed',exit_code:143}}))
        state.lock=false
      }
    }
    const status=await desktop.archive(ticket,active)
    if(['holder','unlocked','natural'].includes(mode)){
      assert.equal(status,'desktop-archived',mode)
      assert.equal(state.calls.length,1);assert.equal(state.claims,1)
      assert.equal(state.calls[0],mode==='natural'?90000:330000,mode)
    } else {assert.deepEqual(state.calls,[],mode);assert.equal(state.claims,0,mode)}
  }
})
