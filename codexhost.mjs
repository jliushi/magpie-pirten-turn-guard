import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { lstat, open, readdir, readFile } from 'node:fs/promises'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { localGroupList, membership, planGroup } from './group.mjs'
import { branchPrompt, commandExited, commandSessions, findRollout, threadLines, commandExitState, confirmedGoalTurn, sourceSnapshot, isModelRoute, briefPrompt, sessionId, hostBranchTurn, digest } from './handoff.mjs'

const execute = promisify(execFile)
const binary = '/Applications/codexhost.app/Contents/MacOS/codexhost'

// The external CLI discovers its own local Host. Never pass tokens, proxies or a
// calling thread's runtime identity, and never expose command output to the log.
export async function runHost(args) {
  const { stdout } = await execute(binary, [...args, '--format', 'json'], {
    env: { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
    cwd: os.homedir(), timeout: 30000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8'
  })
  const result=JSON.parse(stdout)
  if (args[0]==='group' && args[1]==='list' && args[2]==='--thread') {
    return localGroupList(result,path.join(os.homedir(),'.codexhost','mapping-store','groups'))
  }
  return result
}

function matchesTurn(state, id, cwd, turn, status) {
  return state?.threadId === id && state.harnessId === 'codex' && state.cwd === cwd &&
    state.status === status && state.turn?.turnId === turn && state.turn.status === status &&
    Array.isArray(state.pendingQuestions)
}

function sameTurn(state, id, cwd, turn, status) {
  return matchesTurn(state, id, cwd, turn, status) && !state.pendingQuestions.length
}

export async function notifyHostParent(home,id,turn,text,allowed,connect=archiveChannel,run=runHost) {
  const channel=await connect(home)
  if (!await channel.queueEmpty(id) || await channel.getGoal(id)!==null) return false
  const state=await run(['thread','read',id])
  if (!sameTurn(state,id,turn.cwd,turn.turn_id,'completed') || !await allowed()) return false
  const sent=await run(['thread','send',id,'--watch','false','--message',text])
  return sent?.threadId===id && sent.harnessId==='codex' && !!sent.turnId && sent.turnId!==turn.turn_id
}

// Only a later user turn can continue around an older non-blocking question.
// Keep the source visible and never infer an answer from a newer message.
async function earlierQuestions(state, options) {
  const titles = []
  for (const question of state.pendingQuestions) {
    const request = question?.request
    if (question?.kind !== 'requestUserInputAsync' || !question.turnId || question.turnId === state.turn.turnId ||
        request?.threadId !== state.threadId || request.turnId !== question.turnId ||
        options.questionTurns?.get(request.itemId) !== question.turnId ||
        typeof request.title !== 'string' || !request.title.trim() || request.title.length > 4000) return
    titles.push(request.title.replace(/pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g, '[已移除历史引用]'))
  }
  try {
    const client = await options.connect()
    if (await client.getGoal(state.threadId) === null && await client.queueEmpty(state.threadId)) return titles
  } catch { /* Do not guess whether a goal or queued instruction is present. */ }
}

// Never print stderr, the command line, or the Host's free-form message. A
// failed response can still mean a thread started. Only release the original
// lock on an explicit rejection before creation, never during wait/send.
function hostError(stage, error) {
  let failure
  try { failure = JSON.parse(error.stderr).error } catch { /* process or transport error */ }
  const code = failure?.code || error?.code
  if (typeof code !== 'string' || !/^[A-Z][A-Z_]{1,47}$/.test(code)) return 'codexhost-unconfirmed'
  const invalidSelection = code === 'INVALID_ARGUMENT' &&
    /^(?:Official Model is unavailable|Official Thinking option is unavailable|--(?:model|thinking|harness|task-name) )/.test(failure?.message || '')
  const rejected = stage === 'start' && (invalidSelection ||
    ['HARNESS_NOT_FOUND', 'ROLE_NOT_FOUND', 'PARENT_THREAD_AMBIGUOUS', 'ENOENT', 'EACCES'].includes(code))
  return 'codexhost-' + stage + (rejected ? '-rejected-' : '-unconfirmed-') + code
}

const handoffTitle=(cwd,source)=>'Pirten 接续 · ' + (path.basename(cwd) || 'Codex').slice(0,70) + ' · ' + source.slice(-6)

// 只有已明确停止在分支查询的普通会话才可手动补发。发送结果不明时保留原锁。
export async function stoppedHostBranch(home,result,ended,run=runHost) {
  const {brief,turn,group,surface,goal}=result
  if (surface!=='codexhost' || group || goal.triggered || goal.updated || goal.status || brief.pendingQuestions?.length) return
  const {source,cwd}=brief,root=path.join(home,'pirten-handoff'),folder=path.join(root,source)
  const ref='codex://threads/'+source
  try {
    if (['launch.unsent','branch-dispatch.claim','successor.json'].some(name=>existsSync(path.join(folder,name))) ||
        ['.reader-wait.json','.archive-wait.json'].some(suffix=>existsSync(path.join(root,source+suffix)))) return
    const notice=JSON.parse(await readFile(path.join(root,'notices',source+'.json'),'utf8'))
    if (notice.status!=='handoff-stopped' || notice.surface!=='codexhost' || notice.source!==source ||
        notice.thread!==source || notice.event!==ended || !(await lstat(folder)).isDirectory()) return
    const lock=path.join(folder,'launch.lock'),saved=path.join(folder,'brief.json')
    if (!(await lstat(lock)).isFile() || !(await lstat(saved)).isFile()) return
    const owner=await readFile(lock,'utf8'),body=await readFile(saved,'utf8'),prior=JSON.parse(body)
    if (!/^\d+$/.test(owner) || prior.source!==source || prior.cwd!==cwd || prior.stoppedAt!==brief.stoppedAt ||
        prior.goalHandoff || prior.pendingQuestions || prior.groupHandoff || prior.orca ||
        JSON.stringify(prior.user)!==JSON.stringify(brief.user)) return
    const refs=await run(['thread','list','--ref',ref])
    if (refs.nextCursor || refs.threads?.length!==1) return
    const entry=refs.threads[0],reader=entry.threadId
    if (!sessionId.test(reader) || reader===source || entry.cwd!==cwd || entry.harnessId!=='codex' ||
        entry.status!=='completed' || entry.title!==(prior.handoffTitle || handoffTitle(cwd,source)) || entry.refs?.length!==1 || entry.refs[0]!==ref) return
    const snapshot=await hostBranchTurn(home,reader,cwd,turn.model)
    if (!snapshot) return
    const key=digest(JSON.stringify([source,turn.turn_id,result.sourceDigest,owner,digest(body),reader,snapshot]))
    return {key,threadId:reader,harnessId:'codex',cwd,...snapshot}
  } catch { return }
}

async function branchReady(started, current, run) {
  const deadline = Date.now() + 300000
  while (Date.now() < deadline && await current()) {
    const state = await run(['thread', 'wait', started.threadId, '--timeout-ms', '15000',
      '--view', 'messages', '--from', '1', '--to', '1'])
    if (state.totalTurns !== 1 || state.turns?.length !== 1) return false
    const first = state.turns[0]
    const users = first.messages?.filter(m => m.role === 'user')
    if (first.turnId !== started.turnId || first.turnNumber !== 1 ||
        users?.length !== 1 || users[0].text !== branchPrompt) return false
    if (state.timedOut && sameTurn(state, started.threadId, started.cwd, started.turnId, 'running')) continue
    return !state.timedOut && first.status === 'completed' && Date.now() < deadline &&
      sameTurn(state, started.threadId, started.cwd, started.turnId, 'completed') && await current()
  }
  return false
}

export async function launchCodexHost(turn, brief, saved, options, run = runHost) {
  const { source, cwd } = brief
  const resume=options.resumeBranch
  if (resume && (!options.manual || !options.askBranch || options.groupWake || brief.goalHandoff)) return 'session-changed'
  if (!sessionId.test(source) || !isModelRoute(turn.model) || !path.isAbsolute(cwd) ||
      (turn.effort && !/^[a-z-]+$/.test(turn.effort))) return 'session-changed'
  let state
  try {
    state = await run(['thread', 'read', source])
  } catch {
    return 'codexhost-unavailable'
  }
  if (!matchesTurn(state, source, cwd, turn.turn_id, 'failed')) return 'session-changed'
  const pending = state.pendingQuestions.length > 0
  let group
  if (options.groupWake) {
    if (!options.groupHandoff || pending || brief.goalHandoff || brief.pendingQuestions?.length) return 'group-check-needed'
    try {
      group=await planGroup(options.home,run,source,options.groupWake,state)
      if (!group) return 'group-check-needed'
      const client=await options.connect()
      if (!await client.queueEmpty(source) || await client.getGoal(source)!==null) return 'group-check-needed'
    } catch { return 'group-check-needed' }
    delete brief.customPrompt
    delete brief.variables
    brief.groupHandoff={roomId:group.roomId,memberId:group.memberId,role:group.role,sequences:group.seqs}
    await options.saveBrief()
  } else if (run===runHost || options.groupHandoff || resume) {
    // 缺少原生消息封装的群成员不能作为独立任务派发。
    try { if (await membership(run,source)!==null) return 'group-check-needed' }
    catch { return 'codexhost-unavailable' }
  }
  if (options.manual) {
    try {
      const client=await options.connect()
      if (pending || !await client.queueEmpty(source) || await client.getGoal(source)!==null) return 'session-changed'
      const refs=await run(['thread','list','--ref','codex://threads/'+source])
      if (refs.nextCursor || refs.threads?.length!==(resume?1:0)) return 'duplicate'
      if (resume && (refs.threads[0].threadId!==resume.threadId || await membership(run,resume.threadId)!==null ||
          !await client.queueEmpty(resume.threadId) || await client.getGoal(resume.threadId)!==null)) return 'session-changed'
    } catch { return 'codexhost-unavailable' }
  }
  if (pending) {
    const titles = !brief.goalHandoff && await earlierQuestions(state, options)
    if (!titles) return 'codexhost-question-pending'
    brief.pendingQuestions = [...new Set([...(brief.pendingQuestions || []), ...titles])]
    await options.saveBrief()
  }
  const message = briefPrompt(brief, saved)
  // Magpie is an external local client. A failed native thread may no longer
  // belong to a live Runtime, so keep it as a reference, not a required parent.
  const args = ['delegate', 'start', '--harness', 'codex', '--cwd', cwd, '--model', turn.model,
    ...(group?.role ? ['--role',group.role] : []),
    ...(turn.effort ? ['--thinking', turn.effort] : []),
    '--ref', 'codex://threads/' + source, '--request-id', 'pirten-' + source, '--watch', 'false',
    '--task-name', brief.handoffTitle || handoffTitle(cwd,source),
    '--task', options.askBranch && !group ? branchPrompt : message]
  if (!await options.current()) return 'session-changed'
  if (!resume && !options.claimTab()) return 'duplicate'
  // Retain the lock if the Host might have accepted a submission.
  let stage = 'start'
  try {
    const started = resume || await run(args)
    if (started?.harnessId !== 'codex' || !sessionId.test(started.threadId) || started.threadId === source ||
        started.cwd !== cwd || (started.parentThreadId && started.parentThreadId !== 'client:local-cli') ||
        !started.turnId) return 'codexhost-unconfirmed'
    let readerTurn = started.turnId
    if (group) {
      await options.onHandoff(started.threadId,readerTurn,{group})
      return 'group-preparing'
    }
    if (options.askBranch) {
      stage = 'wait'
      if (!await branchReady(started, options.current, run)) return 'codexhost-branch-stopped'
      if (pending) {
        const latest = await run(['thread', 'read', source])
        if (!matchesTurn(latest, source, cwd, turn.turn_id, 'failed') ||
            JSON.stringify(latest.pendingQuestions) !== JSON.stringify(state.pendingQuestions) ||
            !await earlierQuestions(latest, options) || !await options.current()) return 'codexhost-branch-stopped'
      }
      stage = 'send'
      if (resume && !await options.claimBranch()) return 'duplicate'
      const sent = await run(['thread', 'send', started.threadId, '--watch', 'false', '--message', message])
      if (sent?.threadId !== started.threadId || !sent.turnId || sent.turnId === started.turnId ||
          sent.harnessId !== 'codex') return 'codexhost-unconfirmed'
      readerTurn = sent.turnId
    }
    if (pending) return 'codexhost-started-with-questions'
    options.onHandoff?.(started.threadId, readerTurn)
    // 先登记归档回执。窗口导航失败不能改变交接结果，也不能重发任务。
    if (options.followHost) {
      try { await options.followHost(source, started.threadId) }
      catch { console.warn('[pirten-handoff]', source.slice(0, 8), 'codexhost-follow-unavailable') }
    }
    return 'codexhost-started'
  } catch (error) {
    return hostError(stage, error)
  }
}

// CodexHost's documented local client channel lets the owning app-server
// manage native goals and archive a loaded thread. Never move rollouts or run a
// competing server. Only accept a single live service for this Codex home.
async function localChannel(home, directory = path.join(os.homedir(), '.codexhost', 'client-hosts')) {
  const dir = await lstat(directory)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o022) throw new Error('host-directory')
  const services = []
  for (const name of await readdir(directory)) {
    if (!/^host-\d+-[0-9a-f-]+\.json$/.test(name)) continue
    try {
      const file = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > 4096 || info.uid !== process.getuid() || info.mode & 0o077) continue
        const host = JSON.parse(await file.readFile('utf8'))
        if (host.version !== 1 || host.owner !== 'service' || host.nativeCodexHome !== home ||
            !Number.isSafeInteger(host.pid) || host.pid <= 0 || !Number.isInteger(host.port) ||
            host.port < 1 || host.port > 65535 || !/^[a-f0-9]{64}$/.test(host.token) ||
            name !== 'host-' + host.pid + '-' + host.epoch + '.json') continue
        process.kill(host.pid, 0)
        services.push(host)
      } finally {
        await file.close()
      }
    } catch { /* Ignore stale or invalid service descriptors. */ }
  }
  if (services.length !== 1) throw new Error('host-unavailable')
  const { port, token } = services[0]

  // Local HTTP only. No redirect following, proxy, command-line credentials,
  // retries or logging of the service descriptor, request or response.
  return function call(method, params, timeout = 15000, maxBytes = 262144) {
    const body = JSON.stringify({method, params})
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error('host-rpc'))
      const req = request({ hostname: '127.0.0.1', port, method: 'POST', path: '/v1/rpc', agent: false,
        signal: AbortSignal.timeout(timeout), headers: { authorization: 'Bearer ' + token,
          'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
        let data = ''
        res.setEncoding('utf8')
        res.on('error', fail)
        res.on('data', chunk => {
          data += chunk
          if (data.length > maxBytes) { res.destroy(); fail() }
        })
        res.on('end', () => {
          try {
            const reply = JSON.parse(data)
            if (res.statusCode !== 200 || reply.error || !Object.hasOwn(reply, 'result')) return fail()
            resolve(reply.result)
          } catch { fail() }
        })
      })
      req.on('error', fail)
      req.end(body)
    })
  }
}

