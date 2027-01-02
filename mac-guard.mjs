import { randomUUID } from 'node:crypto'
import { constants, readFileSync, statSync } from 'node:fs'
import { open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupReadBrief, digest, selectedProviders, sessionId } from './handoff.mjs'
import { macBinaries, recoverMacWaiting, recoverPending, transfer, watchMacRuns, watchRuns, withdrawPending } from './launch.mjs'
import { continuation, handoffRetentionHours, inScope, magpieConfigDir } from './config.mjs'
import { archiveChannel, archiveOriginal, finishHandoff, followHandoff, runHost } from './codexhost.mjs'
import { watchGroups } from './group.mjs'
import { createOrca } from './orca.mjs'
import { createMonitor } from './monitor.mjs'
import { finishBelayDeletion } from './belay.mjs'
import { createBelaySync } from './belay-sync.mjs'
import { createMacDesktop,macCodex,openMacThread } from './desktop.mjs'
import { findCodex as findMacCli } from './mac-terminal.mjs'
import { resumeThread } from './successor.mjs'
import { isStopped,recordStop,supplierStop } from './stop.mjs'
import { followUsage,pauseUsage,requestKey } from './usage.mjs'
import { continueSubagents,withdrawSubagents } from './subagent.mjs'
import { installedPlugin, startStatus, notify, noticeStatuses } from './runtime.mjs'
import { claimManual,manualCandidates } from './manual.mjs'

const pluginFolder = fileURLToPath(new URL('.', import.meta.url))

function configuredPlugin(file) {
  const {plugins} = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  return installedPlugin(plugins, pluginFolder)
}

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

// The usage watcher can see an error up to a poll interval after it ended.
// Count that interval toward the configured delay, not on top of it.
export function handoffDelay(ended, seconds, now = Date.now()) {
  const delay = Math.max(1, Math.min(30, Number(seconds) || 1)) * 1000
  return Math.max(0, delay - Math.max(0, now - ended))
}

function clientOf(ticket){
  return ticket.belay?'belay':ticket.desktop?.originator==='orca_desktop' && !ticket.desktop.adopted?'orca':ticket.desktop?'desktop':'codexhost'
}

