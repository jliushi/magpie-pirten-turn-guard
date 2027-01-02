// Native idle reviews run off the request path, in Magpie's Bun worker.
// The index locates threads. Only the live rollout and matched gateway
// responses can authorize a review.
import { execFile } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual as equal, promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { desktopOrigins, isLocalCodexUsage, isModelRoute, isResponsesEndpoint, sessionSurface, samePath,
  sharedCallLimit, supportedModelProvider, threadSurface } from './handoff.mjs'
import { scanLog, usageArchives } from './logs.mjs'
import { readMeterRows } from './usage.mjs'
import { sandboxFor, threadId, withServer, writerHeld } from './successor.mjs'
import { indexedThreads, parentOf } from './threads.mjs'

const run = promisify(execFile)
const idle = 30 * 60_000
export const childIdle = 30_000
const retry = 10 * 60_000
const replyLimit = 100
const reviewHeadroom = 10
const reviews = new Set()
export const finishReviews = () => Promise.allSettled([...reviews])
const agentsHeader = /^# AGENTS\.md instructions(?=\s|$)/
const context = /^(?:Sent by Codex from task |<(?:environment_context|turn_aborted|subagent_notification|external_browser_tabs|codex_delegation|permissions instructions|collaboration_mode|system_reminder|send_user_message))/
const report = (id, status) => console.info('[pirten-review]', id.slice(-8), status)
const stamp = async file => {
  const info = await stat(file)
  return {size: info.size, mtime: info.mtimeMs, ino: info.ino, dev: info.dev}
}

async function* events(file, size) {
  const parse = line => JSON.parse(line)
  const compressed = file.endsWith('.zst')
  // Most child histories fit in a single bounded read. Keep streaming large
  // histories so a long-running root does not fill the review worker heap.
  if (compressed || size <= 8 * 1024 * 1024) {
    const decompress = zlib.zstdDecompressSync || globalThis.Bun?.zstdDecompressSync
    const data = await readFile(file)
    const bytes = compressed ? Buffer.from(decompress(data)) : data
    if (bytes.at(-1) !== 10) throw new Error('incomplete-record')
    for (const line of bytes.toString('utf8').split('\n')) if (line.trim()) yield parse(line)
    return
  }
  const input = createReadStream(file)
  try {
    let ended = false
    const lines = createInterface({input, crlfDelay: Infinity})
    input.on('data', chunk => { ended = chunk.at(-1) === 10 })
    for await (const line of lines) if (line.trim()) yield parse(line)
    if (!ended) throw new Error('incomplete-record')
  } finally { input.destroy() }
}

export function indexResponse(index, row, exhausted) {
  if (!row?.provider || (row.kind && row.kind !== 'collab_spawn') ||
      !isLocalCodexUsage(row, {includeGuard: true}) || !isResponsesEndpoint(row.ep)) return
  // A cumulative call refusal applies to siblings. Never infer it from a
  // local reply count, a context error or another supplier on the same root.
  if (row.status === 400 && row.upstream_status === 400 && row.err_type !== 'agent_canceled' &&
      sharedCallLimit(row.err)) {
    exhausted?.add(row.session + ':' + row.provider)
  }
  if (!row.response_id || row.status !== 200 || (row.upstream_status != null && row.upstream_status !== 200) ||
      row.usage_unknown || row.err_type === 'agent_canceled' || (row.out != null && !(row.out > 0))) return
  // Some older logs lack both stop and token counts. A current Pirten stream
  // can have an ID and HTTP 200 before a completed response has arrived.
  if (row.provider === 'pirten' && (row.ws || row.out != null || row.stop != null) &&
      (row.stop !== 'completed' || row.upstream_status !== 200 || !(row.out > 0))) return
  const model = row.req || row.provider + '/' + row.model
  const entry = {session: row.session, model, replyLimit,
    provider: row.provider, tools: Boolean(row.up_parts?.tools)}
  mergeResponse(index, row.response_id, entry)
}

export function mergeResponse(index, id, entry) {
  index.set(id, index.has(id) && !equal(index.get(id), entry) ? null : entry)
}