export async function archiveChannel(home, directory) {
  const call = await localChannel(home, directory)
  async function rpc(method, threadId, fields = {}) {
    if (!sessionId.test(threadId)) throw new Error('host-id')
    return call(method, {threadId, ...fields})
  }
  async function goalRequest(threadId, fields) {
    const reply = await rpc('codexhost/thread/goal', threadId, fields)
    if (reply?.goal === null && fields.action === 'get') return null
    const goal = reply?.goal
    if (goal?.threadId !== threadId || typeof goal.objective !== 'string' || !goal.objective.trim() ||
        typeof goal.status !== 'string') throw new Error('host-goal')
    return { objective: goal.objective, status: goal.status }
  }
  return {
    getGoal: id => goalRequest(id, { action: 'get' }),
    createGoal: (id, objective) => goalRequest(id, { action: 'create', objective }),
    async queueEmpty(id) {
      const result = await rpc('thread/queue/list', id)
      return Array.isArray(result?.data) && result.data.length === 0
    },
    archive: id => rpc('thread/archive', id),
    confirmed: async id => (await rpc('codexhost/thread/archive/confirm', id))?.confirmed === true
  }
}

// 固定扩展名和方法。常驻插件只写短时跳转通知，安装操作由安装器显式调用。
export const followId = 'pirten-follow-handoff'
export async function followChannel(home, directory) {
  const call = await localChannel(home, directory)
  const id = followId
  const prefix = 'codexhost/extensions/'
  return {
    get: () => call(prefix+'settings/get', {id}, 2000),
    set: (expectedSettingsRevision, values) => call(prefix+'settings/set', {id, expectedSettingsRevision, values}, 2000),
    list: () => call(prefix+'list', {}, 15000, 16*1024*1024),
    install: localDir => call(prefix+'install', {source:{type:'localDir',localDir}, starRepository:false}),
    enable: expectedRevision => call(prefix+'enable', {id,expectedRevision})
  }
}

