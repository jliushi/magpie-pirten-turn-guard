// Prepare and queue without starting a turn. A Codex client (including the
// shared daemon) can consume the handoff when it opens that specific thread.
import { execFile, spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { isDeepStrictEqual as equal, promisify } from 'node:util'
import { findRollout, handoffFolder, handoffTag, surfaceFile, userText } from './handoff.mjs'

const run = promisify(execFile)
export const threadId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/
const sandboxTypes = {'danger-full-access': 'dangerFullAccess', 'workspace-write': 'workspaceWrite', 'read-only': 'readOnly'}
const permissionProfiles = {'danger-full-access': ':danger-full-access', 'workspace-write': ':workspace', 'read-only': ':read-only'}
export const marker = '本会话由 Pirten百轮守护 自动建立，用于接续上一个会话。'

export function appServer(codex, env, timeout = 60_000, shared = false) {
  const child = spawn(codex[0], [...codex.slice(1), 'app-server', shared ? 'proxy' : '--stdio'],
    {env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore']})
  const waiting = new Map()
  let sequence = 0, failed, observeTurn
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve) })
  function fail(error) {
    failed ??= error
    for (const call of waiting.values()) call.reject(failed)
    waiting.clear()
  }
  child.on('error', () => fail(new Error('app-server-missing')))
  child.on('close', () => fail(new Error('app-server-closed')))
  child.stdin.on('error', () => fail(new Error('app-server-closed')))
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  createInterface({input: child.stdout}).on('line', line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    // A background handoff cannot answer interactive requests for the user.
    if (message.method) {
      observeTurn?.(message.method, message.params)
      if (message.id !== undefined) send({id: message.id, error: {code: -32601, message: 'unsupported'}})
      return
    }
    const call = waiting.get(message.id)
    if (!call) return
    waiting.delete(message.id)
    if (message.error) call.reject(new Error('app-server-refused'))
    else call.resolve(message.result)
  })
  return {
    // A standalone server owns the task. Install this listener before resume
    // so a fast start or finish cannot race its RPC reply.
    holdForTurn(thread) {
      this.finished = new Promise(resolve => {
        const idle = setTimeout(resolve, timeout + 20_000)
        function done() {
          clearTimeout(idle)
          resolve()
        }
        exited.then(done)
        observeTurn = (method, params) => {
          if (params?.threadId !== thread) return
          if (method === 'turn/started') clearTimeout(idle)
          if (method === 'turn/completed') done()
        }
      })
    },
    notify: (method, params) => send({method, params}),
    call(method, params) {
      if (failed) return Promise.reject(failed)
      const id = ++sequence
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(id); reject(new Error('app-server-timeout')) }, timeout)
        waiting.set(id, {
          resolve: value => { clearTimeout(timer); resolve(value) },
          reject: error => { clearTimeout(timer); reject(error) }
        })
        send({id, method, params})
      })
    },
    // The writer lock is released when the process exits, so wait for it.
    async close() {
      if (child.exitCode !== null) return
      const timer = setTimeout(() => child.kill(), 10_000)
      child.stdin.end()
      await exited
      clearTimeout(timer)
    }
  }
}

async function withServer(codex, env, work, shared = false) {
  const server = appServer(codex, env, shared ? 10_000 : 60_000, shared)
  try {
    // The name stays our own: it is recorded as the thread's originator.
    await server.call('initialize', {clientInfo: {name: 'pirten_guard', title: 'Pirten百轮守护', version: '1'},
      capabilities: {experimentalApi: true, requestAttestation: false}})
    server.notify('initialized', {})
    return await work(server)
  } finally {
    if (server.finished) void server.finished.then(() => server.close())
    else await server.close()
  }
}

function profileError() {
  throw new Error('app-server-profile')
}

function sandboxFor(policy) {
  const type = sandboxTypes[policy?.type]
  if (!Object.hasOwn(sandboxTypes, policy?.type)) profileError()
  const result = {type}
  if (type !== 'dangerFullAccess') result.networkAccess = policy.network_access ?? false
  if (type === 'workspaceWrite') {
    result.writableRoots = policy.writable_roots ?? []
    result.excludeTmpdirEnvVar = policy.exclude_tmpdir_env_var ?? false
    result.excludeSlashTmp = policy.exclude_slash_tmp ?? false
  }
  return result
}

