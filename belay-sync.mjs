import {execFile} from 'node:child_process'
import {constants} from 'node:fs'
import {lstat,open} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {promisify} from 'node:util'
import {archiveChannel,runHost} from './codexhost.mjs'
import {belayChannel} from './belay.mjs'
import {findRollout,sessionId} from './handoff.mjs'

const execute=promisify(execFile)
const deleted=/\bINFO request\{method=DELETE path="\/api\/workspaces\/\{workspace\}\/sessions\/([0-9a-f-]{36})"\}: daemon::sessions: session deleted session=\1\s*$/

// 只读索引核对来源和置顶状态。归档、移动记录和刷新列表由本机 CodexHost 完成。
export async function lookupThread(home,id) {
  if (!sessionId.test(id)) return
  const file=path.join(home,'state_5.sqlite')
  if (!(await lstat(file)).isFile()) return
  const sql="SELECT id,cwd,rollout_path,source,originator,archived,is_pinned,thread_section_id,thread_source FROM threads WHERE id='"+id+"'"
  const {stdout}=await execute('/usr/bin/sqlite3',['-readonly','-json',file,sql],{
    env:{HOME:os.homedir(),PATH:'/usr/bin:/bin'},timeout:5000,maxBuffer:65536})
  return JSON.parse(stdout)[0]
}

async function directory(client) {
  const spaces=new Set(),sessions=[]
  for (const ws of await client.workspaces()) {
    if (ws.missing) throw new Error('belay-missing')
    const list=await client.sessions(ws.id)
    if (list.length!==ws.sessions) throw new Error('belay-list-changed')
    spaces.add(ws.id)
    for (const s of list) sessions.push({ws:ws.id,id:s.id,thread:s.provider_session_id,cwd:s.cwd,
      solo:s.provider==='codex' && s.mode==='solo' && !s.goal && !s.launcher && !s.queue?.length &&
        !s.queued && !s.questions?.length && !s.approvals?.length})
  }
  return {spaces,sessions}
}

// 记录开启后实际出现过的两端编号。不能靠列表缺项或标题相似推断关闭。
export function createBelaySync(home,active,{log=path.join(os.homedir(),'.belay/daemon.log'),
  connect=belayChannel,channel=archiveChannel,run=runHost,lookup=lookupThread,
  report=(id,result)=>console.info('[pirten-handoff]',id.slice(0,8),result)}={}) {
  const seen=new Map(),pending=new Map()
  let inode,offset=0,fragment='',refreshAt=0,busy=false

  function closed(s,now) {
    if (s?.solo && sessionId.test(s.thread) && !pending.has(s.thread)) {
      pending.set(s.thread,{...s,at:now})
      seen.delete(s.id)
    }
  }

  async function archive(s) {
    const id=s.thread
    let sent=false
    try {
      const file=await findRollout(home,id,'belay')
      if (!file) return 'belay-codex-skipped'
      const before=await lstat(file)
      if (!before.isFile() || before.mtimeMs>(s.missingSince??s.at)+5000) return 'belay-codex-skipped'
      const host=await channel(home)
      const state=await run(['thread','read',id])
      if (state.threadId!==id || state.harnessId!=='codex' || state.cwd!==s.cwd || !state.turn?.turnId ||
          !['failed','completed','interrupted'].includes(state.status) || state.turn.status!==state.status ||
          state.pendingQuestions?.length!==0 || await host.getGoal(id)!==null || !await host.queueEmpty(id)) return 'belay-codex-skipped'
      const client=await connect()
      const {spaces,sessions}=await directory(client)
      if (!spaces.has(s.ws) || sessions.some(item=>item.id===s.id || item.thread===id)) return 'belay-codex-skipped'
      if (s.verifyMissing && !await client.sessionMissing(s.ws,s.id)) return 'belay-codex-skipped'
      const row=await lookup(home,id)
      if (row?.id!==id || row.source!=='vscode' || row.originator!=='belay' || row.cwd!==s.cwd || row.rollout_path!==file ||
          row.is_pinned!==0 || row.archived!==0 || row.thread_section_id || (row.thread_source && row.thread_source!=='user')) return 'belay-codex-skipped'
      const after=await lstat(file)
      if (!active() || after.ino!==before.ino || after.dev!==before.dev || after.size!==before.size ||
          after.mtimeMs!==before.mtimeMs || !after.isFile()) return 'belay-codex-skipped'
      sent=true
      await host.archive(id)
      return await host.confirmed(id)?'belay-codex-archived':'belay-codex-unconfirmed'
    } catch { return sent?'belay-codex-unconfirmed':'belay-codex-unavailable' }
  }

  async function readLog(now) {
    const handle=await open(log,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try {
      let info=await handle.stat()
      if (!info.isFile() || info.uid!==process.getuid()) return
      // 只收紧当前用户独有的日志，避免连带改动其他路径指向的文件。
      if (info.mode & 0o022) {
        if (info.nlink!==1) return
        await handle.chmod(0o600)
        info=await handle.stat()
        if (info.uid!==process.getuid() || info.mode & 0o022) return
      }
      if (inode!==info.ino || offset>info.size || info.size-offset>1024*1024) {
        inode=info.ino;offset=info.size;fragment='';refreshAt=0
      }
      if (offset===info.size) return
      const buffer=Buffer.alloc(info.size-offset)
      const {bytesRead}=await handle.read(buffer,0,buffer.length,offset)
      offset+=bytesRead
      const lines=(fragment+buffer.toString('utf8',0,bytesRead)).split('\n')
      fragment=lines.pop().slice(-1024)
      for (const line of lines) {
        const match=line.match(deleted)
        if (match) closed(seen.get(match[1]),now)
        if (line.includes('daemon::session: agent started session=')) refreshAt=Math.min(refreshAt,now+5000)
      }
    } finally {await handle.close()}
  }

  async function poll(now=Date.now()) {
    if (busy || !active()) return
    busy=true
    try {
      await readLog(now).catch(()=>{}) // 已由插件确认的删除不依赖守护进程日志。
      for (const [id,s] of pending) {
        if (now-s.at<5000 || !active()) continue
        const result=await archive(s)
        if (result==='belay-codex-unavailable' && now-s.at<120000) continue
        pending.delete(id)
        report(id,result)
      }
      if (now>=refreshAt) {
        refreshAt=now+30000
        const client=await connect()
        const {spaces,sessions}=await directory(client)
        for (const s of sessions) {
          if (s.solo && sessionId.test(s.thread)) seen.set(s.id,s)
          else seen.delete(s.id)
        }
        const present=new Set(sessions.map(x=>x.id))
        for (const [id,s] of seen) {
          if (present.has(id)) continue
          s.missingSince??=now
          if (now-s.missingSince>120000) {seen.delete(id);continue}
          // 部分关闭操作不写 DELETE 日志。只查本轮见过的原会话，并在归档前再次确认。
          if (spaces.has(s.ws) && !sessions.some(item=>item.thread===s.thread) && client.sessionMissing &&
              active() && await client.sessionMissing(s.ws,id).catch(()=>false)) {
            closed({...s,verifyMissing:true},now)
          }
        }
      }
    } finally {busy=false}
  }

  return {poll,removed(ticket) {
    closed({id:ticket.belay.sourceId,ws:ticket.belay.ws,cwd:ticket.cwd,thread:ticket.source,solo:true},Date.now())
  }}
}
