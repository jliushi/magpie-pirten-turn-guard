import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFile,readFile,writeFile} from 'node:fs/promises'
import path from 'node:path'
import {cleanupReadBrief,readHandoff,briefPrompt} from '../handoff.mjs'
import {createMacDesktop} from '../desktop.mjs'
import {archiveQueue} from '../mac-guard.mjs'

import {date,source,reader,chat,next,model,effort,compact,limit,event,message,response,fixture,prepare} from './orca-fixture.mjs'

test('仅 Mac 开启 Orca 时接手同一轮失败的原生 Codex 聊天，区分压缩和普通错误',async t=>{
  for(const patch of [{},{err:'当前会话已达 130 轮上限'},{err:'本会话累计调用已达 140 次上限'},
    {err:'当前会话上下文已达到或接近 400K 上限，请新开会话继续。'},{err:compact,compact:true},{err:'HTTP 400, invalid request'}]){
    const {home,file,request}=await fixture(t,patch)
    const result=await readHandoff(home,file,request)
    assert.equal(result?.surface,'orca');assert.equal(result.turn.effort,effort)
    assert.equal(await readHandoff(home,file,{...request,orca:false,desktop:true,cli:true}),undefined)
    assert.equal(await readHandoff(home,file,{...request,ended:+date+11000}),undefined)
    await appendFile(file,message('停止'))
    assert.equal(await readHandoff(home,file,request),undefined)
  }
})

test('Orca 不接子线程、受限审批或未知来源',async t=>{
  for(const patch of [{meta:{thread_source:'subagent'}},{meta:{originator:'unrelated'}},{turn:{approval_policy:'on-request'}}]){
    const {home,file,request}=await fixture(t,patch)
    assert.equal(await readHandoff(home,file,request),undefined)
  }
})

test('Orca 在原工作区按原路由和强度只启动一个原生聊天，不提交用户正文或切换窗口',async t=>{
  const f=await prepare(t)
  assert.equal(await f.start(),'orca-started')
  const launches=f.calls.filter(a=>a[1]==='launch')
  assert.equal(launches.length,1)
  const args=launches[0],value=key=>args[args.indexOf(key)+1]
  assert.equal(value('--worktree'),'identity:test-workspace');assert.equal(value('--agent'),'codex')
  assert.equal(value('--model'),model);assert.equal(value('--effort'),effort);assert.equal(value('--surface'),'chat')
  assert.equal(args.includes('--focus'),false);assert.ok(!args.join(' ').includes('继续本地验证'))
  const brief=JSON.parse(await readFile(f.saved,'utf8'))
  assert.equal(value('--prompt'),briefPrompt(brief,f.saved));assert.match(value('--prompt'),/Git 分支/)
  assert.equal(f.ticket.reader,reader);assert.equal(f.ticket.desktop.originator,'orca_desktop')
  assert.equal(await f.start(),'duplicate');assert.equal(f.calls.filter(a=>a[1]==='launch').length,1)
})

test('Orca 丢失启动回包后保留摘要，不新建第二个聊天',async t=>{
  const f=await prepare(t,{lost:true})
  assert.equal(await f.start(),'orca-unconfirmed');assert.equal(await f.start(),'duplicate')
  assert.equal(f.calls.filter(a=>a[1]==='launch').length,1);assert.ok(await readFile(f.saved));assert.equal(f.ticket,undefined)
})

test('Orca 拒绝已关闭、改模型、排队、已恢复、私有主机和未证实绑定',async t=>{
  for(const changed of [{open:0},{model:'elsewhere/model'},{queued:1},{turn:'other'},{settled:'success'},
      {host:'remote'},{mode:'default'},{proven:0},{failed:0}]){
    const f=await prepare(t);Object.assign(f.entry,changed)
    assert.equal(await f.start(),'orca-source-changed');assert.ok(!f.calls.some(a=>a[1]==='launch'))
  }
})

async function accepted(t) {
  const f=await prepare(t)
  assert.equal(await f.start(),'orca-started')
  const body=await readFile(f.saved,'utf8')
  const prompt=briefPrompt(JSON.parse(body),f.saved)
  const log=f.meta(reader)+f.turn('new')+message(prompt)+event('response_item',{type:'function_call_output',output:body})
  await writeFile(f.destination,log+response('other'))
  assert.equal(await cleanupReadBrief(f.home,reader,'orca'),'waiting')
  assert.equal(await readFile(f.saved,'utf8'),body)
  const config=path.join(f.home,'config.json');await writeFile(config,'{}')
  const q=archiveQueue(f.home,config);await q.remember({...f.ticket,expires:Date.now()+1200000})
  const [waiting]=await q.awaiting();assert.equal(waiting?.desktop?.orcaReader,next)
  let proof
  await appendFile(f.destination,response())
  assert.equal(await cleanupReadBrief(f.home,reader,'orca',value=>{proof=value}),'removed')
  assert.equal(proof.readerTurn,'new');assert.equal(proof.desktopDigest,waiting.desktop.briefDigest)
  await q.forget(source)
  const record=await q.save({...waiting,readerTurn:'new',archive:true})
  const [pending]=await q.pending();assert.deepEqual(pending,JSON.parse(JSON.stringify(record)));assert.equal(pending.desktop.orcaSource,chat)
  let archives=0
  const rpc={async call(method,{threadId:id}){
    const old=id===source
    if(method==='thread/read')return {thread:{id,cwd:f.home,originator:'orca_desktop',source:'vscode',threadSource:'user',model,
      modelProvider:'openai',path:old?f.file:f.destination}}
    if(method==='thread/turns/list')return {data:[old?{id:'old',status:'failed',error:{message:limit}}:{id:'new',status:'completed'}]}
    if(method==='thread/goal/get')return {goal:null}
    if(method==='thread/queue/list')return {data:[]}
    if(method==='thread/archive'){assert.equal(id,source);archives++;return {}}
    throw Error('unexpected call')
  }}
  const desktop=createMacDesktop(f.home,{codex:['local'],server:(_c,_e,work)=>work(rpc),orcaClient:f.client,
    lookup:async (home,id)=>({...await f.lookup(home,id),archived:archives})})
  const archive=()=>desktop.archive({...pending,archive:true,claimArchive:()=>q.claim(record)},()=>true)
  return {...f,archive,archives:()=>archives}
}

