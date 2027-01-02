import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmod, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { archiveChannel, followChannel, followHandoff, followId } from '../codexhost.mjs'

const local = { skip: process.platform === 'win32' }
const source = '01a2bfbd-8b80-7000-8000-000000000001'

async function fixture(t) {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()),'pirten-channel-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const secret = randomBytes(32).toString('hex')
  const calls = []
  const server = createServer(async (req,res) => {
    let body = ''
    for await (const part of req) body += part
    const {method,params} = JSON.parse(body)
    calls.push([req.url,req.method,method,params,req.headers.authorization === 'Bearer '+secret])
    if (method === 'codexhost/extensions/settings/get') {
      res.end(JSON.stringify({result:{values:{},settingsRevision:12}}))
      return
    }
    if (method === 'codexhost/thread/goal') {
      const goal = params.action === 'get' ? null : {threadId:params.threadId,objective:params.objective,
        status:'active',tokensUsed:49,tokenBudget:50,timeUsedSeconds:10}
      res.end(JSON.stringify({result:{goal}}))
      return
    }
    if (method === 'thread/archive') {
      res.writeHead(307, { location: '/redirect' })
      res.end(JSON.stringify({error:{message:'private service details'}}))
      return
    }
    res.end(JSON.stringify({result:method === 'thread/queue/list' ? {data:[]} : {confirmed:true}}))
  })
  t.after(() => new Promise(resolve=>server.close(resolve)))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const descriptor = {version:1,owner:'service',nativeCodexHome:dir,epoch:randomUUID(),
    pid:process.pid,port:server.address().port,token:secret,startedAt:Date.now()}
  const filename = host => path.join(dir,'host-'+host.pid+'-'+host.epoch+'.json')
  const file = filename(descriptor)
  await writeFile(file,JSON.stringify(descriptor),{mode:0o600})
  return {dir,file,filename,descriptor,calls}
}

test('local archive RPC addresses just the source and never follows redirects or exposes a reply',local,async t=>{
  const {dir,calls} = await fixture(t)
  const client=await archiveChannel(dir,dir)
  assert.equal(await client.queueEmpty(source),true)
  await assert.rejects(client.archive(source),{message:'host-rpc'})
  assert.equal(await client.confirmed(source),true)
  await assert.rejects(client.archive('../invalid'),{message:'host-id'})
  assert.deepEqual(calls,['thread/queue/list','thread/archive','codexhost/thread/archive/confirm']
    .map(method=>['/v1/rpc','POST',method,{threadId:source},true]))
})

test('native goal calls only read or create and never pass budgets or accounting data',local,async t=>{
  const {dir,calls}=await fixture(t)
  const client=await archiveChannel(dir,dir)
  const objective='保留目标\n核对测试结果'
  assert.equal(await client.getGoal(source),null)
  assert.deepEqual(await client.createGoal(source,objective),{objective,status:'active'})
  assert.deepEqual(calls.map(call=>call.slice(2)),[
    ['codexhost/thread/goal',{threadId:source,action:'get'},true],
    ['codexhost/thread/goal',{threadId:source,action:'create',objective},true]
  ])
})

test('ambiguous, wrong-home, shared and symlinked service descriptors are ignored',local,async t=>{
  const {dir,file,filename,descriptor,calls} = await fixture(t)
  await assert.rejects(archiveChannel(dir+'/other',dir))
  const second={...descriptor,epoch:randomUUID()}
  await writeFile(filename(second),JSON.stringify(second),{mode:0o600})
  await assert.rejects(archiveChannel(dir,dir))
  await unlink(filename(second))
  await chmod(file,0o644)
  await assert.rejects(archiveChannel(dir,dir))
  await unlink(file)
  const target=path.join(dir,'target')
  await writeFile(target,JSON.stringify(descriptor),{mode:0o600})
  await symlink(target,file)
  await assert.rejects(archiveChannel(dir,dir))
  assert.deepEqual(calls,[])
})

test('跳转通知仅调用指定本地扩展，使用配置修订号并在本机完成认证',local,async t=>{
  const {dir,calls}=await fixture(t)
  const reader=source.slice(0,-1)+'2'
  const client=await followChannel(dir,dir)
  await followHandoff(dir,source,reader,()=>true,async()=>client)
  const at=calls[1][3].values.moves[0].at
  assert.ok(Number.isSafeInteger(at))
  assert.deepEqual(calls,[
    ['/v1/rpc','POST','codexhost/extensions/settings/get',{id:followId},true],
    ['/v1/rpc','POST','codexhost/extensions/settings/set',
      {id:followId,expectedSettingsRevision:12,values:{moves:[{source,reader,at}]}},true]
  ])
})
