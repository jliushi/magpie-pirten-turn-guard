// Mac 设置页的只读估算。这里只能产出显示数据，没有派发、重绑或归档接口。
import {constants} from 'node:fs'
import {open} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {memberHandles} from './group.mjs'
import {findRollout,isLocalCodexUsage,isResponsesEndpoint,threadSurface,pirtenLimits,usageLevel} from './handoff.mjs'
import {readMeterRows} from './usage.mjs'

const minute=60_000
const count=n=>Number.isSafeInteger(n) && n>=0 ? n : 0
const progressEvents=new Set(['agent_message','agent_reasoning','user_message','item_completed','exec_command_end'])

function observe(sessions,row,settings,now){
  const target=row.agent==='belay'?'belay':'codexhost'
  if (!settings.providers.has(row.provider) || row.kind || row.thread_id && row.thread_id!==row.session ||
      !isResponsesEndpoint(row.ep) || target==='belay' && !settings.belay ||
      !isLocalCodexUsage(row,target,true)) return
  const completed=row.status===200 && row.upstream_status===200 && !row.err_type &&
    (!row.stop || row.stop==='completed') && count(row.out)>0
  const response=row.response_id || row.rid
  // 工具往返和重发按独立的上游请求计数。同一请求的重复记录只计一次。
  const call=row.rid || (completed && response)
  const at=Date.parse(row.t)+Number(row.ms)
  if (typeof call!=='string' || !call || call.length>256 || !Number.isInteger(row.upstream_status) ||
      row.upstream_status<200 || row.upstream_status>599 || !Number.isFinite(at) || at>now+60_000) return
  const key=[row.session,row.provider,target].join('/')
  const item=sessions.get(key) || {id:row.session,target,provider:row.provider,seen:new Set(),requests:new Set(),at:0,peak:0}
  item.requests.add(call)
  if (completed && typeof response==='string' && response.length<=256 && !item.seen.has(response)) {
    item.seen.add(response)
    // 重试本身不表示有进展。切换模型窗口后只重新统计输入峰值。
    const model=row.model || row.req
    const limits=model || !item.limits ? pirtenLimits(model) : item.limits
    if (item.limits!==limits) {item.limits=limits;item.peak=0}
    item.peak=Math.max(item.peak,count(row.in)+count(row.cache_read)+count(row.cache_write))
    item.at=Math.max(at,item.at)
  }
  sessions.delete(key)
  if (sessions.size>=256) sessions.delete(sessions.keys().next().value)
  sessions.set(key,item)
}

async function chunk(handle,start,size){
  const bytes=Buffer.alloc(size)
  if ((await handle.read(bytes,0,size,start)).bytesRead!==size) throw Error('meter-changed')
  return bytes.toString('utf8')
}

// 核对会话来源，只用完整的末尾记录判断是否仍在运行。元数据、连接重试和用量快照不会续期。
async function activity(home,item,settings,now){
  const file=await findRollout(home,item.id,item.target==='belay'?'belay':'desktop')
  if (!file) return
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=await handle.stat()
    if (!info.isFile() || info.uid!==process.getuid()) return
    const first=(await chunk(handle,0,Math.min(info.size,256*1024))).split('\n',1)[0]
    const {type,payload:meta}=JSON.parse(first)
    if (type!=='session_meta' || meta?.id!==item.id || meta.thread_source && meta.thread_source!=='user') return
    let surface
    if (item.target==='belay') {
      if (meta.originator!=='belay') return
      surface='belay'
    } else if (meta.originator==='codexhost_identity_reader' && meta.source==='vscode') surface='codexhost'
    else surface=await threadSurface(home,meta,item.id,true)
    if (!surface || surface==='desktop' && !settings.desktop || surface==='orca' && !settings.orca ||
        settings.preferences && !settings.preferences.targets.includes(surface)) return
    const start=Math.max(0,info.size-384*1024)
    const tail=await chunk(handle,start,info.size-start)
    const lines=tail.split('\n')
    if (start) lines.shift()
    const partial=!!lines.pop()
    let current,last=item.at,ended=0,matched=false
    for(const raw of lines){
      if (!raw || !raw.includes('"event_msg"') && !raw.includes('"token_usage_record"') && !raw.includes('"response_item"')) continue
      const {type,payload:p,timestamp}=JSON.parse(raw)
      const at=Date.parse(timestamp)
      if (!Number.isFinite(at) || at>now+5000) continue
      if (type==='token_usage_record' && p.thread_id===item.id && p.turn_id && item.seen.has(p.response_id)) {
        current=p.turn_id;matched=true;ended=0
      } else if (type==='event_msg') {
        if (p.type==='task_started') {
          current=p.turn_id;ended=0;matched=false;last=Math.max(last,at)
        } else if (p.type==='turn_aborted' || p.type==='task_complete') {
          if (!current || !p.turn_id || current===p.turn_id) {current=undefined;ended=at}
        } else if (current && progressEvents.has(p.type)) last=Math.max(last,at)
      } else if (current && type==='response_item' && ['function_call','custom_tool_call','function_call_output',
          'custom_tool_call_output','reasoning'].includes(p.type)) last=Math.max(last,at)
    }
    if (ended && now-ended>=3*minute) return
    const quiet=current && matched && !partial && now-last>=5*minute ? Math.floor((now-last)/minute) : 0
    return {surface,closed:!!ended,quiet}
  } finally {await handle.close()}
}


export function createMonitor(home,usage,store=path.join(os.homedir(),'.codexhost','mapping-store','groups')){
  const sessions=new Map()
  let cursor,scope
  return async function sample(settings,now=Date.now()){
    const key=JSON.stringify([[...settings.providers].sort(),!!settings.belay])
    if (scope!==key) {scope=key;cursor=undefined;sessions.clear()}
    if (!settings.providers.size) return []
    try {
      cursor=await readMeterRows(usage,cursor,()=>sessions.clear(),row=>observe(sessions,row,settings,now))
    } catch (error) {
      cursor=undefined
      if (error.code==='ENOENT') return []
      throw error
    }
    const recent=[...sessions.values()].filter(item=>item.seen.size && now-item.at<=30*minute).sort((a,b)=>b.at-a.at)
    const found=[]
    const handles=settings.groupHandoff && recent.length ?
      await memberHandles(store,new Set(recent.slice(0,12).map(r=>r.id))).catch(()=>undefined) : undefined
    for(const item of recent.slice(0,12)) {
      const state=await activity(home,item,settings,now).catch(()=>undefined)
      if (!state) continue
      const amounts={rounds:item.seen.size,calls:item.requests.size,peak:item.peak,...item.limits}
      const level=usageLevel(amounts)
      const risk=state.quiet?3:level==='limit'?2:level==='warning'?1:0
      const view={suffix:item.id.slice(-6),provider:item.provider,...amounts,level,...state}
      if (state.surface==='codexhost' && handles?.get(item.id)) view.member=handles.get(item.id)
      found.push({risk,view})
    }
    return found.sort((a,b)=>b.risk-a.risk).slice(0,6).map(row=>row.view)
  }
}
