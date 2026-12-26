import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { selectedProviders } from '../handoff.mjs'
import { acceptUsage, newIndex, recordEvent, summarize, updateIndex } from '../quality.mjs'
import { createMonitor, publish, reminder } from '../monitor.mjs'
import { followUsage } from '../pirten.hooks.mjs'

const now = new Date(2026, 0, 1, 12).getTime()
const stamp = now.toString(16).padStart(12, '0')
const id = stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
const providers = new Set(['alias','other'])
const row = (n, patch) => ({ t:new Date(now - 1000 + n).toISOString(), provider:'alias', req:'group/work',
  ep:'/v1/responses', agent:'codex', status:200, ms:0, session:id, response_id:'r'+n, up_parts:{system:10,tools:20}, ...patch })
const usage = (n, patch) => acceptUsage(row(n, patch), providers, now)
const meta = { type:'session_meta', payload:{ source:'cli', originator:'codex-tui', id,
  cwd:'D:/project', thread_source:'user', model_provider:'magpie' } }
const item = (type, extra) => ({type:'response_item',payload:{type,...extra}})
const ask = text => item('message',{role:'user',content:[{type:'input_text',text}]})
const call = item('custom_tool_call',{call_id:'c', input:'PRIVATE'})
const result = item('custom_tool_call_output',{call_id:'c',output:'PRIVATE'})
const reply = n => ({type:'token_usage_record',payload:{response_id:'r'+n}})
const done = {type:'event_msg',payload:{type:'task_complete'}}
const lines = records => records.map(e => JSON.stringify(e)+'\n').join('')

async function fixture(t, records) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pirten-quality-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  const dir = path.join(home,'sessions','2026','01','01')
  await mkdir(dir,{recursive:true})
  const file = path.join(dir,'rollout-test-'+id+'.jsonl')
  await writeFile(file,lines(records))
  return {home,file}
}

test('selection uses exact routed IDs, including a legacy choice and explicit deselection', () => {
  assert.deepEqual([...selectedProviders({provider:'custom'})],['custom'])
  assert.deepEqual([...selectedProviders({provider:'custom',providers:[]})],[])
  assert.deepEqual([...selectedProviders({providers:['other','alias','other']})],['other','alias'])
  assert.equal(usage(1).model,'group/work')
  for (const patch of [{provider:'alias-copy'},{provider:'group'}, {agent:'claude'},
    {native_session:'different'}, {client_ip:'10.1.2.3'}, {kind:'compact'}, {kind:'subagent'}]) {
    assert.equal(usage(1,patch),undefined)
  }
})

test('counts only real input and tool returns with replies from the same provider', () => {
  const index = newIndex(id)
  for (const e of [meta,ask('# AGENTS.md instructions for demo'),ask('<environment_context>'),
    ask('【Pirten 自动接续 123】'),ask('Sent by Codex from task 123'),ask('review A'),
    call,reply(1),result,result,reply(2),ask('review B'),reply(3),ask('未获回复'),done]) recordEvent(index,e)
  const first = summarize(index,[usage(1)])
  assert.equal(first.questions,1)
  assert.equal(first.forwarded,2)
  assert.equal(first.pairs,0)
  assert.equal(summarize(index,[usage(2,{provider:'other'})]).pairs,0)
  const view = summarize(index,[usage(1),usage(2),usage(3)])
  assert.deepEqual([view.questions,view.replies,view.pairs],[2,3,1])
  assert.deepEqual(view.gaps,['还差 12 次回复'])
  assert.equal(view.state,'missing')
})

test('a complete session, near limit, hard limit and rate limit are distinct', () => {
  const index = newIndex(id)
  for (const e of [meta,ask('review A'),call,reply(1),result,ask('review B')]) recordEvent(index,e)
  const entries = [usage(1)]
  for (let n = 2; n <= 101; n++) {
    recordEvent(index,reply(n))
    entries.push(usage(n))
  }
  recordEvent(index,done)
  for (const [n,state] of [[14,'missing'],[15,'ready'],[89,'ready'],[90,'near'],[100,'near'],[101,'over']]) {
    assert.equal(summarize(index,entries.slice(0,n)).state,state)
  }
  assert.equal(summarize(index,[...entries,usage(102,{status:429})]).state,'limited')
  assert.equal(summarize(index,[...entries,usage(102,{status:400,err:'本会话累计调用已达 100 次上限，请新开会话继续'})]).state,'limit')
})

