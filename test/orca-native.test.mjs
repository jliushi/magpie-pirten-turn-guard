import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {appendFile,writeFile,readFile,mkdir} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {createRelay,openChats,readSignals} from '../orca-plugin/src/relay.mjs'
import {briefPrompt} from '../handoff.mjs'
import {prepare,source,reader,event,model,date,compact,message,response} from './orca-fixture.mjs'
const error='unexpected status 400 Bad Request: pirten: 当前会话已达 100 轮上限，请新开会话继续'
async function setup(t,options={}) {
  const f=await prepare(t,{err:error,...options}),mem=new Map(),archives=[]
  let clock=+date+10000
  const storage={get:async k=>structuredClone(mem.get(k)),set:async(k,v)=>{mem.set(k,structuredClone(v))}}
  const config={home:f.home,client:f.client,storage,now:()=>clock,list:async()=>[f.entry],magpie:async()=>options.magpie||{},desktop:{archive:async(t,active)=>{
    assert.ok(active());assert.equal(t.readerTurn,'new');assert.ok(await t.claimArchive());archives.push(t.source);return 'orca-archived'}}}
  async function receipt(){
    const body=await readFile(f.saved,'utf8'),text=briefPrompt(JSON.parse(body),f.saved)
    await writeFile(f.destination,f.meta(reader)+f.turn('new')+message(text)+event('response_item',{type:'function_call_output',output:body})+response())
  }
  return {...f,config,receipt,archives,launches:()=>f.calls.filter(a=>a[1]==='launch').length,set:n=>{clock=+date+n},boot:()=>createRelay(config)}
}

test('Orca 在自定义配置目录核对 GitHub 安装的守护开关与守护范围', async t => {
  const {home, config} = await setup(t)
  const previous = process.env.XDG_CONFIG_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
  })
  const root = path.join(home, 'custom config')
  process.env.XDG_CONFIG_HOME = root
  await mkdir(path.join(root, 'magpie'), {recursive:true})
  const file = path.join(root, 'magpie', 'plugins.json')
  const relay = createRelay({...config, magpie:undefined, list:async () => []})
  t.after(() => relay.dispose())
  const plugin = {spec:'github:jliushi/magpie-pirten-turn-guard', options:{orca:true, providers:['pirten']}}
  await writeFile(file, JSON.stringify({plugins:[plugin]}))
  assert.equal((await relay.init()).paired, true)
  plugin.options.targets = ['desktop']
  await writeFile(file, JSON.stringify({plugins:[plugin]}))
  assert.equal((await relay.poll()).paired, false)
  plugin.options.targets = ['orca']
  plugin.off = true
  await writeFile(file, JSON.stringify({plugins:[plugin]}))
  assert.equal((await relay.poll()).paired, false)
})

const posix = {skip: process.platform === 'win32' && 'requires POSIX owner and mode checks'}

test('独立面板按本机主线程响应去重，不把缓存和输出重复计入输入，残行不接续', posix, async t=>{
  const f=await setup(t),token=event('token_usage_record',{thread_id:source,turn_id:'old',response_id:'a',usage:{input_tokens:291000,cached_input_tokens:280000,output_tokens:5500}})
  const lines=(await readFile(f.file,'utf8')).trimEnd().split('\n');lines.splice(-1,0,(token+token).trimEnd());await writeFile(f.file,lines.join('\n')+'\n')
  const stat=await readSignals(f.file,source);assert.equal(stat.rounds,1);assert.equal(stat.peak,291000);assert.equal(stat.failure.turn,'old')
  await appendFile(f.file,'{"type":');assert.equal((await readSignals(f.file,source)).failure,undefined)
})
test('Orca 独立守护区分 GPT 与 Gemini，在 85% 时只提醒', posix, async t=>{
  for(const [route,cap,tokens] of [['pirten/gpt-6.3-astra',100,250000],['pirten/gemini-3-pro',140,1000000]]){
    const f=await setup(t,{turn:{model:route}});f.entry.model=route
    const rows=[f.meta(source),f.turn('old')]
    const token=(i,n)=>event('token_usage_record',{thread_id:source,turn_id:'old',response_id:'resp-'+i,usage:{input_tokens:n}})
    await writeFile(f.file,rows.join('')+token(1,tokens*0.85-1))
    const g=f.boot();await g.init();const first=(await g.configure({auto:true})).rows[0]
    assert.deepEqual([first.roundLimit,first.contextLimit,first.label],[cap,tokens,'监听中'])
    await appendFile(f.file,token(2,tokens*0.85));assert.equal((await g.poll()).rows[0].label,'接近上限')
    await appendFile(f.file,token(3,tokens));assert.equal((await g.poll()).rows[0].label,'估算已达上限')
    assert.equal(f.launches(),0);g.dispose()
  }
})