export async function followHandoff(home, source, reader, active, connect = followChannel) {
  if (!sessionId.test(source) || !sessionId.test(reader) || source === reader || !active()) return
  const at = Date.now()
  const client = await connect(home)
  // 多个项目同时交接时合并短时通知，修订冲突只重读一次。不会重发接续消息。
  for (let attempt = 0; attempt < 2; attempt++) {
    const {settingsRevision, values} = await client.get()
    if (!active() || Date.now()-at > 10000) return
    const moves = []
    if (Array.isArray(values?.moves)) {
      for (const move of values.moves.slice(-8)) {
        if (sessionId.test(move?.source) && sessionId.test(move.reader) && Number.isSafeInteger(move.at) &&
            move.at >= Date.now()-15000 && move.at <= Date.now() && move.source !== source) {
          moves.push({source:move.source, reader:move.reader, at:move.at})
        }
        if (move?.source === source && move.reader === reader) return
      }
    }
    try {
      await client.set(settingsRevision, {moves:[...moves.slice(-7),{source,reader,at}]})
      console.info('[pirten-handoff]', source.slice(0,8), 'codexhost-follow-notified')
      return
    } catch (error) {
      if (attempt) throw error
    }
  }
}

// Only a native goal turn (or a goal activated within the failed turn)
// can account for Codex changing an active goal to blocked on HTTP 400.
// The live Host supplies the objective. Never parse it out of a message.
export async function sourceGoal(home, id, evidence, enabled, connect = archiveChannel) {
  const goalTurn = evidence.triggered || evidence.updated
  if (!enabled) return goalTurn ? false : null
  try {
    const client = await connect(home)
    const goal = await client.getGoal(id)
    if (!goal || goal.status === 'complete') return goalTurn ? false : null
    if (evidence.objective && goal.objective !== evidence.objective) return false
    const interrupted = goal.status === 'blocked' && goalTurn && evidence.status === 'active'
    if (goal.status !== 'active' && !interrupted) return false
    if (!await client.queueEmpty(id)) return false
    return { objective: goal.objective, status: goal.status }
  } catch {
    // Older Hosts without the goal RPC can still handle ordinary sessions.
    return goalTurn || evidence.status ? false : null
  }
}

