// CodexHost 群成员接续。只由 Host 投递原群消息，插件不在群里另发副本。
import {constants,createReadStream} from 'node:fs'
import {createHash} from 'node:crypto'
import {createInterface} from 'node:readline'
import {mkdir,open,readFile,readdir,unlink,writeFile,stat} from 'node:fs/promises'
import path from 'node:path'
import {cleanupReadBrief,commandExitState,digest,findRollout,groupWake,matchesMacLimit,readHandoff,sessionId,threadLines,userText} from './handoff.mjs'

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const validSeq=n=>Number.isSafeInteger(n) && n>0
const ttl=20*60_000
const root=home=>path.join(home,'pirten-handoff','groups')
const fileFor=(home,source)=>path.join(root(home),source+'.json')
const folder=(home,source)=>path.join(home,'pirten-handoff',source)
const fresh={flag:'wx',mode:0o600}
const xml=s=>String(s).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replace(/[\r\n\t]/g,c=>'&#'+c.charCodeAt(0)+';')
const label=(room,name)=>digest(JSON.stringify([room,name]))
const jobs=new Set()

async function read(file,limit=65536){
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=await handle.stat()
    if (!info.isFile() || info.uid!==process.getuid() || info.mode & 0o077 || info.size>limit) throw Error('group-file')
    return JSON.parse(await handle.readFile('utf8'))
  } finally { await handle.close() }
}
async function once(file,value){
  try { await writeFile(file,JSON.stringify(value),fresh);return true }
  catch(error){ if(error.code!=='EEXIST') throw error;return false }
}

// group list 只给出席位。再只读核对本机 Host 的群暂停标志和未完成的中途插话。
export async function localGroupList(result,store){
  if (result?.rooms?.length!==1) return result
  const [room]=result.rooms
  if (!uuid.test(room.roomId)) throw Error('group-room')
  const live=await read(path.join(store,room.roomId+'.json'),4*1024*1024)
  const m=live.members?.find(item=>item.memberId===room.member?.memberId)
  if (!m || live.roomId!==room.roomId || live.title!==room.title || m.threadId!==room.member.threadId ||
      m.displayName!==room.member.displayName || m.status!==room.member.status || m.hostId ||
      m.roleSlug!==room.member.roleSlug || live.relayPaused!==false || m.lastDeliveredPrivate || m.steeredSeqs?.length) {
    return {rooms:[{...room,relayPaused:true}]}
  }
  return result
}

// 仅供设置页标明当前角色。相同会话在多个群出现时不猜测归属。
export async function memberHandles(store,ids){
  const handles=new Map()
  const files=(await readdir(store)).filter(name=>name.endsWith('.json') && uuid.test(name.slice(0,-5)))
  if (files.length>32) return handles
  for (const name of files) {
    const room=await read(path.join(store,name),4*1024*1024)
    for(const m of room.members || []){
      if (!ids.has(m.threadId) || m.hostId || m.harnessId!=='codex' || m.status!=='active') continue
      const known=typeof m.handle==='string' && /^[a-zA-Z0-9_-]{1,48}$/.test(m.handle)
      handles.set(m.threadId,!handles.has(m.threadId) && known?m.handle:undefined)
    }
  }
  return handles
}

export async function membership(run,id){
  const {rooms}=await run(['group','list','--thread',id])
  if (!Array.isArray(rooms)) throw Error('group-list')
  if (!rooms.length) return null
  const {member:m,roomId,title}=rooms[0]
  if (rooms.length!==1 || rooms[0].relayPaused || !uuid.test(roomId) || !uuid.test(m?.memberId) || m.threadId!==id ||
      m.status!=='active' || m.harnessId!=='codex' || m.hostId || !m.displayName || !title ||
      m.roleSlug && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(m.roleSlug)) return false
  return {roomId,memberId:m.memberId,role:m.roleSlug || '',label:label(xml(title),xml(m.displayName))}
}
const matches=(a,b)=>!!a && ['roomId','memberId','role','label'].every(k=>a[k]===b[k])
const seqKey=g=>digest([g.roomId,g.memberId,g.seqs[0]].join('/'))
const claimFile=(home,g)=>path.join(root(home),seqKey(g)+'.rebind')