export async function responseIndex(file, cache) {
  const archives = await usageArchives(file)
  const [live, ...versions] = await Promise.all([stamp(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  }), ...archives.map(stamp)])
  if (!equal(cache.archives, {archives, versions})) {
    let past = new Map()
    const exhausted = new Set()
    for (const name of archives) {
      // Gunzip can yield complete rows before it discovers a bad trailer.
      const part = new Map(), limits = new Set()
      try { await scanLog(name, row => indexResponse(part, row, limits)) }
      catch {
        report('worker', 'unreadable-archive')
        continue
      }
      if (!past.size) past = part
      else {
        for (const [id, entry] of part) mergeResponse(past, id, entry)
      }
      for (const key of limits) exhausted.add(key)
    }
    cache.past = past
    cache.pastExhausted = exhausted
    cache.archives = {archives, versions}
    cache.live = undefined
  }
  if (equal(cache.live, live)) return cache.index
  // Stage the new rows until the entire read succeeds. Rotation or a
  // rewritten boundary discards all live counts, including old 400s.
  let rebuild = !cache.live || !live || live.size <= cache.live.size
  const added = new Map(), limits = new Set()
  if (cache.reader && (!live || cache.live?.ino !== live.ino || cache.live.dev !== live.dev)) {
    await cache.reader.close()
    cache.reader = undefined
  }
  let cursor
  if (live) {
    // The dedicated worker keeps one shared read handle until rotation/stop.
    if (cache.keepOpen) cache.reader ??= await open(file, 'r')
    try {
      cursor = await readMeterRows(file, rebuild ? undefined : cache.cursor,
        () => { rebuild = true }, row => indexResponse(added, row, limits),
        {maxBytes: Infinity, reader: cache.reader, parse: line => JSON.parse(line.replace(/^\0+/, ''))})
      // Windows path stat can report dev=0 even when fstat has a volume ID.
      if (live.ino !== cursor.ino || live.size > cursor.size ||
          (live.size === cursor.size && live.mtime !== cursor.mtimeMs)) {
        throw new Error('usage-changed')
      }
      live.size = cursor.size
      live.mtime = cursor.mtimeMs
    } catch (error) {
      await cache.reader?.close()
      cache.reader = undefined
      throw error
    }
  }
  if (rebuild) {
    cache.index = new Map(cache.past)
    cache.exhausted = new Set(cache.pastExhausted)
  }
  for (const [id, entry] of added) mergeResponse(cache.index, id, entry)
  for (const key of limits) cache.exhausted.add(key)
  cache.live = live
  cache.cursor = cursor
  return cache.index
}

function restoreSettings(turn, applied) {
  const approvalPolicy = turn.approval_policy
  const sandbox = turn.sandbox_policy
  if (!approvalPolicy || !sandbox) return
  if (applied && (!equal(applied.approval_policy, approvalPolicy) || applied.model !== turn.model ||
      !equal(applied.permission_profile, turn.permission_profile))) return
  const profile = applied?.active_permission_profile?.id
  if (profile && !profile.startsWith(':')) return {approvalPolicy, permissions: profile}
  if (sandbox.type === 'danger-full-access') return {approvalPolicy, permissions: ':danger-full-access'}
  if (sandbox.type === 'read-only' && !sandbox.network_access) return {approvalPolicy, permissions: ':read-only'}
  if (sandbox.type !== 'workspace-write') return
  const policy = sandboxFor(sandbox)
  return equal(policy, sandboxFor({type: 'workspace-write'}))
    ? {approvalPolicy, permissions: ':workspace'} : {approvalPolicy, sandboxPolicy: policy}
}

export function userInput(content) {
  const parts = typeof content === 'string' ? [{text: content}] : content || []
  let rules = false, task = false
  for (const part of parts) {
    const text = part.text?.trim()
    if (!text) continue
    if (agentsHeader.test(text)) rules = true
    else if (!context.test(text) && !text.startsWith('【Pirten 子代理补审】')) task = true
  }
  return {rules, task}
}

