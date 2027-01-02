// Run with Bun on Windows, optionally with --openai for Desktop's built-in provider.
// Uses a temporary CODEX_HOME and an HTTP server
// bound to loopback only. No access to the user's gateway, sessions or keys.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {candidate, cleanupReadBrief, findRollout, handoffFolder, turnKey} from '../handoff.mjs'
import {createNativeGuard} from '../codex-watcher.mjs'
import {appServer, findDesktopCodex, successorFor, withServer, writerHeld} from '../successor.mjs'
import {transfer} from '../launch.mjs'
import {archiveRow} from '../threads.mjs'
import {pollDesktopArchives} from '../windows-archive.mjs'
import {compactPrompt} from '../xingchi.mjs'

const compact = process.argv.includes('--xingchi-compact')
const gated = compact && process.argv.includes('--gated')
const shared = compact && !gated && !process.argv.includes('--cold')
const xingchi = compact || process.argv.includes('--xingchi')
const bin = process.argv.includes('--cli') ? [process.argv.at(-1)] : await findDesktopCodex()
assert.ok(bin, 'Install Codex for Windows first')
const openai = process.argv.includes('--openai')
const endpoint = openai ? '/backend-api/codex' : '/v1'
// A Windows control socket's full path must fit SUN_LEN.
const prefix = shared ? 'xc-test-' : 'pirten-local-desktop-'
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)))
const home = path.join(root,'.codex'), cwd = path.join(root,'workspace')
const env = {HOME:root, USERPROFILE:root, CODEX_HOME:home, TEMP:root, TMP:root,
  ...(openai && {OPENAI_API_KEY:randomUUID()}),
  GIT_ALLOW_PROTOCOL:'file', GIT_TERMINAL_PROMPT:'0', NO_PROXY:'127.0.0.1,localhost',
  HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1',
  SystemRoot:process.env.SystemRoot, Path:process.env.PATH, ComSpec:process.env.ComSpec}
const provider = openai ? 'openai' : 'magpie'
const supplier = xingchi ? 'my-star' : 'isolated'
const model = supplier + '/example'
const usageFile = path.join(root, 'usage.jsonl')
const failure = xingchi ? '当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话。'
  : '当前会话已达 100 轮上限，请新开会话继续。'