// 只保留序号，不把群消息正文、其他成员的私信或群名写进接续记录。
async function inspectRange(run,g){
  const from=g.seqs[0]
  const page=await run(['group','read',g.roomId,'--from',String(from)])
  if (page.roomId!==g.roomId || !validSeq(page.totalSeq) || !Array.isArray(page.messages) ||
      page.totalSeq<g.seqs.at(-1) || page.totalSeq-from>=500) return
  const seen=new Set(),required=new Set(g.seqs)
  for (const m of page.messages){
    if (!validSeq(m.seq) || m.seq<from || m.seq>page.totalSeq || seen.has(m.seq)) return
    seen.add(m.seq)
    if (m.visibleToMemberIds!==undefined) {
      if (!Array.isArray(m.visibleToMemberIds) || m.visibleToMemberIds.includes(g.memberId) || required.has(m.seq)) return
      continue
    }
    if (m.senderMemberId===g.memberId || m.senderType==='system') {
      if (required.has(m.seq)) return
      continue
    }
    if (m.mentionAll || m.mentionedMemberIds?.includes(g.memberId) || m.recipientMemberIds?.includes(g.memberId)) required.add(m.seq)
  }
  // CLI 只返回公开消息，缺号时无法排除私信或数据截断。
  if (seen.size!==page.totalSeq-from+1 || !g.seqs.every(n=>seen.has(n))) return
  return {through:page.totalSeq,required:[...required].sort((a,b)=>a-b)}
}

export async function planGroup(home,run,source,wake,state){
  if (!wake?.seqs?.length || wake.blocked || wake.seqs.length>500 || state.pendingQuestions.length) return
  const g=await membership(run,source)
  if (!g || g.role!==(state.roleSlug || '') || g.label!==label(wake.room,wake.name)) return
  g.seqs=wake.seqs
  const previous=await stat(claimFile(home,g)).catch(e=>{if(e.code!=='ENOENT') throw e})
  if (previous || !await inspectRange(run,g)) return
  return g
}

export async function rememberGroup(home,ticket){
  const {group,source,reader}=ticket
  if (!group || !sessionId.test(source) || !sessionId.test(reader) || source===reader) throw Error('group-ticket')
  await mkdir(root(home),{recursive:true,mode:0o700})
  if (!await once(fileFor(home,source),{...ticket,expires:Date.now()+ttl})) throw Error('group-duplicate')
}

function valid(t,source){
  const g=t?.group
  return t?.source===source && sessionId.test(t.reader) && source!==t.reader && !t.goal && !t.belay && !t.desktop &&
    typeof t.cwd==='string' && path.isAbsolute(t.cwd) && t.sourceTurn && t.readerTurn && t.provider &&
    Number.isSafeInteger(t.sourceBytes) && t.sourceBytes>0 && Number.isFinite(t.expires) && Array.isArray(t.runningCommands) &&
    /^[0-9a-f]{64}$/.test(t.sourceDigest) && /^[0-9a-f]{64}$/.test(g?.briefDigest) && uuid.test(g.roomId) && uuid.test(g.memberId) &&
    Array.isArray(g.seqs) && g.seqs.length && g.seqs.every((n,i)=>validSeq(n) && (!i || n>g.seqs[i-1]))
}

async function state(run,t,reader){
  const id=reader?t.reader:t.source
  const result=await run(['thread','read',id])
  if (result.threadId===id && result.cwd===t.cwd && result.harnessId==='codex' && (result.roleSlug||'')===t.group.role &&
      result.turn?.turnId && result.status===result.turn.status && result.pendingQuestions?.length===0) return result
}
async function idle(client,id){return await client.queueEmpty(id) && await client.getGoal(id)===null}
async function proof(home,t){
  const lock=path.join(folder(home,t.source),'launch.lock')
  let receipt=await read(lock)
  if (typeof receipt==='number') {
    await cleanupReadBrief(home,t.reader,'codexhost')
    receipt=await read(lock)
  }
  return receipt?.reader===t.reader && receipt.digest===t.group.briefDigest && receipt.groupTurn===t.readerTurn
}

// 群游标在启动轮次时就会前移。用接手端实际收到的消息和同轮响应核销。
async function delivered(home,t,required){
  const file=await findRollout(home,t.reader,'codexhost')
  if (!file) return
  const missing=new Set(required)
  let acknowledged=false,turn,seqs=[],last
  for await (const raw of threadLines(home,file)) {
    if (!raw.trim()) continue
    const {type,payload:p}=JSON.parse(raw)
    if (type==='session_meta' && (p.id!==t.reader || p.originator!=='codexhost_identity_reader' || p.cwd!==t.cwd)) return
    if (type==='event_msg' && p.type==='task_started') {turn=p.turn_id;seqs=[]}
    if (!acknowledged) {
      if (type==='event_msg' && p.type==='task_complete' && p.turn_id===t.readerTurn && !p.error) acknowledged=true
      continue
    }
    if (type==='response_item' && p.type==='message' && p.role==='user') {
      const wake=groupWake(userText(p))
      if (!wake) continue
      if (!wake.seqs || label(wake.room,wake.name)!==t.group.label) return
      seqs.push(...wake.seqs)
    }
    if (type==='event_msg' && (p.type==='turn_aborted' || p.type==='task_complete' && p.error)) return
    if (type==='token_usage_record' && p.thread_id===t.reader && p.turn_id===turn && seqs.length) {
      for (const n of seqs) missing.delete(n)
      last=turn
    }
  }
  if (missing.size===0) return last
}