async function sourceUnchanged(snapshot, ticket, active, run, client) {
  if (!snapshot || !active()) return false
  const {source,cwd,sourceTurn} = ticket
  const {file,info} = snapshot
  if (!ticket.goal && (ticket.runningCommands?.length || ticket.hostSettingsDigest) && await client.getGoal(source) !== null) return false
  const original = await run(['thread', 'read', source])
  if (!sameTurn(original, source, cwd, sourceTurn, 'failed') || !await client.queueEmpty(source)) return false
  if (ticket.goal) {
    const current = await client.getGoal(source)
    if (current?.status !== ticket.goal.status || current.objective !== ticket.goal.objective) return false
  } else if (ticket.claimArchive && (!active() || !await ticket.claimArchive())) {
    return false
  }
  const latest = await lstat(file)
  return latest.isFile() && latest.ino === info.ino && latest.dev === info.dev &&
    latest.size === info.size && latest.mtimeMs === info.mtimeMs && active()
}

// Only the reader turn that acknowledged the complete brief may receive a
// goal. Let it finish before creating the goal, which starts a turn itself.
async function goalReady(ticket, active, run) {
  const {reader,readerTurn,cwd} = ticket
  const deadline = Date.now() + 90000
  while (active() && Date.now() < deadline) {
    const next = await run(['thread', 'wait', reader, '--timeout-ms', '15000'])
    if (next.timedOut && sameTurn(next,reader,cwd,readerTurn,'running')) continue
    return !next.timedOut && sameTurn(next,reader,cwd,readerTurn,'completed') && active()
  }
  return false
}