// Counts are per response ID, per provider and per child, even for siblings
// that share a gateway session. Never retain prompts or tool output.
export async function summarize(records, id, index, observation = {}, home, dependencies) {
  let meta, session, parent, turn, started, complete, latest, applied, restored, workspace
  let agentPath, delegated = false, questionProvider, lastResponse
  // Codex can send AGENTS.md and a task before the same response.
  let pendingRules = false, rulesProvider, workerTools = false, firstTurn
  const countedRules = new Set()
  const answered = new Set()
  const counts = new Map(), replies = new Set(), calls = new Map()
  const pending = new Set(), returned = new Set()
  let questions = 0, missing = 0, asked = false, trusted = true, state = 'waiting'
  for await (const {type, payload: item, timestamp, metadata} of records) {
    if (type === 'session_meta') {
      // A fork can embed its ancestors' headers before the child's first task.
      if (parent && !replies.size && item.id !== id && threadId.test(item.id)) continue
      if (meta || item.id !== id || !supportedModelProvider(item)) return
      parent = item.source?.subagent?.thread_spawn?.parent_thread_id
      session = item.session_id || id
      if (!threadId.test(session)) return
      if (parent) {
        if (item.multi_agent_version === 'v2') agentPath = item.source.subagent.thread_spawn.agent_path
        if (!threadId.test(parent) || parent === id || (observation.parent && observation.parent !== parent) ||
            (item.parent_thread_id && item.parent_thread_id !== parent)) return
        trusted = item.thread_source === 'subagent' &&
          (item.originator === 'codex-tui' || desktopOrigins.has(item.originator))
        Object.assign(observation, {parent, session})
      } else if (session !== id || observation.parent ||
          (!sessionSurface(item, id) && !(observation.worker && item.thread_source === 'pirten_worker' &&
            item.originator === 'pirten_guard'))) return
      meta = item
    } else if (type === 'turn_context') {
      turn = item
      complete = restored = undefined
      if (item.sandbox_policy?.type === 'workspace-write') workspace = item
    } else if (type === 'event_msg') {
      if (item.type === 'task_started') {
        // Keep the initial preamble, never a previous or inherited turn's rules.
        if (state !== 'waiting') pendingRules = false
        rulesProvider = undefined
        started = item.turn_id
        firstTurn ??= started
        turn = complete = latest = restored = lastResponse = undefined
        state = 'running'
        calls.clear()
        pending.clear()
        returned.clear()
        asked = false
        questionProvider = undefined
      } else if (item.type === 'thread_settings_applied' && item.thread_id === id) {
        applied = item.thread_settings
        if (complete) restored = applied
      } else if (item.type === 'turn_aborted') {
        state = 'aborted'
        started = complete = undefined
      } else if (item.type === 'task_complete') {
        const ok = !item.error && item.turn_id === started
        if (ok && threadId.test(started) && rulesProvider && !countedRules.has(rulesProvider)) {
          countedRules.add(rulesProvider)
          questions++
          counts.get(rulesProvider).questions++
        }
        if (ok && parent && threadId.test(started) && questionProvider && !answered.has(started)) {
          answered.add(started)
          questions++
          counts.get(questionProvider).questions++
        }
        state = ok ? 'completed' : 'error'
        complete = ok ? Date.parse(timestamp) : undefined
      }
    } else if (type === 'response_item') {
      // Magpie omits up_parts on some Codex transports. Only a real developer
      // tool declaration in this worker's input can supply the missing evidence.
      if (observation.worker && item.type === 'additional_tools' && item.role === 'developer' &&
          Array.isArray(item.tools) && item.tools.some(tool => tool?.name)) workerTools = true
      // Codex can append a late child notification to an idle v1 parent.
      if (complete && metadata?.client_authored === false && item.type === 'message' && item.role === 'user' &&
          equal(item.internal_chat_message_metadata_passthrough?.content_item_kinds,
            ['multi_agent.subagent_notification'])) continue
      complete = undefined
      if (item.type === 'message' && item.role === 'user') {
        const input = observation.worker && item.inputEvidence || userInput(item.content)
        pendingRules ||= input.rules
        if (!agentPath) asked ||= input.task
      } else if (agentPath && item.type === 'agent_message' && item.recipient === agentPath &&
          item.content?.some(part => part.type === 'input_text' && /^Message Type: NEW_TASK(?:\s|$)/.test(part.text))) {
        // v2 tasks must be addressed to this child. Never read the sealed payload.
        asked = true
        delegated = true
      }
      if (item.call_id && ['function_call', 'custom_tool_call'].includes(item.type)) pending.add(item.call_id)
      if (item.call_id && ['function_call_output', 'custom_tool_call_output'].includes(item.type)) returned.add(item.call_id)
    } else if (type === 'token_usage_record') {
      if (agentPath && !delegated) continue
      complete = latest = undefined
      const rid = item.response_id
      const own = meta && started && item.thread_id === id && [session, id].includes(item.session_id) && item.turn_id === started
      lastResponse = own && rid
      if (own && !rid) missing++
      const fresh = own && rid && !replies.has(rid)
      // Only the worker's first confirmed response can attest to its initial
      // input. A retry, later follow-up or sibling must never supply it.
      const initial = observation.worker && fresh && !replies.size && started === firstTurn &&
        observation.firstRequest?.responseId === rid ? observation.firstRequest : undefined
      if (initial) {
        pendingRules &&= initial.rules
        asked &&= initial.tasks > 0
      }
      if (fresh) {
        replies.add(rid)
        if (asked && !parent) questions++
      }
      const row = index.get(rid)
      if (own && row && [session, id].includes(row.session) && row.model === item.model) {
        latest = row
        if (fresh) {
          const values = counts.get(row.provider) || {questions: 0, replies: 0, tools: false, pair: false}
          values.replies++
          if (observation.worker) {
            if (started === firstTurn) values.firstTurnReplies = (values.firstTurnReplies || 0) + 1
            if (initial) values.initialQuestions = Number(initial.rules) + initial.tasks
          }
          if (pendingRules) rulesProvider ??= row.provider
          // A quota refusal or interruption can follow successful worker replies.
          // Count the preamble when its first matched response arrives, once.
          if (observation.worker && pendingRules && !countedRules.has(row.provider)) {
            countedRules.add(row.provider)
            questions++
            values.questions++
          }
          if (parent && asked) questionProvider ??= row.provider
          if (!parent && asked) values.questions++
          values.tools ||= row.tools || workerTools || Boolean(initial?.tools)
          for (const call of returned) if (calls.get(call) === row.provider) values.pair = true
          for (const call of pending) calls.set(call, row.provider)
          counts.set(row.provider, values)
        }
      }
      pending.clear()
      returned.clear()
      pendingRules = false
      asked = false
    }
  }
  if (!meta) return
  let unmatched = missing + replies.size
  for (const stats of counts.values()) {
    stats.missingQuestions = Math.max(0, 2 - stats.questions)
    stats.missingReplies = Math.max(0, 15 - stats.replies)
    unmatched -= stats.replies
  }
  Object.assign(observation, {state: trusted ? state : 'unverified', localQuestions: questions,
    localReplies: replies.size, provider: latest?.provider ?? null, byProvider: Object.fromEntries(counts)})
  if (missing) observation.missingResponseIds = missing
  if (unmatched) {
    observation.unmatchedReplies = unmatched
    // A root cannot be reviewed until its last response matches a selected
    // provider. Children publish running counts even for unselected routes.
    if (dependencies) {
      if (!parent && !latest && lastResponse && !index.get(lastResponse)) {
        dependencies.finalResponse = lastResponse
      } else {
        dependencies.replies = new Map()
        for (const rid of replies) dependencies.replies.set(rid, index.get(rid))
      }
    }
  }
  // A tool-owned worker may supply statistics, never an idle-review target.
  if (observation.worker || !trusted || !turn || !latest || !Number.isFinite(complete) || !threadId.test(started) ||
      turn.turn_id !== started || latest.model !== turn.model || !isModelRoute(turn.model) || (parent && unmatched)) return
  const cwd = turn.cwd || meta.cwd
  let permissions = restoreSettings(turn, applied)
  if (restored && !permissions && restored.model === turn.model && restored.cwd === cwd) {
    const profile = restored.active_permission_profile?.id
    if (profile && restored.approval_policy) permissions = {permissions: profile, approvalPolicy: restored.approval_policy}
    else if (workspace?.cwd === cwd && workspace.permission_profile) permissions = restoreSettings(workspace, restored)
  }
  Object.assign(observation, {turn: started, finished: complete})
  // Unknown successors still need an owner. Only a confirmed desktop thread
  // can borrow an unused writer under the Windows activity guard.
  const surface = !parent && (home ? await threadSurface(home, meta, id) : sessionSurface(meta, id))
  const requiresOwner = !parent && (!['cli', 'shared', 'exec', 'desktop'].includes(surface) ||
    (surface === 'desktop' && meta.model_provider === 'openai'))
  return {thread: id, session, parent, turn: started, model: latest.model, provider: latest.provider, cwd, permissions,
    modelProvider: meta.model_provider, replyLimit: latest.replyLimit, agentPath,
    requiresOwner, desktop: surface === 'desktop', finished: complete,
    direct: !(parent && meta.multi_agent_version === 'v2'), ...counts.get(latest.provider)}
}