// 准备期间，旧成员可能又被同一群的消息唤醒。只合并无响应、工具或人工干预的连续撞限轮。
async function advancedSource(home,file,t,info,current){
  if (info.size<=t.sourceBytes || info.size-t.sourceBytes>8*1024*1024) return
  const prefix=createHash('sha256')
  for await (const chunk of createReadStream(file,{end:t.sourceBytes-1})) prefix.update(chunk)
  if (prefix.digest('hex')!==t.sourceDigest) return
  const input=createReadStream(file,{start:t.sourceBytes,end:info.size-1})
  let started,wake,ended,finalTurn
  const seqs=new Set(t.group.seqs)
  for await (const raw of createInterface({input,crlfDelay:Infinity})) {
    if (!raw.trim()) continue
    const {type,payload:p,timestamp}=JSON.parse(raw)
    if (type==='event_msg') {
      if (p.type==='task_started') {
        if (started || !p.turn_id || p.turn_attribution?.turn_trigger==='goal') return
        started=p.turn_id;wake=false
      } else if (p.type==='task_complete') {
        if (!started || !wake || p.turn_id!==started || !matchesMacLimit(p.error?.message)) return
        ended=Date.parse(timestamp);finalTurn=started;started=undefined
      } else if (p.type==='thread_settings_applied') {
        const settings=p.thread_settings
        if (settings?.model && settings.model!==t.group.model) return
      } else if (!['token_count','user_message','thread_name_updated'].includes(p.type)) return
    } else if (type==='turn_context') {
      if (!started || p.turn_id!==started || p.model!==t.group.model || p.effort!==t.group.effort || p.cwd!==t.cwd ||
          p.sandbox_policy?.type!=='danger-full-access' || p.approval_policy!=='never') return
    } else if (type==='response_item' && p.type==='message') {
      if (p.role==='developer' || p.role==='system') continue
      if (!started || p.role!=='user' || p.content.some(part=>part.type==='input_image')) return
      const text=userText(p)
      if (!text) continue
      const next=groupWake(text)
      if (!next?.seqs || label(next.room,next.name)!==t.group.label || next.seqs[0]<t.group.seqs[0]) return
      for (const n of next.seqs) seqs.add(n)
      wake=true
    } else return
  }
  if (started || !ended || finalTurn!==current.turn.turnId) return
  const latest=await readHandoff(home,file,{id:t.source,target:'codexhost',model:t.group.model,provider:t.provider,ended})
  if (!latest?.group?.seqs || latest.turn.turn_id!==finalTurn || latest.goal.triggered || latest.goal.updated ||
      latest.version.size!==info.size || latest.version.mtimeMs!==info.mtimeMs) return
  return {seqs:[...seqs].sort((a,b)=>a-b),snapshot:{sourceTurn:finalTurn,sourceBytes:info.size,sourceMtime:info.mtimeMs,
    sourceDigest:latest.sourceDigest,runningCommands:latest.runningCommands,commandTurns:latest.commandTurns}}
}

async function checkSource(home,file,t,info,current){
  if (current.turn.turnId!==t.sourceTurn) return advancedSource(home,file,t,info,current)
  if (t.runningCommands.length) {
    const state=await commandExitState(file,t,info,true)
    if (state==='changed' || state==='waiting') return
  } else if (info.size!==t.sourceBytes || info.mtimeMs!==t.sourceMtime || digest(await readFile(file))!==t.sourceDigest) return
  return {seqs:t.group.seqs}
}

async function optional(file){
  try {return await read(file)} catch(error){if(error.code!=='ENOENT') throw error}
}

