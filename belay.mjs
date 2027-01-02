import {X509Certificate} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, open} from 'node:fs/promises'
import {request} from 'node:https'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {branchPrompt, briefPrompt, digest, findRollout, handoffError, promptFor, sessionId, sourceSnapshot} from './handoff.mjs'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

async function localFile(name) {
  const file = await open(name,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 65536 || info.uid !== process.getuid() || info.mode & 0o077) {
      throw new Error('belay-local-file')
    }
    return await file.readFile()
  } finally { await file.close() }
}

// 使用已配对的本机桌面客户端。只接受回环地址和记录中的服务端证书，
// 不自动配对，不经代理，不跟随重定向，不把凭据或会话内容写入日志。
export async function belayChannel(home = os.homedir()) {
  const app = path.join(home,'Library/Application Support/com.coldsmirk.belay')
  const servers = JSON.parse(await localFile(path.join(app,'servers.json')))
  const local = servers.filter(s=>s.kind === 'local')
  const port = local[0]?.address?.match(/^(?:https:\/\/)?(?:127\.0\.0\.1|localhost):(\d{1,5})\/?$/)?.[1]
  if (local.length !== 1 || !Number(port) || +port > 65535 || local[0].protocol?.major !== 1) throw new Error('belay-server')
  const ca = await localFile(path.join(home,'.belay/identity/server.crt'))
  const server = new X509Certificate(ca)
  if (server.fingerprint256.replaceAll(':','').toLowerCase() !== local[0].fingerprint?.toLowerCase()) {
    throw new Error('belay-certificate')
  }
  const cert = await localFile(path.join(app,'identity/client.crt'))
  const key = await localFile(path.join(app,'identity/client.key'))
  function api(route,method='GET',body,missingId) {
    const data = body && JSON.stringify(body)
    return new Promise((resolve,reject)=>{
      const fail = () => reject(new Error('belay-request'))
      const req = request({hostname:'127.0.0.1',port:+port,method,path:'/api/workspaces'+route,
        ca,cert,key,agent:false,rejectUnauthorized:true,signal:AbortSignal.timeout(15000),
        checkServerIdentity:(_,peer)=>peer.raw?.equals(server.raw)?undefined:new Error('belay-certificate'),
        headers:{accept:'application/json',...(data?{'content-type':'application/json','content-length':Buffer.byteLength(data)}:{})}
      },res=>{
        const chunks=[]
        let bytes=0
        res.on('error',fail)
        res.on('data',part=>{
          bytes+=part.length
          if (bytes>8*1024*1024) { res.destroy(); fail(); return }
          chunks.push(part)
        })
        res.on('end',()=>{
          if (missingId) {
            // 只认已配对服务针对这个会话编号的明确答复。工作区或路由不存在也可能返回 404。
            if (res.statusCode!==404) return resolve(false)
            try { return resolve(JSON.parse(Buffer.concat(chunks)).error==='session not found: '+missingId) }
            catch { return resolve(false) }
          }
          if (method==='DELETE') return res.statusCode===204 ? resolve() : fail()
          if (res.statusCode < 200 || res.statusCode >= 300) return fail()
          try { resolve(JSON.parse(Buffer.concat(chunks))) } catch { fail() }
        })
      })
      req.on('error',fail)
      req.end(data)
    })
  }
  function route(ws,id) {
    if (!/^[\w-]+$/.test(ws) || (id !== undefined && !uuid.test(id))) throw new Error('belay-id')
    return '/'+ws+'/sessions'+(id===undefined?'':'/'+id)
  }
  return {
    workspaces:()=>api(''),
    sessions:async ws=>(await api(route(ws))).sessions,
    sessionMissing:(ws,id)=>{
      if (!uuid.test(id)) throw new Error('belay-id')
      return api(route(ws,id)+'/entries?before=1','GET',undefined,id)
    },
    entries:async (ws,id)=>(await api(route(ws,id)+'/entries?before=2147483647')).entries,
    deleteSession:(ws,id)=>{
      if (!uuid.test(id)) throw new Error('belay-id')
      return api(route(ws,id),'DELETE')
    },
    create:(ws,data)=>api(route(ws),'POST',data),
    title:(ws,id,title)=>api(route(ws,id),'PATCH',{title}),
    send:async (ws,id,text)=>(await api(route(ws,id)+'/turns','POST',{text})).entry
  }
}