export function reviewStatus(target, record, settings, now) {
  if (record.archived) return 'archived'
  if (!target) return record.state === 'completed' ? 'unverified' : record.state
  if (target.finished < settings.reviewSince) return 'before-enabled'
  if (!settings.providers.includes(target.provider)) return 'unselected'
  const shortChild = target.parent && (target.missingQuestions || target.missingReplies)
  if (!target.parent && target.replies >= target.replyLimit) return 'limit'
  if (!target.missingQuestions && !target.missingReplies && target.tools && target.pair) return 'complete'
  if (!shortChild && target.replies >= target.replyLimit) return 'limit'
  if (!shortChild && target.replies > target.replyLimit - reviewHeadroom) return 'near-limit'
  if (!target.direct && !/^\/root(?:\/[\p{L}\p{N}_.-]+)+$/u.test(target.agentPath)) return 'unsupported'
  return now - target.finished >= (target.parent ? childIdle : idle) ? 'due' : 'waiting'
}

async function rollout(home, row) {
  const root = path.join(home, row.archived ? 'archived_sessions' : 'sessions')
  if (!row.rollout_path || !threadId.test(row.id)) return
  let file = row.rollout_path.replace(/^\\\\\?\\(?=[A-Z]:\\)/i, '')
  if (!existsSync(file) && file.endsWith('.jsonl')) file += '.zst'
  if (!existsSync(file)) return
  file = await realpath(file)
  const relative = path.relative(await realpath(root), file)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return
  if (file.endsWith('-' + row.id + '.jsonl') || file.endsWith('-' + row.id + '.jsonl.zst')) return file
}

function sameThread(thread, target) {
  return thread?.id === target.thread && thread.modelProvider === target.modelProvider && thread.model === target.model &&
    thread.sessionId === target.session && (thread.parentThreadId ?? undefined) === target.parent &&
    thread.status?.type === 'idle' && (!thread.cwd || samePath(thread.cwd, target.cwd))
}

async function lastTurn(server, threadId) {
  const response = await server.call('thread/turns/list', {threadId, limit: 1, sortDirection: 'desc'})
  return response.data[0]
}