function threadOptions(turn, cwd) {
  const prior = turn.applied || {}
  const policy = sandboxFor(turn.sandbox_policy)
  const model = turn.model
  if (!model || !turn.approval_policy || (prior.model && prior.model !== model) ||
      (prior.model_provider_id && prior.model_provider_id !== 'magpie') ||
      (prior.cwd && prior.cwd !== cwd) || (prior.approval_policy && !equal(prior.approval_policy, turn.approval_policy)) ||
      (prior.permission_profile && turn.permission_profile && !equal(prior.permission_profile, turn.permission_profile))) profileError()
  if (prior.reasoning_effort && turn.effort && prior.reasoning_effort !== turn.effort) profileError()
  const effort = turn.effort ?? prior.reasoning_effort
  const serviceTier = turn.service_tier ?? prior.service_tier ?? null
  const approvalsReviewer = turn.approvals_reviewer ?? prior.approvals_reviewer
  const disabledPluginIds = turn.disabled_plugin_ids ?? prior.disabled_plugin_ids ?? []
  const common = {model, approvalPolicy: turn.approval_policy, approvalsReviewer, serviceTier}
  const profile = prior.active_permission_profile?.id
  const config = {}
  if (effort) config.model_reasoning_effort = effort
  if (turn.summary) config.model_reasoning_summary = turn.summary
  if (policy.type === 'workspaceWrite' && !profile) {
    config.sandbox_workspace_write = {
      network_access: policy.networkAccess, writable_roots: policy.writableRoots,
      exclude_tmpdir_env_var: policy.excludeTmpdirEnvVar, exclude_slash_tmp: policy.excludeSlashTmp
    }
  }
  const start = {...common, cwd, modelProvider: 'magpie', allowProviderModelFallback: false,
    runtimeWorkspaceRoots: prior.runtime_workspace_roots, threadSource: 'user', config,
    ...(profile ? {permissions: profile} : {sandbox: turn.sandbox_policy.type})}
  // A generic :workspace profile drops custom roots and both temporary-directory exclusions.
  const standard = equal(policy, sandboxFor({type: turn.sandbox_policy.type}))
  const permissions = profile || (standard && permissionProfiles[turn.sandbox_policy.type])
  const update = {...common, disabledPluginIds, effort, summary: turn.summary,
    personality: turn.personality ?? prior.personality, collaborationMode: prior.collaboration_mode,
    ...(permissions ? {permissions} : {sandboxPolicy: policy})}
  return {start, update, policy}
}

function checkThread(response, options, id) {
  const {start, update, policy} = options
  if (!threadId.test(id) || response?.thread?.id !== id || response.thread.source !== 'vscode' ||
      response.thread.originator !== 'pirten_guard' || response.modelProvider !== start.modelProvider ||
      response.cwd !== start.cwd || response.model !== start.model || !equal(response.sandbox, policy) ||
      !equal(response.approvalPolicy, start.approvalPolicy) ||
      (start.approvalsReviewer && response.approvalsReviewer !== start.approvalsReviewer) ||
      (start.runtimeWorkspaceRoots && !equal(response.runtimeWorkspaceRoots, start.runtimeWorkspaceRoots)) ||
      (update.effort && response.reasoningEffort !== update.effort)) profileError()
}

// Read the settings persisted by Codex itself. Some versions report serviceTier=null
// over RPC even when the thread has an explicit priority tier in its rollout.
async function checkPersisted(home, thread, turn, update) {
  const file = await findRollout(home, thread)
  if (!file) profileError()
  let applied, context
  for await (const line of createInterface({input: createReadStream(file), crlfDelay: Infinity})) {
    if (!line.trim()) continue
    const {type, payload} = JSON.parse(line)
    if (type === 'turn_context') context = payload
    if (type === 'event_msg' && payload.type === 'thread_settings_applied' && payload.thread_id === thread) {
      applied = payload.thread_settings
    }
    if ((type === 'event_msg' && payload.type === 'task_started') ||
        (type === 'response_item' && payload.role === 'user' && userText(payload))) profileError()
  }
  const expected = turn.permission_profile ?? turn.applied?.permission_profile
  if (!applied || (expected && !equal(applied.permission_profile, expected)) ||
      (turn.file_system_sandbox_policy && !equal(context?.file_system_sandbox_policy, turn.file_system_sandbox_policy)) ||
      applied.model !== turn.model || applied.model_provider_id !== 'magpie' ||
      (turn.applied?.runtime_workspace_roots && !equal(applied.runtime_workspace_roots, turn.applied.runtime_workspace_roots)) ||
      !equal(applied.approval_policy, update.approvalPolicy) ||
      (update.approvalsReviewer && applied.approvals_reviewer !== update.approvalsReviewer) ||
      (applied.service_tier ?? null) !== update.serviceTier ||
      (applied.reasoning_effort ?? null) !== (update.effort ?? null) ||
      (update.summary && (applied.reasoning_summary ?? context?.summary) !== update.summary) ||
      (update.personality && (applied.personality ?? context?.personality) !== update.personality) ||
      !equal(applied.disabled_plugin_ids ?? [], update.disabledPluginIds) ||
      (update.collaborationMode && !equal(applied.collaboration_mode, update.collaborationMode))) profileError()
}