const initial = 'local test ' + randomUUID()
const methods = [], unexpected = []
let guard, old, next, reader, source, owner, calls = 0
const summary = 'local compacted summary ' + randomUUID()
const local = createServer(async (req,res) => {
  // The built-in provider tries a WebSocket upgrade before HTTP streaming.
  if (openai && req.method === 'GET' && req.url === endpoint + '/responses' && req.headers.upgrade?.toLowerCase() === 'websocket') {
    res.writeHead(426)
    res.end()
    return
  }
  if (req.method !== 'POST' || req.url !== endpoint + '/responses') {
    unexpected.push(req.method + ' ' + req.url.split('?')[0])
    res.writeHead(404)
    res.end()
    return
  }
  let body = ''
  for await (const part of req) body += part
  assert.equal(JSON.parse(body).model, model)
  if (++calls === 1) {
    res.writeHead(400, {'Content-Type':'application/json'})
    res.end(JSON.stringify({error:{message:failure, type:'invalid_request_error', code:'invalid_request_error'}}))
    return
  }
  const id = 'resp_' + randomUUID(), text = compact && calls===2 ? summary : 'Local reply'
  const events = [{type:'response.created',response:{id}}]
  let item
  if (compact) {
    const last = JSON.parse(body).input.filter(item=>item.role==='user').at(-1).content[0].text
    if (calls===2) {
      if (openai) assert.equal(JSON.parse(body).input.at(-1).type,'compaction_trigger')
      else assert.match(last,/CONTEXT CHECKPOINT COMPACTION/)
      assert.ok(body.includes(initial))
    } else {
      assert.equal(calls,3)
      assert.equal(last,compactPrompt)
      assert.ok(body.includes(summary))
    }
  }
  if (calls === 2 && compact && openai) {
    item = {type:'compaction', id:'cmp_' + randomUUID(), encrypted_content:summary}
    events.push({type:'response.output_item.added',item,output_index:0})
  } else if (calls === 2 && !compact) {
    const prompt = JSON.parse(body).input.filter(i=>i.role === 'user').at(-1).content[0].text
    if (xingchi) {
      assert.ok(prompt.includes('【星驰 自动接续 ' + source + '】'))
      assert.ok(!body.includes('由 Pirten百轮守护 自动建立'))
      // Codex may use the first message as its chat title. Only that title
      // can contain the original task until the successor reads the brief.
      assert.ok(!body.replace('接续' + initial, '').includes(initial))
    }
    const file = prompt.match(/「([^」]*brief\.json)」/)[1]
    assert.ok(file.startsWith(path.join(home,'pirten-handoff',source + '.')))
    const cmd = 'Get-Content -Raw -Encoding utf8 -LiteralPath ' + "'" + file.replaceAll("'","''") + "'"
    item = {type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),
      name:'exec_command',arguments:JSON.stringify({cmd,login:false})}
    events.push({type:'response.output_item.added',item:{...item,arguments:''},output_index:0})
  } else {
    if (xingchi && !compact) assert.ok(body.replace('接续' + initial, '').includes(initial), 'task received from brief.json')
    item = {type:'message',id:'msg_'+randomUUID(),role:'assistant',status:'completed',content:[{type:'output_text',text}]}
    events.push({type:'response.output_item.added',item:{...item,content:[]},output_index:0},
      {type:'response.output_text.delta',delta:text,item_id:item.id,output_index:0,content_index:0})
  }
  events.push({type:'response.output_item.done',item,output_index:0},
    {type:'response.completed',response:{id,model,status:'completed',output:[item],
      usage:{input_tokens:100,output_tokens:8,total_tokens:108,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}})
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  for (const event of events) res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n')
  res.end()
})
async function client() {
  const c = appServer(bin,env,15000,shared ? 'control' : false)
  try {
    await c.call('initialize',{clientInfo:{name:'codex_work_desktop',version:'1'},capabilities:{experimentalApi:true,requestAttestation:false}})
    c.notify('initialized',{})
    return c
  } catch (error) { await c.close(); throw error }
}
async function completed(id, ordinal=1) {
  for (let i=0; i<250; i++) {
    const file = await findRollout(home,id)
    if (file) {
      const lines = (await readFile(file,'utf8')).split('\n')
      let count = 0
      for (const line of lines.slice(0,-1)) {
        const r = JSON.parse(line)
        if (r.type === 'event_msg' && r.payload.type === 'task_complete' && ++count===ordinal) return r
      }
    }
    await sleep(100)
  }
  throw new Error('Timed out after ' + calls + ' local requests')
}
async function verifyCompact(server, failed, original, before) {
  if (!shared) {
    await old.close()
    old = undefined
  }
  const at = Date.parse(failed.timestamp)
  let result
  guard = createNativeGuard(home, {
    now:()=>at+3000, usage:usageFile, binaries:()=>[bin], open:server,
    options:()=>({providers:['isolated'], xingchiEnabled:true, xingchiProviders:[supplier], xingchiSince:at-1, deliveryMode:'background'}),
    report:(thread,status)=>{ if (thread===source) result=status },
    deliver:()=>assert.fail('unexpected new thread')
  })
  await guard.poll()
  for (let i=0; i<300 && !result; i++) await sleep(100)
  assert.equal(result,gated?'compact-queued':'compact-resumed',methods.join(', '))
  if (gated) {
    assert.equal(calls,2)
    next = await client()
    assert.equal((await next.call('thread/queue/list',{threadId:source})).data.length,1)
    const loaded = await next.call('thread/resume',{threadId:source,excludeTurns:true})
    assert.equal(loaded.approvalPolicy,'on-request')
  }
  const reply = await completed(source,3)
  assert.ok(!reply.payload.error,reply.payload.error?.message)
  await guard.poll()
  const after = await readFile(original)
  assert.deepEqual(after.subarray(0,before.length),before)
  assert.ok(after.subarray(before.length).toString().includes('"type":"compacted"'))
  assert.equal(methods.filter(m=>m==='thread/compact/start').length,1)
  assert.equal(methods.filter(m=>m==='turn/start').length,gated?0:1)
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,gated?1:0)
  const folder = handoffFolder(home,source,await turnKey(home,source,failed.payload.turn_id))
  assert.ok(!existsSync(path.join(folder,'brief.json')))
  assert.equal(calls,3)
  assert.deepEqual(unexpected,[])
  console.log('Xingchi offline Codex verified:',shared?'control socket':gated?'approval queue':'cold resume',
    'one native compaction, same thread, summary used, original bytes intact.')
}