const conflict='group-check-needed'
async function inspectJob(home,t,options){
  const {run,connect,active,canArchive,archive,now=Date.now}=options
  const {source,reader,group:g}=t
  const allowed=()=>active(t)
  const claim=claimFile(home,g)
  const prior=await optional(claim)
  const ack=path.join(folder(home,source),'group-received.json')
  const received=prior && await optional(ack)
  if (prior && (prior.source!==source || prior.reader!==reader || prior.turn!==t.sourceTurn)) return conflict
  if (!received && now()>t.expires) return conflict
  if (!prior) {
    const next=await state(run,t,true)
    if (!next || next.turn.turnId!==t.readerTurn || !['running','completed'].includes(next.status)) return conflict
    if (next.status==='running' || !await proof(home,t)) return
    if (await membership(run,reader)!==null) return conflict
    const client=await connect(home)
    if (!await idle(client,reader) || !await idle(client,source)) return conflict
    const current=await state(run,t,false)
    if (current?.status==='running') return
    if (current?.status!=='failed') return conflict
    const file=await findRollout(home,source,'codexhost')
    if (!file || !await allowed()) return
    const info=await stat(file)
    const checked=await checkSource(home,file,t,info,current)
    if (!checked) return conflict
    const range=await inspectRange(run,{...g,seqs:checked.seqs})
    if (!range || !matches(await membership(run,source),g)) return conflict
    const latest=await stat(file)
    if (latest.size!==info.size || latest.mtimeMs!==info.mtimeMs || latest.ino!==info.ino) return
    // 先独占这个席位和补投起点。重载或回包丢失后只查询，不再绑定或另发群消息。
    if (!await allowed() || !await once(claim,{source,reader,turn:t.sourceTurn,at:now(),...range,snapshot:checked.snapshot})) return
    try {
      await run(['group','member','rebind',g.roomId,'--member',g.memberId,'--thread',reader,'--redeliver-from',String(g.seqs[0])])
    } catch { /* 以实际的群成员绑定为准。 */ }
    await options.report?.(t,'group-confirming')
    return
  }
  const srcTicket={...t}
  if (prior.snapshot) {
    const {sourceTurn,sourceBytes,sourceMtime,sourceDigest,runningCommands,commandTurns}=prior.snapshot
    Object.assign(srcTicket,{sourceTurn,sourceBytes,sourceMtime,sourceDigest,runningCommands,commandTurns})
    if (!valid(srcTicket,source) || sourceBytes<=t.sourceBytes) return conflict
  }
  const bound=async()=>matches(await membership(run,reader),g) && await membership(run,source)===null
  let turn=received?.turn
  if (received) {
    if (!turn || received.reader!==reader || received.roomId!==g.roomId || received.memberId!==g.memberId ||
        received.digest!==g.briefDigest || !prior.required.every(n=>received.sequences.includes(n))) return conflict
  } else {
    const member=await membership(run,reader),previous=await membership(run,source)
    // 只给尚未可见的提交留出同步时间。席位已被人改动或移除时立即停止。
    if (member===null && matches(previous,g) && now()-prior.at<120000) return
    if (!matches(member,g) || previous!==null || !await proof(home,t)) return conflict
    const range=await inspectRange(run,g)
    if (!range || !Array.isArray(prior.required)) return conflict
    const expected=[...new Set([...prior.required,...range.required])]
    turn=await delivered(home,t,expected)
    if (!turn) return
    const next=await state(run,t,true)
    if (next?.turn.turnId!==turn || !['running','completed'].includes(next.status) || !await allowed()) return
    if (!await once(ack,{roomId:g.roomId,memberId:g.memberId,reader,turn,sequences:expected,through:range.through,digest:g.briefDigest})) return
    await options.report?.(t,'group-resumed')
  }
  if (!t.archive || !canArchive(t)) return 'group-resumed'
  // 已有群消息回执后，只轮询原会话的退出记录。单个角色的长任务不会阻塞其他成员。
  if (srcTicket.runningCommands.length) {
    const file=await findRollout(home,source,'codexhost')
    if (!file) return 'archive-skipped'
    const exited=await commandExitState(file,srcTicket,await stat(file))
    if (exited==='changed') return 'archive-skipped'
    if (exited==='waiting') {
      if (!received) await options.report?.(t,'archive-waiting-commands')
      return
    }
  }
  const archiveClaim=path.join(folder(home,source),'group-archive.claim')
  const ticket={...srcTicket,readerTurn:turn,verifiedReader:true,claimArchive:async()=>{
    if (!await bound() || !await proof(home,t) || !await idle(await connect(home),source) ||
        !await allowed() || !canArchive(t)) return false
    return once(archiveClaim,{reader,turn})
  }}
  return archive(home,ticket,()=>canArchive(t),run,connect)
}

export async function watchGroups(home,options){
  const names=await readdir(root(home)).catch(e=>{if(e.code==='ENOENT')return [];throw e})
  for (const name of names){
    const source=name.slice(0,-5)
    if (!name.endsWith('.json') || !sessionId.test(source)) continue
    const file=fileFor(home,source)
    if (jobs.has(file)) continue
    jobs.add(file)
    try {
      const t=await read(file)
      if (!valid(t,source)) throw Error('group-record')
      if (!await options.active(t)) continue
      const status=await inspectJob(home,t,options)
      if (!status) continue
      if (status!=='group-resumed') await options.report?.(t,status)
      await unlink(file)
    } catch (error) {
      if(error.code!=='ENOENT') options.onError?.('group-read-error')
    } finally { jobs.delete(file) }
  }
}
