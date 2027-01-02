// Orca 的聊天 ID 和 Codex 线程 ID 不同。只读当前绑定和轮次状态，写操作只走客户端接口。
import {execFile} from 'node:child_process'
import {lstat} from 'node:fs/promises'
import {homedir} from 'node:os'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {promisify} from 'node:util'
import {lookupThread} from './belay-sync.mjs'
import {isModelRoute,sessionId} from './handoff.mjs'

const execute=promisify(execFile)
const binary='/Applications/Orca.app/Contents/Resources/bin/orca'
const database=path.join(homedir(),'Library/Application Support/Orca/agent-session-domain.db')
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const env={HOME:homedir(),PATH:'/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'}

export async function orcaCommand(args){
  // 不继承其他 Orca 会话的路由、配对参数、终端句柄或调用身份。
  const {stdout}=await execute(binary,[...args,'--environment','local','--json'],{
    env,timeout:args[1]==='launch'?45000:10000,maxBuffer:2*1024*1024,shell:false})
  const reply=JSON.parse(stdout)
  if (!reply.result || reply.error) throw Error('orca-unavailable')
  return reply.result
}

// 仅查询必要的元数据，绝不读取聊天正文。只看当前 epoch 的主轮次和最后一个 provider 绑定。
export async function orcaBindings({thread,session},file=database){
  if (thread ? !sessionId.test(thread) : !uuid.test(session)) return []
  const info=await lstat(file)
  if (!info.isFile() || info.uid!==process.getuid()) throw Error('orca-database')
  const filter=thread ? "json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId')='"+thread+"'" :
    "a.session_id='"+session+"'"
  const sql=`WITH bound AS (
    SELECT a.session_id AS chat,a.record_json AS r,c.epoch,
      json_extract(record_json,'$.providerHandleChain[#-1]') AS link
    FROM agent_session_records a JOIN journal_chat_state c ON c.session_id=a.session_id
    WHERE `+filter+` LIMIT 2)
  SELECT chat,json_extract(r,'$.provider') AS provider,json_extract(link,'$.handle.threadId') AS thread,
    json_extract(r,'$.location.executionHostId') AS host,json_extract(r,'$.location.workspaceId') AS workspace,
    json_extract(r,'$.location.workspaceKind') AS kind,json_extract(r,'$.permissionMode') AS mode,
    json_extract(r,'$.accountHome.path') AS home,json_extract(r,'$.options.model') AS model,
    json_extract(r,'$.options.effort') AS effort,json_extract(r,'$.lastTurn.state') AS state,
    json_extract(r,'$.lastTurn.outcome') AS settled,
    (json_extract(link,'$.handle.provider')='codex' AND json_extract(link,'$.linkId')=
      json_extract(r,'$.lease.provenHandleLinkId')) AS proven,
    EXISTS(SELECT 1 FROM agent_session_tabs WHERE session_id=chat) AS open,
    EXISTS(SELECT 1 FROM journal_queue_cards q WHERE q.session_id=chat AND q.epoch=b.epoch
      AND q.state NOT IN ('dispatched','cancelled','removed')) AS queued,
    i.provider_turn_id AS turn,(i.queue_failed_outcome=1 AND i.lifecycle_state='completed' AND i.live_work=0) AS failed
  FROM bound b LEFT JOIN journal_items i ON i.rowid=(SELECT j.rowid FROM journal_items j
    WHERE j.session_id=chat AND j.epoch=b.epoch AND j.root=1 AND j.turn_marker=1 AND j.subagent_row=0
    ORDER BY j.ordinal DESC LIMIT 1)`
  const {stdout}=await execute('/usr/bin/sqlite3',['-batch','-init','/dev/null','-readonly','-json',file,sql],
    {env,timeout:5000,maxBuffer:32768})
  return stdout.trim()?JSON.parse(stdout):[]
}

function valid(row,home){
  return row && row.provider==='codex' && row.host==='local' && row.home===home && row.proven===1 &&
    uuid.test(row.chat) && sessionId.test(row.thread) && typeof row.workspace==='string' && row.workspace.length &&
    !/[\r\n\0]/.test(row.workspace) && ['git-worktree','folder'].includes(row.kind)
}
function failed(row,turn,model){
  return row.turn===turn && row.failed===1 && row.state==='settled' && row.settled==='failure' &&
    row.queued===0 && row.mode==='full-access' && row.model===model
}