test('split UTF-8 writes, missing definitions, duplicate gateway rows, late task completion', async t => {
  const {home,file} = await fixture(t,[meta,ask('PRIVATE'),reply(1)])
  const notifications = []
  const monitor = createMonitor(home,providers,(...args) => notifications.push(args))
  const r = row(1,{up_parts:{system:5}})
  monitor.add(r,now)
  monitor.add(r,now)
  const view = (await monitor.refresh(now)).sessions[0]
  assert.equal(view.replies,1)
  assert.equal(view.tools,false)
  assert.ok(reminder(view))
  const tail = Buffer.from(lines([ask('再核对'),reply(2),done]))
  const split = tail.indexOf('再')+1
  await appendFile(file,tail.subarray(0,split))
  monitor.add(row(2),now)
  assert.equal((await monitor.refresh(now)).sessions[0].state,'waiting')
  await appendFile(file,tail.subarray(split))
  const snapshot = await monitor.refresh(now + 2000)
  assert.equal(snapshot.sessions[0].questions,2)
  assert.equal(snapshot.sessions[0].state,'missing')
  await publish(snapshot,home)
  const data = await readFile(path.join(home,'session-data.js'),'utf8')
  assert.equal(data.includes('PRIVATE'),false)
  assert.equal(data.includes(home),false)
  assert.equal(notifications.length,2)
  assert.equal(await monitor.refresh(now+3000),undefined)
})

test('historical seed never notifies or launches, only new selected main rejections may trigger handoff', async t => {
  const {home} = await fixture(t,[meta,ask('A'),reply(1),done])
  const usageFile = path.join(home,'usage.jsonl')
  const rejected = row(2,{status:400,upstream_status:400})
  await writeFile(usageFile,lines([row(1),rejected,row(3,{kind:'memory_consolidation'}),row(4,{kind:'thread_title'})]))
  const monitor = createMonitor(home,providers,()=>assert.fail('notification on seed'))
  const launches = []
  const read = followUsage(usageFile,r=>launches.push(r),undefined,monitor.add)
  await monitor.seed(usageFile,now)
  const snapshot = await monitor.refresh(now)
  assert.equal(snapshot.sessions.length,1)
  assert.equal(snapshot.sessions[0].replies,1)
  assert.equal(snapshot.background.length,2)
  await appendFile(usageFile,lines([{...rejected,kind:'memory_consolidation'},{...rejected,provider:'else'},rejected]))
  await read(now,providers)
  assert.deepEqual(launches.map(r=>r.provider),['alias'])
})

test('a non-CLI rollout is excluded even if Magpie labels it codex', async t => {
  const {home} = await fixture(t,[{...meta,payload:{...meta.payload,source:'vscode'}},ask('A'),reply(1)])
  const index = await updateIndex(home,newIndex(id))
  assert.equal(summarize(index,[usage(1)]),undefined)
  const monitor = createMonitor(home,providers,()=>assert.fail('non-CLI alert'))
  monitor.add(row(2,{kind:'memory_consolidation'}),now)
  monitor.add(row(1),now)
  const snapshot = await monitor.refresh(now)
  assert.deepEqual(snapshot.background,[])
  assert.deepEqual(snapshot.sessions,[])
})

test('provider changes isolate results, counts and alerts while a 429 retry succeeds', async t => {
  const {home} = await fixture(t,[meta,ask('A'),call,reply(1),result,reply(2),done])
  const alerts = []
  const monitor = createMonitor(home,providers,(title, text) => alerts.push(text))
  monitor.add(row(1),now,false)
  monitor.add(row(9,{provider:'other',status:429,t:new Date(now).toISOString()}),now)
  assert.equal((await monitor.refresh(now)).sessions[0].state,'limited')
  assert.equal(alerts.length,0)
  monitor.add(row(2,{provider:'other',t:new Date(now+1000).toISOString()}),now+1000)
  const {sessions} = await monitor.refresh(now+1000)
  assert.deepEqual(sessions.map(x=>[x.provider,x.questions,x.replies,x.pairs]),
    [['other',0,1,0],['alias',1,1,0]])
  assert.equal(alerts.length,1)
  assert.equal(alerts[0].includes('限流'),false)
  assert.equal(await monitor.refresh(now+15000),undefined)
})

test('failed prompts are not carried into a later user turn and memory warnings are deduplicated', async t => {
  const {home} = await fixture(t,[meta,ask('no response'),{type:'event_msg',payload:{type:'turn_aborted'}},
    {type:'event_msg',payload:{type:'task_started'}},ask('resume'),reply(1),done])
  const alerts = []
  const monitor = createMonitor(home,providers,(title, text) => alerts.push(text))
  monitor.add(row(1),now,false)
  for (const n of [2,3]) monitor.add(row(n,{kind:'memory_consolidation'}),now)
  const snapshot = await monitor.refresh(now)
  assert.equal(snapshot.sessions[0].questions,1)
  assert.equal(snapshot.sessions[0].replies,1)
  assert.equal(snapshot.background[0].count,2)
  assert.equal(alerts.length,1)
})
