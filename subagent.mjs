// A rejected child may have exhausted its context. Ask the root or its
// successor to delegate the interrupted task to a fresh child.
// No keyboard input. A plugin-owned background continuation may reopen its
// own queue after its standalone server exits.
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { childNotice, findRollout, handoffTag, isLocalCodexUsage, isModelRoute, isResponsesEndpoint, limitType,
  sharedCallLimit, supportedModelProvider, threadLines, threadSurface, unsafeFailure, userText } from './handoff.mjs'
import { appServer, handoffStarted, openDesktopThread } from './successor.mjs'
import { indexedThreads, parentOf, recentChildren } from './threads.mjs'
import { scanLog, usageArchives } from './logs.mjs'
import { continuation, defaultChildPrompt, inScope, renderTemplate } from './config.mjs'
import { notifyHostParent } from './codexhost.mjs'
import { notifyBelayParent } from './belay.mjs'

const threadId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const reviewPrompt = /^review [0-9a-f]{40}(?:[0-9a-f]{24})?，仓库「/
const folder = home => path.join(home, 'pirten-handoff', 'children')
const recordFile = (home, child) => path.join(folder(home), child + '.json')
const briefFile = (home, child) => path.join(folder(home), child + '.brief.json')
// Waiting sends nothing, so a long parent turn or a slow continuation is fine.
const patience = 30 * 60_000
// A working job keeps its records fresh. A PID can be reused, so a claim left
// untouched this long holds nothing.
const expiry = 10 * 60_000
// Records in these states still have something to send or to see through.
const unfinished = new Set(['pending', 'queued'])

export function childCandidate(row, now, provider, maxAge = 60_000, includeGuard = false, mac) {
  if (mac && unsafeFailure([row?.err,row?.err_type,row?.err_code].join(' '))) return
  if (!provider || row?.kind !== 'collab_spawn' || row.err_type === 'agent_canceled' ||
      !isLocalCodexUsage(row,mac?.target ?? {includeGuard},mac?.desktop && includeGuard) || row.provider !== provider || row.status !== 400 ||
      row.upstream_status !== 400 || !isResponsesEndpoint(row.ep)) return
  const model = row.req || (row.model && provider + '/' + row.model)
  if (!isModelRoute(model) && !(mac?.desktop && typeof model==='string' && /^[\w.-]+$/.test(model))) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < startedAt || Math.abs(now - ended) > maxAge) return
  // The usage row only names the root conversation, not the subagent thread.
  const trigger = limitType(row.err)
  return {id: row.session, provider, model, startedAt, ended, child: true, ...(trigger && {trigger}),
    ...(sharedCallLimit(row.err) && {sharedLimit: true}),
    ...(mac ? {target:mac.target,desktopOnly:!isModelRoute(model) || row.agent==='pirten_guard'} : {})}
}

function clip(text, max) {
  if (text.length <= max) return text
  let head = max / 2, tail = text.length - max / 2
  if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--
  if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++
  return text.slice(0, head) + '\n…中间内容已省略…\n' + text.slice(tail)
}

// Who a thread is: the session_meta of its own file.
async function ownMeta(file) {
  const input = createReadStream(file)
  try {
    for await (const line of createInterface({input, crlfDelay: Infinity})) {
      try {
        const record = JSON.parse(line)
        if (record.type === 'session_meta') return record.payload
      } catch { /* half written */ }
    }
  } finally { input.destroy() }
}

// One pass over a thread's history, keeping only what the decisions need. A
// rewound or forked thread keeps its earlier records in other files. Those come
// first and may be a parent's.
async function scan(home, file) {
  const seen = {meta: await ownMeta(file), spawns: [], users: [], progress: [], files: new Set(), replies: 0}
  const replies = new Set()
  for await (const line of threadLines(home, file)) {
    let record
    try { record = JSON.parse(line) } catch { continue }
    const item = record.payload
    const at = Date.parse(record.timestamp)
    if (record.type === 'turn_context') seen.turn = item
    else if (record.type === 'token_usage_record') {
      if (item.thread_id === seen.meta?.id) {
        seen.lastReply = item
        if (item.response_id) replies.add(item.response_id)
      }
    } else if (record.type === 'event_msg') {
      if (item.type === 'thread_settings_applied' && item.thread_id === seen.meta?.id) seen.applied = item.thread_settings
      if (item.type === 'task_started') {
        seen.running = item.turn_id
        seen.aborted = false
      }
      if (item.type === 'turn_aborted') {
        seen.running = seen.end = undefined
        seen.aborted = true
      }
      if (item.type === 'task_complete') {
        seen.running = undefined
        seen.aborted = false
        const message = item.error?.message
        seen.end = {at, error: Boolean(item.error), turn: item.turn_id, trigger: limitType(message),
          sharedLimit: sharedCallLimit(message), unsafe: unsafeFailure(message)}
      }
      const done = item.type === 'item_completed' && item.item
      if (done?.type === 'CollabAgentToolCall' && done.tool === 'spawn_agent') {
        for (const child of done.receiver_thread_ids || []) seen.spawns.push(child)
      }
      if (done?.type === 'SubAgentActivity' && done.kind === 'started') seen.spawns.push(done.agent_thread_id)
      if (done?.type === 'FileChange' && done.status === 'completed') {
        for (const name of Object.keys(done.changes || {})) seen.files.add(name)
      }
      if (done?.type === 'CommandExecution' && Number.isInteger(done.exit_code)) {
        seen.lastCommand = {exitCode: done.exit_code, at: record.timestamp}
      }
    } else if (record.type === 'response_item') {
      // A multi-agent v2 child starts with a copy of its parent's history. Its
      // own work begins with the task sent to it, whose text is sealed.
      const own = seen.meta?.source?.subagent?.thread_spawn?.agent_path
      if (item.type === 'agent_message' && own && item.recipient === own) {
        seen.users = []
        seen.progress = []
        seen.sealed = true
      }
      if (item.type === 'message' && item.role === 'user') {
        const text = userText(item)
        if (text) seen.users.push({text, at})
      }
      if (item.type === 'message' && item.role === 'assistant') {
        const text = (item.content || []).map(part => part.text || '').join('\n').trim()
        if (text) seen.progress.push(clip(text, 2000))
      }
    }
  }
  seen.replies = replies.size
  return seen
}