// Belay 的会话编号不同于 Magpie 记录的 Codex 线程编号。工作树可以在
// 工作区根目录以外，不能按项目名或路径前缀推断会话归属。
async function locate(client,id) {
  const found=[]
  for (const ws of await client.workspaces()) {
    if (ws.missing || !ws.sessions) continue
    for (const session of await client.sessions(ws.id)) {
      if (session.provider_session_id===id) found.push({ws:ws.id,session})
    }
  }
  if (found.length===1) return found[0]
}

function eligible(session,turn) {
  return session?.provider==='codex' && session.mode==='solo' && uuid.test(session.id) &&
    session.cwd===turn.cwd && session.settings?.model===turn.model && session.settings.approvals==='full' &&
    !session.goal && !session.launcher &&
    !session.failure_resume && !session.limit_resume && !session.queue?.length && !session.queued &&
    !session.questions?.length && !session.approvals?.length && !session.compacting_since
}

// 子代理通知只交给刚完成该轮的同一个独立会话。Belay 没有可撤回的原生队列，
// 因此等到会话空闲、确认轮次及权限后才发送。发送结果不明时由调用方停止重发。
export async function notifyBelayParent(id,turn,text,allowed,connect=belayChannel) {
  const client=await connect()
  const found=await locate(client,id)
  if (!found) return false
  const {ws,session}=found
  if (!eligible(session,turn) || session.status!=='idle' || session.last_turn?.status!=='completed') return false
  const entries=await client.entries(ws,session.id)
  const last=entries.at(-1),user=entries.findLast(e=>e.body?.type==='user')
  if (last?.body?.type!=='turn' || last.body.status!=='completed' || user?.turn!==last.turn ||
      user.body.provider_turn!==turn.turn_id || !await allowed()) return false
  const sent=await client.send(ws,session.id,text)
  return !!sent?.id && sent.session_id===session.id && sent.body?.type==='user' && sent.body.text===text
}

function sameSettings(a,b) {
  return a.endpoint===b.endpoint && ['model','effort','approvals','extended_context','speed'].every(k=>a.settings[k]===b.settings[k])
}

function taskProcess(session,entries,task,turn) {
  if (!task?.entry || !Number.isSafeInteger(task.seq) || task.kind!=='shell' || task.name!=='commandExecution') return
  const entry=entries.find(e=>e.session_id===session.id && e.id===task.entry && e.seq===task.seq)
  const body=entry?.body, id=body?.input?.processId
  if ((turn===undefined || entry?.turn===turn) && body?.type==='tool' && body.kind===task.kind && body.name===task.name &&
      body.status==='running' && body.input?.type===task.name && body.input.status==='inProgress' &&
      typeof id==='string' && /^\d+$/.test(id)) return id
}

async function failedTurn(client,ws,session,turn,kind,includeCommands) {
  if (!eligible(session,turn) || session.status!=='error' || session.last_turn?.status!=='failed' ||
      !handoffError(session.last_turn.fault?.text,kind)) return false
  const entries=await client.entries(ws,session.id)
  const last=entries.at(-1)
  const user=entries.findLast(e=>e.body?.type==='user')
  if (last?.body?.type!=='turn' || last.body.status!=='failed' || user?.turn!==last.turn ||
      user?.body?.provider_turn!==turn.turn_id) return false
  // 最后一次工具调用后可能直接触发压缩，Codex 尚未刷新后台清单。
  // 只补入 Belay 能按会话、失败轮次、条目编号和序号核实的运行中命令。
  if (includeCommands && Number.isSafeInteger(last.turn) && Array.isArray(session.background_tasks)) {
    const ids=session.background_tasks.map(t=>taskProcess(session,entries,t,last.turn)).filter(Boolean)
    if (ids.length) await includeCommands(ids)
  }
  return true
}

async function branchReady(client,ws,id,entry,current) {
  const deadline=Date.now()+90000
  while (Date.now()<deadline && await current()) {
    const child=(await client.sessions(ws)).find(x=>x.id===id)
    if (child?.status==='idle' && child.last_turn?.status==='completed') {
      const entries=await client.entries(ws,id)
      const last=entries.at(-1)
      return last?.body?.type==='turn' && last.body.status==='completed' && last.turn===entry.turn &&
        entries.findLast(x=>x.body?.type==='user')?.id===entry.id
    }
    if (!['working','idle'].includes(child?.status)) return false
    await sleep(1000)
  }
  return false
}