const posix = {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}

test('Orca 重载后按会话绑定、完整摘要及同轮回执归档 Codex 原记录，仅提交一次', posix, async t=>{
  const f=await accepted(t)
  assert.equal(await f.archive(),'orca-archived');await f.archive();assert.equal(f.archives(),1)
})
test('Orca 原对话被手动接管、排队或换绑时保留旧记录', posix, async t=>{
  for(const change of ['source','queue','reader']){
    const f=await accepted(t)
    if(change==='source')await appendFile(f.file,message('等等'))
    if(change==='queue')f.entry.queued=1
    if(change==='reader')f.opened.chat=chat
    assert.equal(await f.archive(),'desktop-archive-skipped');assert.equal(f.archives(),0)
  }
})


test('常驻监听与手动入口共用同一失败轮次，未读摘要前重载后只执行一次归档', posix, async t=>{
  const {createGuard}=await import('../mac-guard.mjs')
  const {manualCandidates}=await import('../manual.mjs')
  const {continuation}=await import('../config.mjs')
  const f=await prepare(t,{err:compact,compact:true})
  const {home,file,client:orcaClient}=f
  const usage=path.join(home,'usage.jsonl'),config=path.join(home,'plugins.json')
  const options={enabled:true,providers:['pirten'],askBranch:true,delaySeconds:1,orca:true,archiveOriginal:true,usageMonitor:false}
  const settings={...options,providers:new Set(options.providers),preferences:continuation(options),orcaClient}
  const at=new Date(Date.now()-5000).toISOString()
  await writeFile(file,(await readFile(file,'utf8')).replaceAll(date.toISOString(),at))
  await writeFile(config,'{}');await writeFile(usage,'')
  const queue=archiveQueue(home,config),archives=[]
  const ready=async condition=>{
    for(let i=0;i<220;i++) {
      if(await condition())return
      await new Promise(resolve=>setTimeout(resolve,20))
    }
    assert.fail('等待 Orca 接续状态超时')
  }
  let guard
  const boot=async()=>{
    guard?.dispose()
    guard=createGuard({home,usage,platform:'darwin',durable:true,queue,orcaClient,statusPublisher:()=>()=>{},
      macDesktop:{async archive(task,active){
        if (active() && task.readerTurn==='new' && await orcaClient.confirm(task)) archives.push(task.source)
        return 'orca-archived'
      }}})
    await guard.start(options)
  }
  t.after(()=>guard?.dispose())
  await boot()
  await appendFile(usage,JSON.stringify({...f.row,t:at})+'\n')
  const choices=await manualCandidates(home,usage,settings)
  assert.equal(choices[0]?.choice.client,'orca')
  const offline={async sourceFor(){throw Object.assign(Error('SQLite unavailable'),{code:1})}}
  assert.deepEqual(await manualCandidates(home,usage,{...settings,orcaClient:offline}),[])
  assert.equal((await manualCandidates(home,usage,{...settings,orca:false})).length,0)
  await guard.poll()
  await ready(async()=>!!(await queue.awaiting()).length)
  assert.equal((await manualCandidates(home,usage,settings)).length,0)
  assert.deepEqual(archives,[])
  const body=await readFile(f.saved,'utf8')
  const prompt=briefPrompt(JSON.parse(body),f.saved)
  await writeFile(f.destination,f.meta(reader)+f.turn('new')+message(prompt)+event('response_item',{type:'function_call_output',output:body})+response())
  await boot()
  await ready(()=>archives.length>0)
  assert.deepEqual(archives,[source]);assert.deepEqual(await queue.awaiting(),[])
  assert.equal(f.calls.filter(a=>a[1]==='launch').length,1)
})


test('关闭自动归档时仍核销 Orca 摘要，接续记录保留真实客户端',async t=>{
  const {handoffIndex}=await import('../history.mjs')
  const f=await prepare(t)
  assert.equal(await f.start(),'orca-started')
  const body=await readFile(f.saved,'utf8'),prompt=briefPrompt(JSON.parse(body),f.saved)
  await writeFile(f.destination,f.meta(reader)+f.turn('new')+message(prompt)+event('response_item',{type:'function_call_output',output:body})+response())
  assert.equal(await cleanupReadBrief(f.home,reader,'codexhost',undefined,true),'removed')
  const [link]=await handoffIndex(f.home)
  assert.equal(link.surface,'orca');assert.equal(link.thread,reader);assert.equal(link.confirmed,true)
})