async function open(home, id) {
  if (!threadId.test(id)) return
  const file = await findRollout(home,id,'desktop')
  if (file) return scan(home, file)
}

// Siblings share the root session, even when they use another supplier. Only
// the destination's own response ID identifies the provider behind a group.
async function parentProvider(usage, reply) {
  const providers = new Set()
  for (const file of [usage, ...(await usageArchives(usage)).reverse()]) {
    await scanLog(file, row => {
      if (row?.response_id !== reply.response_id || row.session !== reply.thread_id || row.kind ||
          row.status !== 200 || (row.upstream_status != null && row.upstream_status !== 200) ||
          !isLocalCodexUsage(row, row.agent === 'belay' ? 'belay' : {includeGuard: true}) ||
          !['/v1/responses', '/backend-api/codex/responses'].includes(row.ep?.split(' → ')[0])) return
      const model = row.req || row.provider + '/' + row.model
      if (model === reply.model || (!row.req && row.model === reply.model)) providers.add(row.provider)
    })
    if (providers.size) break
  }
  if (providers.size === 1) return providers.values().next().value
}

function parentAccess(usage, allowed) {
  // Cache the lookup only within this delivery. Recheck the live selection
  // on every attempt, including a recovered queue or a different successor.
  let previous, provider
  return async seen => {
    const reply = seen?.lastReply
    if (!usage || !reply?.response_id || !reply.model || reply.thread_id !== seen.meta.id ||
        (reply.session_id && reply.session_id !== reply.thread_id) || !reply.turn_id ||
        reply.turn_id !== seen.turn?.turn_id || reply.turn_id !== seen.end?.turn || reply.model !== seen.turn.model ||
        (seen.applied?.model && seen.applied.model !== reply.model)) return false
    if (previous?.response_id !== reply.response_id || previous.thread_id !== reply.thread_id || previous.model !== reply.model) {
      provider = await parentProvider(usage, reply)
      previous = reply
    }
    return Boolean(provider) && allowed(provider)
  }
}

// Codex keeps this file locked while a process has the thread loaded. A killed
// process leaves it behind unlocked; a normal exit removes it.
async function writerLock(home, thread, mac) {
  try {
    await readFile(path.join(home, 'thread-writer-locks', thread + '.lock'))
    // macOS 的协作锁不阻止读取文件，不能仅凭可读就判定进程已退出。
    return mac ? 'held' : 'left'
  } catch (error) {
    return error.code === 'ENOENT' ? 'none' : 'held'
  }
}

// The record of a killed turn stays open for good.
const turning = async (home, seen, owner, mac) => Boolean(seen?.running) && await writerLock(home, owner, mac) !== 'left'

// Every subagent under this root whose last turn failed with the rejected request.
export async function failedChildren(home, request, index = indexedThreads) {
  const preferences = request.preferences || continuation()
  const found = [], visited = new Set()
  const queue = request.hint ? [{thread: request.hint.thread, depth: 1, hinted: true}] : [{thread: request.id, depth: 0}]
  const indexed = new Map()
  // The parent may lack a spawn event after a restart. Only the child's
  // own rollout can confirm its identity, root, model and failed turn.
  const rows = request.hint ? [] : await index(home, 0, true).catch(() => [])
  for (const row of rows) {
    const parent = parentOf(row)
    if (!parent || !threadId.test(row.id)) continue
    if (!indexed.has(parent)) indexed.set(parent, [])
    indexed.get(parent).push(row.id)
  }
  while (queue.length) {
    const {thread, depth, hinted} = queue.shift()
    if (visited.has(thread)) continue
    visited.add(thread)
    const seen = await open(home, thread)
    if (!seen) continue
    if (depth && (seen.meta?.thread_source !== 'subagent' || seen.meta.id !== thread ||
        (!supportedModelProvider(seen.meta) && !(request.target && seen.meta.model_provider === 'openai')) ||
        ((hinted || seen.meta.session_id) && seen.meta.session_id !== request.id))) continue
    if (request.hint && seen.end?.turn !== request.hint.turn) continue
    if (!request.hint) for (const child of seen.spawns) queue.push({thread: child, depth: depth + 1})
    for (const child of indexed.get(thread) || []) queue.push({thread: child, depth: depth + 1, hinted: true})
    if (!depth) {
      for (const child of recentChildren(request)) queue.push({thread: child, depth: 1, hinted: true})
      continue
    }
    if (!seen.end?.error || seen.running || Math.abs(seen.end.at - request.ended) > 10_000) continue
    if (seen.end.at < request.startedAt || (!request.compact && seen.end.turn && seen.turn?.turn_id !== seen.end.turn)) continue
    if (request.target && (seen.end.unsafe || seen.end.turn!==seen.turn?.turn_id)) continue
    if (seen.turn?.model !== request.model && !(request.target && request.model===request.provider+'/'+seen.turn?.model)) continue
    const trigger = request.trigger || seen.end.trigger || 'other'
    if (!inScope(preferences, {child: true, trigger})) continue
    // A rejected idle review is not an interrupted task.
    if (reviewPrompt.test(seen.users.at(-1)?.text || '')) continue
    const spawn = seen.meta.source?.subagent?.thread_spawn
    if (hinted && !threadId.test(spawn?.parent_thread_id)) continue
    found.push({child: thread, root: request.id, parent: spawn?.parent_thread_id || request.id, depth: spawn?.depth || depth, trigger,
      ...(seen.end.sharedLimit && {sharedLimit: true}),
      nickname: spawn?.agent_nickname || spawn?.agent_path || thread.slice(0, 8), role: spawn?.agent_role,
      spawnedAt: Date.parse(seen.meta.timestamp) || 0, stoppedAt: seen.end.at, replies: seen.replies,
      cwd: seen.turn?.cwd || seen.meta.cwd, model: seen.turn?.model,
      task: seen.sealed ? [] : seen.users.filter(user => !childNotice.test(user.text))
        .slice(-preferences.childUsers).map(user => clip(user.text, 16000)),
      progress: preferences.progress ? seen.progress.slice(-preferences.progress) : [],
      files: [...seen.files].slice(0, preferences.files), ...(preferences.tools && {lastCommand: seen.lastCommand})})
  }
  return found
}