async function restoreReview(server, target, turn, file) {
  const before = await stamp(file)
  let context, applied
  for await (const {type, payload} of events(file, before.size)) {
    if (type === 'turn_context') {
      context = payload
      applied = undefined
    }
    if (type === 'event_msg' && payload.type === 'thread_settings_applied') applied = payload.thread_settings
  }
  if (!turn || context?.turn_id !== turn || context.approval_policy !== 'never' ||
      context.sandbox_policy?.type !== 'read-only' || context.sandbox_policy.network_access ||
      context.model !== target.model || (applied && (applied.approval_policy !== 'never' ||
        applied.model !== target.model || !equal(applied.permission_profile, context.permission_profile)))) return false
  const threadId = target.thread
  const last = await lastTurn(server, threadId)
  if (last?.id !== turn || last.status === 'inProgress') return false
  const {thread} = await server.call('thread/read', {threadId})
  if (!sameThread(thread, target) || !equal(before, await stamp(file))) return false
  await server.call('thread/settings/update', {threadId, ...target.permissions})
  return true
}

async function finishReview(server, target, turn, file) {
  for (const delay of [0, 150, 400, 1000]) {
    if (delay) await sleep(delay)
    if (await restoreReview(server, target, turn, file)) return
  }
  report(target.thread, 'review-settings-changed')
}

