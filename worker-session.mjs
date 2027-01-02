import { stat } from 'node:fs/promises'
import { appServer, threadId } from './successor.mjs'
import { codexBinaries, macBinaries } from './launch.mjs'
import { candidate, findRollout, handoffError, historyChain, linesOf, samePath, unsafeFailure } from './handoff.mjs'
import { indexResponse, mergeResponse, summarize, userInput } from './review.mjs'
import { scanLog, usageArchives } from './logs.mjs'
import { readMeterRows } from './usage.mjs'

export async function connect(home, binaries = process.platform === 'darwin' ? macBinaries : codexBinaries) {
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  delete env.CODEX_THREAD_ID
  delete env.CODEX_APP_TOOLS_PIPE_PATH
  for await (const command of binaries('cli')) {
    const server = appServer(command, env, 30_000)
    try {
      await server.call('initialize', {clientInfo: {name:'pirten_guard', title:'Pirten百轮守护', version:'1'},
        capabilities:{experimentalApi:true, requestAttestation:false}})
      server.notify('initialized', {})
      return server
    } catch { await server.close(1000) }
  }
  throw new Error('codex-unavailable')
}

export const permission = job => job.write ? ':workspace' : ':read-only'

function verify(response, job, parent, expected) {
  const {thread, sandbox} = response
  if (!threadId.test(thread?.id) || (expected && expected !== thread.id) || thread.id !== thread.sessionId ||
      thread.originator !== 'pirten_guard' || thread.canAcceptDirectInput !== true ||
      thread.threadSource !== (parent ? 'pirten_worker' : 'pirten_manager') ||
      (parent && (thread.attachedToThreadId !== parent || thread.forkedFromId !== parent || thread.id === parent)) ||
      response.model !== job.model || response.modelProvider !== 'magpie' || !samePath(response.cwd, job.cwd) ||
      !samePath(thread.cwd, job.cwd) || response.approvalPolicy !== 'never' ||
      sandbox?.type !== (job.write ? 'workspaceWrite' : 'readOnly') || sandbox.networkAccess !== false ||
      sandbox.writableRoots?.length || response.runtimeWorkspaceRoots?.some(root => !samePath(root, job.cwd))) {
    throw new Error('worker-profile')
  }
  return thread
}

// A manager contains a developer instruction only. Never fork a user's conversation or a sibling.
export class Sessions {
  constructor(server) {
    this.server = server
    this.managers = new Map()
  }