test('首次启用不重放，手动补接须重验票据，重载后凭接手回执归档一次', posix, async t=>{
  const f=await setup(t),g=f.boot();await g.init();const s=await g.configure({auto:true});assert.equal(s.rows.length,1)
  assert.deepEqual([s.rows[0].roundLimit,s.rows[0].contextLimit],[100,250000])
  assert.doesNotMatch(JSON.stringify(s),/继续本地验证|7000-8000|Desktop|pirten\/gpt/)
  assert.equal(f.launches(),0);await g.resume('forged');assert.equal(f.launches(),0)
  await Promise.all([g.resume(s.rows[0].key),g.resume(s.rows[0].key)])
  assert.equal(f.launches(),1);assert.equal(f.archives.length,0);g.dispose()
  await f.receipt();const g2=f.boot();await g2.init();await g2.poll();await g2.settled();assert.deepEqual(f.archives,[source]);g2.dispose()
  const g3=f.boot();await g3.init();await g3.poll();assert.equal(f.archives.length,1);g3.dispose()
})
test('Magpie 优先期间共用同一把派发锁，两个守护同时启动仍只接续一次', posix, async t=>{
  const f=await setup(t,{magpie:{active:true,delay:5}});f.set(-1000);const g=f.boot();await g.init();await g.configure({auto:true})
  f.set(5100);await g.poll();assert.equal(f.launches(),0)
  f.set(16000);await Promise.all([g.poll(),f.start()]);assert.equal(f.launches(),1)
  await g.poll();assert.equal(f.launches(),1);g.dispose()
})
test('限额和压缩延时五秒，回执不明不重派，关闭归档保留原记录', posix, async t=>{
  for(const msg of [error,'当前会话已达 130 轮上限','本会话累计调用已达 140 次上限，请新开会话继续','当前会话上下文已接近 400K 上限，请新开会话继续',compact]){
    const f=await setup(t,{err:'pirten: '+msg+' (HTTP 400, api_error)',lost:msg===error})
    f.set(-2000);const g=f.boot();await g.init();await g.configure({auto:true,archive:false});f.set(4900);await g.poll();assert.equal(f.launches(),0)
    f.set(5800);await g.poll();await g.poll();assert.equal(f.launches(),1,msg)
    if(msg!==error){await f.receipt();await g.poll();await g.settled()}
    assert.deepEqual(f.archives,[]);g.dispose()
  }
})
test('不接账号或权限不符、非限额、已接管、停止保护和路由变动的轮次', posix, async t=>{
  for(const opts of [{entry:{queued:1}},{entry:{open:0}},{entry:{model:'other/gpt'}},{entry:{host:'remote'}},{turn:{approval_policy:'on-request'}},
      {meta:{originator:'codexhost_identity_reader'}},{err:'HTTP 400 pirten: 当前会话已达 140 轮上限，请新开会话继续'},
      {err:'HTTP 503 '+error.split('pirten:')[1]},{err:'HTTP 400 pirten: 认证失败 '+error},{magpie:{paused:true}},{entry:{turn:'newer'}}]){
    const f=await setup(t,opts),g=f.boot();Object.assign(f.entry,opts.entry);f.set(-1);await g.init();await g.configure({auto:true});f.set(15000)
    const s=await g.poll();assert.ok(!s.rows.some(r=>r.key),JSON.stringify(opts));assert.equal(f.launches(),0);g.dispose()
  }
  const f=await setup(t),g=f.boot();const s=await g.init();f.entry.queued=1;await g.resume(s.rows[0].key);assert.equal(f.launches(),0);g.dispose()
})
test('只读查询过滤已关闭和非 Pirten 标签', {skip: !existsSync('/usr/bin/sqlite3') && 'requires system sqlite3'}, async t=>{
  const {home,entry}=await setup(t),db=path.join(home,'test.db')
  const record=JSON.stringify({provider:'codex',location:{executionHostId:'local'},options:{model},providerHandleChain:[{handle:{threadId:entry.thread}}]})
  execFileSync('/usr/bin/sqlite3',[db,'CREATE TABLE agent_session_records(session_id,record_json);CREATE TABLE agent_session_tabs(session_id);'+
    "INSERT INTO agent_session_records VALUES ('open','"+record+"'),('closed','"+record+"');INSERT INTO agent_session_tabs VALUES ('open');"])
  const rows=await openChats(db);assert.equal(rows.length,1);assert.equal(rows[0].thread,entry.thread)
})

test('只信任 Pirten 的明确错误 JSON，普通 400、其他模型和权限报错不接续', posix, async t=>{
  for(const [type,prefix,yes] of [['invalid_request_error','pirten',true],['invalid_request_error','other',false],['server_error','pirten',false]]){
    const err=JSON.stringify({error:{type,message:prefix+': 当前会话已达 130 轮上限，请新开会话继续'}})
    const f=await setup(t,{err}),g=f.boot(),s=await g.init();assert.equal(!!s.rows[0]?.key,yes);g.dispose()
  }
})
test('停用归档并重新开启不追溯，重启不重复提交回执不明的归档', posix, async t=>{
  for(const submitted of [false,true]){
    const f=await setup(t),g=f.boot();const s=await g.init();await g.resume(s.rows[0].key)
    if(submitted){
      const tickets=await f.config.storage.get('pending');tickets[0].submitted=true;await f.config.storage.set('pending',tickets)
    }else{await g.configure({archive:false});await g.configure({archive:true})}
    g.dispose();await f.receipt();const other=f.boot();await other.init();await other.settled();assert.deepEqual(f.archives,[]);other.dispose()
  }
})
test('接手确认后在持久化前重载，只接受本插件绑定的已核实回执', posix, async t=>{
  const {cleanupReadBrief}=await import('../handoff.mjs')
  const f=await setup(t),g=f.boot();const s=await g.init();await g.resume(s.rows[0].key);g.dispose()
  await f.receipt();assert.equal(await cleanupReadBrief(f.home,reader,'orca'),'removed')
  const again=f.boot();await again.init();await again.settled();assert.deepEqual(f.archives,[source]);again.dispose()
})