export async function finishHandoff(home, ticket, active, run = runHost, connect = archiveChannel) {
  if (!ticket.goal) return archiveOriginal(home,ticket,active,run,connect)
  const {source,reader,goal} = ticket
  const stopped = 'codexhost-goal-stopped'
  const unknown = 'codexhost-goal-unconfirmed'
  const restored = 'codexhost-goal-restored'
  let submitted = false
  try {
    if (!active() || !sessionId.test(source) || !sessionId.test(reader) || source === reader ||
        !ticket.sourceTurn || !ticket.readerTurn || !path.isAbsolute(ticket.cwd) ||
        !await goalReady(ticket,active,run)) return stopped
    const client = await connect(home)
    const snapshot = await sourceSnapshot(home,ticket,active)
    if (!await sourceUnchanged(snapshot,ticket,active,run,client) || !await client.queueEmpty(reader) ||
        await client.getGoal(reader) !== null) return stopped
    const next = await run(['thread','read',reader])
    if (!sameTurn(next,reader,ticket.cwd,ticket.readerTurn,'completed') || !active()) return stopped
    submitted = true
    const created = await client.createGoal(reader,goal.objective)
    if (created?.objective !== goal.objective) return unknown
    const current = await client.getGoal(reader)
    if (current?.objective !== goal.objective || !['active','complete'].includes(current.status)) return unknown
    if (!ticket.archive || !active()) return restored
    return await archiveOriginal(home,ticket,active,run,()=>client)
  } catch {
    return submitted ? unknown : stopped
  }
}