function environment(home) {
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  return env
}

async function verifyEmptyThread(codex, home, thread, turn, options, open) {
  // Cold resume, with no settings overrides and no queued input, exposes defaults
  // that would otherwise silently replace the original policy on desktop.
  const resumed = await open(codex, environment(home), server =>
    server.call('thread/resume', {threadId: thread, excludeTurns: true}))
  checkThread(resumed, options, thread)
  if (!equal(resumed.disabledPluginIds ?? [], options.update.disabledPluginIds) ||
      (options.update.permissions && resumed.activePermissionProfile?.id !== options.update.permissions) ||
      (resumed.serviceTier && resumed.serviceTier !== options.update.serviceTier)) profileError()
  await checkPersisted(home, thread, turn, options.update)
}

export async function prepareSuccessor(codex, home, {turn, cwd}, open = withServer) {
  if (!codex) throw new Error('app-server-missing')
  const options = threadOptions(turn, cwd)
  const thread = await open(codex, environment(home), async server => {
    const started = await server.call('thread/start', options.start)
    const threadId = started?.thread?.id
    checkThread(started, options, threadId)
    await server.call('thread/inject_items', {threadId, items: [
      {type: 'message', role: 'developer', content: [{type: 'input_text', text: marker}]}]})
    await server.call('thread/settings/update', {threadId, ...options.update})
    return threadId
  })
  await verifyEmptyThread(codex, home, thread, turn, options, open)
  return thread
}

// A read-only queue lookup must never resume the thread: loading it can
// deliver the queued message. Identify only this plugin's own handoff.
async function queueState(server, thread, source) {
  const matches = []
  let cursor, foreign = false
  do {
    const page = await server.call('thread/queue/list', {threadId: thread, cursor})
    for (const entry of page.data) {
      if (entry.clientUserMessageId === 'pirten-' + source && entry.input?.[0]?.text?.match(handoffTag)?.[1] === source) {
        matches.push(entry.id)
      } else foreign = true
    }
    cursor = page.nextCursor
  } while (cursor)
  return {matches, foreign}
}

export async function withdrawHandoff(codex, home, thread, source, open = withServer) {
  return open(codex, environment(home), async server => {
    const {matches, foreign} = await queueState(server, thread, source)
    for (const queuedSubmissionId of matches) {
      await server.call('thread/queue/delete', {threadId: thread, queuedSubmissionId})
    }
    return !foreign
  })
}

// True once the queued handoff has reached the thread's history.
export async function handoffStarted(home, thread, source) {
  let file
  try { file = await findRollout(home, thread) } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!file) return false
  const lines = createInterface({input: createReadStream(file), crlfDelay: Infinity})
  for await (const line of lines) {
    let record
    try { record = JSON.parse(line) } catch { continue }
    const item = record.payload
    if (record.type === 'response_item' && item.type === 'message' && item.role === 'user' &&
        userText(item).match(handoffTag)?.[1] === source) return true
  }
  return false
}