  async settings(job) {
    const {config} = await this.server.call('config/read', {cwd:job.cwd, includeLayers:false})
    // Do not expose the dispatch tools (or other external MCP servers) to a worker.
    const overrides = {'features.multi_agent':false, 'web_search':'disabled'}
    if (process.platform === 'win32') {
      // A loopback proxy in a sandboxed command can force Windows firewall
      // setup before the command runs. Only filter the environment of worker commands.
      const exclude = config.shell_environment_policy?.exclude ?? []
      overrides['shell_environment_policy.exclude'] = [...new Set([...exclude,
        'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])]
    }
    for (const name of Object.keys(config.mcp_servers || {})) {
      if (!/^[\w-]+$/.test(name)) throw new Error('worker-profile')
      overrides['mcp_servers.' + name + '.enabled'] = false
    }
    return {modelProvider:'magpie', model:job.model, cwd:job.cwd, approvalPolicy:'never',
      permissions:permission(job), config:overrides}
  }

  async manager(job, options) {
    const response = await this.server.call('thread/start', {...options, allowProviderModelFallback:false,
      threadSource:'pirten_manager'})
    const thread = verify(response, job)
    await this.server.call('thread/inject_items', {threadId:thread.id, items:[{
      type:'message', role:'developer', content:[{type:'input_text', text:
        '你是 Pirten 百轮守护分派的独立 Codex 编程助手。先阅读工作目录适用的 AGENTS.md，遵守任务范围和最新修正。' +
        '只在分派目录内工作，未经明确授权不得修改文件。不得继续派遣、对外发送消息、推送或部署。' +
        '向主代理报告进度，最后明确结果、验证和遗留事项。如果必须等主代理作决定，先完成其他可做的工作，' +
        '用“【请主代理确认】”开头的最终回复说明问题、选项和已完成的工作，停下等待答复。'}]
    }]})
    return thread.id
  }

  async create(job) {
    const options = await this.settings(job)
    const key = JSON.stringify([job.cwd, job.model, job.write])
    if (!this.managers.has(key)) this.managers.set(key, this.manager(job, options))
    let parent
    try { parent = await this.managers.get(key) }
    catch (error) { this.managers.delete(key); throw error }
    const response = await this.server.call('thread/fork', {...options, threadId:parent,
      attachToSource:true, threadSource:'pirten_worker'})
    const thread = verify(response, job, parent)
    if (thread.turns.length || thread.status.type !== 'idle') throw new Error('worker-not-empty')
    return {thread:thread.id, parent}
  }

  async restore(job) {
    const response = await this.server.call('thread/resume', {...await this.settings(job), threadId:job.thread})
    return verify(response, job, job.parent, job.thread)
  }
}

export async function logPosition(file) {
  try {
    const {ino, size} = await stat(file)
    return {ino, size}
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return {size:0}
  }
}

function recordUsage(log, job, record) {
  if (record.session !== job.thread || record.agent !== 'pirten_guard') return
  const row = record.kind === 'pirten_worker' ? {...record, kind:undefined} : record
  if (row.kind && row.kind !== 'compact') return
  if (row.provider !== 'pirten' || row.stop === 'completed') indexResponse(log.index, row)
  if (Date.parse(row.t) >= job.started) log.last = row
}

async function archivedUsage(file, job, previous) {
  const names = await usageArchives(file)
  if (previous && names.length === previous.versions.size && names.every(name => previous.versions.has(name)) &&
      await unchanged(previous.versions)) return previous
  const archive = {index:new Map(), versions:new Map()}
  for (const name of names) {
    // A damaged gzip can yield valid-looking rows before its checksum fails.
    // Apply the file only after the entire scan succeeds.
    const part = {index:new Map()}
    try {
      archive.versions.set(name, await stat(name))
      await scanLog(name, row => recordUsage(part, job, row))
    } catch (error) {
      if (!['ENOENT','Z_DATA_ERROR','Z_BUF_ERROR'].includes(error.code)) throw error
      continue
    }
    for (const [id, entry] of part.index) mergeResponse(archive.index, id, entry)
    if (part.last) archive.last = part.last
  }
  return archive
}

async function workerUsage(file, job, previous) {
  const log = {index:new Map(previous?.index), last:previous?.last}
  const reset = () => {
    log.index.clear()
    log.last = undefined
  }
  try {
    log.cursor = await readMeterRows(file, previous?.cursor, reset, row => recordUsage(log, job, row),
      {from:job.cursor, maxBytes:Infinity})
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    reset()
  }
  // The durable cursor has no inode when the worker started in the gap
  // between rotating the old log and opening the next one.
  const start = job.cursor ?? previous?.cursor
  if (previous?.archive || (start && (!log.cursor || start.ino !== log.cursor.ino || start.size > log.cursor.size))) {
    log.archive = await archivedUsage(file, job, previous?.archive)
  }
  return log
}

// Keep the evidence needed to rejoin late gateway rows, never message bodies,
// tool arguments or tool output. Every response_item still clears completion.
function evidence({type, payload, timestamp}) {
  if (type === 'session_meta') {
    const {id, session_id, originator, thread_source, model_provider, source, forked_from_id, history_base} = payload
    return {type, payload:{id, session_id, originator, thread_source, model_provider, source, forked_from_id, history_base}}
  }
  if (type === 'response_item') {
    const item = {type:payload.type, role:payload.role, call_id:payload.call_id}
    if (item.type === 'message' && item.role === 'user') item.inputEvidence = userInput(payload.content)
    if (item.type === 'additional_tools' && Array.isArray(payload.tools)) {
      item.tools = payload.tools.map(tool => ({name:tool?.name}))
    }
    return {type, payload:item}
  }
  if (type === 'token_usage_record') {
    const {thread_id, session_id, turn_id, response_id, model} = payload
    return {type, payload:{thread_id, session_id, turn_id, response_id, model}}
  }
  if (type === 'event_msg' && ['task_started','task_complete','turn_aborted'].includes(payload.type)) {
    const {type:event, turn_id, error} = payload
    return {type, timestamp, payload:{type:event, turn_id, error}}
  }
}

async function unchanged(versions) {
  const matches = await Promise.all(Array.from(versions, async ([file, before]) => {
    const now = await stat(file).catch(() => undefined)
    return now && now.ino === before.ino && now.mtimeMs === before.mtimeMs && now.size === before.size &&
      (before.ctimeMs == null || now.ctimeMs === before.ctimeMs)
  }))
  return matches.every(Boolean)
}

async function workerHistory(home, file, previous) {
  let reuse = previous?.file === file && await unchanged(previous.bases)
  const added = []
  const cursor = await readMeterRows(file, reuse ? previous.cursor : undefined, () => { reuse = false }, event => {
    const record = evidence(event)
    if (record) added.push(record)
  }, {maxBytes:Infinity, strict:true})
  if (reuse) return {...previous, cursor, records:previous.records.concat(added)}

  const records = [], bases = new Map()
  const chain = await historyChain(home, file)
  for (const segment of chain?.slice(0, -1) || []) {
    bases.set(segment.file, await stat(segment.file))
    for await (const line of linesOf(segment)) {
      if (!line.trim()) continue
      const record = evidence(JSON.parse(line))
      if (record) records.push(record)
    }
  }
  // An unavailable manager can become readable on the following poll.
  return {file:chain && file, cursor, bases, records:records.concat(added)}
}

// Count only this worker's confirmed Responses calls. Missing/rotated data is never approval to retry.
export async function measure(home, usage, job, cache) {
  const key = JSON.stringify([home, usage, job.thread, job.parent, job.turn, job.started, job.model,
    job.cursor, job.firstRequest])
  const sameTurn = cache?.key === key
  // A new dated directory or rewind branch also invalidates the snapshot.
  // Never cache a failure decision: its 60-second window must be rechecked.
  if (sameTurn && cache.result && await unchanged(cache.versions)) return structuredClone(cache.result)
  const versions = cache && new Map()
  const file = await findRollout(home, job.thread, undefined, versions)
  if (!file) return
  const [log, history] = await Promise.all([
    workerUsage(usage, job, sameTurn ? cache.log : undefined),
    workerHistory(home, file, sameTurn ? cache.history : undefined)
  ])
  // Archived replies can prove counts. A refusal needs current evidence.
  const index = log.archive ? new Map(log.index) : log.index
  if (log.archive) {
    for (const [id, entry] of log.archive.index) mergeResponse(index, id, entry)
  }
  const last = log.last ?? (log.archive?.last?.status === 200 ? log.archive.last : undefined)
  const observation = {worker:true, firstRequest:job.firstRequest}
  const provider = job.model.split('/')[0]
  let own = false, failed = false, finished, terminalTurn
  async function* events() {
    // Codex stores a fork's initial AGENTS.md in its blank manager. Follow only
    // the referenced prefix, never the manager's subsequent messages or usage.
    let manager = false, preamble, definitions
    for (const event of history.records) {
      const item = event.payload
      if (event.type === 'session_meta') {
        manager = item?.id === job.parent && item.session_id === job.parent &&
          item.originator === 'pirten_guard' && item.thread_source === 'pirten_manager' &&
          item.model_provider === 'magpie'
        own = item?.id === job.thread && item.session_id === job.thread &&
          item.originator === 'pirten_guard' && item.thread_source === 'pirten_worker'
        if (own && item.forked_from_id === job.parent && item.history_base?.thread_id === job.parent) {
          if (definitions) yield definitions
          if (preamble) yield preamble
        }
        preamble = definitions = undefined
      }
      if (manager && event.type === 'response_item' && item.type === 'additional_tools') definitions = event
      if (manager && event.type === 'response_item' && item.type === 'message' && item.role === 'user') {
        preamble ??= event
      }
      if (!own) continue
      if (event.type === 'event_msg' && item.type === 'turn_aborted') terminalTurn = item.turn_id
      if (event.type === 'event_msg' && item.type === 'task_complete') {
        terminalTurn = item.turn_id
        finished = item.turn_id === job.turn && !item.error ? Date.parse(event.timestamp) : undefined
        const description = typeof item.error === 'string' ? item.error : item.error?.message
        failed = item.turn_id === job.turn && Boolean(item.error) && !unsafeFailure(description) &&
          !/(?:unexpected status|HTTP)\s+(?!400\b)\d{3}\b/i.test(description || '')
      }
      yield event
    }
  }
  await summarize(events(), job.thread, index, observation)
  const stats = observation.byProvider?.[provider]
  if (stats) stats.firstTurnReplies ??= 0
  const confirmed = !observation.unmatchedReplies && !observation.missingResponseIds
  const request = last && candidate(last, Date.now(), provider, true)
  const limit = failed && observation.state === 'error' && request?.model === job.model &&
    request.startedAt >= job.started &&
    !unsafeFailure([last.err,last.err_code,last.err_type].join(' ')) && handoffError(last.err, last.kind)
  const latest = index.get(last?.response_id)
  const review = confirmed && stats && observation.state === 'completed' && observation.provider === provider &&
    latest?.provider === provider && latest.model === job.model && Number.isFinite(finished)
    ? {thread:job.thread, parent:job.parent, turn:job.turn, provider, finished, direct:true,
        replyLimit:latest.replyLimit, ...stats} : undefined
  const result = {review, limit:Boolean(limit), trigger:request?.trigger, compact:request?.compact,
    counts:stats && {...stats, confirmed,
      met:confirmed && !stats.missingQuestions && !stats.missingReplies && stats.tools && stats.pair}}
  if (cache) {
    versions.set(file, history.cursor)
    for (const [name, version] of history.bases) versions.set(name, version)
    if (log.cursor) versions.set(usage, log.cursor)
    // Completion is a hint to check the local Codex server even if the
    // gateway failed before issuing a response ID. It never grants a retry.
    if (!['completed','error','aborted'].includes(observation.state)) terminalTurn = undefined
    Object.assign(cache, {key, log, history, versions, terminalTurn, result:undefined})
    if (history.file && log.cursor && !log.archive && !failed && last?.status === 200) cache.result = structuredClone(result)
  }
  return result
}