export async function launchBelay(turn,brief,saved,options) {
  let stage='read'
  try {
    const client=await (options.belayConnect || belayChannel)()
    const source=await locate(client,brief.source)
    if (!source) return 'belay-source-missing'
    const {ws,session}=source
    const safe=async (original,includeCommands)=>original?.provider_session_id===brief.source && original.id===session.id &&
      sameSettings(original,session) && await failedTurn(client,ws,original,turn,options.kind,includeCommands) && await options.current()
    if (!await safe(session,options.includeCommands)) return 'belay-source-changed'
    const name='pirten-'+brief.source.slice(-12)
    const title=brief.handoffTitle || 'Pirten 接续 · '+(path.basename(brief.cwd)||'Codex').slice(0,70)+' · '+brief.source.slice(-6)
    // 用户能在执行期间修改推理强度。以 Belay 当前选项为准，发消息前再核对。
    const {model,effort,approvals,extended_context,speed}=session.settings
    const settings={model,effort,approvals,extended_context,...(speed?{speed}:{})}
    if (session.endpoint && !uuid.test(session.endpoint)) return 'belay-source-changed'
    if (!options.claimTab()) return 'duplicate'
    stage='create'
    const created=await client.create(ws,{name,provider:'codex',mode:'solo',cwd:brief.cwd,settings,
      ...(session.endpoint?{endpoint:session.endpoint}:{})})
    if (!eligible(created,turn) || !sameSettings(created,session) || created.name!==name || created.id===session.id ||
        created.status!=='idle' || created.last_turn || !await options.current()) return 'belay-create-unconfirmed'
    // 设置标题会让 Belay 启动 Codex，通过返回的线程编号核实接收方。
    stage='prepare'
    const child=await client.title(ws,created.id,title)
    const reader=child?.provider_session_id
    if (child?.id!==created.id || !sessionId.test(reader) || reader===brief.source) return 'belay-prepare-unconfirmed'
    async function send(text,branch) {
      const list=await client.sessions(ws)
      const next=list.find(x=>x.id===created.id)
      if (!eligible(next,turn) || next.provider_session_id!==reader || next.status!=='idle' || !sameSettings(next,session) ||
          !await safe(list.find(x=>x.id===session.id),options.includeCommands)) return
      const entries=await client.entries(ws,next.id)
      if (branch ? entries.at(-1)?.turn!==branch.turn || entries.at(-1)?.body?.status!=='completed' : entries.length) return
      if (!await options.current()) return
      stage='send'
      const entry=await client.send(ws,next.id,text)
      if (!entry?.id || entry.session_id!==next.id || entry.body?.type!=='user' || entry.body.text!==text) {
        throw new Error('belay-receipt')
      }
      return entry
    }
    let branch
    if (options.askBranch) {
      branch=await send(branchPrompt)
      if (!branch || !await branchReady(client,ws,created.id,branch,options.current)) return 'belay-branch-stopped'
    }
    const sent=await send(briefPrompt(brief,saved),branch)
    // 发送回执只有 Belay 消息编号。Codex 轮次要在读完摘要后通过这条消息核对。
    if (sent) options.onHandoff?.(reader,undefined,{ws,sourceId:session.id,readerId:created.id,
      entryId:sent.id,entryTurn:sent.turn,promptDigest:digest(sent.body.text),settings:session.settings,endpoint:session.endpoint})
    return sent?'belay-started':'belay-send-stopped'
  } catch {
    return stage==='read'?'belay-unavailable':'belay-'+stage+'-unconfirmed'
  }
}