async function run() {
  await mkdir(home)
  await mkdir(cwd)
  await new Promise(resolve=>local.listen(0,'127.0.0.1',resolve))
  assert.equal(local.address().address, '127.0.0.1')
  const url = 'http://' + local.address().address + ':' + local.address().port + endpoint
  const route = openai ? 'openai_base_url="'+url+'"' :
    'model_provider="magpie"\n[model_providers.'+provider+']\nname="isolated"\nbase_url="'+url+'"\n' +
    'wire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0'
  await writeFile(path.join(home,'config.toml'), 'model="'+model+'"\ncheck_for_update_on_startup=false\n'+route+
    '\n[features]\napps=false\nplugins=false\n[analytics]\nenabled=false\n')
  if (shared) {
    const socket = path.join(home,'app-server-control','app-server-control.sock')
    owner = spawn(bin[0],['app-server','--listen','unix://'],{env,cwd,windowsHide:true,stdio:'ignore'})
    for (let n=0; n<100 && !existsSync(socket) && owner.exitCode===null; n++) await sleep(100)
    assert.ok(existsSync(socket),'isolated Codex control socket is unavailable')
  }
  old = await client()
  const result = await old.call('thread/start',{cwd,model,modelProvider:provider,sandbox:compact?'read-only':'danger-full-access',
    approvalPolicy:gated||shared?'on-request':'never',threadSource:'user'})
  source = result.thread.id
  await old.call('turn/start',{threadId:source,input:[{type:'text',text:initial,text_elements:[]}]})
  const failed = await completed(source)
  assert.ok(failed.payload.error?.message.includes(failure),failed.payload.error?.message)
  const usage = {t:failed.timestamp,ms:0,agent:'codex',session:source,provider:supplier,req:model,
    status:400,upstream_status:400,ep:endpoint+'/responses',err:failure}
  if (xingchi) await writeFile(usageFile,JSON.stringify(usage)+'\n')
  const original = await findRollout(home, source)
  const before = await readFile(original)
  // Record the real RPCs. No user provider, configuration or model is substituted.
  const server = (cmd,_,work,mode) => withServer(cmd,env,async rpc => {
    if (!xingchi) return work(rpc)
    return work({holdForTurn:rpc.holdForTurn.bind(rpc),async call(method, args) {
      methods.push(method)
      if (compact) {
        assert.ok(!['thread/inject_items','thread/start','thread/archive'].includes(method))
        if (args.threadId) assert.equal(args.threadId,source)
      } else assert.ok(!['thread/inject_items','turn/start','thread/compact/start'].includes(method))
      assert.notEqual(method, 'config/read')
      return rpc.call(method, args)
    }})
  },mode)
  if (compact) return verifyCompact(server,failed,original,before)
  const deliver = (dir,request) => transfer(dir,request,undefined,(dir,input)=>successorFor(dir,input,bin,server),
    async (_dir, _brief, thread, controls) => {
      assert.equal(calls, 1, 'preparation and queuing never run a model')
      assert.ok(controls.claim())
      reader = thread
      next = await client()
      const resumed = await next.call('thread/resume',{threadId:thread})
      assert.equal(resumed.modelProvider, provider)
      assert.equal(resumed.model, model)
      return 'desktop'
    },undefined,{binaries:()=>[bin]})
  let status
  if (xingchi) {
    let pending, state
    guard = createNativeGuard(home, {
      now: () => Date.parse(failed.timestamp) + 2000,
      options: () => ({providers:['isolated'], xingchiEnabled:true, xingchiProviders:[supplier], xingchiStrategy:'handoff', xingchiSince:Date.parse(failed.timestamp)-1, archiveOriginal:true, delaySeconds:1}),
      usage: usageFile, status: value => { state = value },
      deliver(dir, request) {
        assert.equal(request.turn, failed.payload.turn_id)
        assert.ok(request.xingchi && request.nativeError)
        assert.equal(request.provider, supplier)
        assert.equal(request.modelProvider, provider)
        assert.equal(pending, undefined)
        return pending = deliver(dir, request)
      }
    })
    await guard.poll()
    assert.equal(state,'listening')
    assert.ok(pending, 'the real SQLite index and final event must trigger a handoff')
    status = await pending
    assert.equal(methods.filter(name => name === 'thread/queue/add').length,1)
    assert.ok(methods.indexOf('thread/name/set') < methods.indexOf('thread/settings/update'))
  } else {
    const request = {...candidate(usage,Date.parse(usage.t),usage.provider),archiveOriginal:true}
    assert.equal(request.trigger,'turn')
    status = await deliver(home,request)
  }
  assert.equal(status,'desktop')
  const reply = await completed(reader)
  assert.ok(!reply.payload.error,reply.payload.error?.message)
  assert.equal(calls,3)
  if (xingchi) {
    assert.deepEqual(await readFile(original),before)
    await guard.poll()
    const folder = handoffFolder(home, source, await turnKey(home, source, failed.payload.turn_id))
    assert.equal(JSON.parse(await readFile(path.join(folder, 'launch.lock'), 'utf8')).reader,reader)
    assert.equal(await cleanupReadBrief(home,reader,{xingchiProvider:supplier}),'retained')
    await guard.close()
  } else assert.equal(await cleanupReadBrief(home,reader),'retained')
  const results = []
  const poll = () => pollDesktopArchives(home,{xingchi,active:()=>true,stopped:()=>false,server,find:()=>bin,
    cleanup:()=>assert.fail('missing receipt'),report:(...values)=>results.push(values)})
  assert.ok(await writerHeld(home,source))
  await poll()
  assert.deepEqual(results,[])
  assert.equal((await archiveRow(home,source)).archived,0)
  await old.close()
  old = undefined
  assert.equal(await writerHeld(home,source),false)
  await poll()
  assert.deepEqual(results,[[source,'desktop-archived']])
  assert.equal((await archiveRow(home,source)).archived,1)
  assert.equal((await archiveRow(home,reader)).archived,0)
  assert.deepEqual(await readdir(path.join(home,'pirten-handoff','windows-archives')),[])
  assert.equal(calls,3)
  assert.deepEqual(unexpected,[])
  console.log(xingchi ? 'Xingchi' : 'Pirten', 'offline Codex verified: failed turn, full brief read, response, writer release, source archived, reader retained.')
}
try {
  await run()
} finally {
  await guard?.close()
  await Promise.allSettled([old?.close(),next?.close()])
  if (owner && owner.exitCode===null) {
    const exited = new Promise(resolve=>owner.once('exit',resolve))
    owner.kill()
    await exited
  }
  local.closeAllConnections()
  local.close()
  assert.equal(path.dirname(await realpath(root)),await realpath(os.tmpdir()))
  assert.ok(path.basename(root).startsWith(prefix))
  for (let n=0; n<30; n++) {
    try { await rm(root,{recursive:true,force:true}); break }
    catch (error) {
      if (n===29) throw error
      await sleep(300)
    }
  }
}