// 归档和删除各自核对已验证的接手回执。单独的 launch.lock 不能授权这两项操作。
export function archiveQueue(home, config = path.join(magpieConfigDir(), 'plugins.json')) {
  const root = path.join(home,'pirten-handoff')
  const suffix = belay => belay ? '.belay-delete-wait.json' : '.archive-wait.json'
  const file = (source,belay) => path.join(root,source+suffix(belay))
  function revision(previous) {
    const info = statSync(config,{throwIfNoEntry:false})
    // Pre-button records bind to the exact config file. Never convert a stale
    // wait to the new format or relax its existing authorization on upgrade.
    const legacy=info && [info.ino,info.size,info.mtimeMs].join('/')
    if (info && !previous?.includes?.('/')) {
      const plugin = configuredPlugin(config)
      if (plugin) {
        // 查看历史、窗口跳转和单次手动补接都不改变已确认的归档权限。
        const {manualHandoff,followCodexHost,historyViewer,groupHandoff,usageMonitor,
          preemptEnabled,preemptRounds,preemptCalls,...options}=plugin.options||{}
        return digest(JSON.stringify([!!plugin.off,!!plugin.disabled,Object.entries(options).sort(([a],[b])=>a.localeCompare(b))]))
      }
    }
    return legacy
  }
  const current=record=>typeof record.version==='string' && !!record.version && record.version===revision(record.version)
  async function read(name) {
    const handle = await open(name,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > 32768 || info.uid !== process.getuid() || info.mode & 0o077) throw new Error('archive-record')
      return JSON.parse(await handle.readFile('utf8'))
    } finally { await handle.close() }
  }
  async function proof(source,reader) {
    const receipt = await read(path.join(root,source,'launch.lock'))
    if (receipt.reader !== reader || !/^[0-9a-f]{64}$/.test(receipt.digest)) throw new Error('archive-receipt')
    return receipt.digest
  }
  function validFields(r,awaiting=false) {
    return sessionId.test(r.source) && sessionId.test(r.reader) && r.reader !== r.source && !r.goal &&
      [r.sourceTurn,awaiting && (r.desktop || r.belay) ? 'pending' : r.readerTurn,r.provider].every(value=>typeof value === 'string' && value.length) &&
      typeof r.cwd === 'string' && path.isAbsolute(r.cwd) && Number.isSafeInteger(r.sourceBytes) &&
      r.sourceBytes > 0 && Number.isFinite(r.sourceMtime) && /^[0-9a-f]{64}$/.test(r.sourceDigest) &&
      (r.hostSettingsDigest===undefined || (!r.desktop && !r.belay && /^[0-9a-f]{64}$/.test(r.hostSettingsDigest))) &&
      Array.isArray(r.runningCommands) && (awaiting || r.runningCommands.length > 0 || !!r.desktop) &&
      (!r.desktop || (!r.belay && /^[0-9a-f]{64}$/.test(r.desktop.briefDigest) &&
        typeof r.desktop.sourceFile==='string' && path.isAbsolute(r.desktop.sourceFile))) &&
      (r.idleMinutes===undefined || (r.belay && [5,15,30,60].includes(r.idleMinutes))) &&
      (r.belayAgents===undefined || (r.belay && Array.isArray(r.belayAgents) &&
        r.belayAgents.every(id=>typeof id==='string' && sessionId.test(id) && id!==r.source))) &&
      (r.commandTurns===undefined || (r.commandTurns && typeof r.commandTurns==='object' &&
        !Array.isArray(r.commandTurns) && Object.entries(r.commandTurns).every(([id,turn])=>
          r.runningCommands.includes(id) && typeof turn==='string' && /^[\w-]{1,100}$/.test(turn)))) &&
      r.runningCommands.every(id=>typeof id === 'string' && /^\d+$/.test(id))
  }
  async function belayProof(ticket,digest) {
    const {ws,sourceId,readerId,entryId,entryTurn,sourceFile,kind,briefDigest,endpoint,settings}=ticket.belay
    const {receiptReader,receiptDigest,promptDigest}=ticket.belay
    if (receiptReader!==undefined || receiptDigest!==undefined) {
      if (!sessionId.test(receiptReader) || [ticket.source,ticket.reader].includes(receiptReader) ||
          await proof(ticket.reader,receiptReader)!==receiptDigest) throw new Error('belay-successor-receipt')
    }
    if (!ws || !sourceId || !readerId || !entryId || !Number.isSafeInteger(entryTurn) || !path.isAbsolute(sourceFile) ||
        !settings?.model || settings.approvals!=='full' || briefDigest!==digest) throw new Error('belay-receipt')
    const {model,effort,approvals,extended_context,speed}=settings
    return {ws,sourceId,readerId,entryId,entryTurn,sourceFile,kind,briefDigest,endpoint,receiptReader,receiptDigest,promptDigest,
      settings:{model,effort,approvals,extended_context,speed}}
  }
  const beforeFile=source=>path.join(root,source+'.reader-wait.json')
  // 尚未取得回执时只登记接手会话，恢复后必须重新读到完整摘要和同轮响应。
  // 这个记录不授予删除或归档权限，不能用于恢复原生目标。
  async function save(ticket,awaiting=false) {
    const {source,sourceTurn,reader,readerTurn,provider,cwd,sourceBytes,sourceMtime,sourceDigest,runningCommands} = ticket
    const version = revision()
    if (!version || !validFields(ticket,awaiting) || (ticket.belay ? ticket.archive || !awaiting && !ticket.verifiedReader : !ticket.archive)) {
      throw new Error('archive-ticket')
    }
    const digest = awaiting ? (ticket.belay||ticket.desktop)?.briefDigest : await proof(source,reader)
    const record = {source,sourceTurn,reader,readerTurn,provider,cwd,sourceBytes,sourceMtime,sourceDigest,runningCommands,version,digest}
    if (ticket.belay) record.belay = await belayProof(ticket,digest)
    if (ticket.desktop) {
      const {sourceFile,originator,modelProvider,model,kind,briefDigest}=ticket.desktop
      if (briefDigest!==digest) throw new Error('desktop-receipt')
      record.desktop={sourceFile,originator,modelProvider,model,kind,briefDigest}
      if (ticket.desktop.adopted===true) record.desktop.adopted=true
      else if (originator==='orca_desktop') {
        const {orcaSource,orcaReader}=ticket.desktop
        Object.assign(record.desktop,{orcaSource,orcaReader})
      }
    }
    if (ticket.idleMinutes) record.idleMinutes=ticket.idleMinutes
    if (ticket.commandTurns) record.commandTurns = ticket.commandTurns
    if (ticket.hostSettingsDigest) record.hostSettingsDigest = ticket.hostSettingsDigest
    if (ticket.belayAgents) record.belayAgents = ticket.belayAgents
    if (awaiting) record.expires=ticket.expires
    await writeFile(awaiting?beforeFile(source):file(source,ticket.belay),JSON.stringify(record),{flag:'wx',mode:0o600})
    return record
  }
  async function forget(source) {
    if (sessionId.test(source)) await unlink(beforeFile(source)).catch(error=>{if (error.code!=='ENOENT') throw error})
  }
  async function awaiting() {
    const result=[]
    for (const name of await readdir(root).catch(error=>{if(error.code==='ENOENT')return [];throw error})) {
      if (!name.endsWith('.reader-wait.json')) continue
      const id=name.slice(0,-'.reader-wait.json'.length)
      if (!sessionId.test(id)) continue
      try {
        const record=await read(beforeFile(id))
        if (record.source===id && current(record) && validFields(record,true) &&
            record.expires>Date.now() && record.expires<=Date.now()+1200000 &&
            (!record.belay || !!await belayProof(record,record.digest)) &&
            (!record.desktop || record.desktop.briefDigest===record.digest)) {
          result.push(record)
          continue
        }
      } catch(error) { if(error.code!=='ENOENT') logError(error) }
      await forget(id)
    }
    return result
  }
  async function valid(record) {
    return current(record) && validFields(record) &&
      (!record.belay || !!await belayProof(record,record.digest)) &&
      (!record.desktop || record.desktop.briefDigest===record.digest) &&
      record.digest === await proof(record.source,record.reader)
  }
  async function pending() {
    const jobs=[]
    for (const name of await readdir(root).catch(error=>{
      if (error.code === 'ENOENT') return []
      throw error
    })) {
      const belay=name.endsWith(suffix(true))
      if (!belay && !name.endsWith(suffix(false))) continue
      const source=name.slice(0,-suffix(belay).length)
      if (!sessionId.test(source)) continue
      try {
        const entry = await read(file(source,belay))
        if (!!entry.belay===belay && entry.source === source && await valid(entry)) { jobs.push(entry); continue }
      } catch (error) { if (error.code !== 'ENOENT') logError(error) }
      await unlink(file(source,belay)).catch(error=>{ if (error.code !== 'ENOENT') logError(error) })
    }
    return jobs
  }
  // 并发 unlink 在 Mac 上可能多次返回成功。只有能读到自己移走的
  // 那份等待项的实例才可提交，归档结果不明时也不再重放。
  async function claim(record) {
    try {
      const name = file(record.source,record.belay)
      const owned = name + '.' + randomUUID()
      await rename(name,owned)
      try {
        return JSON.stringify(await read(owned)) === JSON.stringify(record) && !!await valid(record)
      } finally { await unlink(owned) }
    } catch (error) {
      if (error.code !== 'ENOENT') logError(error)
      return false
    }
  }
  // 接手对话只查询自己那一条已确认的记录。不扫描、认领或删除任何等待项。
  async function desktopRecord(source,reader) {
    if (!sessionId.test(source) || !sessionId.test(reader)) return
    const record=await read(file(source,false))
    if (record.source!==source || record.reader!==reader || clientOf(record)!=='desktop' ||
        !record.desktop || !await valid(record)) return
    const plugin=configuredPlugin(config),options=plugin?.options
    if (plugin && !plugin.off && !plugin.disabled && options?.enabled && options.desktop && options.archiveOriginal &&
        selectedProviders(options).has(record.provider) && current(record)) return record
  }
  return {save,pending,claim,awaiting,forget,remember:ticket=>save(ticket,true),current,desktopRecord}
}

