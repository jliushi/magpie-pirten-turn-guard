import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile,mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {macCodex,createMacDesktop} from '../desktop.mjs'
import {createOrca} from '../orca.mjs'
import {appServer,withServer} from '../successor.mjs'
import {candidate,findRollout,readHandoff,branchPrompt,handoffTag} from '../handoff.mjs'
import {checkDesktopArchive} from '../desktop-review.mjs'
import {fileURLToPath} from 'node:url'
import {createGuard,archiveQueue} from '../pirten.hooks.mjs'
import {lookupThread} from '../belay-sync.mjs'
import {pauseUsage} from '../usage.mjs'

// 独立 HOME 和 Codex 数据目录。只连接本机模拟服务，模拟打开链接时由第二个客户端恢复排队会话。
const bin=macCodex()
assert.ok(bin,'请先安装 Mac 版 Codex 桌面端')
let root,home,cwd,env
const native=process.argv.includes('--orca-plugin')
const orca=native || process.argv.includes('--orca')
const manual=process.argv.includes('--manual')
const onlyBackground=process.argv.includes('--background-only')
const background=onlyBackground || process.argv.includes('--background')
let opens=0
const model=orca?'pirten/gpt-6.3-astra':'gpt-6.3-astra', failure='pirten: 当前会话已达 '+(manual?80:130)+' 轮上限，请新开会话继续'
let source,reader,guard,original,successor
const requests=[],pictures=[]
const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const local=createServer(async(req,res)=>{
  if(process.env.TRACE) console.info('local',req.method,req.url?.split('?')[0],req.headers['content-encoding'])
  if(req.method!=='POST'){res.writeHead(426);res.end();return}
  let body=''
  for await (const part of req) body+=part
  if(!body || !req.url.endsWith('/responses')) {res.writeHead(426);res.end();return}
  const request=JSON.parse(body),last=request.input.filter(i=>i.role==='user').at(-1)?.content?.[0]?.text
  requests.push(last)
  pictures.push(request.input.filter(i=>i.role==='user').at(-1)?.content?.filter(c=>c.type==='input_image').map(c=>c.image_url))
  if (requests.length===1) {
    res.writeHead(400,{'content-type':'application/json'})
    res.end(JSON.stringify({error:{message:failure,type:'invalid_request_error',code:'invalid_request_error'}}));return
  }
  const id='resp_'+randomUUID(),text='Local mock OK',itemId='msg_'+randomUUID()
  const message={type:'message',id:itemId,role:'assistant',status:'completed',content:[{type:'output_text',text}]}
  const events=[{type:'response.created',response:{id}}]
  let item=message
  if(requests.length===(orca?2:3)){
    const file=path.join(home,'pirten-handoff',source,'brief.json')
    const cmd='/bin/cat '+file
    item={type:'function_call',id:'fc_'+randomUUID(),call_id:'call_'+randomUUID(),name:'exec_command',arguments:JSON.stringify({cmd,login:false})}
    events.push({type:'response.output_item.added',item:{...item,arguments:''},output_index:0})
  } else {
    events.push({type:'response.output_item.added',item:{...item,content:[]},output_index:0},
      {type:'response.output_text.delta',delta:text,item_id:itemId,output_index:0,content_index:0})
  }
  events.push({type:'response.output_item.done',item,output_index:0},
    {type:'response.completed',response:{id,model,status:'completed',output:[item],usage:{input_tokens:110,output_tokens:8,total_tokens:118,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}})
  res.writeHead(200,{'content-type':'text/event-stream'})
  for(const e of events) res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n')
  res.end()
})
local.on('upgrade',(_req,socket)=>socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'))
async function client(){
  const c=appServer(bin,env,20000)
  try {
    await c.call('initialize',{clientInfo:{name:orca?'orca_desktop':'codex_work_desktop',version:'1'},capabilities:{experimentalApi:true,requestAttestation:false}})
    c.notify('initialized',{})
    return c
  } catch (e){await c.close();throw e}
}
async function until(fn){
  for(let i=0;i<400;i++){const value=await fn();if(value)return value;await sleep(100)}
  throw Error('local timeout after '+requests.length+' requests')
}
const records=async id=>{
  const file=await findRollout(home,id,'desktop')
  return file?(await readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[]
}
const server=(cmd,_,work)=>withServer(cmd,env,work)
root=await mkdtemp('/private/tmp/pirten-mac-')
try {
  home=path.join(root,'.codex');cwd=path.join(root,'workspace')
  env={HOME:root,CODEX_HOME:home,TMPDIR:root,PATH:'/usr/bin:/bin:/usr/sbin',OPENAI_API_KEY:randomUUID()}
  await mkdir(cwd);await mkdir(home,{mode:0o700})
  await new Promise(resolve=>local.listen(0,'127.0.0.1',resolve))
  const url='http://127.0.0.1:'+local.address().port+'/v1'
  await writeFile(path.join(home,'config.toml'),'model = "'+model+'"\nopenai_base_url = "'+url+'"\n[features]\napps = false\n')
  original=await client()
  const result=await original.call('thread/start',{cwd,model,modelProvider:'openai',sandbox:'danger-full-access',approvalPolicy:'never',threadSource:'user',config:{model_reasoning_effort:'max'}})
  source=result.thread.id
  await original.call('turn/start',{threadId:source,input:[{type:'text',text:'local test',text_elements:[]},...(background?[{type:'image',url:image}]:[])]})
  const finished=await until(async()=> (await records(source)).find(x=>x.payload.type==='task_complete'))
  const file=await findRollout(home,source,'desktop')
  const usage={t:finished.timestamp,ms:0,agent:'codex',session:source,provider:'pirten',req:model,status:400,upstream_status:400,ep:'/v1/responses',err:failure}
  const request={...candidate(usage,Date.parse(usage.t),usage.provider,'codexhost',true),desktop:!orca,orca,askBranch:true}
  const parsed=await readHandoff(home,file,request)
  assert.equal(parsed?.surface,orca?'orca':'desktop')
  // Orca 只模拟工作区和启动回执。两个线程、工具读取、写入锁、归档和索引都由隔离的本机 Codex 执行。
  const chat=randomUUID(),dest=randomUUID(),workspace='fixture::'+cwd
  const seat={provider:'codex',workspace,host:'local',kind:'git-worktree',model,effort:'max',home,
    mode:'full-access',open:1,proven:1,queued:0,state:'settled',turn:finished.payload.turn_id,failed:1,settled:'failure'}
  const orcaClient=orca?createOrca(home,{
    find:async ({thread,session})=>thread===source?[{...seat,chat,thread}]:
      reader && (thread===reader || session===dest)?[{...seat,chat:dest,thread:reader,failed:0,settled:'success'}]:[],
    run:async args=>{
      if(args[0]==='worktree')return {worktrees:[{worktreeId:workspace,path:cwd,hostId:'local',isArchived:false,
        address:{worktree:'identity:local',environment:'local'}}]}
      if(args[1]==='show')return {kind:'chat',orcaSessionId:chat,places:[{kind:'chat',agent:'codex',hostId:'local',
        orcaSessionId:chat,worktreeId:workspace,state:'done'}]}
      assert.equal(args[1],'launch');assert.equal(args[args.indexOf('--model')+1],model);opens++
      successor=await client()
      const result=await successor.call('thread/start',{cwd,model,modelProvider:'openai',sandbox:'danger-full-access',
        approvalPolicy:'never',threadSource:'user',config:{model_reasoning_effort:'max'}})
      reader=result.thread.id
      await successor.call('turn/start',{threadId:reader,input:[{type:'text',text:args[args.indexOf('--prompt')+1],text_elements:[]}]})
      return {worktreeId:workspace,outcome:{kind:'structured',sessionId:dest},prompt:{outcome:'journaled'}}
    }}):undefined
  const macDesktop=createMacDesktop(home,{codex:bin,server,orcaClient,pause:background?async()=>{}:undefined,open:async id=>{
    assert.equal(requests.length,1)
    opens++
    if (background) {
      assert.ok(!reader || reader===id)
      reader=id
      return
    }
    reader=id;successor=await client()
    const resumed=await successor.call('thread/resume',{threadId:id})
    assert.equal(resumed.model,model)
    assert.equal(resumed.reasoningEffort,'max')
    assert.equal(resumed.sandbox.type,'dangerFullAccess')
    assert.equal(resumed.approvalPolicy,'never')
  }})
  let queue,boot,options
  if(native){
    // 可直接对要交给 Orca 的独立目录运行，不使用 Magpie 的请求或接续记录。
    const {createRelay}=await import(process.env.PIRTEN_ORCA_ENTRY || '../orca-plugin/src/relay.mjs')
    const mem=new Map(),storage={get:async k=>structuredClone(mem.get(k)),set:async(k,v)=>{mem.set(k,structuredClone(v))}}
    let clock=Date.parse(finished.timestamp)-1000
    boot=()=>createRelay({home,storage,desktop:macDesktop,client:orcaClient,now:()=>clock,list:async()=>[{chat,thread:source,model}]})
    guard=boot();await guard.init()
    if(!manual)await guard.configure({auto:true})
    clock+=7000
    const snapshot=await guard.poll()
    if(manual){assert.ok(snapshot.rows[0]?.key);await guard.resume(snapshot.rows[0].key)}
    assert.equal(opens,1,JSON.stringify(guard.view()))
    assert.equal(guard.view().pending.length,1)
  }else{
    const log=path.join(root,'usage.jsonl'),config=path.join(root,'plugins.json')
    options={desktop:!orca,orca,enabled:true,providers:['pirten'],delaySeconds:1,askBranch:true,archiveOriginal:true}
    if (onlyBackground) Object.assign(options,{deliveryMode:'background',handoffPrompt:'按最新要求继续 {provider}，读 {brief}'})
    const saveOptions=()=>writeFile(config,JSON.stringify({plugins:[{spec:fileURLToPath(new URL('../',import.meta.url)),options}]}))
    await saveOptions();await writeFile(log,'')
    queue=archiveQueue(home,config)
    let published
    const statusPublisher=(_home,_watching,state)=>()=>{published=state.manual}
    boot=()=>createGuard({home,usage:log,platform:'darwin',queue,macDesktop,orcaClient,durable:true,statusPublisher})
    guard=boot()
    if (manual) {
      // 模拟守护停用期间漏掉的 80 轮错误。列表展示不应自行发出请求。
      await pauseUsage(home)
      await appendFile(log,JSON.stringify(usage)+'\n')
      await guard.start(options)
      assert.equal(requests.length,1)
      assert.equal(published.choices.length,1)
      assert.equal(published.choices[0].suffix,source.slice(-6))
      options.manualHandoff={key:published.choices[0].key,at:Date.now()}
      await saveOptions()
    } else {
      await guard.start(options)
      await appendFile(log,JSON.stringify(usage)+'\n');await guard.poll()
      assert.equal((JSON.parse(await readFile(path.join(home,'pirten-handoff','usage-cursor.json')))).pending.length,1)
    }
    guard.dispose()
    guard=boot()
    await guard.start(options)
  }
  if (onlyBackground) reader=await until(async()=> (await queue.awaiting())[0]?.reader)
  await until(async()=> reader && (await records(reader)).filter(r=>r.payload.type==='task_complete').length>=(orca?1:2))
  if (orca) assert.match(requests[1],/Git 分支/)
  else assert.equal(requests[1],branchPrompt)
  assert.equal(opens,onlyBackground?0:background?3:1)
  if (onlyBackground) assert.ok(requests[2]?.includes('按最新要求继续 pirten，读 '))
  if(background){
    assert.equal(pictures[0].length,1)
    assert.deepEqual(pictures[1],[])
    assert.deepEqual(pictures[2],pictures[0])
  }
  assert.equal(requests[orca?1:2]?.match(handoffTag)?.[1],source)
  assert.equal(requests[orca?1:2]?.includes('desktopArchive'),!orca)
  assert.equal(requests.length,orca?3:4)
  if(native){
    guard.dispose();guard=boot();await guard.init()
    await until(async()=>guard.view().pending.some(t=>t.stage.includes('写入锁')))
  }else{
    await until(async()=> (await queue.awaiting()).length===1)
    guard.dispose()
    guard=boot()
    await guard.start(options)
    const pending=await until(async()=> (await queue.pending())[0])
    assert.equal(pending.reader,reader)
    assert.equal(pending.source,source)
    assert.equal(pending.desktop.briefDigest,pending.digest)
    if (!orca) {
      assert.equal((await checkDesktopArchive(home,source,[source],queue,macDesktop)).status,'hold')
      assert.equal((await checkDesktopArchive(home,reader,[source],queue,macDesktop)).status,'native-ready')
      assert.equal((await queue.pending()).length,1)
    }
  }
  assert.equal((await lookupThread(home,source)).archived,0)
  await original.close();original=undefined
  await until(async()=> (await lookupThread(home,source)).archived===1)
  if(native){
    await guard.settled()
    assert.equal(guard.view().pending.length,0)
    assert.equal(guard.view().history[0]?.text,'原 Codex 记录已归档')
    assert.equal(opens,1)
  }else{
    assert.deepEqual(await queue.pending(),[])
    assert.deepEqual(await queue.awaiting(),[])
  }
  assert.equal((await lookupThread(home,reader)).archived,0)
  assert.equal(requests.length,orca?3:4)
  console.info('Mac 本机 Codex 验证通过，'+(native?'Orca 独立插件':orca?'Orca 隔离接续':onlyBackground?'仅后台接续和自定义文案':background?'链接未打开时后台接续':manual?'手动补接 80 轮错误':'自动接续 130 轮错误')+'，重载后交接仅执行一次，释放写入锁后原对话已归档。')
} finally {
  guard?.dispose()
  await Promise.allSettled([original?.close(),successor?.close()])
  local.closeAllConnections();local.close()
  await rm(root,{recursive:true,force:true,maxRetries:5})
}
