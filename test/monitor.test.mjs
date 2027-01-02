import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFile,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {pirtenLimits, usageLevel} from '../handoff.mjs'
import {createMonitor} from '../monitor.mjs'

const at=Date.now(),stamp=at.toString(16).padStart(12,'0')
const id=stamp.slice(0,8)+'-'+stamp.slice(8)+'-7000-8000-00000001abcd'
const settings={providers:new Set(['pirten']),desktop:true,belay:true,groupHandoff:true}
const iso=n=>new Date(n).toISOString()
const line=r=>JSON.stringify(r)+'\n'
const sample=(i,patch={})=>line({session:id,provider:'pirten',agent:'codex',status:200,upstream_status:200,
  ep:'/backend-api/codex/responses',response_id:'resp-'+i,t:iso(at-100+i),ms:0,in:700,out:200,cache_read:9000,...patch})
const event=(n,type,payload={})=>line({timestamp:iso(at+n),type:'event_msg',payload:{type,turn_id:'work',...payload}})
const reply=i=>line({timestamp:iso(at),type:'token_usage_record',payload:{thread_id:id,turn_id:'work',response_id:'resp-'+i}})
async function fixture(t){
  const home=await mkdtemp(path.join(os.tmpdir(),'pirten-meter-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const dir=path.join(home,'sessions',...iso(at).slice(0,10).split('-'))
  await mkdir(dir,{recursive:true})
  const usage=path.join(home,'usage.jsonl'),file=path.join(dir,'rollout-demo-'+id+'.jsonl')
  const header=line({type:'session_meta',payload:{id,source:'vscode',originator:'codexhost_identity_reader',model_provider:'openai',cwd:'/never-display/project'}})
  await writeFile(file,header+event(-200,'task_started')+reply(1));await writeFile(usage,sample(1))
  const groups=path.join(home,'rooms')
  const monitor=createMonitor(home,usage,groups)
  return {file,usage,groups,read:(now=at,patch={})=>monitor({...settings,...patch},now)}
}

test('GPT 提醒线包含第 85 轮、第 85 次调用和 212.5K 输入，任一项达到上限就显示限额', () => {
  const limits = pirtenLimits('pirten/gpt-6.3-astra')
  assert.deepEqual(limits, {roundLimit: 100, callLimit: 100, contextLimit: 250_000})
  assert.deepEqual(pirtenLimits('pirten/gemini-3-pro'), {roundLimit: 140, callLimit: 140, contextLimit: 1_000_000})
  const level = values => usageLevel({...limits, rounds: 84, calls: 84, peak: 212_499, ...values})
  assert.equal(level({}), 'normal')
  for (const values of [{rounds: 85}, {calls: 85}, {peak: 212_500}]) assert.equal(level(values), 'warning')
  for (const values of [{rounds: 100}, {calls: 100}, {peak: 250_000}]) assert.equal(level(values), 'limit')
})

const posix = {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}

test('轮数按同一会话和供应商的响应去重，预警不依赖本地轮数触发接续', posix, async t=>{
  const {usage,read}=await fixture(t)
  await appendFile(usage,Array.from({length:84},(_,i)=>sample(i+1)).join('')+sample(76,{kind:'compact'})+
    sample(77,{provider:'other'})+sample(78,{status:503})+sample(79,{client_ip:'192.0.2.1'})+sample(80,{out:0})+
    sample(81,{thread_id:id.slice(0,-1)+'e'})+sample(82,{stop:'failed'})+sample(83,{err_type:'canceled'}))
  const [normal]=await read();assert.equal(normal.rounds,84);assert.equal(normal.peak,9700);assert.equal(normal.level,'normal')
  await appendFile(usage,sample(85).trimEnd());assert.equal((await read())[0].rounds,84)
  await appendFile(usage,'\n');assert.equal((await read())[0].level,'warning')
  await appendFile(usage,Array.from({length:15},(_,i)=>sample(i+86)).join(''))
  const [limit]=await read();assert.equal(limit.rounds,100);assert.equal(limit.level,'limit')
  assert.doesNotMatch(JSON.stringify(limit),/resp-|never-display|project|7000-8000/)
  assert.deepEqual(await read(at,{providers:new Set()}),[])
})

test('上下文按每次真实用量取峰值，日志轮转和供应商隔离正确', posix, async t=>{
  const {usage,read}=await fixture(t)
  await appendFile(usage,sample(2,{cache_read:211800})+sample(3,{cache_read:130000}))
  const [first]=await read();assert.equal(first.peak,212500);assert.equal(first.level,'warning')
  await writeFile(usage,sample(4,{in:241000,cache_read:9000})+sample(5,{provider:'other'}))
  const [second]=await read();assert.equal(second.peak,250000);assert.equal(second.rounds,1);assert.equal(second.level,'limit')
  assert.equal((await read(at,{providers:new Set(['other'])}))[0].peak,9700)
})

test('连接重试和重复用量不算进展，工具返回清除静默提示，结束后移出', posix, async t=>{
  const {file,read}=await fixture(t)
  await appendFile(file,event(280000,'warning',{message:'reconnecting'})+event(297000,'token_count'))
  assert.equal((await read(at+300001))[0].quiet,5)
  await appendFile(file,event(310000,'item_completed',{item:{type:'CommandExecution',exit_code:0}}))
  assert.equal((await read(at+315000))[0].quiet,0)
  await appendFile(file,event(316000,'task_complete'))
  assert.equal((await read(at+320000))[0].closed,true)
  assert.deepEqual(await read(at+600000),[])
})

test('日志残行、身份不符及没有运行证据时不误报停滞', posix, async t=>{
  const {file,read}=await fixture(t)
  await appendFile(file,'{"type":"event_msg"');assert.equal((await read(at+310000))[0].quiet,0)
  await writeFile(file,line({type:'session_meta',payload:{id:'other'}}));assert.deepEqual(await read(),[])
})

test('两个同名席位只显示当前绑定的角色，跨群或停用后隐藏', posix, async t=>{
  const {read,groups}=await fixture(t)
  await mkdir(groups)
  const seat={threadId:id,handle:'reviewer',harnessId:'codex',status:'active'}
  const group=i=>writeFile(path.join(groups,id.slice(0,-1)+i+'.json'),JSON.stringify({members:[seat,{...seat,status:'removed'}]}),{mode:0o600})
  await group(1);assert.equal((await read())[0].member,'reviewer')
  assert.equal((await read(at,{groupHandoff:false}))[0].member,undefined)
  await group(2);assert.equal((await read())[0].member,undefined)
})

test('Gemini 按 1M 估算，切换模型族保留轮数且不混用上下文峰值', posix, async t=>{
  const {usage,read}=await fixture(t)
  const entry=(i,peak)=>sample(i,{req:'pirten/gemini-3-pro',in:peak,cache_read:0})
  await appendFile(usage,entry(2,250000))
  const [low]=await read();assert.equal(low.contextLimit,1000000);assert.equal(low.level,'normal')
  await appendFile(usage,entry(3,850000));assert.equal((await read())[0].level,'warning')
  await appendFile(usage,entry(4,1000000));assert.equal((await read())[0].level,'limit')
  await appendFile(usage,sample(5,{model:'gpt-6.3-astra'}))
  const [gpt]=await read();assert.equal(gpt.rounds,5);assert.equal(gpt.contextLimit,250000)
  assert.equal(gpt.peak,9700);assert.equal(gpt.level,'normal')
})

test('GPT 按 100 轮、250K 单次输入分别估算，达到 85% 时提醒', posix, async t=>{
  const {usage,read}=await fixture(t)
  const gpt=(i,extra={})=>sample(i,{req:'pirten/gpt-6.3-astra',cache_read:1000,cache_write:2000,in:209499,out:12000,...extra})
  await writeFile(usage,Array.from({length:84},(_,i)=>gpt(i+1)).join(''))
  const [before]=await read()
  assert.deepEqual([before.peak,before.roundLimit,before.level],[212499,100,'normal'])
  await appendFile(usage,gpt(85))
  assert.equal((await read())[0].level,'warning')
  await appendFile(usage,Array.from({length:14},(_,i)=>gpt(i+86)).join(''))
  assert.equal((await read())[0].level,'warning')
  await appendFile(usage,gpt(100))
  assert.equal((await read())[0].level,'limit')
  await writeFile(usage,gpt(1,{in:209500}))
  assert.equal((await read())[0].level,'warning')
  await appendFile(usage,gpt(2,{in:247000}))
  assert.equal((await read())[0].level,'limit')
})

test('GPT 调用按请求编号去重，重发不增加轮数，按 100 次调用独立估算', posix, async t=>{
  const {usage,read}=await fixture(t)
  const attempt=i=>sample(1,{rid:'req-'+i,model:'gpt-6.3-astra',...(i>1&&{upstream_status:503,status:503,out:0})})
  await writeFile(usage,Array.from({length:84},(_,i)=>attempt(i+1)).join('')+attempt(84)+sample(2,{rid:'internal',kind:'composer_predictions'}))
  const [low]=await read()
  assert.deepEqual([low.calls,low.rounds,low.level],[84,1,'normal'])
  await appendFile(usage,attempt(85))
  const [warning]=await read()
  assert.deepEqual([warning.calls,warning.rounds,warning.level],[85,1,'warning'])
  await appendFile(usage,Array.from({length:15},(_,i)=>attempt(i+86)).join(''))
  const [limit]=await read()
  assert.deepEqual([limit.calls,limit.rounds,limit.level],[100,1,'limit'])
  assert.doesNotMatch(JSON.stringify(limit),/req-|resp-/)
})

test('Gemini 独立使用 140 轮和 140 次调用，原线路别名按实际模型判断', posix, async t=>{
  const {usage,read}=await fixture(t)
  const entry=i=>sample(i,{model:'Gemini-3-pro',req:'pirten/gpt-alias'})
  await writeFile(usage,Array.from({length:139},(_,i)=>entry(i+1)).join(''))
  const [before]=await read();assert.deepEqual([before.roundLimit,before.contextLimit,before.level],[140,1000000,'warning'])
  await appendFile(usage,entry(140));assert.equal((await read())[0].level,'limit')
})
