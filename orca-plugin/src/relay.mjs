// 只接本机 Orca 已打开的 Pirten Codex 主聊天。面板只能回传本轮的摘要键。
import {execFile} from 'node:child_process'
import {constants,existsSync} from 'node:fs'
import {lstat,open,readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as pause} from 'node:timers/promises'
import {promisify} from 'node:util'
import {createOrca} from '../../orca.mjs'
import {createMacDesktop,macCodex} from '../../desktop.mjs'
import {continuation, installedPlugin, magpieConfigDir} from '../../config.mjs'
import {cleanupReadBrief,digest,findRollout,handoffError,isModelRoute,limitType,readHandoff,selectedProviders,
  sessionId,sessionSurface,unsafeFailure,pirtenLimits,usageLevel} from '../../handoff.mjs'
import {transfer} from '../../launch.mjs'
import {isStopped} from '../../stop.mjs'

const run=promisify(execFile)
const minute=60000,day=1440*minute
const preferences=continuation({targets:['orca']})
const database=path.join(homedir(),'Library/Application Support/Orca/agent-session-domain.db')
const checkFile=info=>info.isFile() && info.uid===process.getuid()
const route=m=>isModelRoute(m) && m.startsWith('pirten/')

export async function openChats(file=database){
  if(!checkFile(await lstat(file)))throw Error('invalid-database')
  // 只选择最新绑定。启动前还会用客户端及当前 epoch 的轮次标记再次验证。
  const sql="SELECT DISTINCT a.session_id chat,"+
    "json_extract(a.record_json,'$.providerHandleChain[#-1].handle.threadId') thread,"+
    "json_extract(a.record_json,'$.options.model') model FROM agent_session_tabs t "+
    "JOIN agent_session_records a ON a.session_id=t.session_id "+
    "WHERE json_extract(a.record_json,'$.provider')='codex' "+
    "AND json_extract(a.record_json,'$.location.executionHostId')='local' "+
    "AND json_extract(a.record_json,'$.options.model') GLOB 'pirten/*' LIMIT 65"
  const {stdout}=await run('/usr/bin/sqlite3',['-batch','-init','/dev/null','-readonly','-json',file,sql],{
    timeout:4000,maxBuffer:65536,shell:false,env:{HOME:homedir(),PATH:'/usr/bin:/bin'}})
  const rows=stdout.trim()?JSON.parse(stdout):[]
  if(rows.length>64)throw Error('too-many')
  return rows.filter(row=>sessionId.test(row.thread)&&route(row.model))
}

async function companion(home){
  const config=path.join(magpieConfigDir(),'plugins.json')
  let plugin
  try {
    const {plugins}=JSON.parse((await readFile(config,'utf8')).replace(/^\uFEFF/,''))
    const enabled=plugins?.filter(p=>p && !p.off && !p.disabled)
    plugin=installedPlugin(enabled,path.join(homedir(),'.local/share/magpie-pirten-codexhost'))
  } catch(e){if(e.code!=='ENOENT')throw e}
  const opts=plugin?.options||{}
  const active=!!plugin && opts.enabled!==false && opts.orca===true &&
    selectedProviders(opts).has('pirten') && continuation(opts).targets.includes('orca')
  return {active,delay:Math.min(30,Math.max(1,Number(opts.delaySeconds)||5)),paused:await isStopped(home,opts.resumeAfterStop)}
}

function failureOf(record) {
  const p=record.payload,err=p?.error?.message
  const at=Date.parse(record.timestamp)
  if(typeof err!=='string'||!p.turn_id||!Number.isFinite(at)||unsafeFailure(err))return
  let message=err
  // Codex 的 Responses 客户端可能只保留 invalid_request_error 的 JSON，省略 HTTP 状态行。
  if(!/\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+400|status\s+400|400 Bad Request)\b/i.test(err)){
    let detail
    try{detail=JSON.parse(err).error}catch{return}
    if(detail?.type!=='invalid_request_error' || detail.code && detail.code!=='invalid_request_error' ||
        typeof detail.message!=='string' || !/^pirten\s*[:：]/i.test(detail.message) || unsafeFailure(detail.message))return
    message=detail.message
  }
  const compact=handoffError(message,'compact')
  if(!compact && !limitType(message))return
  const short=!compact && !handoffError(message)
  return {turn:p.turn_id,at,compact,short,reason:compact?'压缩被拒绝':limitType(message)==='context'?'输入达到上限':
    /(?:调用|次上限)/.test(message)?'调用达到上限':'轮数达到上限'}
}