// 原会话和中间会话的命令可能以任意顺序退出。只有首次接手已经核实，
// 才能沿收据寻找后继。中间会话还在时，必须核对交接消息和限额失败轮次。
async function readerAccepted(home,client,ticket) {
  const {source,reader,readerTurn,cwd,belay:proof}=ticket
  const {ws,readerId,entryId,entryTurn,settings}=proof
  const list=await client.sessions(ws)
  const follow=ticket.verifiedReader && ticket.runningCommands?.length>0
  const seen=new Set([source])
  let parent=source, current=reader, promptDigest=proof.promptDigest
  // 恢复等待时若中间会话已关闭，使用已核实的下一条交接消息。
  // 两段回执必须仍然相连，且中间会话不能已经恢复。
  if (proof.receiptReader) {
    if (!follow || !sessionId.test(proof.receiptReader) || list.some(s=>s.provider_session_id===reader)) return
    const link=JSON.parse(await localFile(path.join(home,'pirten-handoff',reader,'launch.lock')))
    if (link.reader!==proof.receiptReader || link.digest!==proof.receiptDigest || !/^[0-9a-f]{64}$/.test(link.digest)) return
    seen.add(reader)
    parent=reader
    current=proof.receiptReader
    promptDigest=link.promptDigest
  }
  while (!seen.has(current)) {
    seen.add(current)
    const matches=list.filter(s=>s.provider_session_id===current)
    if (matches.length>1) return
    const child=matches[0]
    if (child) {
      const direct=current===(proof.receiptReader || reader)
      if ((direct && child.id!==readerId) || !eligible(child,{cwd,model:settings.model}) || !sameSettings(child,proof)) return
      const entries=await client.entries(ws,child.id)
      const folder=path.join(home,'pirten-handoff',parent)
      const legacy=promptFor(parent,path.join(folder,'brief.json'))
      const matchesPrompt=text=>typeof text==='string' && (promptDigest ? digest(text)===promptDigest : text===legacy)
      const sent=entries.find(e=>e.session_id===child.id && e.body?.type==='user' && e.body.provider_turn && matchesPrompt(e.body.text) &&
        (!direct || (e.id===entryId && e.turn===entryTurn && e.body.provider_turn===readerTurn)))
      if (!sent) return
      const last=entries.at(-1), user=entries.findLast(e=>e.body?.type==='user')
      if (last.turn!==sent.turn || user!==sent) {
        if (!follow || !entries.some(e=>e.turn===sent.turn && e.body?.type==='turn' && e.body.status==='completed')) return
      }
      if (child.status==='working' || (child.status==='idle' && child.last_turn?.status==='completed' &&
          last.body.type==='turn' && last.body.status==='completed')) return child
      const fault=child.last_turn?.fault?.text
      if (child.status!=='error' || child.last_turn?.status!=='failed' || last.body?.type!=='turn' || last.body.status!=='failed' ||
          user!==sent || sent.turn!==last.turn || !(handoffError(fault) || handoffError(fault,'compact'))) return
    }
    if (!follow) return
    parent=current
    const receipt=JSON.parse(await localFile(path.join(home,'pirten-handoff',parent,'launch.lock')))
    if (typeof receipt.reader!=='string' || !sessionId.test(receipt.reader) || !/^[0-9a-f]{64}$/.test(receipt.digest)) return
    current=receipt.reader
    promptDigest=receipt.promptDigest
  }
}

// Codex 的退出事件可能早于 Belay 的任务列表刷新。只等待已核对过的命令，
// 等待期间只刷新会话列表，结束后再核对双方完整记录。
async function waitForBelayTasks(client,ticket,snapshot,active) {
  const {source,runningCommands,belay:proof}=ticket
  const {ws,sourceId,settings}=proof
  let known
  while (active()) {
    const session=(await client.sessions(ws)).find(s=>s.id===sourceId)
    const tasks=session?.background_tasks
    if (!tasks?.length) return true
    if (!Array.isArray(tasks) || session.provider_session_id!==source || session.status!=='error' ||
        !eligible(session,{cwd:ticket.cwd,model:settings.model}) || !sameSettings(session,proof)) return false
    if (!known) {
      const entries=await client.entries(ws,sourceId)
      known=new Map(entries.filter(e=>e.session_id===sourceId && e.body?.type==='tool' &&
        e.body.input?.type==='commandExecution' && runningCommands.includes(e.body.input.processId))
        .map(e=>[e.id,e.seq]))
    }
    if (!tasks.every(t=>t.kind==='shell' && t.name==='commandExecution' && t.entry &&
        Number.isSafeInteger(t.seq) && known.get(t.entry)===t.seq)) return false
    await ticket.waitForCommands('host')
    const info=await lstat(snapshot.file)
    if (info.ino!==snapshot.info.ino || info.dev!==snapshot.info.dev || info.size!==snapshot.info.size ||
        info.mtimeMs!==snapshot.info.mtimeMs) return false
  }
  return false
}

