// Mac 上仅通过桌面应用随附的 Codex 访问本机线程。准备、排队和打开分开，
// 避免准备线程的进程直接执行交接，也不向当前窗口发送按键。
import {execFile} from 'node:child_process'
import {createReadStream,existsSync} from 'node:fs'
import {lstat,readFile,readdir,realpath,writeFile} from 'node:fs/promises'
import {createInterface} from 'node:readline'
import path from 'node:path'
import {promisify} from 'node:util'
import {createOrca} from './orca.mjs'
import {lookupThread} from './belay-sync.mjs'
import {branchPrompt,desktopOrigins,findRollout,handoffError,handoffFolder,sessionId,sourceSnapshot,surfaceFile} from './handoff.mjs'
import {handoffStarted,resumeThread,successorFor,withServer,withdrawHandoff} from './successor.mjs'

const run=promisify(execFile)
export function macCodex(exists=existsSync) {
  for (const app of ['/Applications/ChatGPT.app','/Applications/Codex.app']) {
    for (const bin of ['codex-cli/CodexCLI.app/Contents/MacOS/codex','codex']) {
      const file=path.join(app,'Contents/Resources',bin)
      if (exists(file)) return [file]
    }
  }
}

export async function openMacThread(id,codex,execute=run) {
  const app=codex?.[0]?.split('/Contents/Resources/')[0]
  if (!sessionId.test(id) || !['/Applications/ChatGPT.app','/Applications/Codex.app'].includes(app)) {
    throw new Error('desktop-invalid-target')
  }
  await execute('/usr/bin/open',['-a',app,'codex://threads/'+id],{timeout:15000,shell:false})
}

// Codex indexes canonical Windows paths. The plugin can see a short name
// or the extended-length form of the same file through CODEX_HOME.
async function sameLocation(a,b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a===b) return true
  if (process.platform!=='win32' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false
  const canonical=async value=>path.toNamespacedPath(await realpath(value)).toLowerCase()
  return await canonical(a)===await canonical(b)
}

async function identity(thread,id,cwd,proof) {
  return thread?.id===id && await sameLocation(thread.cwd,cwd) && thread.source==='vscode' &&
    (!thread.threadSource || thread.threadSource==='user') && !thread.parentThreadId && !thread.attachedToThreadId &&
    (desktopOrigins.has(thread.originator) || thread.originator==='orca_desktop' && proof.orcaSource && proof.orcaReader) &&
    thread.originator===proof.originator && thread.model===proof.model &&
    thread.modelProvider===proof.modelProvider && (proof.kind==='xingchi' || ['openai','magpie'].includes(proof.modelProvider))
}

// 独立的只读客户端可能把另一进程仍在执行的轮次显示为 interrupted。
// 写入锁本身不能证明接手成功，须核对同一轮已有响应，且此后没有停止、失败或新轮次。
async function stillRunning(home,reader,turn) {
  const file=await findRollout(home,reader,'desktop')
  if (!file) return false
  let responded=false
  for await (const line of createInterface({input:createReadStream(file),crlfDelay:Infinity})) {
    if (!line.trim()) continue
    const {type,payload:p}=JSON.parse(line)
    if (type==='token_usage_record' && p.thread_id===reader && p.turn_id===turn) responded=true
    if (responded && type==='event_msg' && ['turn_aborted','task_complete','task_started'].includes(p.type)) return false
    if (responded && type==='turn_context' && p.turn_id!==turn) return false
  }
  return responded
}