export function createOrca(home,{run=orcaCommand,find=orcaBindings,lookup=lookupThread,pause=sleep}={}){
  async function binding(key){
    const rows=await find(key)
    if (rows.length===1 && valid(rows[0],home) && (!key.thread || rows[0].thread===key.thread) &&
        (!key.session || rows[0].chat===key.session)) return rows[0]
  }
  async function sourceFor(result,file){
    const {brief:{source,cwd},turn}=result
    const entry=await binding({thread:source})
    if (!entry || entry.open!==1 || !failed(entry,turn.turn_id,turn.model) || !isModelRoute(turn.model) ||
        turn.effort!==entry.effort || !['minimal','low','medium','high','xhigh','max','ultra','persistent'].includes(turn.effort)) return
    const row=await lookup(home,source)
    if (row?.id===source && row.cwd===cwd && row.originator==='orca_desktop' && row.source==='vscode' &&
        (!row.thread_source || row.thread_source==='user') && row.archived===0 && row.rollout_path===file) return entry
  }
  async function start(result,file,prompt,options){
    const changed='orca-source-changed',unknown='orca-unconfirmed'
    const {turn,brief:{source,cwd},originator,modelProvider}=result
    if (originator!=='orca_desktop' || turn.model.split('/')[0]!==options.provider) return changed
    let claimed=false
    try {
      const src=await sourceFor(result,file)
      if (!src || !await options.current()) return changed
      const spaces=await run(['worktree','ps'])
      const matches=spaces.worktrees?.filter(w=>w.worktreeId===src.workspace)
      if (spaces.truncated || matches?.length!==1) return changed
      const w=matches[0],selector=w.address?.worktree
      if (w.hostId!=='local' || w.path!==cwd || w.isArchived!==false || w.address?.environment!=='local' ||
          typeof selector!=='string' || !/^(identity|id|folder):[^\n\r\0]+$/.test(selector)) return changed
      const location=await run(['agent','show','orca_session_id:'+src.chat])
      const chat=location.places?.[0]
      if (location.kind!=='chat' || location.orcaSessionId!==src.chat || location.places?.length!==1 ||
          chat?.kind!=='chat' || chat.agent!=='codex' || chat.hostId!=='local' || chat.orcaSessionId!==src.chat ||
          chat.worktreeId!==src.workspace || [chat.state,chat.mainAgentState].some(x=>x && x!=='done')) return changed
      const final=await sourceFor(result,file)
      if (final?.chat!==src.chat || final.workspace!==src.workspace || !await options.current() || !options.claimTab()) return changed
      claimed=true
      const reply=await run(['agent','launch','--worktree',selector,'--agent','codex','--surface','chat',
        '--model',turn.model,'--effort',turn.effort,'--prompt',prompt])
      const launch=reply.launch || reply
      const session=launch.outcome?.sessionId || String(launch.outcome?.handle||'').replace(/^orca_session_id:/,'')
      if (launch.outcome?.kind!=='structured' || launch.prompt?.outcome!=='journaled' ||
          launch.worktreeId && launch.worktreeId!==src.workspace || !uuid.test(session) || session===src.chat) return unknown
      // 启动回执通常早于 Codex 线程落盘。仅查询同一个新标签，绝不重新 launch。
      for (let n=0;n<60 && options.active();n++) {
        if (n) await pause(1000)
        const dest=await binding({session})
        if (!dest) continue
        if (dest.thread===source || dest.workspace!==src.workspace || dest.model!==turn.model || dest.open!==1) return unknown
        options.onHandoff(dest.thread,undefined,{originator,modelProvider,model:turn.model,sourceFile:file,
          kind:options.kind,orcaSource:src.chat,orcaReader:session})
        return 'orca-started'
      }
      return unknown
    } catch {return claimed?unknown:'orca-unavailable'}
  }
  async function confirm(ticket){
    const {source,reader,sourceTurn,desktop:d}=ticket
    const src=await binding({thread:source}),dest=await binding({thread:reader})
    return !!(src && dest && src.chat===d.orcaSource && dest.chat===d.orcaReader && src.chat!==dest.chat &&
      src.workspace===dest.workspace && dest.model===d.model && failed(src,sourceTurn,d.model))
  }
  return {start,sourceFor,confirm}
}
