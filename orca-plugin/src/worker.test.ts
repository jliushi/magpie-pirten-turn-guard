import {assert,mockHost,mountWorker,test} from 'orca/testing'
import * as main from './worker.mjs'

test('初始为手动，忽略面板伪造参数，开关只写插件私有存储',async()=>{
  const host=mockHost({results:{'statusBar.update':{ok:true}}})
  const worker=await mountWorker(main,{host})
  try {
    const first=await worker.request('relay.get')
    assert.equal(first.auto,false)
    const v=await worker.request('relay.resume',{key:'unknown'})
    assert.equal(v.history.length,0)
    await worker.request('relay.set',{archive:false})
    assert.equal((await worker.request('relay.get')).archive,false)
    assert.ok(host.data().storage.preferences)
    assert.deepEqual(worker.refusals,[])
  } finally {await worker.deactivate()}
})