// Keep the thread identity before adding input, so a cancelled or interrupted
// preparation can always be reconciled without creating a second task.
export async function successorFor(home, {turn, brief, prompt, surface, current, key}, codex, open = withServer) {
  const source = brief.source
  const saved = path.join(handoffFolder(home, source, key), 'successor.json')
  const env = environment(home)
  let prior
  try {
    prior = JSON.parse(await readFile(saved, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!codex) throw new Error('app-server-missing')
  let thread = prior?.thread
  const inspect = () => open(codex, env, server => queueState(server, thread, source))
  const started = () => handoffStarted(home, thread, source)
  const allowed = async () => !current || await current()
  async function cancel() {
    if (await started()) return
    try {
      await withdrawHandoff(codex, home, thread, source, open)
    } catch {
      await withdrawHandoff(codex, home, thread, source, open)
    }
    await remember(true, true)
  }
  // Both servers open the same queue by thread id, without sending text.
  async function activate(shared = true) {
    if (await started()) return true
    const {start} = threadOptions(turn, brief.cwd)
    const resumeSettings = {cwd: start.cwd, model: start.model, modelProvider: start.modelProvider,
      approvalPolicy: start.approvalPolicy, approvalsReviewer: start.approvalsReviewer,
      serviceTier: start.serviceTier, config: start.config, runtimeWorkspaceRoots: start.runtimeWorkspaceRoots,
      ...(start.permissions ? {permissions: start.permissions} : {sandbox: start.sandbox})}
    return open(codex, env, async server => {
      const {matches, foreign} = await queueState(server, thread, source)
      if (foreign || matches.length !== 1 || !await allowed()) return false
      if (!shared) server.holdForTurn(thread)
      const reply = await server.call('thread/resume', {...resumeSettings, threadId: thread, excludeTurns: true})
      return reply?.thread?.id === thread
    }, shared)
  }
  const prepared = () => ({thread, started: false, cancel, activate})
  if (prior) {
    if (!threadId.test(thread) || prior.turn !== turn.turn_id || prior.cancelled) throw new Error('session-changed')
    if (await started()) return {thread, started: true}
    const {matches, foreign} = await inspect()
    if (foreign || matches.length > 1) {
      await cancel()
      throw new Error('session-changed')
    }
    if (matches.length) return prepared()
    if (await started()) return {thread, started: true}
    // The handoff may be between dequeue and its rollout write. An empty
    // queue alone is insufficient evidence to submit a second message.
    // Older records predate the submitted field. Retry an add only if the
    // record explicitly rules out a previous submission.
    if (prior.submitted !== false) return {...prepared(), confirming: true}
    await verifyEmptyThread(codex, home, thread, turn, threadOptions(turn, brief.cwd), open)
  } else {
    thread = await prepareSuccessor(codex, home, {turn, cwd: brief.cwd}, open)
    await mkdir(path.dirname(surfaceFile(home, thread)), {recursive: true, mode: 0o700})
    await writeFile(surfaceFile(home, thread), JSON.stringify({surface, source, key}), {mode: 0o600})
  }
  async function remember(submitted, cancelled = false) {
    const tmp = saved + '.' + process.pid + '.tmp'
    await writeFile(tmp, JSON.stringify({thread, turn: turn.turn_id, submitted, cancelled}), {mode: 0o600})
    await rename(tmp, saved)
  }
  await remember(false)
  let attempted = false
  try {
    await open(codex, env, async server => {
      const {matches, foreign} = await queueState(server, thread, source)
      if (foreign || matches.length) throw new Error('queue-conflict')
      await remember(true)
      if (!await allowed()) {
        await remember(false)
        throw new Error('session-changed')
      }
      attempted = true
      await server.call('thread/queue/add', {threadId: thread, clientUserMessageId: 'pirten-' + source,
        input: [{type: 'text', text: prompt, text_elements: []}]})
    })
  } catch (error) {
    if (!attempted) throw error
    if (!await allowed()) {
      await cancel()
      throw new Error('session-changed')
    }
    if (await started()) return {thread, started: true}
    const {matches, foreign} = await inspect()
    if (foreign || matches.length > 1) {
      await cancel()
      throw new Error('session-changed')
    }
    if (!matches.length) {
      if (error.message !== 'app-server-refused') return {...prepared(), confirming: true}
      await remember(false)
      throw error
    }
    // Lost acknowledgement: only this same thread can be opened again.
  }
  return prepared()
}

// The desktop app registers codex://. Only a checked thread id reaches the URL,
// and it is passed as one argument without a shell.
export function openDesktopThread(thread, start = spawn) {
  if (!threadId.test(thread)) throw new Error('bad-thread')
  const handler = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe')
  return new Promise((resolve, reject) => {
    const child = start(handler, ['url.dll,FileProtocolHandler', 'codex://threads/' + thread],
      {shell: false, windowsHide: true, stdio: 'ignore'})
    child.once('error', reject)
    child.once('exit', () => resolve())
  })
}

// Desktop-only installs have no codex on PATH. Use the copy inside the app.
export async function findDesktopCodex(query = run) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const {stdout} = await query(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'], {windowsHide: true, timeout: 15_000, encoding: 'utf8'})
    const bundled = path.join(stdout.trim().split(/\r?\n/)[0], 'app', 'resources', 'codex.exe')
    if (path.isAbsolute(bundled) && existsSync(bundled)) return [bundled]
  } catch {
    // No desktop app, or PowerShell is unavailable.
  }
}