// Read only the time of the last input and the foreground executable. Never
// inspect window titles, keystrokes or the contents of the user's desktop.
let activity
export async function desktopAvailability() {
  if (process.platform !== 'win32' || !globalThis.Bun) return () => false
  if (activity) return activity
  const {dlopen, ptr} = await import('bun:ffi')
  const ui = dlopen('user32.dll', {
    GetLastInputInfo: {args: ['ptr'], returns: 'i32'},
    GetForegroundWindow: {args: [], returns: 'ptr'},
    GetWindowThreadProcessId: {args: ['ptr', 'ptr'], returns: 'u32'}
  }).symbols
  const os = dlopen('kernel32.dll', {
    GetTickCount: {args: [], returns: 'u32'},
    OpenProcess: {args: ['u32', 'i32', 'u32'], returns: 'ptr'},
    QueryFullProcessImageNameW: {args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32'},
    CloseHandle: {args: ['ptr'], returns: 'i32'}
  }).symbols
  const last = new Uint32Array([8, 0]), pid = new Uint32Array(1)
  const name = new Uint16Array(1024), size = new Uint32Array(1)
  activity = () => {
    if (!ui.GetLastInputInfo(ptr(last))) return false
    if (((os.GetTickCount() - last[1]) >>> 0) >= 60_000) return true
    const hwnd = ui.GetForegroundWindow()
    if (!hwnd || !ui.GetWindowThreadProcessId(hwnd, ptr(pid))) return false
    const process = os.OpenProcess(0x1000, 0, pid[0]) // PROCESS_QUERY_LIMITED_INFORMATION
    if (!process) return false
    try {
      size[0] = name.length
      if (!os.QueryFullProcessImageNameW(process, 0, ptr(name), ptr(size))) return false
      return !/^(codex|chatgpt)\.exe$/i.test(path.win32.basename(String.fromCharCode(...name.subarray(0, size[0]))))
    } finally { os.CloseHandle(process) }
  }
  return activity
}

// This timer belongs only to a private review process. Watch from before
// resume, including a stalled RPC. Never interrupt a proxy or a user's turn.
function watchDesktop(server, threadId, available) {
  let turnId, yielding = false, deadline
  const until = Date.now() + 30 * 60_000
  function interrupt() {
    if (turnId) void server.call('turn/interrupt', {threadId, turnId}).catch(() => {})
  }
  function ready() {
    if (yielding) return false
    try { if (Date.now() < until && available()) return true } catch {}
    yielding = true
    clearInterval(timer)
    report(threadId, 'desktop-yield')
    interrupt()
    // Allow the normal completion handler to restore the previous settings.
    deadline = setTimeout(() => { void server.close(500) }, 2500)
    return false
  }
  const timer = setInterval(ready, 250)
  return {ready, started(id) { turnId = id; if (yielding) interrupt() },
    stop() { clearInterval(timer); clearTimeout(deadline) }}
}

async function queued(server, threadId) {
  const page = await server.call('thread/queue/list', {threadId})
  return page.data?.length !== 0 || Boolean(page.nextCursor)
}

// Only a checked, idle thread may receive the review. Keep the server
// until its completion notification, then restore exactly that turn.
export async function directReview(server, shared, target, file, prompt, claim, guard) {
  if (target.requiresOwner && !shared) return 'owner-required'
  if (target.desktop && !shared && !guard) return 'desktop-busy'
  if (!target.permissions) return 'settings-unavailable'
  const threadId = target.thread
  if (target.permissions.sandboxPolicy) {
    const {config} = await server.call('config/read', {cwd: target.cwd, includeLayers: false})
    if (config.sandbox_mode !== 'workspace-write' ||
        !equal(sandboxFor({...config.sandbox_workspace_write, type: 'workspace-write'}), target.permissions.sandboxPolicy)) {
      return 'settings-unavailable'
    }
  }
  if (await queued(server, threadId)) return 'queued-pending'
  if (guard && !await guard.beforeResume()) return 'desktop-busy'
  const {thread} = shared ? await server.call('thread/read', {threadId})
    : await server.call('thread/resume', {threadId, excludeTurns: true})
  if (shared && (target.parent || target.relay) && thread?.id === threadId && thread.status?.type === 'notLoaded') {
    return 'owner-busy'
  }
  if (!sameThread(thread, target) || thread.canAcceptDirectInput !== true) return 'not-writable'
  const latest = await lastTurn(server, threadId)
  if (latest?.id !== target.turn || latest.status !== 'completed' || latest.error) return 'changed'
  if ((target.desktop || target.parent || target.relay) && await queued(server, threadId)) return 'queued-pending'
  if (guard && !guard.ready()) return 'desktop-busy'
  if (!await claim(guard?.ready)) return guard && !guard.ready() ? 'desktop-busy' : 'changed'
  server.holdForTurn(threadId)
  const {turn} = await server.call('turn/start', {threadId, input: [{type: 'text', text: prompt, text_elements: []}],
    approvalPolicy: 'never', sandboxPolicy: {type: 'readOnly', networkAccess: false}})
  guard?.started(turn.id)
  // Let an already submitted review finish restoring its settings when
  // the switch is turned off. Bound the wait if the server stops responding.
  let timeout
  const limit = new Promise(resolve => { timeout = setTimeout(resolve, 30 * 60_000) })
  const finished = Promise.race([server.finished, limit]).then(() => finishReview(server, target, turn.id, file))
    .catch(() => report(threadId, 'review-restore-failed'))
    .finally(async () => {
      clearTimeout(timeout)
      if (guard) {
        guard.stop()
        await server.close(500)
      }
      reviews.delete(finished)
    })
  reviews.add(finished)
  server.finished = finished
  return 'submitted'
}

// The owner of a child may be a private desktop/CLI process without a proxy.
// In that case use the same persistent root queue as interrupted child tasks.
async function queueRelay(server, target, prompt, claim) {
  const threadId = target.thread
  const latest = await lastTurn(server, threadId)
  if (latest?.id !== target.turn || latest.status !== 'completed' || latest.error) return 'changed'
  const page = await server.call('thread/queue/list', {threadId})
  if (page.data?.length !== 0 || page.nextCursor) return 'queued-pending'
  if (!await claim()) return 'changed'
  await server.call('thread/queue/add', {threadId, clientUserMessageId: target.relay,
    input: [{type: 'text', text: prompt, text_elements: []}]})
  return 'relay-queued'
}

export async function deliver(home, commands, target, file, prompt, claim, claimed, current,
    {open = withServer, availability = desktopAvailability} = {}) {
  // Pin an existing owner to the proxy for this pass, even if it disappears.
  const shared = target.requiresOwner || await writerHeld(home, target.thread)
  const available = target.desktop && !shared ? await availability() : undefined
  if (available && !available()) return 'desktop-busy'
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  for (const command of commands) {
    try {
      const result = await open(command, env, async server => {
        if (!available) return directReview(server, shared, target, file, prompt, claim)
        const guard = watchDesktop(server, target.thread, available)
        guard.beforeResume = async () => await current() && !await writerHeld(home, target.thread) && guard.ready()
        let submitted = false
        try {
          const status = await directReview(server, false, target, file, prompt, claim, guard)
          submitted = status === 'submitted'
          return status
        } finally {
          if (!submitted) {
            guard.stop()
            await server.close(500)
          }
        }
      }, shared)
      if (result !== 'owner-busy') return result
    } catch {
      // A lost turn/start acknowledgement is never retried.
      if (claimed()) return 'unconfirmed'
    }
  }
  if (target.relay && shared && await writerHeld(home, target.thread)) {
    for (const command of commands) {
      try { return await open(command, env, server => queueRelay(server, target, prompt, claim)) }
      catch { if (claimed()) return 'unconfirmed' }
    }
  }
  return shared ? 'owner-busy' : 'unavailable'
}

function relayPrompt(child, prompt) {
  const action = child.direct ? '用 send_input 将任务发给原子代理 ' + child.thread :
    '用 collaboration.followup_task 将任务发给 ' + child.agentPath + '（原线程 ' + child.thread + '）'
  return '【Pirten 子代理补审】' + action + '，等待它完成。若该子代理已不存在、正在工作或已有新任务，请跳过。' +
    '只转交一次，不另建子代理，不代做。原样转交以下只读审查任务。\n' + prompt
}

async function nextCommit(repo, ledger) {
  const files = new Set((await readdir(ledger)).filter(name => name.endsWith('.commit')))
  const {stdout} = await run('git', ['--no-optional-locks', '-C', repo, 'rev-list', '--date-order',
    '--max-count=' + (files.size + 1), 'HEAD'], {windowsHide: true, timeout: 10000, encoding: 'ascii',
    env: {...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0'}})
  return stdout.split(/\r?\n/).find(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) && !files.has(sha + '.commit'))
}

// Use the same exclusive receipts as the Python helper across upgrades,
// overlapping hosts and restarts. Release only before the first possible send.
export async function assignReview(target, repo, ledger, current, send) {
  const key = target.thread + '-' + target.turn
  const receipt = path.join(ledger, key + '.turn')
  if (existsSync(receipt)) return 'already-sent'
  if (!path.isAbsolute(repo) || /^(?:\\\\|\/\/)|[\r\n\t\0]/.test(repo) || !(await stat(repo)).isDirectory()) return 'invalid-repo'
  const sha = await nextCommit(repo, ledger)
  if (!sha) return 'no-commit'
  const mark = path.join(ledger, sha + '.commit')
  let claimed = false
  async function claim(ready = () => true) {
    if (claimed || !await current()) return false
    let ownTurn = false, ownCommit = false
    try {
      await writeFile(receipt, sha, {flag: 'wx', mode: 0o600})
      ownTurn = true
      await writeFile(mark, key, {flag: 'wx', mode: 0o600})
      ownCommit = true
      claimed = await current() && ready()
      return claimed
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    } finally {
      if (ownCommit && !claimed) await rm(mark, {force: true})
      if (ownTurn && !claimed) await rm(receipt, {force: true})
    }
  }
  const prompt = 'review ' + sha + '，仓库「' + repo + '」。只读本地 Git 提交及相关源码，遵守该仓库 AGENTS.md。' +
    '只报告真实可触发的问题，给出文件、行号、触发条件和影响。没有发现就直说。' +
    '不改文件，不联网，不探测，不提交或推送，不部署，不派子代理。'
  return send(prompt, claim, () => claimed)
}

async function saveTracking(file, settings, now, threads) {
  const data = {version: 1, updatedAt: now, reviewSince: settings.reviewSince,
    selectedProviders: [...settings.providers].sort(), threads}
  const tmp = file + '.' + process.pid + '.' + now + '.tmp'
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), {mode: 0o600})
    await rename(tmp, file)
  } finally { await rm(tmp, {force: true}) }
}

