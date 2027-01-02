import {createOrca} from './orca.mjs'
import {stoppedHostBranch} from './codexhost.mjs'
// The settings page can select a failure, never supply a prompt, path or thread ID.
import {existsSync} from 'node:fs'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import path from 'node:path'
import {digest,findRollout,readHandoff} from './handoff.mjs'
import {isStopped} from './stop.mjs'
import {manualFailures} from './usage.mjs'
import {inScope} from './config.mjs'

export async function manualCandidates(home,usage,settings,now=Date.now(),runHost) {
  if (!settings.enabled || !settings.providers.size ||
      settings.stopOnRejection!==false && await isStopped(home,settings.resumeAfterStop)) return []
  const choices=[]
  for (const request of await manualFailures(home,usage,settings,now)) {
    const {id,ended,provider,target}=request
    if (ended>now || request.child) continue
    const folder=path.join(home,'pirten-handoff',id)
    const locked=existsSync(path.join(folder,'launch.lock'))
    if (existsSync(path.join(folder,'successor.json')) || locked!==existsSync(path.join(folder,'brief.json')) ||
        locked && (target!=='codexhost' || !settings.askBranch || existsSync(path.join(folder,'branch-dispatch.claim')))) continue
    try {
      const file=await findRollout(home,id,target==='codexhost' && (settings.desktop || settings.orca)?'desktop':target)
      if (!file) continue
      const result=await readHandoff(home,file,{...request,desktop:settings.desktop,orca:settings.orca,preferences:settings.preferences})
      if (!result || result.status || !inScope(settings.preferences, {...result, compact:request.compact}) ||
          result.group && (!settings.groupHandoff || result.group.blocked) ||
          result.goal.triggered || result.goal.updated || result.goal.status && result.goal.status!=='complete') continue
      const {turn,brief,surface:client}=result
      if (client==='orca') {
        try {
          if (!await (settings.orcaClient || createOrca(home)).sourceFor(result,file)) continue
        } catch (error) {
          // Orca 退出时本机 SQLite 可能无法只读打开。其余客户端仍须列出可补接的会话。
          if (error.code!==1 && error.code!=='ENOENT') throw error
          console.warn('[pirten-handoff]',id.slice(0,8),'orca-binding-unavailable')
          continue
        }
      }
      const branch=locked && await stoppedHostBranch(home,result,ended,runHost)
      if (locked && !branch) continue
      const key=digest(JSON.stringify([id,turn.turn_id,ended,provider,client,turn.model,brief.cwd,...(branch?[branch.key]:[])]))
      const project=encodeURIComponent(Array.from(path.basename(brief.cwd)).slice(0,48).join(''))
      const choice={key,client,provider,project,ended,suffix:id.slice(-6),...(branch && {reuse:true})}
      choices.push({choice,request:{...request,manualTurn:turn.turn_id,...(branch && {manualBranch:branch.key})}})
    } catch(error) {
      if (error.code!=='ENOENT') throw error
    }
  }
  return choices
}

// Magpie may reload the hook after options.set. One click is a short-lived,
// single-use request. The normal launch.lock still arbitrates with automatic work.
export async function claimManual(home,usage,settings,action,now=Date.now()) {
  const {key,at}=action || {}
  if (!Number.isSafeInteger(at) || at>now || now-at>120000 || !/^[a-f0-9]{64}$/.test(key)) return {status:'expired'}
  const folder=path.join(home,'pirten-handoff','manual')
  const receipt=path.join(folder,digest(key+'-'+at)+'.json')
  await mkdir(folder,{recursive:true,mode:0o700})
  try { await writeFile(receipt,JSON.stringify({status:'checking'}),{flag:'wx',mode:0o600}) }
  catch(error) {
    if (error.code!=='EEXIST') throw error
    const previous=await readFile(receipt,'utf8').then(JSON.parse).catch(()=>null)
    return {status:previous?.status || 'checking'}
  }
  async function finish(result) {
    const status=['group-preparing','group-check-needed'].includes(result) ? result :
      ['orca-started','codexhost-started','codexhost-started-with-questions','belay-started','desktop','resumed-background','forwarded'].includes(result) ? 'started' :
      /unconfirmed|desktop-not-opened|needs-open/.test(result) ? 'unconfirmed' : result==='duplicate' ? 'duplicate' : 'changed'
    await writeFile(receipt,JSON.stringify({status}),{mode:0o600})
    return status
  }
  const selected=(await manualCandidates(home,usage,settings,now)).find(x=>x.choice.key===key)
  if (!selected) return {status:await finish('changed')}
  return {status:'checking',request:selected.request,finish}
}