// 超时从接手方完成且空闲开始。恢复等待、重新活动、换接手方或读取失败后重新计时。
function idleTimer(home,ticket,connect) {
  let since,stamp,checkAt=0
  function key(child) {
    if (child?.status==='idle' && child.last_turn?.status==='completed' && !child.background_tasks?.length &&
        Number.isFinite(Date.parse(child.updated_at))) return child.id+'/'+child.updated_at
  }
  return {
    async ready() {
      const now=Date.now()
      if (now<checkAt || !ticket.allowIdleClose()) return false
      checkAt=now+30000
      let current
      try { current=key(await readerAccepted(home,await connect(),ticket)) } catch { /* 不能确认空闲 */ }
      if (!current || current!==stamp) {
        since=now
        stamp=current
        return false
      }
      return now-since>=ticket.idleMinutes*60000
    },
    same:child=>!!stamp && key(child)===stamp && ticket.allowIdleClose()
  }
}

// 允许超时关闭时，剩余命令必须与 Belay 同一会话的后台任务逐一对应。
async function knownPending(client,ticket,session,pending) {
  const tasks=session.background_tasks
  if (!Array.isArray(tasks) || !pending.size || tasks.length!==pending.size) return false
  const entries=await client.entries(ticket.belay.ws,session.id)
  const left=new Set(pending)
  for (const task of tasks) {
    if (!left.delete(taskProcess(session,entries,task))) return false
  }
  return left.size===0
}

// 只有在收到真实交接回执后才登记等待。恢复时再次确认两边的身份与原失败轮次。
export async function finishBelayDeletion(home,ticket,active,connect=belayChannel) {
  const skipped='belay-delete-skipped',unknown='belay-delete-unconfirmed'
  let submitted=false
  try {
    const {source,reader,sourceTurn,readerTurn,cwd,belay:proof}=ticket
    const {ws,sourceId,readerId,entryId,entryTurn,settings,kind}=proof
    if (!active() || !sessionId.test(source) || !sessionId.test(reader) || source===reader ||
        !uuid.test(sourceId) || !uuid.test(readerId) || sourceId===readerId || !sourceTurn || !readerTurn ||
        !entryId || !Number.isSafeInteger(entryTurn) || entryTurn<0 || ticket.goal || ticket.archive) return skipped
    if (ticket.runningCommands?.length && !ticket.verifiedReader) {
      if (!await readerAccepted(home,await connect(),ticket) || !active()) return skipped
      ticket.verifiedReader=true
    }
    const idle=ticket.allowIdleClose && [5,15,30,60].includes(ticket.idleMinutes) ? idleTimer(home,ticket,connect) : null
    const snapshot=await sourceSnapshot(home,ticket,active,true,idle?.ready)
    if (!snapshot || !active()) return skipped
    const client=await connect()
    if (!snapshot.pending && ticket.runningCommands?.length && ticket.waitForCommands &&
        !await waitForBelayTasks(client,ticket,snapshot,active)) return skipped
    const turn={cwd,model:settings.model,turn_id:sourceTurn}
    const child=await readerAccepted(home,client,ticket)
    if (!child || !active()) return skipped
    const original=(await client.sessions(ws)).find(s=>s.id===sourceId)
    if (!original) return 'belay-source-gone'
    if (original?.provider_session_id!==source || !sameSettings(original,proof) ||
        !await failedTurn(client,ws,original,turn,kind)) return skipped
    if (snapshot.pending) {
      if (!idle?.same(child) || !await knownPending(client,ticket,original,snapshot.pending)) return skipped
    } else if (original.background_tasks!==undefined && (!Array.isArray(original.background_tasks) || original.background_tasks.length)) return skipped
    // 等待期间可能恢复了另一段会话，或原轮次又追加了记录。
    const {file,info}=snapshot
    if (await findRollout(home,source,'belay')!==file) return skipped
    if (ticket.claimDelete && (!active() || !await ticket.claimDelete())) return skipped
    const latest=await lstat(file)
    if (!latest.isFile() || latest.ino!==info.ino || latest.dev!==info.dev || latest.size!==info.size ||
        latest.mtimeMs!==info.mtimeMs || !active()) return skipped
    if (snapshot.pending && !ticket.allowIdleClose()) return skipped
    submitted=true
    await client.deleteSession(ws,sourceId)
    const after=await client.sessions(ws)
    return !after.some(s=>s.id===sourceId) && after.some(s=>s.id===child.id && s.provider_session_id===child.provider_session_id)
      ? 'belay-deleted' : unknown
  } catch {
    return submitted ? unknown : skipped
  }
}