export function reviewScanner(home, usage, {lookup = indexedThreads, send = deliver, now = Date.now,
    output = path.join(home, 'pirten-handoff'), cache = {}} = {}) {
  const ledger = path.join(output, 'reviews')
  const tracking = path.join(output, 'subagents.json')
  const known = new Map(), archive = {}
  let children, previous, dirty = false
  return async (settings, commands, active) => {
    if (!existsSync(path.join(home, 'state_5.sqlite'))) throw new Error('missing-index')
    const since = settings.reviewSince
    const rows = await lookup(home, since, false, archive)
    if (!children) {
      try {
        const saved = JSON.parse(await readFile(tracking, 'utf8'))
        if (saved.version === 1 && saved.threads) children = saved.threads
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      }
      children ||= {}
    }
    await mkdir(ledger, {recursive: true, mode: 0o700})
    const time = now()
    let sent = 0, index
    if (!equal(previous, settings)) {
      dirty = true
      known.clear()
    }
    // Recheck file metadata concurrently on quiet ticks. A cached match can
    // only skip work. Any dispatch still resolves and reads the live path.
    const unchanged = new Set(), incomplete = new Map()
    const checks = []
    for (const row of rows) {
      const prior = known.get(row.id)
      if (!prior || row.archived || row.updated_at_ms < since || time >= prior.next ||
          prior.updatedAt !== row.updated_at_ms || prior.path !== row.rollout_path ||
          prior.parent !== parentOf(row) || prior.kind !== row.thread_source) continue
      checks.push(stamp(prior.path).then(version => {
        if (!equal(version, prior.version)) return
        if (prior.dependencies.finalResponse || prior.dependencies.replies?.size) incomplete.set(row.id, prior.dependencies)
        else unchanged.add(row.id)
      }, () => {}))
    }
    await Promise.all(checks)
    if (incomplete.size) {
      index = await responseIndex(usage, cache).catch(() => undefined)
      for (const [id, {finalResponse, replies}] of incomplete) {
        if (!index) break
        const waiting = finalResponse ? !settings.providers.includes(index.get(finalResponse)?.provider)
          : [...replies].every(([rid, entry]) => index.get(rid) === entry)
        if (waiting) unchanged.add(id)
      }
    }
    const update = (id, record) => {
      if (!equal(children[id], record)) {
        children[id] = record
        dirty = true
      }
    }
    for (const row of rows) {
      const id = row.id
      if (!threadId.test(id) || unchanged.has(id)) continue
      known.delete(id)
      const parent = parentOf(row)
      const child = row.thread_source === 'subagent' || Boolean(parent)
      const archived = Boolean(row.archived), updatedAt = row.updated_at_ms
      const old = children[id]
      const historical = archived || updatedAt < since
      if (historical && child && old && old.updatedAt === updatedAt && old.archived === archived &&
          (!parent || old.parent === parent) && !['missing', 'unreadable'].includes(old.state)) {
        if (!archived && old.finished && old.review !== 'before-enabled') update(id, {...old, review: 'before-enabled'})
        continue
      }
      if (!child && (historical || !settings.providers.length || !commands.length || sent >= 3 ||
          row.thread_source === 'pirten_worker' || row.thread_source === 'pirten_manager')) continue
      const record = {archived, updatedAt, state: 'unverified', ...(parent && {parent})}
      let file, version, target, status
      const dependencies = {}
      const remember = next => known.set(id, {path:row.rollout_path, parent, kind:row.thread_source,
        version, updatedAt, next, dependencies})
      try {
        file = await rollout(home, row)
        if (!file) {
          if (child) update(id, {...old, ...record, state: 'missing', review: 'missing'})
          continue
        }
        version = await stamp(file)
        if (!child && time - version.mtime < idle) {
          remember(version.mtime + idle)
          continue
        }
        index ||= await responseIndex(usage, cache)
        target = await summarize(events(file, version.size), id, index, record, home, dependencies)
        if (!equal(version, await stamp(file))) continue
        status = reviewStatus(target, record, settings, time)
        if (status === 'due' && cache.exhausted.has(target.session + ':' + target.provider)) status = 'session-limit'
        if (child) update(id, {...record, review: status})
        if (status !== 'due') {
          const next = status === 'waiting' && target ? target.finished + (child ? childIdle : idle) : Infinity
          if (!historical && (target || record.unmatchedReplies || ['error','aborted','running','waiting'].includes(record.state))) {
            remember(next)
          }
          continue
        }
      } catch {
        if (child) update(id, {...old, ...record, state: 'unreadable', review: 'unreadable'})
        continue
      }
      if (!commands.length || sent >= 3 || historical || Boolean(target.parent) !== child ||
          (child && (!parent || target.parent !== parent)) || time - version.mtime < (child ? childIdle : idle)) continue
      let relay
      async function current() {
        if (!await active()) return false
        const latest = await lookup(home, since)
        const live = latest.find(row => row.id === id)
        if (relay) {
          const root = latest.find(row => row.id === relay.target.thread)
          if (!root || root.archived || await rollout(home, root) !== relay.file ||
              !equal(relay.version, await stamp(relay.file))) return false
        }
        return live && !live.archived && live.updated_at_ms >= since && await rollout(home, live) === file &&
          equal(version, await stamp(file)) && await active()
      }
      async function submit(prompt, claim, claimed) {
        if (target.direct) {
          const result = await send(home, commands, target, file, prompt, claim, claimed, current)
          if (!child || result !== 'owner-busy' || claimed()) return result
        }
        // A v2 thread only accepts followup_task from its session. Never
        // attribute the root's submission or replies to the original child.
        const root = rows.find(entry => entry.id === target.session && !entry.archived && !parentOf(entry))
        if (!root) return target.direct ? 'owner-busy' : 'parent-waiting'
        const rootFile = await rollout(home, root)
        if (!rootFile) return 'parent-waiting'
        const rootVersion = await stamp(rootFile)
        const owner = await summarize(events(rootFile, rootVersion.size), root.id, index, {}, home)
        if (!owner || owner.parent || owner.finished < since || !settings.providers.includes(owner.provider) ||
            time - Math.max(rootVersion.mtime, owner.finished) < childIdle) return 'parent-waiting'
        if (cache.exhausted.has(owner.session + ':' + owner.provider)) return 'parent-limit'
        owner.relay = 'pirten-review-' + id + '-' + target.turn
        relay = {target: owner, file: rootFile, version: rootVersion}
        if (!await current()) return 'changed'
        if (owner.requiresOwner && !await writerHeld(home, owner.thread)) return 'owner-required'
        const result = await send(home, commands, owner, rootFile, relayPrompt(target, prompt), claim, claimed, current)
        return result === 'submitted' ? 'relayed' : result
      }
      try {
        if (!await current()) continue
        if (target.requiresOwner && !await writerHeld(home, id)) status = 'owner-required'
        else status = await assignReview(target, settings.reviewRepo || target.cwd, ledger, current, submit)
      } catch { status = 'unavailable' }
      const dispatched = ['submitted', 'relayed', 'relay-queued', 'unconfirmed'].includes(status)
      if (dispatched) sent++
      const next = dispatched || status === 'already-sent' ? Infinity : time +
        (child || target.desktop && ['desktop-busy', 'owner-busy', 'not-writable'].includes(status) ? childIdle : retry)
      remember(next)
      if (child) update(id, {...record, review: status})
      report(id, status)
    }
    if (dirty && await active()) {
      await saveTracking(tracking, settings, time, children)
      previous = settings
      dirty = false
    }
    // Only skip archival bookkeeping after all these rows have been saved.
    // Missing files and interrupted reads must be checked on the next pass.
    if (!dirty && archive.seen !== archive.complete && rows.every(row => {
      if (!row.archived) return true
      const saved = children[row.id]
      return saved?.archived && saved.updatedAt === row.updated_at_ms && !['missing','unreadable'].includes(saved.state)
    })) archive.complete = archive.seen
  }
}