async function load(home, child) {
  const file = recordFile(home, child)
  let text, info
  try { [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]) } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  try { return {record: JSON.parse(text), touched: info.mtimeMs} } catch { return {touched: info.mtimeMs} }
}

async function records(home) {
  let names
  try { names = await readdir(folder(home)) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const found = []
  for (const name of names.filter(name => /^[a-f0-9-]{36}\.json$/i.test(name))) {
    const {record, touched} = await load(home, name.slice(0, -5))
    if (record) found.push({...record, touched})
  }
  return found
}

// A queued child notice may outlive the usage cursor. Never reconstruct a
// request from a brief or from a record cancelled by the user.
export async function recoverSubagents(home, providers, resumedAt = 0, now = Date.now()) {
  const requests = new Map()
  for (const record of await records(home)) {
    const {root, child, provider, model, startedAt, ended, status} = record
    if (!unfinished.has(status) || !threadId.test(root) || !threadId.test(child) || child === root ||
        !providers.has(provider) || !isModelRoute(model) || !Number.isFinite(startedAt) || !Number.isFinite(ended) ||
        startedAt > ended || ended <= resumedAt || ended > now + 60_000 ||
        (status === 'pending' && now - ended > 7 * 86400_000)) continue
    const key = [root, provider, model, ended].join(':')
    const hint = threadId.test(record.hint?.turn) ? {thread: child, turn: record.hint.turn} : undefined
    requests.set(key, {id: root, model, provider, startedAt, ended, trigger: record.trigger, sharedLimit: record.sharedLimit,
      compact: record.compact, hint,
      child: true, retry: 1, late: now - ended > 300_000})
  }
  return [...requests.values()]
}

// A reader, or a host that starts after a crash, never sees half a file.
let writes = 0
async function replace(file, text) {
  const tmp = file + '.' + process.pid + '.' + (++writes) + '.tmp'
  await writeFile(tmp, text, {mode: 0o600})
  return commitReplacement(tmp, file)
}

export async function commitReplacement(tmp, file) {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(tmp, file) } catch (error) {
      // Windows refuses while a scanner still has the old file open.
      if (attempt < 5 && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) await sleep(20)
      else {
        await rm(tmp, {force: true})
        throw error
      }
    }
  }
}

const save = (home, {touched, ...record}) => replace(recordFile(home, record.child), JSON.stringify(record))

// Jobs of one host share the records, so each read with its write runs alone.
let writing = Promise.resolve()
function exclusively(work) {
  const next = writing.then(work)
  writing = next.catch(() => {})
  return next
}

// Change a record unless it was cancelled or replaced by a newer failure meanwhile.
const update = (home, record, changes) => exclusively(async () => {
  const {record: latest} = await load(home, record.child)
  if (latest && (latest.stoppedAt > record.stoppedAt ||
      (['cancelled', 'cancelling'].includes(latest.status) && changes.status !== 'cancelled'))) return
  await save(home, {...(latest || record), ...changes})
})

async function close(home, list, status, extra) {
  for (const record of list) await update(home, record, {...extra, status})
  return status
}

// Give claims up, so that any later attempt can take these failures.
const release = (home, children) => exclusively(async () => {
  for (const child of children) {
    const {record} = await load(home, child)
    if (record?.owner === process.pid && unfinished.has(record.status)) await save(home, {...record, owner: 0})
  }
})