// 等待期间即使没有新请求，也要以本机插件当前的显式授权为准。
function liveBelayOptions() {
  const file = path.join(magpieConfigDir(), 'plugins.json')
  try {
    const plugin = configuredPlugin(file)
    const options=plugin?.options
    if (!plugin?.off && !plugin?.disabled && options?.enabled!==false && options?.belay===true) return options
  } catch (error) {
    logError(error)
  }
}

function belayDeleteEnabled(provider) {
  const options=liveBelayOptions()
  return options?.deleteBelayOriginal===true && selectedProviders(options).has(provider)
}

export function createGuard({ home, usage, platform, launch, finish = finishHandoff, connect, queue, belayConnect, macDesktop, orcaClient=createOrca(home), statusPublisher=startStatus, observed={},groupRun=runHost,
  durable=false, childLaunch=continueSubagents, verifyDelete = belayDeleteEnabled, startSync = createBelaySync,
  verifyIdle = minutes => liveBelayOptions()?.belayIdleMinutes===minutes }) {
  const target = platform==='darwin' ? 'codexhost' : undefined
  let timer, current, settings, read, inFlight, watcher, refreshStatus
  const children = new Map()
  function observe(client,delivery) {
    if (client) observed.client=client
    observed.delivery=delivery
    refreshStatus?.()
  }
  const desktopClient=macDesktop || createMacDesktop(home,{orcaClient})
  const clientEnabled=t=>!t.desktop || (clientOf(t)==='orca'?settings.orca:settings.desktop)
  let monitor, sampling, nextSample=0
  function checkMeters(){
    if (!settings.usageMonitor || sampling || Date.now()<nextSample) return
    const owner=watcher
    nextSample=Date.now()+15000
    monitor??=createMonitor(home,usage)
    sampling=monitor(settings).then(items=>{
      if (owner!==watcher || !settings.usageMonitor) return
      if (JSON.stringify(observed.meters)===JSON.stringify(items)) return
      observed.meters=items
      refreshStatus?.()
    }).catch(error=>{
      if (owner===watcher) {delete observed.meters;logError(error)}
    }).finally(()=>{sampling=undefined})
  }
  async function report(source,status,surface,thread=source,event,kind) {
    if (!durable || !noticeStatuses.has(status)) return
    try {
      await notify(home,source,status,{thread,surface,event,kind})
      refreshStatus?.()
    } catch (error) { logError(error) }
  }
  function archiveStatus(ticket,status) {
    const surface=clientOf(ticket)
    if (typeof status!=='string') return
    return report(ticket.source,status.replace(/^desktop-archive-/, 'archive-'),surface,ticket.source,undefined,'archive')
  }
  function deliveryStatus(status) {
    if (status?.startsWith('group-')) return status
    if (['orca-started','belay-started','desktop','codexhost-started','codexhost-started-with-questions','same-tab','background-tab'].includes(status)) return 'handoff-started'
    if (/unavailable/.test(status)) return 'client-unavailable'
    if (/unconfirmed/.test(status)) return 'handoff-unconfirmed'
    if (/stopped|changed|pending|rejected/.test(status)) return 'handoff-stopped'
    return status
  }
  let nextRuns=0, checkingRuns
  function checkBackground() {
    if (!durable || !settings.desktop || checkingRuns || Date.now()<nextRuns) return
    nextRuns=Date.now()+5000
    const origin=watcher
    const allowed=async provider=>origin===watcher && settings.enabled && settings.desktop && settings.providers.has(provider) &&
      (!settings.stopOnRejection || !await isStopped(home,settings.resumeAfterStop))
    checkingRuns=watchMacRuns(home,desktopClient,allowed).then(changed=>{if(changed) refreshStatus?.()})
      .catch(logError).finally(()=>{checkingRuns=undefined})
  }
  let seenBelay=false, paused=false
  let sync,nextSync=0
  const pending = new Map()
  const running = new Map()
  const checked = new Set()
  const cleaning = new Map()
  // 恢复期间原对话一旦有新请求，尚未读出的等待项也必须撤销。
  let resuming
  const handoffs = new Map()
  let nextManual=0, lastAction, manualResult
  const occupied=id=>running.has(id) || pending.has(id) || handoffs.has(id)
  async function checkManual() {
    if (!durable || !watcher || !refreshStatus) return
    const origin=watcher, action=settings.manualHandoff
    const requested=action?.at && action.at!==lastAction
    if (!requested && Date.now()<nextManual) return
    nextManual=Date.now()+60000
    if (requested) {
      lastAction=action.at
      const job=await claimManual(home,usage,settings,action)
      if (origin!==watcher || lastAction!==action.at) return
      manualResult={at:action.at,status:job.status}
      if (job.request) {
        const done=async status=>{
          const result=await job.finish(status)
          if (lastAction!==action.at) return
          manualResult={at:action.at,status:result}
          observed.manual={choices:[],result:manualResult}
          refreshStatus()
          nextManual=0
        }
        if (occupied(job.request.id)) await done('duplicate')
        else schedule({...job.request,manualDone:done})
      }
    }
    const eligible=await manualCandidates(home,usage,settings)
    if (origin!==watcher) return
    const choices=eligible.filter(x=>!occupied(x.request.id)).map(x=>x.choice)
    observed.manual={choices,result:manualResult}
    refreshStatus()
  }
  function cancelHandoff(id) {
    const ticket=handoffs.get(id)
    handoffs.delete(id)
    if (durable && ticket && !ticket.goal) void Promise.resolve(ticket.saving).then(()=>queue?.forget?.(id)).catch(logError)
  }

  async function received(receipt, pendingRecord) {
    const ticket = handoffs.get(receipt.source)
    if (!ticket || ticket.checking || ticket.reader !== receipt.reader ||
        ticket.cwd !== receipt.cwd || ticket.sourceBytes !== receipt.sourceBytes) return
    if (ticket.belay) {
      if (!receipt.belayDigest || receipt.belayDigest !== ticket.belay.briefDigest || !receipt.readerTurn) return
      ticket.readerTurn = receipt.readerTurn
      if (ticket.idleMinutes) ticket.allowIdleClose=()=>active() &&
        settings.idleMinutes===ticket.idleMinutes && verifyIdle(ticket.idleMinutes)
    } else if (ticket.desktop) {
      if (!receipt.readerTurn || !receipt.desktopDigest || receipt.desktopDigest!==ticket.desktop.briefDigest) return
      ticket.readerTurn=receipt.readerTurn
    } else if (receipt.belayDigest || receipt.desktopDigest || ticket.readerTurn !== receipt.readerTurn) return
    ticket.checking = true
    if (durable && !pendingRecord && !ticket.goal) {
      await ticket.saving
      await queue?.forget?.(ticket.source)
    }
    const active = () => handoffs.get(ticket.source) === ticket && Date.now() < ticket.expires &&
      settings.enabled && clientEnabled(ticket) && settings.providers.has(ticket.provider) && (!pendingRecord || queue.current(pendingRecord)) &&
      (ticket.belay ? settings.deleteBelayOriginal && verifyDelete(ticket.provider) :
        ticket.goal ? settings.continueGoal : ticket.archive && settings.archiveOriginal)
    if (!ticket.goal && (ticket.archive || ticket.belay)) {
      // 20 分钟只限制取得收据的时间，收到后可以在本地等待命令退出。
      if (durable && queue && !ticket.belay && (clientOf(ticket)==='desktop' || !ticket.desktop && ticket.runningCommands?.length)) {
        ticket.onArchiveWait=status=>archiveStatus(ticket,status)
        ticket.allowIdleClose=()=>active() && !!pendingRecord && queue.current(pendingRecord)
      }
      let waitingHost=false
      ticket.waitForCommands = async stage => {
        if (ticket.expires !== Infinity) {
          ticket.expires = Infinity
          if (queue && !pendingRecord) pendingRecord = await queue.save(ticket).catch(error=>{
            logError(error)
            throw error
          })
          const reason=ticket.belay ? 'belay-delete-waiting' : stage==='desktop' ? 'desktop-waiting-writer' : 'archive-waiting-commands'
          console.info('[pirten-handoff]',ticket.source.slice(0,8),reason)
          await archiveStatus(ticket,reason)
        }
        if (stage==='host' && !waitingHost) {
          waitingHost=true
          await archiveStatus(ticket,'belay-delete-waiting-host')
          console.info('[pirten-handoff]',ticket.source.slice(0,8),'belay-delete-waiting-host')
        }
        return new Promise(resolve => setTimeout(resolve,5000).unref?.())
      }
      const claim = async () => {
        if (!pendingRecord) return true
        const record = pendingRecord
        pendingRecord = undefined
        return queue.claim(record)
      }
      if (ticket.belay) ticket.claimDelete = claim
      else ticket.claimArchive = claim
    }
    try {
      const status = ticket.belay ? await finishBelayDeletion(home,ticket,active,belayConnect) :
        ticket.desktop ? await desktopClient.archive(ticket,active) :
        active() ? await finish(home, ticket, active, undefined, connect) : 'handoff-stopped'
      if (status==='belay-deleted') sync?.removed(ticket)
      await archiveStatus(ticket,status)
      console.info('[pirten-handoff]', ticket.source.slice(0, 8), status)
    } finally {
      if (pendingRecord) await queue.claim(pendingRecord)
      if (handoffs.get(ticket.source) === ticket) handoffs.delete(ticket.source)
    }
  }

  async function restore(interrupted) {
    for (const record of await queue.pending()) {
      if (interrupted !== resuming) return
      const permitted = record.belay ? settings.deleteBelayOriginal && verifyDelete(record.provider) : settings.archiveOriginal && clientEnabled(record)
      if (interrupted.has(record.source) || !permitted || !settings.providers.has(record.provider)) {
        await queue.claim(record)
        continue
      }
      if (handoffs.has(record.source) || running.has(record.source) || pending.has(record.source)) continue
      handoffs.set(record.source,{...record,verifiedReader:true,archive:!record.belay,expires:Date.now()+1200000})
      console.info('[pirten-handoff]',record.source.slice(0,8),record.belay ? 'belay-delete-resumed' : 'archive-resumed')
      void received(record.belay ? {...record,belayDigest:record.digest} :
        record.desktop ? {...record,desktopDigest:record.digest} : record,record).catch(logError)
    }
    if (!durable || !queue.awaiting) return
    for (const record of await queue.awaiting()) {
      if (interrupted!==resuming) return
      if (interrupted.has(record.source) || !settings.providers.has(record.provider) ||
          (record.belay ? !settings.deleteBelayOriginal : !settings.archiveOriginal || !clientEnabled(record))) {
        await queue.forget(record.source)
        continue
      }
      if (handoffs.has(record.source)) continue
      handoffs.set(record.source,{...record,archive:!record.belay})
      console.info('[pirten-handoff]',record.source.slice(0,8),'receipt-resumed')
      scheduleCleanup(record.reader,clientOf(record))
    }
  }

  function scheduleCleanup(reader,client) {
    if (checked.has(reader) || cleaning.has(reader)) return
    // The gateway can finish slightly before Codex flushes its usage record.
    const task = setTimeout(async () => {
      try {
        // 不让长时间运行的构建或模拟器占住接手对话的文件流。
        const link = path.join(home,'pirten-handoff','successors',reader+'.json')
        if (client==='codexhost') {
          const task=[...handoffs.values()].find(t=>t.reader===reader)
          if (task && clientOf(task)==='orca') client='orca'
        }
        if (client==='codexhost' && statSync(link,{throwIfNoEntry:false})?.isFile()) {
          if (JSON.parse(readFileSync(link, 'utf8')).surface === 'cli') client = 'cli'
          else if (settings.desktop) client = 'desktop'
        }
        const result = await cleanupReadBrief(home, reader, client, receipt => {
          void received(receipt).catch(logError)
        }, settings?.handoffRetentionHours ?? handoffRetentionHours(), Date.now(), settings.orca && !settings.archiveOriginal)
        if (result !== 'waiting') {
          if (checked.size >= 256) checked.delete(checked.values().next().value)
          checked.add(reader)
        }
      } catch (error) {
        if (error.code !== 'ENOENT') logError(error)
      } finally {
        cleaning.delete(reader)
      }
    }, 1500)
    cleaning.set(reader, task)
  }

  function scheduleChild(request,origin) {
    const key=requestKey(request)
    if (children.has(key)) return
    const controller=new AbortController()
    children.set(key,controller)
    const allowed=async(provider=request.provider)=>!controller.signal.aborted && settings.enabled && settings.children &&
      settings.providers.has(provider) && (!settings.stopOnRejection || !await isStopped(home,settings.resumeAfterStop))
    const run=async()=>{
      let retry=false
      try {
        if (!await allowed()) return
        const codex=macCodex()
        const status=await childLaunch(home,{...request,preferences:settings.preferences},{usage,
          codex:surface => surface==='cli' ? [findMacCli,macCodex] : [macCodex,findMacCli],
          wake:(dir,input) => resumeThread(findMacCli() || codex,dir,input,false),allowed,signal:controller.signal,
          deliveryMode:settings.deliveryMode,desktop:thread=>openMacThread(thread,codex),mac:settings,belayConnect,connect})
        console.info('[pirten-handoff]',request.id.slice(0,8),status)
        await report(request.id,status,request.target,request.id,request.ended,'child')
        retry=status==='subagent-waiting' || status==='app-server-failed'
      } catch (error) { logError(error) }
      finally {
        children.delete(key)
        if (retry && !controller.signal.aborted && (request.retry||0)<3) scheduleChild({...request,retry:(request.retry||0)+1},origin)
        else origin.complete(request)
      }
    }
    setTimeout(run,request.retry ? request.retry*5000 : handoffDelay(request.ended,settings.delaySeconds)).unref?.()
  }

  function schedule(request) {
    const origin=watcher
    if (request.child) return scheduleChild(request,origin)
    if (!settings.enabled || !settings.providers.has(request.provider)) return
    const belay = request.target === 'belay'
    const deleteRequested = belay && settings.deleteBelayOriginal
    const minutes=deleteRequested && settings.idleMinutes
    const prior = running.get(request.id)
    if (prior && prior.ended >= request.ended) return origin.complete(request)
    if (prior) prior.cancelled = true
    const old=pending.get(request.id)
    if (old) { clearTimeout(old.timer); old.complete() }
    const job = { ended:request.ended,belay,cancelled:false,complete:()=>{
      if (request.manualDone) void request.manualDone(job.status || 'changed').catch(logError)
      else origin.complete(request)
      nextManual=0
    } }
    job.timer = setTimeout(async () => {
      // Wait for the previous turn to release its launch.lock. A second 400
      // from a real follow-up must not be lost as a duplicate.
      if (prior?.done) await prior.done.catch(() => {}) // logged by the original job
      if (pending.get(request.id) !== job) return
      pending.delete(request.id)
      if (!settings.enabled || !settings.providers.has(request.provider)) return job.complete()
      job.archive = !belay && settings.archiveOriginal
      job.goal = !belay && !request.manualTurn && settings.continueGoal
      job.deleteBelayOriginal = deleteRequested && settings.deleteBelayOriginal
      running.set(request.id, job)
      let retry=false
      try {
        if (settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)) {
          console.info('[pirten-handoff]', request.id.slice(0, 8), 'stopped-after-rejection')
          return
        }
        job.done = transfer(home, { ...request, cli: durable && !request.manualTurn, belayConnect, desktop:settings.desktop,macDesktop:desktopClient,orca:settings.orca,orcaClient,onSurface:client=>{job.client=client;observe(client)}, askBranch: settings.askBranch,
          preferences:settings.preferences, deliveryMode:settings.deliveryMode,
          groupHandoff:settings.groupHandoff,archiveOriginal:job.archive,
          resumeAfterStop: settings.resumeAfterStop, stopOnRejection: settings.stopOnRejection,
          continueGoal: job.goal, deleteBelayOriginal: job.deleteBelayOriginal,
          followHost: durable && !belay && settings.deliveryMode !== 'background' && settings.followCodexHost ? (source, reader) =>
            followHandoff(home, source, reader, () => !job.cancelled && origin === watcher &&
              settings.enabled && settings.followCodexHost && settings.deliveryMode!=='background' && settings.providers.has(request.provider)) : undefined,
          onReader:reader=>{job.reader=reader},
          onHandoff: ticket => {
            job.reader=ticket.reader
            // Orca 有时先完成首次回复，稍后才向 CLI 公布新线程绑定。
            if (clientOf(ticket)==='orca' || request.manualBranch) checked.delete(ticket.reader)
            const archive = job.archive && settings.archiveOriginal
            const wanted = belay ? ticket.belay && job.deleteBelayOriginal && settings.deleteBelayOriginal :
              ticket.goal ? job.goal && settings.continueGoal : archive
            if (!job.cancelled && wanted) {
              const task={...ticket,archive,expires:Date.now()+1200000,
                ...(minutes && minutes===settings.idleMinutes ? {idleMinutes:minutes} : {})}
              handoffs.set(request.id,task)
              if (durable && !task.goal && queue?.remember) task.saving=queue.remember(task).catch(logError)
            }
          },
          active: agents => !job.cancelled && (!job.checkParent || !!agents?.length) &&
            settings.enabled && settings.providers.has(request.provider) && inScope(settings.preferences,request) }, launch, connect)
        const status = await job.done
        job.status=status
        retry = ['codexhost-unavailable','belay-unavailable','desktop-unconfirmed','app-server-failed',
          'resume-unconfirmed','claimed','codex-missing'].includes(status)
        observe(undefined,status)
        await report(request.id,deliveryStatus(status),job.client,job.reader,request.ended)
        console.info('[pirten-handoff]', request.id.slice(0, 8), status)
      } catch (error) {
        logError(error)
        const status=error.message==='app-server-profile'?'app-server-profile':'app-server-failed'
        observe(undefined,status)
        await report(request.id,status,job.client,job.reader,request.ended)
        retry = ['app-server-closed','app-server-timeout','app-server-refused','app-server-missing','EBUSY'].includes(error.message || error.code)
      } finally {
        if (running.get(request.id) === job) running.delete(request.id)
        if (retry && !request.manualTurn && !job.cancelled && origin===watcher && (request.retry||0)<3 && !pending.has(request.id)) {
          schedule({...request,retry:(request.retry||0)+1})
        } else job.complete()
      }
    }, request.manualTurn ? 0 : request.retry ? 5000*request.retry : handoffDelay(request.ended, settings.delaySeconds))
    pending.set(request.id, job)
  }

  function cancelQueued(keep=()=>false,keepDesktop=keep,keepCli=keep) {
    for (const child of children.values()) child.abort()
    if (!durable) return
    void withdrawSubagents(home,()=>macCodex() || findMacCli(),keep).catch(logError)
    if (process.platform === 'darwin') {
      const commands = []
      void withdrawPending(home, async index => {
        if (!commands.length) for await (const command of macBinaries('cli')) commands.push(command)
        return commands[index || 0]
      }, keepCli).catch(logError)
    }
    void desktopClient.withdraw?.(keepDesktop).catch(logError)
  }

  async function judge(row) {
    const restriction=supplierStop(row,settings.providers,settings.resumeAfterStop,settings)
    if (!restriction) return
    if (!settings.stopOnRejection) return true
    for (const job of pending.values()) {clearTimeout(job.timer);job.complete()}
    pending.clear()
    for (const job of running.values()) job.cancelled=true
    if (!await isStopped(home,settings.resumeAfterStop)) {
      await recordStop(home,restriction)
      cancelQueued()
      refreshStatus?.()
      console.warn('[pirten-handoff]',restriction.session.slice(0,8),'stopped-after-rejection',restriction.category)
    }
    return true
  }

  function stop() {
    watcher=undefined
    monitor=undefined
    nextSample=0
    delete observed.meters
    nextManual=0
    delete observed.manual
    for (const child of children.values()) child.abort()
    sync=undefined
    nextSync=0
    resuming = undefined
    current = undefined
    read = undefined
    clearInterval(timer)
    timer = undefined
    for (const job of pending.values()) clearTimeout(job.timer)
    pending.clear()
    for (const job of running.values()) job.cancelled = true
    for (const task of cleaning.values()) clearTimeout(task)
    cleaning.clear()
    handoffs.clear()
  }

  function onRequest(_body, ctx) {
    const belay = target === 'codexhost' && ctx.options?.belay === true
    if (!target || ctx.protocol !== 'responses') return
    if (durable) refreshStatus ??= statusPublisher(home, () => Boolean(timer), observed)
    const prepared = target==='codexhost' && ctx.agent==='pirten_guard'
    if (ctx.agent && ctx.agent !== 'codex' && !prepared && !(ctx.agent === 'belay' && target === 'codexhost' && (belay || timer))) return
    if (!belay) seenBelay=false
    if (belay && !seenBelay && ctx.agent === 'belay' && sessionId.test(ctx.session) && ctx.options?.enabled !== false) {
      seenBelay=true
      console.info('[pirten-handoff]', 'belay-request-seen')
    }
    // Belay 的子任务沿用主会话编号，入口请求未必带有 kind。仅当日志能证明
    // 本轮启动过子任务时才继续核实原失败轮次。用户新消息仍会使记录或客户端检查失败。
    if (ctx.session && !ctx.kind) {
      resuming?.add(ctx.session)
      const checkParent = belay && ctx.agent==='belay'
      const waiting = pending.get(ctx.session)
      if (checkParent && waiting?.belay) waiting.checkParent = true
      else if (waiting) {
        clearTimeout(waiting.timer)
        waiting.complete()
        pending.delete(ctx.session)
      }
      if (!checkParent || !handoffs.get(ctx.session)?.belayAgents?.length) cancelHandoff(ctx.session)
      const job = running.get(ctx.session)
      if (checkParent && job?.belay) job.checkParent = true
      else if (job) job.cancelled = true
    }
    const providers = selectedProviders(ctx.options)
    settings = {
      providers,
      preferences: continuation(ctx.options),
      deliveryMode: ['window', 'background'].includes(ctx.options?.deliveryMode) ? ctx.options.deliveryMode : 'auto',
      enabled: ctx.options?.enabled !== false,
      desktop: target==='codexhost' && ctx.options?.desktop===true,
      orca: target==='codexhost' && ctx.options?.orca===true,orcaClient,
      delaySeconds: ctx.options?.delaySeconds,
      belay,children:ctx.options?.continueSubagents===true,
      stopOnRejection: ctx.options?.stopOnRejection !== false,
      resumeAfterStop: ctx.options?.resumeAfterStop,
      handoffRetentionHours: handoffRetentionHours(ctx.options),
      manualHandoff: ctx.options?.manualHandoff,
      askBranch: ctx.options?.askBranch === true,
      deleteBelayOriginal: belay && ctx.options?.deleteBelayOriginal === true,
      idleMinutes: [5,15,30,60].includes(ctx.options?.belayIdleMinutes) ? ctx.options.belayIdleMinutes : 0,
      continueGoal: target === 'codexhost' && ctx.options?.continueGoal === true,
      followCodexHost: ctx.options?.followCodexHost === true,
      groupHandoff: durable && ctx.options?.groupHandoff === true,
      usageMonitor: durable && ctx.options?.usageMonitor !== false,
      archiveOriginal: target === 'codexhost' && ctx.options?.archiveOriginal === true
    }
    for (const [id,ticket] of handoffs) {
      if (ticket.belay) {
        if (!settings.deleteBelayOriginal) handoffs.delete(id)
        continue
      }
      if (!settings.archiveOriginal) ticket.archive = false
      if (ticket.goal ? !settings.continueGoal : !ticket.archive) handoffs.delete(id)
    }
    for (const job of running.values()) {
      if (!settings.deleteBelayOriginal) job.deleteBelayOriginal = false
      if (!settings.archiveOriginal) job.archive = false
      if (job.goal && !settings.continueGoal) job.cancelled = true
    }
    if (!providers.size || !settings.enabled) {
      stop()
      if (paused) return
      paused=true
      if (durable) {
        // Serialize with any in-progress cursor write. A plain reload or
        // dispose keeps the pending queue so it can resume after a crash.
        const reset=Promise.resolve(inFlight).then(()=>pauseUsage(home)).catch(error=>{
          paused=false
          logError(error)
        }).finally(()=>{if (inFlight===reset) inFlight=undefined})
        inFlight=reset
      }
      cancelQueued()
      refreshStatus?.()
      return
    }
    paused=false
    const archiveClosed=belay && ctx.options.archiveClosedBelay===true
    const key = JSON.stringify([belay,archiveClosed,settings.desktop,settings.orca,settings.children,settings.groupHandoff,settings.usageMonitor,settings.preferences.targets,
      settings.preferences.triggers,settings.preferences.compact,...providers])
    if (timer && current === key) return
    stop()
    current = key
    cancelQueued((provider, request)=>providers.has(provider) && settings.children && inScope(settings.preferences,request),
      provider=>providers.has(provider) && settings.desktop && settings.preferences.targets.includes('desktop'),
      (provider, request)=>providers.has(provider) && inScope(settings.preferences,request))

    try {
      if (archiveClosed) {
        sync=startSync(home,()=>current===key && liveBelayOptions()?.archiveClosedBelay===true,{report(id,status){
          console.info('[pirten-handoff]',id.slice(0,8),status)
          void report(id,status,'belay',id,undefined,'archive')
        }})
        void sync.poll().catch(logError)
        console.info('[pirten-handoff]','belay-codex-sync-on')
      }
      const deliver = fn => (...args) => { if (key === current) fn(...args) }
      const tail=watcher=followUsage(usage,deliver(schedule),deliver(scheduleCleanup),judge,home,
        {durable,mac:{...settings,strict:!durable}})
      read=()=>tail(Date.now(),settings.providers,Number(settings.resumeAfterStop)||0)
      if (queue) {
        const interrupted = resuming = new Set(ctx.kind ? [] : [ctx.session])
        void restore(interrupted).catch(logError).finally(()=>{
          if (resuming === interrupted) resuming = undefined
        })
      }
      console.info('[pirten-handoff]', 'codexhost-ready', 'external-client', 'compact-guard', 'async-questions', 'deferred-archive', durable ? 'cli-on' : 'cli-off',
        belay ? 'belay-on' : 'belay-off', settings.desktop ? 'desktop-on' : 'desktop-off', settings.orca ? 'orca-on' : 'orca-off',
        settings.deleteBelayOriginal ? 'belay-delete-on' : 'belay-delete-off',
        settings.continueGoal ? 'goal-on' : 'goal-off',
        settings.archiveOriginal ? 'archive-on' : 'archive-off',
        settings.followCodexHost && settings.deliveryMode!=='background' ? 'follow-on' : 'follow-off',
        settings.groupHandoff ? 'group-on' : 'group-off',
        settings.children ? 'subagent-on' : 'subagent-off')
      timer = setInterval(poll, 1000)
      timer.unref?.()
    } catch (error) {
      stop()
      logError(error)
    }
  }

  let nextCliRuns = 0, following = false, nextGroupCheck=0, checkingGroups=false
  function checkGroups(){
    if (!settings.groupHandoff || checkingGroups || Date.now()<nextGroupCheck) return
    const owner=watcher
    const enabled=t=>owner===watcher && settings.enabled && settings.groupHandoff && settings.providers.has(t.provider) &&
      inScope(settings.preferences,{surface:'codexhost',trigger:t.group.trigger,compact:t.group.compact})
    checkingGroups=true
    nextGroupCheck=Date.now()+3000
    void watchGroups(home,{
      run:groupRun,connect:connect||archiveChannel,archive:archiveOriginal,
      active:async t=>enabled(t) && (!settings.stopOnRejection || !await isStopped(home,settings.resumeAfterStop)),
      canArchive:t=>enabled(t) && settings.archiveOriginal,
      report:async (t,status)=>{
        console.info('[pirten-handoff]',t.source.slice(0,8),status)
        await report(t.source,status,'codexhost',t.reader,undefined,status.startsWith('group-')?undefined:'archive')
      },onError:code=>logError(Error(code))
    }).catch(logError).finally(()=>{checkingGroups=false})
  }
  function poll() {
    if (sync && Date.now()>=nextSync) {
      nextSync=Date.now()+5000
      void sync.poll().catch(logError)
    }
    if (!read || inFlight) return inFlight
    checkBackground()
    checkGroups()
    checkMeters()
    if (durable && process.platform === 'darwin' && !following && Date.now() >= nextCliRuns) {
      nextCliRuns = Date.now() + 5000
      following = true
      const owner = watcher
      void watchRuns(home, settings.providers, {
        binaries: macBinaries, deliveryMode: settings.deliveryMode,
        open: thread => openMacThread(thread, macCodex()),
        active: (provider, request) => watcher === owner && settings.enabled && settings.providers.has(provider) &&
          inScope(settings.preferences, request),
        stopped: async () => settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)
      }).then(changed => { if (changed) refreshStatus?.() }).catch(logError).finally(() => { following = false })
    }
    for (const [id,ticket] of handoffs) {
      if (Date.now()>=ticket.expires) { cancelHandoff(id); void archiveStatus(ticket,'receipt-expired') }
      else if (durable && !ticket.checking && Date.now()>=(ticket.nextCheck||0)) {
        ticket.nextCheck=Date.now()+15000
        scheduleCleanup(ticket.reader,clientOf(ticket))
      }
    }
    const scan=read().then(checkManual).catch(logError).finally(()=>{if (inFlight===scan) inFlight=undefined})
    return inFlight=scan
  }

  async function start(options) {
    refreshStatus??=statusPublisher(home,()=>Boolean(timer),observed)
    onRequest(null,{protocol:'responses',kind:'startup',options})
    refreshStatus()
    if (durable && platform === 'darwin' && process.platform === 'darwin' && watcher &&
        (!settings.stopOnRejection || !await isStopped(home, settings.resumeAfterStop))) {
      void recoverMacWaiting(home, settings.providers).catch(logError)
      const owner = watcher
      for (const request of await recoverPending(home, settings.providers, settings.resumeAfterStop)) {
        if (watcher === owner && request.surface === 'cli' && inScope(settings.preferences,request)) {
          schedule({...request, target:'codexhost', kind:request.limit ? undefined : 'other400', nativePending:true,
            late:Date.now()-request.ended > 300_000})
        }
      }
    }
    return poll()
  }
  return {onRequest,poll,start,dispose:stop}
}
