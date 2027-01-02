import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {candidate} from '../handoff.mjs'
import {transfer} from '../launch.mjs'

const date=new Date(2026,11,25,15),stamp=(+date).toString(16).padStart(12,'0')
const source=stamp.slice(0,8)+'-'+stamp.slice(8)+'-7000-8000-000000000011',reader=source.slice(0,-1)+'2'
const chat='00000000-0000-4000-8000-000000000003',next=chat.slice(0,-1)+'4'
const model='pirten/gpt-6.3-astra',effort='max',limit='当前会话已达 100 轮上限，请新开会话继续'
const compact='本站不支持上下文压缩，请直接新开一个会话继续'
const event=(type,payload)=>JSON.stringify({timestamp:date,type,payload})+'\n'
const message=text=>event('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]})
const response=(turn_id='new')=>event('token_usage_record',{turn_id,thread_id:reader,response_id:'response'})
async function fixture(t,patch={}){
  const home=await realpath(await mkdtemp(path.join(os.tmpdir(),'pirten-orca-')))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const dir=path.join(home,'sessions',...date.toISOString().slice(0,10).split('-'))
  await mkdir(dir,{recursive:true})
  const file=path.join(dir,'rollout-test-'+source+'.jsonl'),destination=file.replace(source,reader)
  const meta=id=>event('session_meta',{id,source:'vscode',thread_source:'user',originator:'orca_desktop',model_provider:'openai',cwd:home,...patch.meta})
  const turn=turn_id=>event('event_msg',{type:'task_started',turn_id})+event('turn_context',{turn_id,cwd:home,model,effort,
    approval_policy:'never',sandbox_policy:{type:'danger-full-access'},...patch.turn})
  const err=patch.err||limit
  const stop=event('event_msg',{type:'task_complete',turn_id:'old',error:{message:err}})
  await writeFile(file,meta(source)+turn('old')+message('继续本地验证')+stop)
  const row={session:source,t:date.toISOString(),ms:0,ep:'/backend-api/codex/responses',agent:'codex',provider:'pirten',req:model,
    status:400,upstream_status:400,err,...(patch.compact && {kind:'compact'})}
  const request={...candidate(row,+date,'pirten','codexhost',true,{extended:true}),orca:true}
  const saved=path.join(home,'pirten-handoff',source,'brief.json')
  return {home,dir,file,destination,meta,turn,saved,row,request}
}

async function prepare(t,patch={}){
  const {createOrca}=await import('../orca.mjs')
  const f=await fixture(t,patch), workspace='abcd::'+f.home, calls=[]
  const entry={chat,workspace,thread:source,provider:'codex',host:'local',home:f.home,mode:'full-access',
    effort,model,turn:'old',failed:1,settled:'failure',state:'settled',open:1,queued:0,proven:1,kind:'git-worktree'}
  const opened={...entry,chat:next,thread:reader,turn:'new',failed:0,settled:'success'}
  let dispatched=false
  const run=async args=>{
    calls.push(args)
    if(args[0]==='worktree')return {worktrees:[{worktreeId:workspace,path:f.home,hostId:'local',isArchived:false,
      address:{worktree:'identity:test-workspace',environment:'local'}}]}
    if(args[1]==='show')return {kind:'chat',orcaSessionId:chat,places:[{kind:'chat',agent:'codex',hostId:'local',worktreeId:workspace,orcaSessionId:chat,state:'done',mainAgentState:'done'}]}
    if(args[1]==='launch'){
      dispatched=true
      if(patch.lost)throw Error('reply lost')
      return {launch:{outcome:{kind:'structured',handle:'orca_session_id:'+next},prompt:{outcome:'journaled'}}}
    }
    throw Error('unexpected operation')
  }
  const find=async ({thread,session})=>thread===source?[entry]:dispatched && (session===next || thread===reader)?[opened]:[]
  const lookup=async(_,id)=>({id,cwd:f.home,originator:'orca_desktop',source:'vscode',thread_source:'user',archived:0,
    is_pinned:0,rollout_path:id===source?f.file:f.destination})
  const client=createOrca(f.home,{run,find,lookup,pause:async()=>{}})
  const start=()=>transfer(f.home,{...f.request,orcaClient:client,askBranch:true,onHandoff:ticket=>{f.ticket={...ticket,archive:true}}})
  return Object.assign(f,{start,entry,opened,client,calls,lookup,workspace})
}

export {date,source,reader,chat,next,model,effort,compact,limit,event,message,response,fixture,prepare}