function alive(owner) {
  if (!owner) return false
  try {
    process.kill(owner, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

// The records that running jobs of this host have claimed.
const working = new Set()
let heartbeat
function hold(file) {
  working.add(file)
  heartbeat ||= setInterval(() => {
    for (const file of working) utimes(file, new Date(), new Date()).catch(() => {})
  }, 60_000).unref()
}

// 'here' or 'elsewhere' while a running job still has this record.
function holder(home, record) {
  if (record.owner === process.pid) return working.has(recordFile(home, record.child)) ? 'here' : undefined
  if (alive(record.owner) && Date.now() - record.touched < expiry) return 'elsewhere'
}

// One message per failed subagent. A claim left by a failed attempt or a dead
// host is taken over. Returns the claimed record, and whether a host was still
// working on it a moment ago; 'elsewhere' while another host has it; or nothing
// when this request need not act.
async function take(home, child, request) {
  const record = {child: child.child, root: child.root, parent: child.parent, nickname: child.nickname,
    provider: request.provider, model: request.model, startedAt: request.startedAt, ended: request.ended,
    stoppedAt: child.stoppedAt, spawnedAt: child.spawnedAt, replies: child.replies, owner: process.pid,
    trigger: child.trigger, sharedLimit: request.sharedLimit || child.sharedLimit, compact: request.compact,
    hint: request.hint, status: 'pending'}
  const file = recordFile(home, child.child)
  try {
    await writeFile(file, JSON.stringify(record), {flag: 'wx', mode: 0o600})
    hold(file)
    return {record}
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const {record: prior, touched} = await load(home, child.child)
  if (!prior) {
    // A host can die halfway through a first write.
    if (Date.now() - touched < 10_000) return 'elsewhere'
  } else {
    const held = holder(home, {...prior, touched})
    const attempts = prior.attempts || 1
    if (child.stoppedAt > prior.stoppedAt) {
      // Re-tasked and rejected again: at most one more message for this thread.
      const waiting = prior.status === 'pending'
      if (attempts >= 2) return
      if (waiting && held === 'elsewhere') return 'elsewhere'
      record.attempts = attempts + (waiting ? 0 : 1)
    } else {
      if (!unfinished.has(prior.status) || held === 'here') return
      if (held) return 'elsewhere'
      if (prior.status === 'pending') {
        record.attempts = attempts
        record.attempt = prior.attempt
        record.sharedLimit ||= prior.sharedLimit
      } else Object.assign(record, prior, {owner: process.pid})
    }
  }
  await save(home, record)
  hold(file)
  return {record, recent: Date.now() - touched < expiry}
}

const claim = (home, child, request) => exclusively(() => take(home, child, request))

async function handoffFiles(home, thread, name) {
  let folders
  try { folders = await readdir(path.join(home, 'pirten-handoff')) } catch { return [] }
  const found = []
  for (const entry of folders.filter(entry => entry === thread || entry.startsWith(thread + '.'))) {
    const file = path.join(home, 'pirten-handoff', entry, name)
    try {
      found.push({body: JSON.parse(await readFile(file, 'utf8')), at: (await stat(file)).mtimeMs})
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !(error instanceof SyntaxError)) throw error
    }
  }
  return found
}

const createdAt = id => parseInt(id.replaceAll('-', '').slice(0, 12), 16)

// The thread that now holds the root's work: the root itself, or the thread its
// limit continuation created. `wait` means that continuation is not ready.
async function current(home, root, now) {
  let thread = root
  const visited = new Set()
  while (!visited.has(thread)) {
    visited.add(thread)
    const seen = await open(home, thread)
    if (!seen) return {}
    if (!seen.end?.error) return {thread, seen}
    // A forwarded record names a successor made for an earlier failure, so the
    // time of the record counts, not that of the thread.
    const next = (await handoffFiles(home, thread, 'successor.json'))
      .filter(entry => threadId.test(entry.body.thread) && !entry.body.cancelled &&
        (entry.body.forwarded ? entry.at : createdAt(entry.body.thread)) >= seen.end.at - 5000)
      .sort((a, b) => b.at - a.at)[0]
    // A forwarded record's thread has its handoff already, maybe tagged with a
    // thread in between. Any other successor has to show it.
    if (next && await (next.body.forwarded ? findRollout(home, next.body.thread)
      : handoffStarted(home, next.body.thread, thread))) {
      thread = next.body.thread
      continue
    }
    const receipt=(await handoffFiles(home,thread,'launch.lock')).find(entry=>
      threadId.test(entry.body?.reader) && entry.at>=seen.end.at && /^[0-9a-f]{64}$/.test(entry.body.digest))
    if (receipt && await handoffStarted(home,receipt.body.reader,thread)) {
      thread=receipt.body.reader
      continue
    }
    // Never message a thread that is being continued: it would only fail again.
    const continuing = next || (await handoffFiles(home, thread, 'brief.json'))
      .some(entry => entry.at >= seen.end.at - 5000)
    // Another kind of failure starts no continuation. Give one a minute to show.
    return {thread, seen, wait: Boolean(continuing) || now() - seen.end.at < 60_000}
  }
  return {thread, wait: true}
}

export function childPrompt(list, template = defaultChildPrompt) {
  const children = list.map(item => '「' + item.nickname + '」见「' + item.file + '」').join('；')
  const reference = template.includes('{children}') ? '' : children + '。\n'
  return '【Pirten 子代理接续】' + reference + renderTemplate(template, {children, count: list.length,
    source: list[0]?.root, provider: list[0]?.provider, model: [...new Set(list.map(item => item.model))].join('、')})
}

function prompt(home, list, thread, template = defaultChildPrompt) {
  if (template === defaultChildPrompt && list.some(record => record.sharedLimit && record.root === thread)) {
    template = '{provider} 已确认本会话达到累计调用上限。子任务交接文件为{children}。' +
      '请用 UTF-8 读取交接文件，核对任务和进度。仅在独立的新 Codex 会话中接续未完成的编程任务。' +
      '同一主会话下新派的子代理仍会共享调用次数。遵守原授权，保留已有修改，已完成或已另派的任务请跳过。'
  }
  const children = list.map(record => ({...record, file: briefFile(home, record.child)}))
  return [{type: 'text', text_elements: [], text: childPrompt(children, template)}]
}
// A notice names each of its subagents by their brief file.
const names = (text, record) => childNotice.test(text || '') && text.includes(record.child)
const about = (entry, record) => names(entry.input?.[0]?.text, record)
// Only a message written after this failure can be about it.
const arrived = (seen, record) => Boolean(seen?.users.some(user => user.at >= record.stoppedAt && names(user.text, record)))

async function connect(codex, home, work, start) {
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  const app = start(codex, env)
  try {
    await app.call('initialize', {clientInfo: {name: 'pirten_guard', title: 'Pirten百轮守护', version: '1'},
      capabilities: {experimentalApi: true, requestAttestation: false}})
    app.notify('initialized', {})
    return await work(app)
  } finally {
    await app.close()
  }
}

// `codex` is one command, or a function listing the candidates for a window.
const candidates = (codex, surface) => typeof codex === 'function' ? codex(surface) : codex ? [codex] : []

// Try each Codex in turn until one does the work.
async function server(commands, home, work, start) {
  let failure = new Error('app-server-missing')
  const tried = new Set()
  for (const command of commands) {
    const codex = typeof command === 'function' ? await command() : command
    if (!codex || tried.has(codex.join('\0'))) continue
    tried.add(codex.join('\0'))
    try { return await connect(codex, home, app => work(app, codex), start) } catch (error) { failure = error }
  }
  throw failure
}

async function queue(app, thread) {
  const found = []
  let cursor
  do {
    const page = await app.call('thread/queue/list', {threadId: thread, cursor})
    found.push(...page.data)
    cursor = page.nextCursor
  } while (cursor)
  return found
}

async function unqueue(app, thread, record) {
  for (const entry of await queue(app, thread)) {
    if (entry.clientUserMessageId !== record.clientId && !about(entry, record)) continue
    await app.call('thread/queue/delete', {threadId: thread, queuedSubmissionId: entry.id})
  }
}

// An archived thread keeps its queue for the day it is restored.
async function exists(home, thread) {
  if (await findRollout(home, thread)) return true
  try {
    return (await readdir(path.join(home, 'archived_sessions'))).some(name => name.includes(thread))
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

// A supplier pause or turning monitoring off cancels messages not yet run.
export async function withdrawSubagents(home, codex, keep = () => false, start = appServer) {
  const queued = []
  for (const record of await records(home)) {
    // 'cancelling' is a withdrawal that an earlier attempt could not finish.
    if (record.status !== 'cancelling' && (!unfinished.has(record.status) || keep(record.provider, record))) continue
    const thread = record.thread || record.attempt?.thread
    if (!thread) await update(home, record, {status: 'cancelled'})
    else {
      await update(home, record, {status: 'cancelling'})
      queued.push({...record, thread, clientId: record.clientId || record.attempt?.clientId})
    }
  }
  if (!queued.length) return
  const commands = [queued.find(record => record.codex)?.codex, await (typeof codex === 'function' ? codex() : codex)]
  await server(commands.filter(Boolean), home, async app => {
    // One thread that refuses must not leave the others queued.
    for (const record of queued) {
      try { await unqueue(app, record.thread, record) } catch {
        if (await exists(home, record.thread).catch(() => true)) continue
      }
      await update(home, record, {status: 'cancelled'})
    }
  }, start)
}

// Why this failure needs no message, or nothing when it should get one.
async function skip(home, record, root, all) {
  // The same subagent was given more work after it failed.
  const child = await open(home, record.child)
  if (child && (child.running || child.end?.at !== record.stoppedAt)) return 'parent-handled'
  // Bound a chain of replacements that keep failing until the user speaks again.
  const spoke = Math.max(0, ...root.users.filter(user => !childNotice.test(user.text) &&
    !user.text.startsWith('【Pirten 子代理补审】')).map(user => user.at))
  const sent = all.filter(other => other.root === record.root && other.notified > spoke)
  if (!sent.some(other => record.spawnedAt > other.notified)) return
  // Genuine limits after progress can recur on long tasks. Bound repeated
  // immediate refusals even if the supplier labels them as a limit.
  const limit = record.trigger === 'turn' || record.trigger === 'context'
  if (limit && record.replies >= 3) return
  if (!limit && record.replies < 3) return 'subagent-early-limit'
  if (new Set(sent.map(other => other.clientId)).size >= 3) return 'subagent-loop-guard'
}

// Queue one message for every failure of this root that is still waiting, once
// the conversation can take it. Returns 'sent', or why nothing was sent.
// `limited` collects why failing replacements were given up.
async function post(home, request, claims, options, sent, limited) {
  const {signal, pause, now, start, allowed} = options
  const root = request.id
  // Released failures of the same supplier that are still recent come along.
  const waiting = async () => (await records(home)).filter(record => record.root === root && record.status === 'pending' &&
    record.provider === request.provider && inScope(request.preferences, record) &&
    (record.owner === process.pid || (!holder(home, record) &&
      Date.now() - record.touched < patience)))
  const own = list => list.map(record => record.child).filter(child => claims.has(child))
  const deadline = now() + patience
  let target
  for (;;) {
    const list = await waiting()
    if (!list.length) return 'in-notice'
    if (signal?.aborted || !await allowed()) {
      // A lost reply may have left a message queued: a withdrawal removes it.
      for (const record of list) await update(home, record, {status: record.attempt ? 'cancelling' : 'cancelled'})
      return 'cancelled'
    }
    target = await current(home, root, now)
    if (!target.thread) return close(home, list, 'missing')
    // The user stopped that turn. Send nothing until they continue the thread.
    if (target.seen?.aborted) {
      await release(home, own(list))
      return 'subagent-interrupted'
    }
    // Let the turns that might still replace these subagents finish first.
    let busy = target.wait || await turning(home, target.seen, target.thread, options.mac)
    for (const record of busy ? [] : list) {
      if (record.parent !== root && await turning(home, await open(home, record.parent), root, options.mac)) busy = true
    }
    if (!busy) break
    if (now() >= deadline) {
      // Still wanted: give up this job's own claims and come back later.
      await release(home, own(list))
      return 'subagent-waiting'
    }
    await pause(3000)
  }
  const top = await open(home, root)
  const all = await records(home)
  const list = []
  for (const record of await waiting()) {
    const reason = await skip(home, record, top, all)
    if (!reason) list.push(record)
    else {
      await close(home, [record], reason)
      if (reason !== 'parent-handled') limited.push(reason)
    }
  }
  if (!list.length) return 'handled'
  const {meta, turn, end} = target.seen
  let surface = await threadSurface(home, meta, target.thread, Boolean(options.mac))
  const changed = seen => !seen || seen.running || !seen.end || seen.end.error || seen.end.turn !== end?.turn ||
    seen.turn?.turn_id !== turn?.turn_id || seen.users.some(user => user.at > seen.end.at)
  if (options.mac && surface === 'cli') {
    if (request.target !== 'codexhost' || request.desktopOnly || meta.model_provider !== 'magpie' ||
        changed(target.seen) || !turn?.turn_id || end.turn !== turn.turn_id || turn.cwd !== meta.cwd ||
        !path.isAbsolute(turn.cwd || '')) return close(home, list, 'parent-changed')
  } else if (options.mac) {
    if (meta?.id !== target.thread || meta.source !== 'vscode' || (meta.thread_source && meta.thread_source !== 'user') ||
        !['openai', 'magpie'].includes(meta.model_provider) || changed(target.seen) || !turn?.turn_id || end.turn !== turn.turn_id ||
        typeof meta.cwd !== 'string' || !path.isAbsolute(meta.cwd) || turn.cwd !== meta.cwd || turn.approval_policy !== 'never' ||
        turn.sandbox_policy?.type !== 'danger-full-access') return close(home, list, 'parent-changed')
    if (meta.originator === 'belay' && options.mac.belay && request.target === 'belay') surface = 'belay'
    if (meta.originator === 'codexhost_identity_reader' && request.target === 'codexhost' && !request.desktopOnly) surface = 'codexhost'
    if (surface === 'desktop' && (!options.mac.desktop || request.target !== 'codexhost')) surface = undefined
    if (!['desktop', 'codexhost', 'belay'].includes(surface)) return close(home, list, 'unsupported-surface')
  }
  if (!surface) return close(home, list, 'unsupported-surface')
  // A lost acknowledgement can leave a real queued notice. Recover it below
  // so follow() can withdraw it if the destination is no longer selected.
  if (!list.some(record => record.attempt) && !await options.parentAllowed(target.seen)) {
    return close(home, list, 'parent-unselected')
  }
  if (surface === 'belay' || surface === 'codexhost') {
    const attempt = {thread: target.thread, clientId: 'pirten-child-' + list[0].child, notified: now()}
    if (!await allowed() || signal?.aborted) return close(home, list, 'cancelled')
    // Native clients cannot look up a delivery by message ID. Record intent before sending.
    await close(home, list, 'sending', attempt)
    const current = async () => {
      const latest = await open(home, target.thread)
      return !signal?.aborted && await allowed() && !changed(latest) && await options.parentAllowed(latest)
    }
    let delivered = false
    try {
      const text = prompt(home, list, target.thread, request.preferences?.childPrompt)[0].text
      delivered = surface === 'belay'
        ? await notifyBelayParent(target.thread, turn, text, current, options.belayConnect)
        : await notifyHostParent(home, target.thread, turn, text, current, options.connect, options.run)
    } catch { /* Delivery unknown. Keep the claim so a retry cannot send it twice. */ }
    await close(home, list, delivered ? 'delivered' : 'unconfirmed', attempt)
    return delivered ? 'subagent-resumed' : 'subagent-unconfirmed'
  }
  const queued = async (some, extra) => {
    await close(home, some, 'queued', {...extra, owner: process.pid})
    for (const record of some) sent.add(record.child)
  }
  try {
    const skipped = await server(await candidates(options.codex, surface), home, async (app, codex) => {
      // Already queued, perhaps under another failure's id. Matching the text
      // also covers a reply that was lost after the message was stored.
      let left = list.filter(record => !sent.has(record.child))
      for (const thread of new Set([...left.map(record => record.attempt?.thread || target.thread), target.thread])) {
        for (const entry of await queue(app, thread)) {
          const named = left.filter(record => about(entry, record))
          if (!named.length) continue
          await queued(named, {thread, clientId: entry.clientUserMessageId, notified: named[0].attempt?.notified ?? now(), codex})
          left = left.filter(record => !named.includes(record))
        }
      }
      // A lost reply whose message has run since must not be sent again, also
      // not by the next Codex tried here.
      for (const record of [...left]) {
        if (!record.attempt || !arrived(await open(home, record.attempt.thread), record)) continue
        await close(home, [record], 'delivered', record.attempt)
        left = left.filter(item => item !== record)
      }
      if (!left.length) return
      if (options.mac) {
        const threadId = target.thread
        const pending = await app.call('thread/queue/list', {threadId, limit: 1})
        if (pending.data?.length !== 0 || pending.nextCursor || (await app.call('thread/goal/get', {threadId})).goal !== null ||
            changed(await open(home, threadId))) {
          return close(home, left, 'parent-changed')
        }
      }
      const attempt = {thread: target.thread, clientId: 'pirten-child-' + left[0].child, notified: now()}
      if (signal?.aborted || !await allowed()) return close(home, left, 'cancelled')
      if (!await options.parentAllowed(await open(home, target.thread))) return 'parent-unselected'
      for (const record of left) await update(home, record, {attempt})
      for (const record of left) record.attempt = attempt
      await app.call('thread/queue/add', {threadId: target.thread, clientUserMessageId: attempt.clientId,
        input: prompt(home, left, target.thread, request.preferences?.childPrompt)})
      await queued(left, {...attempt, codex})
    }, start)
    if (skipped) return skipped
  } catch (error) {
    // Give this job's claims up so the retry can take these failures again.
    await release(home, own(list.filter(record => !sent.has(record.child))))
    return error.message === 'app-server-missing' ? 'codex-missing' : 'app-server-failed'
  }
  return 'sent'
}

// Desktop links opened and queues looked at by this host, per message sent.
const opened = new Map()
const looked = new Map()
const sentAs = (home, record) => [home, record.clientId, record.notified].join(' ')

// A message added from another process can stay queued indefinitely on an
// idle app-server. Start only the exact notice on the existing owner.
async function wakeParent(home, thread, seen, list, options, commands) {
  const turn = seen.turn
  if (seen.meta?.id !== thread || seen.running || seen.aborted || !seen.end || seen.end.error ||
      !turn?.turn_id || seen.end.turn !== turn.turn_id || !turn.cwd || !isModelRoute(turn.model) ||
      !await threadSurface(home, seen.meta, thread, !!options.mac)) return
  async function pendingNotice(app) {
    const entries = await queue(app, thread)
    if (entries.length !== 1 || entries[0].clientUserMessageId !== list[0].clientId ||
        !list.every(record => about(entries[0], record))) return
    const reply = await app.call('thread/turns/list', {threadId: thread, limit: 1, sortDirection: 'desc'})
    const latest = reply.data[0]
    if (latest?.id === turn.turn_id && latest.status === 'completed' && !latest.error &&
        !options.signal?.aborted && await options.allowed() && await options.parentAllowed(await open(home, thread))) return entries[0]
  }
  if (await writerLock(home, thread, options.mac) === 'held') {
    // Mac 由持锁客户端消费队列。只在 Windows 上尝试共享控制通道。
    if (options.mac) return
    const proxy = (command, env) => options.start(command, env, 10_000, true)
    return server(commands, home, async app => {
      const {thread: owner} = await app.call('thread/read', {threadId: thread})
      if (owner?.id !== thread || owner.status?.type !== 'idle' || owner.canAcceptDirectInput !== true ||
          owner.modelProvider !== seen.meta.model_provider || owner.model !== turn.model || owner.parentThreadId) return false
      const entry = await pendingNotice(app)
      if (!entry?.id) return false
      await app.call('thread/queue/start', {threadId: thread, queuedSubmissionId: entry.id})
      return true
    }, proxy)
  }
  // Only reopen our own unattended successor when its writer has exited.
  if (!options.wake || seen.meta.originator !== 'pirten_guard' || turn.approval_policy !== 'never') return
  const last = seen.users.at(-1)?.text
  if (!handoffTag.test(last) && !childNotice.test(last) && !/^【Pirten (?:接续恢复|原会话补充)】/.test(last)) return
  const beforeResume = async app => Boolean(await pendingNotice(app)) && await writerLock(home, thread, options.mac) !== 'held'
  return options.wake(home, {thread, cwd: turn.cwd, modelProvider: seen.meta.model_provider,
    turn: {...turn, applied: seen.applied}, beforeResume})
}

// See one thread's queued message through to the conversation.
async function follow(home, thread, list, options, justSent) {
  const {signal, pause, start, desktop, allowed} = options
  let seen = await open(home, thread)
  // Archived or deleted. A withdrawal can still reach the queue.
  if (!seen) return 'missing'
  const off = async () => signal?.aborted || !await allowed() || !await options.parentAllowed(seen)
  const surface = await threadSurface(home, seen.meta, thread, Boolean(options.mac))
  const commands = [list[0].codex, ...await candidates(options.codex, surface)].filter(Boolean)
  let waiting = list
  async function delivered() {
    seen = await open(home, thread) || seen
    const done = waiting.filter(record => arrived(seen, record))
    await close(home, done, 'delivered')
    waiting = waiting.filter(record => !done.includes(record))
    return !waiting.length
  }
  async function poll(times) {
    for (let n = 0; n < times; n++) {
      if (await delivered() || await off()) return true
      await pause(2000)
    }
    return false
  }
  // Codex does not run its queue after a stopped turn, so there is nothing to
  // open until the user sends a message there.
  if (!await delivered() && !seen.aborted && !await off()) {
    if (await wakeParent(home, thread, seen, waiting, options, commands).catch(() => false)) {
      await poll(10)
    } else if (options.deliveryMode !== 'background' && surface === 'desktop' &&
        (justSent || await writerLock(home, thread, options.mac) !== 'held')) {
      // The desktop app runs the queue once it shows the thread. A later check
      // leaves alone a thread that is already loaded: it runs when idle.
      const link = sentAs(home, waiting[0])
      while ((opened.get(link) || 0) < 3) {
        opened.set(link, (opened.get(link) || 0) + 1)
        await desktop(thread)
        if (await poll(10)) break
      }
    } else if (justSent) await poll(30)
  }
  if (await delivered()) return 'subagent-resumed'
  if (await off()) {
    await close(home, waiting, 'cancelling')
    // If no server answers now, a later withdrawal finishes the job.
    await server(commands, home, async app => {
      for (const record of waiting) {
        await unqueue(app, thread, record)
        await close(home, [record], 'cancelled')
      }
    }, start).catch(() => {})
    return 'cancelled'
  }
  if (seen.aborted) return 'subagent-interrupted'
  if (await writerLock(home, thread, options.mac) === 'held') {
    // Codex runs the queue after each turn. If one has finished since and the
    // message is gone from the queue too, the user removed it.
    const key = sentAs(home, waiting[0])
    if (!seen.running && seen.end?.at > waiting[0].notified && looked.get(key) !== seen.end.at) {
      looked.set(key, seen.end.at)
      const entries = await server(commands, home, app => queue(app, thread), start).catch(() => {})
      if (entries && !entries.some(entry => waiting.some(record => about(entry, record)))) {
        await pause(5000)
        return await delivered() ? 'subagent-resumed' : close(home, waiting, 'withdrawn').then(() => 'handled')
      }
    }
  }
  // A closed conversation runs it when the user opens it.
  return 'subagent-queued'
}

const sending = new Map()

// Send what waits, then see this request's messages through.
async function deliver(home, request, claims, options) {
  const sent = new Set(), limited = []
  const mine = async () => (await records(home)).filter(record => claims.has(record.child) || sent.has(record.child))
  let status = (await mine()).some(record => claims.has(record.child) && record.status === 'pending')
    ? await post(home, request, claims, options, sent, limited) : 'in-notice'
  if (!['app-server-failed', 'codex-missing', 'subagent-waiting', 'subagent-interrupted'].includes(status)) {
    const notice = record => record.thread + ' ' + record.clientId
    // A message is followed for every failure it names, whoever claimed them.
    const notices = new Set((await mine()).filter(record => record.status === 'queued').map(notice))
    const waiting = (await records(home)).filter(record => record.status === 'queued' && notices.has(notice(record)) &&
      holder(home, record) !== 'elsewhere')
    for (const thread of new Set(waiting.map(record => record.thread))) {
      status = await follow(home, thread, waiting.filter(record => record.thread === thread), options, sent.size > 0)
      if (!['subagent-resumed', 'cancelled', 'handled'].includes(status)) break
    }
  }
  if (status === 'sent') status = 'handled'
  // A replacement given up on is reported, also when others got their message.
  if (limited.length && ['handled', 'subagent-resumed'].includes(status)) status = limited[0]
  // A request is not done while something it claimed still waits to be sent.
  if (!['app-server-failed', 'codex-missing', 'subagent-interrupted'].includes(status) &&
      (await mine()).some(record => claims.has(record.child) && record.status === 'pending')) return 'subagent-waiting'
  return status
}

export async function continueSubagents(home, request, options = {}) {
  if (!inScope(request.preferences, request)) return 'out-of-scope'
  const settings = {pause: sleep, now: Date.now, start: appServer, desktop: openDesktopThread,
    allowed: async (provider = request.provider) => provider === request.provider, ...options}
  settings.parentAllowed ??= parentAccess(settings.usage, settings.allowed)
  // Failures already claimed for this request. A subagent since given more work
  // no longer lists as failed, but its message may still be on the way.
  const earlier = async () => (await records(home)).filter(record => record.root === request.id &&
    (!request.hint || record.child === request.hint.thread) &&
    record.provider === request.provider && record.model === request.model && inScope(request.preferences, record) &&
    unfinished.has(record.status) &&
    Math.abs(record.stoppedAt - request.ended) <= 10_000)
  let children = await failedChildren(home, request)
  let known = await earlier()
  // Codex may flush the failed turn after the gateway logged the response.
  while (!children.length && !known.length && settings.now() < request.ended + 10_000 && !settings.signal?.aborted) {
    await settings.pause(500)
    children = await failedChildren(home, request)
  }
  if (!children.length && !known.length) return 'subagent-not-found'
  await mkdir(folder(home), {recursive: true, mode: 0o700})
  const claims = new Map()
  let elsewhere = false
  try {
    for (const child of [...children, ...known.filter(record => !children.some(item => item.child === record.child))]) {
      const claimed = await claim(home, child, request)
      if (claimed === 'elsewhere') elsewhere = true
      else if (claimed) {
        claims.set(child.child, claimed)
        if (claimed.record.status === 'pending' && children.includes(child)) {
          await replace(briefFile(home, child.child), JSON.stringify(child, null, 2))
        }
      }
    }
    // Keep the request while another host has the failure, in case it exits first.
    if (!claims.size) return elsewhere ? 'subagent-waiting' : 'duplicate'
    // Replayed long after the fact: once the user has moved on, send nothing.
    if (request.late) {
      const root = await open(home, request.id)
      let moved = 0
      for (const {record, recent} of claims.values()) {
        if (recent || record.status !== 'pending' || !root ||
            !(root.users.some(user => user.at > record.stoppedAt && !childNotice.test(user.text)) ||
              (root.end && !root.end.error && root.end.at > record.stoppedAt))) continue
        await close(home, [record], 'continued')
        moved++
      }
      if (moved === claims.size) return 'continued'
    }
    // Jobs for one root take turns, so parallel failures share one message.
    const turn = (sending.get(request.id) || Promise.resolve()).catch(() => {})
      .then(() => deliver(home, request, claims, settings))
    sending.set(request.id, turn)
    try {
      const status = await turn
      return elsewhere ? 'subagent-waiting' : status
    } finally {
      if (sending.get(request.id) === turn) sending.delete(request.id)
    }
  } catch (error) {
    // Otherwise the retry would find these failures taken by this host.
    await release(home, claims.keys()).catch(() => {})
    throw error
  } finally {
    for (const child of claims.keys()) working.delete(recordFile(home, child))
  }
}
