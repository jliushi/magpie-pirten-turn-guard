import {assert,mockHost,mount,test} from 'orca/testing'
import * as panel from './panel'
import type {Snapshot} from './protocol'

const fresh:Snapshot={auto:false,archive:true,canArchive:true,paired:false,problem:'',rows:[],history:[],pending:[]}
test('显示限额和独立选项，补接两步确认，收到新状态后移除按钮',async()=>{
  const keys:string[]=[]
  let data={...fresh,rows:[{key:'fixture',suffix:'abc123',rounds:100,roundLimit:100,peak:212500,
    contextLimit:250000,label:'轮数达到上限',project:'示例项目',at:Date.now()}]}
  const host=mockHost({requests:{'relay.get':()=>data,
    'relay.set':value=>data={...data,...value},'relay.refresh':()=>data,
    'relay.resume':({key})=>{keys.push(key);return {...fresh,paired:true}}}})
  const view=await mount(panel,{host})
  assert.ok(view.find({text:/100 \/ 100/}));assert.ok(view.find({text:/212[.]5K \/ 250K/}))
  await view.toggle({label:'自动接续'});assert.equal(data.auto,true)
  await view.toggle({label:'接手后归档原 Codex 记录'});assert.equal(data.archive,false)
  await view.press({text:'手动补接'});assert.equal(keys.length,0)
  await view.press({text:'取消'});assert.equal(keys.length,0)
  await view.press({text:'手动补接'});await view.press({text:'确认补接'})
  assert.deepEqual(keys,['fixture']);assert.ok(!view.find({text:'手动补接'}))
  await view.post('relay.changed',{...fresh,pending:[{suffix:'abc123',stage:'等待接手回执'}]})
  assert.ok(view.find({text:/等待接手回执/}));assert.deepEqual(view.errors,[]);assert.deepEqual(view.refusals,[])
  await view.unmount()
})