export {createDesktop as createMacDesktop}
export function createDesktop(home,{codex=macCodex(),server=withServer,open=openMacThread,lookup=lookupThread,pause,orcaClient=createOrca(home),
    locked=id=>existsSync(path.join(home,'thread-writer-locks',id+'.lock'))}={}) {
  const env={...process.env,CODEX_HOME:home}
  for (const key of ['CODEX_INTERNAL_ORIGINATOR_OVERRIDE','CODEX_THREAD_ID','CODEX_SESSION_ID']) delete env[key]
  const use=work=>server(codex,env,work)
  async function inspect(rpc,id,cwd,proof,turn) {
    const {thread}=await rpc.call('thread/read',{threadId:id,includeTurns:false})
    if (!await identity(thread,id,cwd,proof) || !await sameLocation(thread.path,proof.sourceFile) || thread.status?.type==='active') return
    const last=(await rpc.call('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'notLoaded'})).data?.[0]
    if (last?.id!==turn || last.status!=='failed' || !handoffError(last.error?.message,proof.kind)) return
    const queue=await rpc.call('thread/queue/list',{threadId:id,limit:1})
    if (queue.data?.length!==0 || queue.nextCursor || (await rpc.call('thread/goal/get',{threadId:id})).goal!==null) return
    return thread
  }

  async function start(result,file,prompt,options,launch) {
    if (!codex) return 'desktop-unavailable'
    const {turn,brief,modelProvider,originator}=result
    const {cwd,source}=brief
    const proof={modelProvider,originator,model:turn.model,sourceFile:file,kind:options.kind}
    const check=rpc=>inspect(rpc,source,cwd,proof,turn.turn_id)
    const original=await use(check)
    if (!original || !await options.current()) return 'desktop-source-changed'
    const desktop={modelProvider,provider:options.provider,projectId:original.projectId,askBranch:options.askBranch,current:options.current}
    const next=await successorFor(home,{turn,brief,prompt,surface:'desktop',desktop,current:options.current},codex,
      (bin,_env,work)=>server(bin,env,work))
    const reader=next.thread
    if (next.started) return 'already-continued'
    if (source===reader || !sessionId.test(reader)) return 'desktop-invalid-target'
    // 重载后只允许打开已经准备好的同一份交接，核对顺序和每条消息的客户端编号。
    const ready=async rpc=>{
      const current=await check(rpc)
      if (!current || current.projectId!==original.projectId) return false
      const {thread}=await rpc.call('thread/read',{threadId:reader})
      if (!await identity(thread,reader,cwd,{...proof,originator:'pirten_guard'}) ||
          (thread.projectId??null)!==(original.projectId??null) || thread.status?.type==='active') return false
      const queue=await rpc.call('thread/queue/list',{threadId:reader})
      if ((await rpc.call('thread/goal/get',{threadId:reader})).goal!==null) return false
      const expected=[['pirten-'+source,prompt]]
      if (options.askBranch) expected.unshift(['pirten-branch-'+source,branchPrompt])
      return !queue.nextCursor && queue.data?.length===expected.length && expected.every(([key,text],i)=>{
        const item=queue.data[i]
        const pictures=key==='pirten-'+source ? turn.attachments || [] : []
        return item.clientUserMessageId===key && item.input?.length===1+pictures.length &&
          item.input[0].type==='text' && item.input[0].text===text && pictures.every(({url,detail},n)=>{
            const image=item.input[n+1]
            return image.type==='image' && image.url===url && (image.detail??null)===(detail??null)
          })
      })
    }
    if (!await use(ready)) {
      if (!next.confirming) await next.cancel()
      return next.confirming ? 'desktop-unconfirmed' : 'desktop-queue-changed'
    }
    const status = await launch(home,brief,reader,{current:options.current,active:options.active,
      backgroundOnly:options.deliveryMode==='background',opened:()=>locked(reader),claim(){
      if (!options.claimTab()) return false
      options.onHandoff(reader,undefined,proof)
      return true
    }},async id=>{
      // 打开链接没有回执。即使系统拒绝打开，也先等同一线程的实际消费记录。
      try { await open(id,codex) } catch { /* 下次核实后再尝试 */ }
    },pause)
    if (status==='session-changed') await next.cancel()
    if (status!=='desktop-not-opened') return status
    if (await handoffStarted(home,reader,source)) return 'desktop'
    if (turn.approval_policy!=='never' || locked(reader) || !await options.current()) return 'needs-open'
    // 只消费原队列。已取走一条、有人打开过、等待审批或有新活动时均不接管。
    const empty=async rpc=>{
      if (!await ready(rpc)) return false
      const history=await rpc.call('thread/turns/list',{threadId:reader,limit:1,itemsView:'notLoaded'})
      return history.data?.length===0 && !history.nextCursor && !locked(reader) && await options.current()
    }
    if (!await use(empty)) return 'needs-open'
    const run=await options.background?.(reader)
    if (!run) return 'needs-open'
    try {
      const started=await next.activate(false,{onTurn:run.onTurn,check:empty})
      if (started) return 'resumed-background'
    } catch (error) {
      if (error.message==='app-server-profile') return 'app-server-profile'
      return 'resume-unconfirmed'
    }
    return 'needs-open'
  }

  // 复用接手线程时再次核对两端，绝不在读取状态时隐式加载待处理的消息。
  async function reuse(result,file,reader,action) {
    const {turn,brief:{source,cwd},modelProvider,originator}=result
    const proof={sourceFile:file,kind:action.kind,modelProvider,originator,model:turn.model}
    if (!codex || !sessionId.test(reader) || reader===source) return false
    const link=JSON.parse(await readFile(surfaceFile(home,reader),'utf8'))
    if (link.source!==source || link.surface!=='desktop') return false
    const checked=await use(async rpc=>{
      const prior=await inspect(rpc,source,cwd,proof,turn.turn_id)
      if (!prior) return false
      const {thread}=await rpc.call('thread/read',{threadId:reader,includeTurns:false})
      if (!await identity(thread,reader,cwd,{...proof,originator:'pirten_guard'}) ||
          (prior.projectId??null)!==(thread.projectId??null) || thread.status?.type==='active' ||
          (await rpc.call('thread/goal/get',{threadId:reader})).goal!==null) return false
      const queue=await rpc.call('thread/queue/list',{threadId:reader,limit:1})
      if (queue.nextCursor || queue.data?.length!==0) return false
      const last=(await rpc.call('thread/turns/list',{threadId:reader,limit:1,sortDirection:'desc',itemsView:'notLoaded'})).data?.[0]
      if (!last || last.id!==action.last || !await action.current()) return false
      if (action.forward) {
        if (last.status!=='completed') return false
        await rpc.call('thread/queue/add',{threadId:reader,clientUserMessageId:action.clientId,input:action.input})
        return thread
      }
      if (!locked(reader) && last.status==='interrupted' && turn.approval_policy==='never') return thread
    })
    if (!checked) return false
    const desktop={modelProvider,projectId:checked.projectId}
    if (action.forward) {
      if (locked(reader)) return true
      if (!action.backgroundOnly) await open(reader,codex).catch(()=>{})
      else if (turn.approval_policy==='never') {
        // 仅后台时只唤醒刚刚排入的补充消息。消费状态不明时保留原队列，不重发。
        const beforeResume=async rpc=>{
          const params={threadId:reader}
          const queue=await rpc.call('thread/queue/list',{...params,limit:1})
          if (queue.nextCursor || queue.data?.length!==1 || queue.data[0].clientUserMessageId!==action.clientId) return false
          const last=(await rpc.call('thread/turns/list',{...params,limit:1,sortDirection:'desc',itemsView:'notLoaded'})).data?.[0]
          return last?.id===action.last && last.status==='completed' && (await rpc.call('thread/goal/get',params)).goal===null &&
            !locked(reader) && await action.current()
        }
        try {
          const resumed=await resumeThread(codex,home,{turn,cwd,thread:reader,desktop,beforeResume},false,
            (_cmd,_env,work)=>use(work))
          if (!resumed) return 'needs-open'
        } catch (error) {
          return error.message==='app-server-profile'?'app-server-profile':'resume-unconfirmed'
        }
      } else return 'needs-open'
      return true
    }
    if (locked(reader) || !await action.current()) return false
    return resumeThread(codex,home,{turn,cwd,thread:reader,input:action.input,desktop,
      clientId:action.clientId,onTurn:action.onTurn},false,(_cmd,_env,work)=>use(work))
  }

  async function archive(ticket,active) {
    const {source,reader,readerTurn,cwd,sourceTurn,desktop}=ticket
    const skip='desktop-archive-skipped'
    const orca=desktop?.originator==='orca_desktop'
    let sent=false
    try {
      if (!codex || !active() || !ticket.archive || ticket.belay || ticket.goal || !sessionId.test(source) ||
          !sessionId.test(reader) || source===reader || !readerTurn || !sourceTurn || !desktop) return skip
      const receipt=JSON.parse(await readFile(path.join(handoffFolder(home,source,ticket.key),'launch.lock'),'utf8'))
      if (receipt.reader!==reader || receipt.digest!==desktop.briefDigest) return skip
      if (orca) {
        if (ticket.key || receipt.surface!=='orca' || receipt.readerTurn!==readerTurn || !await orcaClient.confirm(ticket)) return skip
      } else {
        const meta=JSON.parse(await readFile(surfaceFile(home,reader),'utf8'))
        if (meta.surface!=='desktop' || meta.source!==source) return skip
        if (ticket.key && (meta.key!==ticket.key || receipt.readerTurn!==readerTurn ||
            receipt.promptDigest!==ticket.promptDigest)) return skip
      }
      const snapshot=await sourceSnapshot(home,ticket,active,true)
      if (!snapshot) return skip
      const {file,info}=snapshot
      async function unchanged() {
        if (!active() || await findRollout(home,source,'desktop')!==file) return false
        const now=await lstat(file)
        return now.isFile() && now.ino===info.ino && now.dev===info.dev && now.size===info.size && now.mtimeMs===info.mtimeMs
      }
      // 不解除其他客户端的写入锁。锁释放后还要重新核实轮次、队列和目标。
      while (await locked(source)) {
        if (!ticket.waitForCommands || !await unchanged()) return skip
        await ticket.waitForCommands('desktop')
      }
      if (!await unchanged()) return skip
      return await use(async rpc=>{
        const next=(await rpc.call('thread/read',{threadId:reader})).thread
        if (!await identity(next,reader,cwd,orca?desktop:{...desktop,originator:'pirten_guard'})) return skip
        // Windows delivers the prompt as the first turn. The user can continue
        // working in the successor while the old window still holds the lock.
        const received=(await rpc.call('thread/turns/list',{threadId:reader,limit:1,
          sortDirection:ticket.key?'asc':'desc',itemsView:'notLoaded'})).data?.[0]
        if (received?.id!==readerTurn || !['completed','inProgress'].includes(received.status) &&
            !(received.status==='interrupted' && await locked(reader) && await stillRunning(home,reader,readerTurn))) return skip
        const prior=await inspect(rpc,source,cwd,desktop,sourceTurn)
        if (!prior || prior.section || (prior.projectId??null)!==(next.projectId??null)) return skip
        const row=await lookup(home,source)
        if (row?.id!==source || !await sameLocation(row.cwd,cwd) || !await sameLocation(row.rollout_path,file) || row.originator!==desktop.originator ||
            row.source!=='vscode' || (row.thread_source && row.thread_source!=='user') || row.archived!==0 ||
            row.is_pinned!==0 || row.thread_section_id || !await unchanged() || await locked(source)) return skip
        if (orca && !await orcaClient.confirm(ticket)) return skip
        if (ticket.claimArchive && !await ticket.claimArchive()) return skip
        if (!await unchanged() || await locked(source) || !active()) return skip
        sent=true
        await rpc.call('thread/archive',{threadId:source})
        return (await lookup(home,source))?.archived===1?(orca?'orca-archived':'desktop-archived'):'desktop-archive-unconfirmed'
      })
    } catch {return sent?'desktop-archive-unconfirmed':skip}
  }
  async function withdraw(keep) {
    const root=path.join(home,'pirten-handoff')
    if (!codex || !existsSync(root)) return
    for (const entry of await readdir(root,{withFileTypes:true})) {
      const source=entry.name
      if (!entry.isDirectory() || !sessionId.test(source)) continue
      const saved=path.join(root,source,'successor.json')
      if (!existsSync(saved)) continue
      try {
        const record=JSON.parse(await readFile(saved,'utf8'))
        const reader=record.thread
        if (!record.macProvider || !sessionId.test(reader) || reader===source || record.cancelled) continue
        if (keep(record.macProvider)) {
          // Older desktop handoffs marked the completed source turn in a separate receipt.
          const receipt=JSON.parse(await readFile(path.join(root,source,'handoff.json'),'utf8'))
          if (!receipt.preemptive || !record.turn || receipt.turn!==record.turn) continue
        }
        const meta=JSON.parse(await readFile(surfaceFile(home,reader),'utf8'))
        if (meta.source!==source || meta.surface!=='desktop' || await handoffStarted(home,reader,source)) continue
        await withdrawHandoff(codex,home,reader,source,(_bin,_env,work)=>use(work))
        await writeFile(saved,JSON.stringify({...record,cancelled:true}),{mode:0o600})
      } catch (error) {
        if (error.code!=='ENOENT') console.warn('[pirten-handoff]',source.slice(0,8),'withdraw-failed')
      }
    }
  }
  return {start,archive,withdraw,reuse}
}
