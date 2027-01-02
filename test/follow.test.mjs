import test from 'node:test'
import assert from 'node:assert/strict'
import {followHandoff} from '../codexhost.mjs'
import {activate} from '../codexhost-follow/follow.mjs'

const source = '019fbf39-0e41-7bce-8000-000000000011'
const reader = '019fbf39-0e41-7bce-8000-000000000022'
const other = '019fbf39-0e41-7bce-8000-000000000033'

function windowFixture(t, initial = source) {
  t.mock.timers.enable({apis:['Date'], now: 100000})
  let active = {id: initial, isRemote: false, isBlank: false}, receive, changed
  const events = [], probe = [], signal = new AbortController()
  const api = {
    signal: signal.signal,
    storage: {
      onChange(fn) { receive = fn; return () => { receive = null } },
      async set(values) { probe.push(values) }
    },
    session: {
      getActive() { return active },
      onChange(fn) { changed = fn; return () => { changed = null } }
    },
    navigate: {async openThread(id) {events.push(id)}}
  }
  const dispose = activate(api)
  t.after(() => dispose())
  t.mock.timers.tick(10)
  const handoff = {source, reader, at: Date.now()}
  return {events, handoff, probe, api, send: (data) => receive?.(data),
    change(id, props) { active = {id,isRemote:false,isBlank:false,...props}; changed?.(active) },
    close() {signal.abort();dispose()}}
}

test('只跟随正看的本地旧对话，多条通知合并或重复送达也只切换一次',async t=>{
  const f=windowFixture(t)
  const payload={moves:[f.handoff,{source:other,reader,at:Date.now()}]}
  await f.send(payload)
  await f.send(payload)
  assert.deepEqual(f.events,[reader])
  f.close();await f.send({moves:[{source,reader:other,at:Date.now()}]})
  assert.deepEqual(f.events,[reader])
})

test('用户切走、转回、后台投递及旧记录都不能抢走当前会话',async t=>{
  const f=windowFixture(t)
  f.change(other)
  await f.send({moves:[f.handoff]})
  t.mock.timers.tick(20)
  f.change(source)
  await f.send({moves:[f.handoff]})
  t.mock.timers.tick(30000)
  await f.send({moves:[{...f.handoff,at:Date.now()-20000}]})
  for (const detail of [{isRemote:true},{isBlank:true}]) {
    f.change(source,detail)
    await f.send({moves:[{...f.handoff,at:Date.now()}]})
  }
  assert.deepEqual(f.events,[])
})

test('不解析任意链接，诊断回执不会操作会话',async t=>{
  const f=windowFixture(t)
  await f.send({probe:'a'.repeat(32)})
  assert.deepEqual(f.probe,[{ready:'a'.repeat(32)}])
  for (const item of [null,{}, {source,reader:source},{source,reader:'codex://threads/'+reader},
    {source,reader,at:Date.now()+80000}]) await f.send({moves:[{at:Date.now(),...item}]})
  assert.deepEqual(f.events,[])
})

test('通知并发冲突后保留其他任务，只传编号和时间，重复交接不会再次切换',async t=>{
  const f=windowFixture(t)
  const another={source:other,reader,at:Date.now()}
  let values = {}, revision = 0, writes = 0
  const connect=async()=>({
    get:async()=>({settingsRevision:revision,values}),
    set:async(expected,next)=>{
      assert.equal(expected,revision)
      revision++
      if (++writes===1) {values={moves:[{...another,body:'不传递此字段'}]};throw Error('revision conflict')}
      values=next
      await f.send(values)
    }
  })
  await followHandoff('unused',source,reader,()=>true,connect)
  await followHandoff('unused',source,reader,()=>true,connect)
  assert.deepEqual(values,{moves:[another,f.handoff]})
  assert.deepEqual(f.events,[reader])
  assert.equal(writes,2)
})

test('关闭开关和取消接续后停止通知，隐藏窗口不切换',async t=>{
  const f=windowFixture(t)
  let sends=0,enabled=true
  const connect=async()=>({get:async()=>{enabled=false;return {settingsRevision:1,values:{}}},set:async()=>sends++})
  await followHandoff('unused',source,reader,()=>enabled,connect)
  await followHandoff('unused',source,reader,()=>false,connect)
  assert.equal(sends,0)
  const prev=Object.getOwnPropertyDescriptor(globalThis,'document')
  Object.defineProperty(globalThis,'document',{value:{visibilityState:'hidden'},configurable:true})
  try {await f.send({moves:[f.handoff]})}
  finally { if (prev) Object.defineProperty(globalThis,'document',prev); else delete globalThis.document }
  assert.deepEqual(f.events,[])
})
