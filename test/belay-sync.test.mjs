import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFile,chmod,link,mkdir,mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {createBelaySync} from '../belay-sync.mjs'

const id='01a2bfbd-8b80-7000-8000-000000000001'
const sid='00000000-0000-4000-8000-000000000011'
const deletion=' INFO request{method=DELETE path="/api/workspaces/{workspace}/sessions/'+sid+'"}: daemon::sessions: session deleted session='+sid+'\n'

async function setup(t) {
  const home=await mkdtemp(path.join(await realpath(os.tmpdir()),'belay-sync-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const log=path.join(home,'daemon.log'), date=new Date(parseInt(id.replaceAll('-','').slice(0,12),16))
  const dir=path.join(home,'sessions',...[date.getFullYear(),date.getMonth()+1,date.getDate()].map(x=>String(x).padStart(2,'0')))
  await mkdir(dir,{recursive:true})
  const file=path.join(dir,'rollout-test-'+id+'.jsonl')
  await writeFile(file,'{}\n')
  await writeFile(log,deletion)
  if (process.platform!=='win32') await chmod(log,0o600)
  const session={id:sid,provider_session_id:id,provider:'codex',mode:'solo',cwd:home}
  const list=[session],changes=[],events=[]
  const record={id,cwd:home,rollout_path:file,source:'vscode',originator:'belay',archived:0,is_pinned:0}
  const live={workspaces:async()=>[{id:'ws',sessions:list.length}],sessions:async()=>list}
  const host={getGoal:async()=>null,queueEmpty:async()=>true,archive:async key=>changes.push(key),confirmed:async()=>true}
  const state={threadId:id,harnessId:'codex',cwd:home,status:'failed',turn:{status:'failed',turnId:'turn'},pendingQuestions:[]}
  let enabled=true
  const sync=createBelaySync(home,()=>enabled,{log,connect:async()=>live,channel:async()=>host,
    run:async()=>state,lookup:async()=>record,report:(key,result)=>events.push(result)})
  const start=Date.now()
  await sync.poll(start)
  assert.deepEqual(changes,[])
  return {log,file,live,session,list,host,state,record,sync,changes,events,disable:()=>{enabled=false},
    async tick(n=1){await sync.poll(start+30000*n)}}
}

test('Belay 实际关闭后，归档同编号 Codex 会话一次，忽略启动前的旧日志和重复事件', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}, async t=>{
  const {log,list,tick,changes,events}=await setup(t)
  list.pop();await tick();assert.deepEqual(changes,[])
  await appendFile(log,deletion.slice(0,-1));await tick(2);assert.deepEqual(changes,[])
  await appendFile(log,'\n'+deletion);await tick(3);await tick(4)
  await appendFile(log,deletion);await tick(5);await tick(6)
  assert.deepEqual(changes,[id]);assert.ok(events.includes('belay-codex-archived'))
})

test('Belay 关闭没有删除日志时，只在两次按原编号确认会话不存在后归档',async t=>{
  for(const reason of ['closed','unknown','transient','reappeared','reused','lost-workspace','offline','pinned','queued','changed','disabled']){
    const {live,list,session,record,host,changes,events,tick,disable}=await setup(t)
    let checks=0
    live.sessionMissing=async(ws,sessionId)=>{
      assert.equal(ws,'ws');assert.equal(sessionId,sid);checks++
      if(reason==='offline')throw Error('network error')
      if(reason==='unknown')return false
      return reason!=='transient' || checks===1
    }
    list.pop()
    if(reason==='lost-workspace')live.workspaces=async()=>[]
    if(reason==='pinned')record.is_pinned=1
    if(reason==='queued')host.queueEmpty=async()=>false
    await tick(2)
    assert.deepEqual(changes,[])
    if(reason==='reappeared')list.push(session)
    if(reason==='reused')list.push({...session,id:sid.slice(0,-1)+'2'})
    if(reason==='disabled')disable()
    if(reason==='changed')record.originator='codexhost_identity_reader'
    await tick(3);await tick(4);await tick(5)
    assert.deepEqual(changes,reason==='closed'?[id]:[],reason)
    if(reason==='closed'){
      assert.equal(checks,2)
      assert.deepEqual(events,['belay-codex-archived'])
    }
    if(reason==='lost-workspace')assert.equal(checks,0)
  }
})

test('缺失、重用、被固定或重新活动的会话均不归档，提交结果不明时不再尝试', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}, async t=>{
  for(const reason of ['present','reused','lost-workspace','wrong-log','pinned','section','archived','other','subagent','queued',
    'goal','working','questions','disabled','changed','uncertain']) {
    const {log,file,list,session,live,state,host,record,changes,events,tick,disable}=await setup(t)
    if(reason!=='present')list.pop()
    if(reason==='reused')list.push({...session,id:sid.slice(0,-1)+'2'})
    if(reason==='lost-workspace')live.workspaces=async()=>[]
    if(reason==='pinned')record.is_pinned=1
    if(reason==='section')record.thread_section_id='custom'
    if(reason==='archived')record.archived=1
    if(reason==='other')record.originator='codexhost_identity_reader'
    if(reason==='subagent')record.source='subagent'
    if(reason==='queued')host.queueEmpty=async()=>false
    if(reason==='goal')host.getGoal=async()=>({status:'active'})
    if(reason==='working')state.status='running'
    if(reason==='questions')state.pendingQuestions.push({})
    if(reason==='changed')host.queueEmpty=async()=>{await appendFile(file,'{}\n');return true}
    if(reason==='uncertain')host.confirmed=async()=>false
    await appendFile(log,reason==='wrong-log'?deletion.replace('DELETE','GET'):deletion)
    await tick();if(reason==='disabled')disable()
    await tick(2);await tick(3)
    assert.deepEqual(changes,reason==='uncertain'?[id]:[],reason)
    if(reason==='uncertain')assert.ok(events.includes('belay-codex-unconfirmed'))
  }
})

test('Belay 与 Codex 同步开关可以独立于自动删除和目标归档保存',async()=>{
  const read=name=>readFile(new URL('../'+name,import.meta.url),'utf8')
  assert.equal(JSON.parse(await read('package.json')).magpie.options.archiveClosedBelay,false)
  assert.match(await read('page/index.html'),/id="archiveClosedBelay"/)
  assert.match(await read('page/settings.js'),/archiveClosedBelay: belay.checked && archiveClosedBelay.checked/)
})

test('日志被宽松 umask 留成 0660 时自动修复为 0600 并继续读取，不静默禁用', {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}, async t=>{
  const {log,list,tick,changes,events}=await setup(t)
  await chmod(log,0o660)
  list.pop()
  await appendFile(log,deletion)
  await tick();await tick(2);await tick(3)
  assert.equal((await stat(log)).mode & 0o777,0o600)
  assert.deepEqual(changes,[id])
  assert.ok(events.includes('belay-codex-archived'))
})

test('Belay 日志有硬链接时不改动其他路径的权限，也不由此触发归档', {skip: process.platform === 'win32'}, async t=>{
  const {log,list,tick,changes}=await setup(t)
  const copy=log+'.1'
  await link(log,copy)
  await chmod(log,0o660)
  list.pop()
  await appendFile(log,deletion)
  await tick();await tick(2)
  assert.equal((await stat(copy)).mode & 0o777,0o660)
  assert.deepEqual(changes,[])
})