// 不保留对话正文。只缓存响应编号和边界，记录轮转或截断时从头核对。
export async function readSignals(file,id,cache=new Map()) {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=await handle.stat()
    if(!checkFile(info))throw Error('unsafe-rollout')
    const previous=cache.get(id)
    const same=previous && previous.file===file && previous.ino===info.ino && previous.size<=info.size &&
      (previous.size!==info.size || previous.mtime===info.mtimeMs)
    if(same && previous.size===info.size)return previous.view
    const state=same ? previous : {file,ino:info.ino,size:0,seen:new Set(),peak:0}
    if(!info.size)return {}
    cache.delete(id)
    const last=Buffer.alloc(1)
    if((await handle.read(last,0,1,info.size-1)).bytesRead!==1 || last[0]!==10)return {}
    const input=handle.createReadStream({start:state.size,end:info.size-1,autoClose:false})
    for await(const raw of createInterface({input,crlfDelay:Infinity})) {
      if(!raw.trim())continue
      const record=JSON.parse(raw),p=record.payload
      if(!state.verified){
        if(record.type!=='session_meta' || sessionSurface(p,id,true)!=='orca')return {}
        state.verified=true
      } else if(record.type==='turn_context'){
        if(state.model && p.model && pirtenLimits(state.model)!==pirtenLimits(p.model))state.peak=0
        state.model=p.model || state.model
      } else if(record.type==='token_usage_record' && p.thread_id===id && p.response_id && !state.seen.has(p.response_id)) {
        state.seen.add(p.response_id)
        const tokens=p.usage?.input_tokens
        if(Number.isSafeInteger(tokens))state.peak=Math.max(state.peak,tokens)
      } else if(record.type==='event_msg' && p.type==='task_complete') {
        state.failure=failureOf(record)
      } else if(record.type==='event_msg' && ['task_started','turn_aborted','user_message'].includes(p.type) ||
          record.type==='response_item' && p.role==='user')state.failure=undefined
    }
    state.size=info.size;state.mtime=info.mtimeMs
    state.view={rounds:state.seen.size,peak:state.peak,failure:state.failure}
    cache.set(id,state)
    return state.view
  } finally {await handle.close()}
}

function validTicket(t){
  return t && sessionId.test(t.source) && sessionId.test(t.reader) && t.source!==t.reader &&
    t.desktop?.originator==='orca_desktop' && route(t.desktop.model) && t.provider==='pirten' &&
    typeof t.sourceTurn==='string' && typeof t.cwd==='string' && Array.isArray(t.runningCommands) &&
    /^[a-f0-9]{64}$/.test(t.desktop.briefDigest) && Number.isSafeInteger(t.at)
}