// 等待用户输入的临时目录占位程序不会自行退出。只识别无其他工作的固定形态，
// 不以时长、进程名、CPU 或 in_use 单独判断构建、模拟器等后台任务可以结束。
function temporaryHolder(input) {
  if (typeof input!=='string' || (input.match(/tools\.exec_command\(/g)||[]).length!==1) return false
  const script=input.match(/tools\.exec_command\(\{\s*cmd:\s*\x60(?:exec 2>&1\n)?python3 -u (?:-B )?-c '\n([^\x60]+)\n'\x60,\s*tty:\s*true\s*[,}]/)?.[1]
  if (!script) return false
  const lines=script.trim().split('\n').map(line=>line.trim()).filter(Boolean)
  const imports=lines.shift()
  if (imports==='import sys,signal,tempfile') {
    if (lines.shift()!=='def end(*_):raise SystemExit(130)' ||
        lines.shift()!=='for s in (signal.SIGINT,signal.SIGTERM,signal.SIGHUP):signal.signal(s,end)') return false
  } else if (!/^import tempfile(?:,\s*signal)?$/.test(imports)) return false
  else if (lines[0]==='def end(sig,frame): raise SystemExit(sig)' &&
      lines[1]==='for sig in (signal.SIGINT,signal.SIGHUP,signal.SIGTERM): signal.signal(sig,end)') lines.splice(0,2)
  const match=lines[0]?.match(/^with tempfile\.TemporaryDirectory\(prefix="([\w.-]{1,64})",\s*dir="\/private\/tmp"\) as (\w+):$/)
  if (!match) return false
  if (lines.length===3 && lines[1]==='print("output="+'+match[2]+')' && lines[2]==='input()') return 'output=/private/tmp/'+match[1]
  // 另一种占位脚本直接输出目录并等待 finish。只认完整脚本，不执行其中的代码。
  return imports==='import sys,signal,tempfile' && lines.length===5 && lines[1]==='print('+match[2]+')' &&
    lines[2]==='for line in sys.stdin:' && lines[3]==='if line.strip()=="finish":break' &&
    lines[4]==='print("已清理本轮临时目录")' && '/private/tmp/'+match[1]
}

export async function onlyIdleHolders(home,file,pending) {
  const calls=new Map(), holders=new Set(), idle=new Set()
  for await (const line of threadLines(home,file)) {
    if (!line.trim()) continue
    const {type,payload:p}=JSON.parse(line)
    if (type==='session_meta') {calls.clear();holders.clear();idle.clear()}
    if (type==='response_item' && p.type==='custom_tool_call' && p.name==='exec' && p.call_id) {
      const prefix=temporaryHolder(p.input)
      if (prefix) calls.set(p.call_id,prefix)
    }
    if (type==='response_item' && p.type==='custom_tool_call_output' && calls.has(p.call_id) && Array.isArray(p.output)) {
      for (const part of p.output) {
        if (part.type!=='input_text' || !part.text?.startsWith('{')) continue
        const value=JSON.parse(part.text)
        const base=calls.get(p.call_id)
        if (Number.isSafeInteger(value.session_id) && value.output?.startsWith(base) &&
            /^[a-z0-9_]{8}$/.test(value.output.trim().slice(base.length))) {
          holders.add(String(value.session_id))
        }
      }
      calls.delete(p.call_id)
    }
    if (type!=='world_state') continue
    if (p.full) idle.clear()
    for (const [key,state] of Object.entries(p.state?.command_sessions?.sessions || {})) {
      if (state?.status==='Running' && state.in_use===false && String(state.session_id)===key) idle.add(key)
      else idle.delete(key)
    }
  }
  return pending.size>0 && [...pending].every(key=>holders.has(key) && idle.has(key))
}

// 中间接续会话可能已归档。逐跳核对本地收据和 CodexHost 的原生引用，
// 只从最后一条接手会话成功完成、没有队列、目标、问题和后台任务时开始计时。
async function idleHostReader(home,ticket,run,connect) {
  const seen=new Set([ticket.source])
  let parent=ticket.source, id=ticket.reader
  for (let hop=0;hop<12 && sessionId.test(id) && !seen.has(id);hop++) {
    seen.add(id)
    const state=await run(['thread','read',id])
    if (!state.refs?.includes('codex://threads/'+parent) || !state.turn?.turnId ||
        !sameTurn(state,id,ticket.cwd,hop ? state.turn.turnId : ticket.readerTurn,state.status)) return
    if (state.status==='failed') {
      if (await findRollout(home,id,'codexhost')) return
      const name=path.join(home,'pirten-handoff',id,'launch.lock')
      const info=await lstat(name)
      if (!info.isFile() || info.size>512 || (info.mode&0o077) || info.uid!==process.getuid()) return
      const receipt=JSON.parse(await readFile(name,'utf8'))
      if (!/^[a-f0-9]{64}$/.test(receipt.digest)) return
      parent=id
      id=receipt.reader
      continue
    }
    if (state.status!=='completed') return
    const file=await findRollout(home,id,'codexhost')
    if (!file) return
    const before=await lstat(file)
    let done,meta,commands=new Set()
    const sessions=new Set()
    for await (const line of threadLines(home,file)) {
      if (!line.trim()) continue
      const {type,payload:p}=JSON.parse(line)
      if (type==='session_meta') {meta=p;commands.clear();sessions.clear();done=false}
      // 末次工具有时在最后一个 command_sessions 提示之后才启动。
      if (type==='world_state') {
        if (p.full) sessions.clear()
        for (const [key,value] of Object.entries(p.state?.command_sessions?.sessions || {})) {
          if (value===null || value?.status==='Exited') {sessions.delete(key);commands.delete(key)}
          else sessions.add(key)
        }
      }
      if (type==='response_item' && p.role==='developer') {
        for (const item of p.content || []) if (item.text?.startsWith('<command_sessions>')) commands=commandSessions(item.text)
      }
      if (type==='event_msg' && p.type==='item_completed' && p.item?.type==='CommandExecution' &&
          commandExited(p.item)) {
        commands.delete(String(p.item.process_id))
        sessions.delete(String(p.item.process_id))
      }
      if (type==='event_msg' && ['task_started','turn_aborted','task_complete'].includes(p.type)) {
        done=p.type==='task_complete' && !p.error && p.turn_id===state.turn.turnId
      }
    }
    if (meta?.id!==id || meta.originator!=='codexhost_identity_reader' || meta.cwd!==ticket.cwd || !done || commands.size || sessions.size) return
    const client=await connect(home)
    if (!await client.queueEmpty(id) || await client.getGoal(id)!==null) return
    const after=await lstat(file)
    if (before.isFile() && before.ino===after.ino && before.mtimeMs===after.mtimeMs && before.size===after.size) {
      return [id,state.turn.turnId,after.ino,after.mtimeMs,after.size].join('/')
    }
  }
}

function hostIdleTimer(home,ticket,run,connect,now) {
  let key,since,checkAt=0,checked,eligible,reported
  return {
    async ready(file,info) {
      const at=now()
      if (at<checkAt || !ticket.allowIdleClose()) return false
      checkAt=at+30000
      let current
      try {
        if (checked!==info.size) {
          const remaining=await commandExitState(file,ticket,info,true)
          eligible=remaining instanceof Set && await onlyIdleHolders(home,file,remaining)
          checked=info.size
        }
        if (eligible) current=await idleHostReader(home,ticket,run,connect)
      } catch { /* 无法确认时继续等待正常退出。 */ }
      const status=eligible && (current?'archive-idle-countdown':'archive-waiting-reader')
      if (status && status!==reported) {
        reported=status
        await ticket.onArchiveWait?.(status)
      }
      if (!current || current!==key) {key=current;since=now();return false}
      return at-since>=300000
    },
    async confirm() {return key && ticket.allowIdleClose() && key===await idleHostReader(home,ticket,run,connect)}
  }
}

export async function archiveOriginal(home, ticket, active, run = runHost, connect = archiveChannel, now = Date.now) {
  const { source, sourceTurn, reader, readerTurn, cwd } = ticket
  let submitted = false
  try {
    if (!active() || !sessionId.test(source) || !sessionId.test(reader) || source === reader ||
        !sourceTurn || !readerTurn || !path.isAbsolute(cwd)) return 'archive-skipped'
    // 只有已经核对过接手轮次并保存了收据的普通对话可以恢复等待。
    // 等待期间，接手对话本身可能又已完成下一次接续。
    if (!ticket.verifiedReader || ticket.goal || !ticket.claimArchive || !ticket.runningCommands?.length) {
      const expected = ticket.goal ? await confirmedGoalTurn(home, ticket, active) : readerTurn
      if (!expected || !active()) return 'archive-skipped'
      const next = await run(['thread', 'read', reader])
      if (!['running', 'completed'].includes(next.status) ||
          !sameTurn(next, reader, cwd, expected, next.status)) return 'archive-skipped'
    }
    // 后台命令可能持续很久，结束后再连接当前的 CodexHost。
    const idle = ticket.allowIdleClose && !ticket.goal && ticket.claimArchive && ticket.runningCommands?.length
      ? hostIdleTimer(home,ticket,run,connect,now) : null
    const snapshot = await sourceSnapshot(home,ticket,active,true,idle?.ready)
    if (!snapshot || !active() || (snapshot.pending && !await idle?.confirm())) return 'archive-skipped'
    const client = await connect(home)
    if (!await sourceUnchanged(snapshot,ticket,active,run,client)) return 'archive-skipped'
    if (ticket.goal) {
      const current = await client.getGoal(reader)
      if (current?.objective !== ticket.goal.objective || !['active','complete'].includes(current.status) ||
          !active() || !ticket.archive) return 'archive-skipped'
    }
    submitted = true
    await client.archive(source)
    return await client.confirmed(source) ? 'codexhost-archived' : 'archive-unconfirmed'
  } catch {
    return submitted ? 'archive-unconfirmed' : 'archive-skipped'
  }
}