export function createRelay({home=process.env.CODEX_HOME || path.join(homedir(),'.codex'),storage,list=openChats,magpie=companion,
    client=createOrca(home),desktop=createMacDesktop(home,{orcaClient:client}),now=Date.now,onChange=()=>{}}){
  const cache=new Map(),jobs=new Map(),attempted=new Set(),waiting=new Map()
  let prefs={auto:false,archive:true,after:0},rows=[],history=[],paired=false,problem='',closed=false,lastView=''
  let queue=Promise.resolve(),save=Promise.resolve()
  const abort=new AbortController()
  const folder=id=>path.join(home,'pirten-handoff',id)
  const enqueue=fn=>{const p=queue.then(fn);queue=p.catch(()=>{});return p}
  const persist=()=>{
    const snapshot=JSON.parse(JSON.stringify([...waiting.values()]))
    const next=save.then(()=>storage.set('pending',snapshot))
    save=next.catch(()=>{})
    return next
  }
  const view=()=>({auto:prefs.auto,archive:prefs.archive,paired,problem,rows,history,
    canArchive:!!macCodex(),pending:[...waiting.values()].map(t=>({suffix:t.source.slice(-6),stage:t.stage}))})
  function publish(){
    const v=view(),body=JSON.stringify(v)
    if(!closed && body!==lastView){lastView=body;onChange(v)}
    return v
  }
  function note(id,text){
    history=[{suffix:id.slice(-6),at:now(),text},...history].slice(0,6)
  }
  async function inspect(row,state){
    const {thread:id,model}=row
    if(!sessionId.test(id) || !route(model))return
    const file=await findRollout(home,id,'desktop')
    if(!file)return
    const info=await readSignals(file,id,cache)
    if(info.rounds===undefined)return
    const item={suffix:id.slice(-6),rounds:info.rounds,peak:info.peak,...pirtenLimits(model),label:'监听中'}
    const level=usageLevel(item)
    if(level!=='normal')item.label=level==='limit'?'估算已达上限':'接近上限'
    const failed=info.failure
    if(!failed || failed.at>now() || now()-failed.at>day)return {item}
    const {turn,at:ended,compact}=failed
    const key=digest(JSON.stringify([id,turn,ended,model,row.chat]))
    const blocked=label=>({item:{...item,label}})
    if(waiting.has(id))return blocked('已发出交接')
    if(['launch.lock','brief.json','successor.json'].some(n=>existsSync(path.join(folder(id),n))))return blocked('已有人接续')
    if(state.paused)return blocked('停止保护中')
    const request={id,target:'codexhost',provider:'pirten',model,orca:true,manualTurn:turn,ended,
      ...(compact?{kind:'compact',compact:true}:failed.short?{kind:'other400',startedAt:ended,limit:true}:{}),
      preferences,orcaClient:client,askBranch:true}
    const result=await readHandoff(home,file,request)
    if(result?.surface!=='orca' || result.turn.turn_id!==turn || result.group || result.goal.triggered || result.goal.updated ||
        result.goal.status && result.goal.status!=='complete' || result.brief.pendingQuestions?.length ||
        (await client.sourceFor(result,file))?.chat!==row.chat)return blocked('已变化或不符合接续条件')
    const due=ended+(state.active?Math.max(5,state.delay+8):5)*1000
    const auto=prefs.auto && ended>prefs.after && now()-ended<=120000 && !attempted.has(key)
    Object.assign(item,{key,label:failed.reason,project:path.basename(result.brief.cwd).slice(0,42),at:ended})
    if(auto && now()<due)item.label=state.active?'等待 Magpie':'等待接续'
    return {item,request,due:auto && now()>=due}
  }

  async function send({item,request},manual){
    const {id}=request
    if(closed || waiting.has(id) || !manual && !prefs.auto || (await magpie(home)).paused)return
    if(attempted.size>=512)attempted.clear()
    attempted.add(item.key)
    const archive=prefs.archive
    let ticket
    const status=await transfer(home,{...request,active:()=>!closed && (manual || prefs.auto),
      onHandoff:t=>{ticket={...t,archive,stage:'等待接手回执',at:now()}}})
    if(status==='orca-started' && validTicket(ticket)){
      waiting.set(id,ticket);await persist();note(id,'已新建聊天，等待接手')
    } else note(id,({'orca-unconfirmed':'启动回执不明，请查看聊天标签',duplicate:'已由其他守护接续',
      'orca-unavailable':'Orca 本机接口不可用'})[status] || '状态已改变，未派发')
    delete item.key;item.label=history[0].text
  }

  async function finish(t,text){
    waiting.delete(t.source);note(t.source,text);await persist();publish()
  }
  function archive(t){
    const active=()=>!closed && prefs.archive && t.archive && waiting.get(t.source)===t && now()-t.at<=7*day
    const job=desktop.archive({...t,
      waitForCommands:async stage=>{
        t.stage=stage==='desktop'?'等旧对话释放写入锁':'等后台命令退出'
        publish();await pause(5000,undefined,{signal:abort.signal,ref:false})
      },
      claimArchive:async()=>{
        if(!active())return false
        // 必须先保存“已提交”再调用 RPC。重载后只保留状态，不重放不确定的写操作。
        t.submitted=true;await persist();return active()
      }
    },active).then(async code=>{
      if(closed)return
      await finish(t,code==='orca-archived'?'原 Codex 记录已归档':code==='desktop-archive-unconfirmed'?
        '归档回执不明，未重试':'已接手，原记录保留')
    }).catch(()=>{if(!closed){problem='归档核对失败，已保留原记录';publish()}}).finally(()=>jobs.delete(t.source))
    jobs.set(t.source,job)
  }
  async function receipts(){
    for(const t of [...waiting.values()]){
      if(closed || jobs.has(t.source))continue
      if(t.submitted){await finish(t,'请查看已归档列表，未重复归档');continue}
      if(!t.readerTurn){
        if(now()-t.at>20*minute){await finish(t,'未确认接手，已保留原记录');continue}
        let receipt
        const status=await cleanupReadBrief(home,t.reader,'orca',r=>{receipt=r})
        if(status==='waiting')continue
        // 核销摘要和保存插件状态之间可能重启。只恢复已由本插件登记且摘要完全一致的配对。
        if(status==='absent' && !receipt){
          const lock=path.join(folder(t.source),'launch.lock')
          const info=await lstat(lock).catch(()=>undefined)
          if(info && checkFile(info) && info.size<4096 && !(info.mode&0o077)){
            const proof=await readFile(lock,'utf8').then(JSON.parse).catch(()=>undefined)
            if(proof?.surface==='orca' && proof.reader===t.reader && proof.digest===t.desktop.briefDigest && proof.readerTurn){
              receipt={source:t.source,reader:t.reader,readerTurn:proof.readerTurn,cwd:t.cwd,
                sourceBytes:t.sourceBytes,desktopDigest:proof.digest}
            }
          }
        }
        if(receipt?.source!==t.source || receipt.reader!==t.reader || receipt.cwd!==t.cwd ||
            receipt.sourceBytes!==t.sourceBytes || receipt.desktopDigest!==t.desktop.briefDigest || !receipt.readerTurn){
          await finish(t,'接手回执不匹配，已保留原记录');continue
        }
        t.readerTurn=receipt.readerTurn;t.stage='已接手，核对归档条件';await persist()
      }
      if(!prefs.archive || !t.archive){await finish(t,'已接手，原记录保留');continue}
      archive(t)
    }
  }
  async function scan(manualKey){
    if(closed)return view()
    try {
      await receipts()
      const state=await magpie(home);paired=!!state.active
      problem=state.paused?'停止保护生效，暂停派发':''
      const live=await list(),seen=new Set(live.map(x=>x.thread)),fresh=[]
      for(const id of cache.keys())if(!seen.has(id))cache.delete(id)
      for(const entry of live){
        if(closed)break
        try{
          const found=await inspect(entry,state)
          if(!found)continue
          fresh.push(found.item)
          if(found.request && (manualKey?manualKey===found.item.key:found.due))await send(found,!!manualKey)
        }catch(e){problem=e.code==='ENOENT'?'会话记录正在切换':'部分会话暂时无法核对'}
      }
      rows=fresh.sort((a,b)=>Number(!!b.key)-Number(!!a.key) || (b.at||0)-(a.at||0))
    }catch(e){
      rows=[];problem=e.message==='too-many'?'打开的聊天超过 64 个，暂停派发':
        e.code==='ENOENT'?'未找到本机 Orca 会话库':'读取本机状态失败，请刷新'
    }
    return publish()
  }
  async function init(){
    const p=await storage.get('preferences')
    prefs={auto:p?.auto===true,archive:p?.archive!==false,after:Number.isSafeInteger(p?.after)?p.after:now()}
    const saved=await storage.get('pending')
    if(Array.isArray(saved))for(const t of saved)if(validTicket(t))waiting.set(t.source,t)
    return scan()
  }
  return {init:()=>enqueue(init),poll:()=>enqueue(()=>scan()),view,
    resume:key=>enqueue(()=>typeof key==='string' && rows.some(r=>r.key===key)?scan(key):view()),
    configure:change=>enqueue(async()=>{
      const next={...prefs}
      if(typeof change?.auto==='boolean' && prefs.auto!==change.auto){next.auto=change.auto;next.after=now()}
      if(typeof change?.archive==='boolean')next.archive=change.archive
      await storage.set('preferences',next);prefs=next
      if(!prefs.archive){for(const t of waiting.values())t.archive=false;await persist()}
      return scan()
    }),
    settled:()=>Promise.allSettled([...jobs.values()]),
    dispose(){closed=true;abort.abort()}}
}
