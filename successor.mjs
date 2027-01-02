// Prepare and queue without starting a turn. A Codex client (including the
// shared daemon) can consume the handoff when it opens that specific thread.
import { execFile, spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { isDeepStrictEqual as equal, promisify } from 'node:util'
import { branchPrompt, digest, findRollout, handoffFolder, handoffTag, samePath, surfaceFile, threadLines, userText } from './handoff.mjs'
import { directXingchi } from './xingchi.mjs'
import { controlChannel } from './codex-control.mjs'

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
  function receive(line) {
    let message
    try { message = JSON.parse(line) } catch { return }
    // A background handoff cannot answer interactive requests for the user.
    // Through the shared daemon, leave them to the user's own window.
    if (message.method) {
      observeTurn?.(message.method, message.params)
      if (message.id !== undefined && !shared) send({id: message.id, error: {code: -32601, message: 'unsupported'}})
      return
    }
    const call = waiting.get(message.id)
    if (!call) return
    waiting.delete(message.id)
    if (message.error) call.reject(new Error('app-server-refused'))
    else call.resolve(message.result)
  }
  const control = shared === 'control' && controlChannel(child, receive, fail)
  if (!control) createInterface({input: child.stdout}).on('line', receive)
  const send = control ? control.send : message => child.stdin.write(JSON.stringify(message) + '\n')
  return {
    // A standalone server owns the task. Install this listener before resume
    // so a fast start or finish cannot race its RPC reply.
    holdForTurn(thread, onTurn) {
      this.finished = new Promise(resolve => {
        const idle = setTimeout(done, timeout + 20_000)
        let after
        function done() {
          clearTimeout(idle)
          clearTimeout(after)
          resolve()
        }
        exited.then(done)
        observeTurn = (method, params) => {
          if (params?.threadId !== thread) return
          if (method === 'turn/started') {
            clearTimeout(idle)
            clearTimeout(after)
            onTurn?.(params.turn?.id)
          }
          // A message queued during the turn starts right after it.
          if (method === 'turn/completed') after = setTimeout(done, 1000)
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
      if (control) control.close()
      else child.stdin.end()
      await exited
      clearTimeout(timer)
    }
  }
}

export async function withServer(codex, env, work, shared = false) {
  const server = appServer(codex, env, shared ? 10_000 : 60_000, shared)
  try {
    try {
      // The name stays our own: it is recorded as the thread's originator.
      await server.call('initialize', {clientInfo: {name: 'pirten_guard', title: 'Pirten百轮守护', version: '1'},
        capabilities: {experimentalApi: true, requestAttestation: false}})
    } catch (error) {
      // This Codex cannot serve at all. Another installed one may.
      error.startup = true
      throw error
    }
    server.notify('initialized', {})
    return await work(server)
  } finally {
    if (server.finished) void server.finished.then(() => server.close())
    else await server.close()
  }
}

function profileError(field) {
  // Only fixed labels are logged.
  if (field) console.warn('[pirten-handoff]', 'settings-differ', field)
  throw new Error('app-server-profile')
}

// Compare permissions as Codex enforces them: Windows paths without case (it
// mixes drive letter cases), and an entry listed twice grants nothing more.
function canonical(value) {
  if (typeof value === 'string') {
    return process.platform === 'win32' && /^(?:[a-z]:[\\/]|\\\\)/i.test(value) ? path.resolve(value).toLowerCase() : value
  }
  if (Array.isArray(value)) {
    const items = value.map(canonical)
    return items.filter((item, i) => items.findIndex(other => equal(other, item)) === i)
  }
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonical(item)]))
}
const same = (a, b) => equal(canonical(a), canonical(b))

export function sandboxFor(policy) {
  const type = sandboxTypes[policy?.type]
  if (!Object.hasOwn(sandboxTypes, policy?.type)) profileError('sandbox')
  const result = {type}
  if (type !== 'dangerFullAccess') result.networkAccess = policy.network_access ?? false
  if (type === 'workspaceWrite') {
    result.writableRoots = policy.writable_roots ?? []
    result.excludeTmpdirEnvVar = policy.exclude_tmpdir_env_var ?? false
    result.excludeSlashTmp = policy.exclude_slash_tmp ?? false
  }
  return result
}

// The settings readHandoff chose: the failed turn's, with the user's later choices.
function threadOptions(turn, cwd, modelProvider, desktop) {
  const provider = turn.directProvider || modelProvider || desktop?.modelProvider || 'magpie'
  const prior = turn.applied || {}
  const policy = sandboxFor(turn.sandbox_policy)
  const model = turn.model
  // A permission that still differs from the latest one could not be
  // reproduced. Never widen it.
  if (!model || !turn.approval_policy || (prior.model && prior.model !== model)) profileError('model')
  if (prior.model_provider_id && prior.model_provider_id !== provider) profileError('provider')
  if (prior.cwd && !samePath(prior.cwd, cwd)) profileError('cwd')
  if (prior.approval_policy && !equal(prior.approval_policy, turn.approval_policy)) profileError('approval')
  if (prior.permission_profile && turn.permission_profile && !same(prior.permission_profile, turn.permission_profile)) {
    profileError('permissions')
  }
  const effort = turn.effort ?? prior.reasoning_effort
  // turn_context.summary can say "none" while the thread setting does not.
  const summary = prior.reasoning_summary ?? (turn.summary === 'none' ? undefined : turn.summary)
  // The applied settings are newer than an inherited turn_context. Never let an
  // older reviewer or plugin set widen what the user last chose.
  const serviceTier = prior.service_tier ?? turn.service_tier ?? null
  const approvalsReviewer = prior.approvals_reviewer ?? turn.approvals_reviewer
  const disabledPluginIds = prior.disabled_plugin_ids ?? turn.disabled_plugin_ids ?? []
  const common = {model, approvalPolicy: turn.approval_policy, approvalsReviewer, serviceTier}
  const profile = prior.active_permission_profile?.id
  const config = {}
  if (effort) config.model_reasoning_effort = effort
  if (summary) config.model_reasoning_summary = summary
  if (policy.type === 'workspaceWrite' && !profile) {
    config.sandbox_workspace_write = {
      network_access: policy.networkAccess, writable_roots: policy.writableRoots,
      exclude_tmpdir_env_var: policy.excludeTmpdirEnvVar, exclude_slash_tmp: policy.excludeSlashTmp
    }
  }
  const start = {...common, cwd, modelProvider: provider, ...(desktop && {projectId: desktop.projectId}), allowProviderModelFallback: false,
    runtimeWorkspaceRoots: prior.runtime_workspace_roots, threadSource: 'user', config,
    ...(profile ? {permissions: profile} : {sandbox: turn.sandbox_policy.type})}
  // A generic :workspace profile drops custom roots and both temporary-directory exclusions.
  const standard = equal(policy, sandboxFor({type: turn.sandbox_policy.type}))
  const permissions = profile || (standard && permissionProfiles[turn.sandbox_policy.type])
  const mode = prior.collaboration_mode
  const update = {...common, disabledPluginIds, effort, summary,
    personality: prior.personality ?? turn.personality,
    // The mode carries a model and effort of its own, which would win.
    collaborationMode: mode && {...mode, settings: {...mode.settings, model, reasoning_effort: effort ?? null}},
    ...(permissions ? {permissions} : {sandboxPolicy: policy})}
  return {start, update, policy, desktop, derived: Boolean(turn.derived_sandbox)}
}

// Codex reports an unset tier as "default" once a thread is reloaded.
const tier = value => value === 'default' ? null : value ?? null

// Settings repeated on every reload, so defaults never replace the source's.
function resumeSettings({start}) {
  return {cwd: start.cwd, model: start.model, modelProvider: start.modelProvider,
    approvalPolicy: start.approvalPolicy, approvalsReviewer: start.approvalsReviewer,
    serviceTier: start.serviceTier, config: start.config, runtimeWorkspaceRoots: start.runtimeWorkspaceRoots,
    ...(start.permissions ? {permissions: start.permissions} : {sandbox: start.sandbox})}
}

// The strict settings. Reasoning effort, service tier, reasoning summary,
// personality and mode text only affect style, so they never stop delivery.
function checkThread(response, options, id) {
  const {start} = options
  if (!threadId.test(id) || response?.thread?.id !== id || response.thread.source !== 'vscode' ||
      response.thread.originator !== 'pirten_guard') profileError('thread')
  if (options.desktop && (response.thread.cwd !== start.cwd || response.thread.threadSource !== 'user' ||
      (response.thread.projectId ?? null) !== (start.projectId ?? null))) profileError('project')
  checkSettings(response, options)
}

function checkSettings(response, {start, policy, derived}) {
  if (response.modelProvider !== start.modelProvider) profileError('provider')
  if (typeof response.cwd !== 'string' || !samePath(response.cwd, start.cwd)) profileError('cwd')
  if (response.model !== start.model) profileError('model')
  // A switched permission has no recorded sandbox expansion to compare.
  if (derived ? response.sandbox?.type !== policy.type : !same(response.sandbox, policy)) profileError('sandbox')
  if (!equal(response.approvalPolicy, start.approvalPolicy)) profileError('approval')
  if (start.approvalsReviewer && response.approvalsReviewer !== start.approvalsReviewer) profileError('reviewer')
  if (start.runtimeWorkspaceRoots && !same(response.runtimeWorkspaceRoots, start.runtimeWorkspaceRoots)) profileError('roots')
}

// Read the settings persisted by Codex itself. Some versions report serviceTier=null
// over RPC even when the thread has an explicit priority tier in its rollout.
// Returns the cosmetic settings that did not stick.
async function checkPersisted(home, thread, turn, {start, update}) {
  const file = await findRollout(home, thread)
  if (!file) profileError('settings')
  let applied, context
  for await (const line of createInterface({input: createReadStream(file), crlfDelay: Infinity})) {
    if (!line.trim()) continue
    const {type, payload} = JSON.parse(line)
    if (type === 'turn_context') context = payload
    if (type === 'event_msg' && payload.type === 'thread_settings_applied' && payload.thread_id === thread) {
      applied = payload.thread_settings
    }
    if ((type === 'event_msg' && payload.type === 'task_started') ||
        (type === 'response_item' && payload.role === 'user' && userText(payload))) profileError('activity')
  }
  const expected = turn.permission_profile ?? turn.applied?.permission_profile
  if (!applied) profileError('settings')
  if (expected && !same(applied.permission_profile, expected)) profileError('permissions')
  if (turn.file_system_sandbox_policy && !same(context?.file_system_sandbox_policy, turn.file_system_sandbox_policy)) {
    profileError('sandbox')
  }
  if (applied.model !== turn.model) profileError('model')
  if (applied.model_provider_id !== start.modelProvider) profileError('provider')
  // The desktop app adds each thread its own visualisation folder.
  const own = path.join(home, 'visualizations').toLowerCase()
  const roots = list => (list || []).filter(root => !String(root).toLowerCase().startsWith(own))
  if (turn.applied?.runtime_workspace_roots &&
      !same(roots(applied.runtime_workspace_roots), roots(turn.applied.runtime_workspace_roots))) {
    profileError('roots')
  }
  if (!equal(applied.approval_policy, update.approvalPolicy)) profileError('approval')
  if (update.approvalsReviewer && applied.approvals_reviewer !== update.approvalsReviewer) profileError('reviewer')
  if (!same(applied.disabled_plugin_ids ?? [], update.disabledPluginIds)) profileError('plugins')
  const mode = update.collaborationMode
  if ((applied.collaboration_mode?.mode ?? 'default') !== (mode?.mode ?? 'default')) profileError('collaboration-mode')
  return Object.entries({
    'service-tier': tier(applied.service_tier) !== tier(update.serviceTier),
    'reasoning-effort': (applied.reasoning_effort ?? null) !== (update.effort ?? null),
    'reasoning-summary': update.summary && (applied.reasoning_summary ?? context?.summary) !== update.summary,
    personality: update.personality && (applied.personality ?? context?.personality) !== update.personality,
    'mode-text': mode && !equal(applied.collaboration_mode, mode)
  }).filter(([, differs]) => differs).map(([name]) => name)
}

export function environment(home) {
  const env = {...process.env, CODEX_HOME: home}
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  return env
}

// Threads whose cosmetic differences were already logged.
const noted = new Set()

async function verifyEmptyThread(codex, home, thread, turn, options, open) {
  // Cold resume, with no settings overrides and no queued input, exposes defaults
  // that would otherwise silently replace the original policy on desktop.
  const resumed = await open(codex, environment(home), async server => {
    if (turn.directProvider) {
      await checkDirectRoute(server, turn, options.start.cwd)
      // Loading a queued thread would start a model turn on this helper.
      const queue = await server.call('thread/queue/list', {threadId: thread})
      if (queue?.data?.length !== 0 || queue.nextCursor) throw new Error('session-changed')
    }
    return server.call('thread/resume', {threadId: thread, excludeTurns: true})
  })
  checkThread(resumed, options, thread)
  if (!same(resumed.disabledPluginIds ?? [], options.update.disabledPluginIds)) profileError('plugins')
  if (options.update.permissions && resumed.activePermissionProfile?.id !== options.update.permissions) {
    profileError('permissions')
  }
  const differing = new Set(await checkPersisted(home, thread, turn, options))
  if (options.update.effort && resumed.reasoningEffort !== options.update.effort) differing.add('reasoning-effort')
  if (resumed.serviceTier && tier(resumed.serviceTier) !== tier(options.update.serviceTier)) differing.add('service-tier')
  if (differing.size && !noted.has(thread)) {
    noted.add(thread)
    console.warn('[pirten-handoff]', thread.slice(0, 8), 'not-applied', [...differing].join(','))
  }
}

export async function checkDirectRoute(server, turn, cwd) {
  if (!turn.directProvider) return
  const {config} = await server.call('config/read', {cwd, includeLayers: false})
  if (!directXingchi(config, turn.directProvider)) profileError('direct-provider')
}

// A cold read of the source must retain Codex's persisted permissions. Do not
// replace them with settings from the Magpie host's environment.
export async function loadOriginal(server, threadId, turn, cwd) {
  const options = threadOptions(turn, cwd)
  const response = await server.call('thread/resume', {threadId, excludeTurns: true})
  if (response?.thread?.id !== threadId) profileError('thread')
  checkSettings(response, options)
  if (!same(response.disabledPluginIds ?? [], options.update.disabledPluginIds)) profileError('plugins')
  const profile = turn.applied?.active_permission_profile?.id
  if (profile && response.activePermissionProfile?.id !== profile) profileError('permissions')
}

export async function prepareSuccessor(codex, home, {turn, cwd, existing, saveTarget, title, desktop, modelProvider}, open = withServer) {
  if (!codex) throw new Error('app-server-missing')
  const options = threadOptions(turn, cwd, modelProvider, desktop)
  const thread = await open(codex, environment(home), async server => {
    await checkDirectRoute(server, turn, cwd)
    // On a retry the caller has already checked that no message is queued.
    // Never start another thread once the server supplied a usable ID.
    const response = existing
      ? await server.call('thread/resume', {...resumeSettings(options), threadId: existing})
      : await server.call('thread/start', options.start)
    const id = existing || response?.thread?.id
    if (!existing && threadId.test(id)) await saveTarget?.(id, true)
    checkThread(response, options, id)
    if (existing && response.thread.turns?.length) throw new Error('session-changed')
    if (turn.directProvider) {
      // A named, empty thread persists across Codex restarts. Its first item
      // will be the ordinary handoff prompt consumed by the official client.
      if (!title) profileError('title')
      await title(server, id)
    } else if (!existing) {
      await server.call('thread/inject_items', {threadId: id, items: [
        {type: 'message', role: 'developer', content: [{type: 'input_text', text: marker}]}]})
      // Only a convenience: a failure here must not stop the handoff.
      if (title) await title(server, id).catch(() => {})
    }
    const settings = {threadId: id, ...options.update}
    // Reapplying the initial default mode makes Codex fill in built-in instructions.
    // Omit it only from the RPC. Cold reload still checks the exact source mode.
    if (equal(settings.collaborationMode, {mode: 'default', settings: {
      model: settings.model, reasoning_effort: settings.effort ?? null, developer_instructions: null
    }})) delete settings.collaborationMode
    await server.call('thread/settings/update', settings)
    return id
  })
  await verifyEmptyThread(codex, home, thread, turn, options, open)
  await saveTarget?.(thread, false)
  return thread
}

// A read-only queue lookup must never resume the thread: loading it can
// deliver the queued message. Identify only this plugin's own handoff.
async function queueState(server, thread, source) {
  const matches = [], branches = []
  let cursor, foreign = false
  do {
    const page = await server.call('thread/queue/list', {threadId: thread, cursor})
    for (const entry of page.data) {
      // The handoff, or a later message this plugin queued for the same source.
      if (entry.clientUserMessageId?.startsWith('pirten-followup-' + source + '-') ||
          entry.clientUserMessageId?.startsWith('pirten-resume-' + source + '-') ||
          (entry.clientUserMessageId === 'pirten-' + source && entry.input?.[0]?.text?.match(handoffTag)?.[1] === source)) {
        matches.push(entry.id)
      } else if (entry.clientUserMessageId === 'pirten-branch-' + source &&
          entry.input?.length === 1 && entry.input[0].text === branchPrompt) {
        branches.push(entry.id)
      } else foreign = true
    }
    cursor = page.nextCursor
  } while (cursor)
  return {matches, branches, foreign}
}

// Returns how many of this source's messages were taken back.
export async function withdrawHandoff(codex, home, thread, source, open = withServer) {
  return open(codex, environment(home), async server => {
    const {matches, branches} = await queueState(server, thread, source)
    for (const queuedSubmissionId of [...matches, ...branches]) {
      await server.call('thread/queue/delete', {threadId: thread, queuedSubmissionId})
    }
    return matches.length + branches.length
  })
}

// True once the queued handoff has reached the thread's history.
// A dequeued message starts a turn within moments. A thread that still has none
// after two minutes never received the handoff.
async function neverRan(home, thread) {
  let file
  try { file = await findRollout(home, thread) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!file) return false
  for await (const line of threadLines(home, file)) {
    if (line.includes('"task_started"')) return false
  }
  return true
}

export async function handoffStarted(home, thread, source) {
  let file
  try { file = await findRollout(home, thread) } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!file) return false
  // A rewound thread keeps an earlier delivery in the record it points back to.
  for await (const line of threadLines(home, file)) {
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
export async function successorFor(home, {turn, brief, prompt, surface, current, key, desktop, modelProvider}, codex, open = withServer) {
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
  const inspect = () => open(codex, env, async server => {
    await checkDirectRoute(server, turn, brief.cwd)
    return queueState(server, thread, source)
  })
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
  async function activate(shared = true, {onTurn, check} = {}) {
    if (await started()) return true
    // Nobody can approve anything in a background server.
    if (!shared && turn.approval_policy !== 'never') throw new Error('needs-open')
    const options = threadOptions(turn, brief.cwd, modelProvider, desktop)
    return open(codex, env, async server => {
      // The Mac client verifies both threads and the exact queue before starting in the background.
      if (desktop && !shared && !await check?.(server)) return false
      const {matches, foreign} = desktop ? await queueState(server, thread, source) : await waitingMessage(server)
      if (foreign || matches.length !== 1 || !await allowed()) return false
      await remember(true, false, false, false, true)
      if (!shared) server.holdForTurn(thread, onTurn)
      const reply = await server.call('thread/resume', {...resumeSettings(options), threadId: thread, excludeTurns: true})
      if (desktop) {
        try { checkThread(reply, options, thread) }
        catch (error) { await server.close?.(); throw error }
      }
      return reply?.thread?.id === thread
    }, shared)
  }
  // The reply to queue/add can be lost before the message is stored.
  async function waitingMessage(server) {
    let state = await queueState(server, thread, source)
    if (!state.foreign && !state.matches.length && await lost() && await allowed()) {
      await remember(true, false, false, true)
      await server.call('thread/queue/add', handoff)
      state = await queueState(server, thread, source)
    }
    return state
  }
  // Submit a lost message again without loading the thread, so a window can.
  async function requeue() {
    if (await started()) return false
    return open(codex, env, async server => {
      await checkDirectRoute(server, turn, brief.cwd)
      const {matches, foreign} = await waitingMessage(server)
      return !foreign && matches.length === 1
    })
  }
  async function lost() {
    let record
    try { record = JSON.parse(await readFile(saved, 'utf8')) } catch { return false }
    return record.submitted === true && !record.resubmitted && !record.cancelled && !record.acked &&
      Date.now() - record.at > 120_000 && await neverRan(home, thread)
  }
  async function saveTarget(id, initializing) {
    if (id === source) profileError()
    thread = id
    await remember(false, false, initializing)
  }
  const prepared = () => ({thread, started: false, cancel, requeue, ...(!turn.directProvider && {activate})})
  // The terminal helper finds a shared tab by the name in its status line.
  // Generated titles often repeat along a chain of handoffs.
  const title = async (server, id) => {
    if (turn.directProvider) {
      const original = await server.call('thread/read', {threadId: source, includeTurns: false})
      if (original.thread?.id !== source || original.thread.modelProvider !== turn.directProvider ||
          !samePath(original.thread.cwd, brief.cwd)) profileError('source')
      const base = (original.thread.name || '原会话').replace(/[\r\n]/g, ' ').trim()
      const priorName = /^接续(\d*)(.+)$/.exec(base)
      const next = priorName ? '接续' + (Number(priorName[1] || 1) + 1) + priorName[2] : '接续' + base
      await server.call('thread/name/set', {threadId: id, name: Array.from(next).slice(0, 82).join('')})
      return
    }
    if (surface === 'desktop' && desktop) {
      await server.call('thread/name/set', {threadId: id,
        name: 'Pirten 接续 · ' + (path.basename(brief.cwd) || 'Codex').slice(0, 70) + ' · ' + source.slice(-6)})
      return
    }
    const read = await server.call('thread/read', {threadId: source, includeTurns: false}).catch(() => undefined)
    const base = (read?.thread?.name || 'Pirten 接续').replace(/[·\r\n\\/]+/g, ' ').replace(/（接续 [0-9a-f]{4}）$/, '')
    await server.call('thread/name/set', {threadId: id, name: Array.from(base).slice(0, 20).join('') + '（接续 ' + id.slice(-4) + '）'})
  }
  const handoff = {get threadId() { return thread }, clientUserMessageId: 'pirten-' + source,
    // Pictures of the kept messages go with the brief that mentions them.
    input: [{type: 'text', text: prompt, text_elements: []},
      ...(turn.attachments || []).map(({url, detail}) => ({type: 'image', url, ...(detail && {detail})}))]}
  // A thread whose setup stopped before its first item was never written and
  // cannot be resumed. Nothing was queued on it, so start over.
  if (prior?.initializing && prior.turn === turn.turn_id && threadId.test(thread) && !await findRollout(home, thread)) {
    prior = thread = undefined
  }
  // The user may have changed the source's permissions since this successor was
  // prepared. Its queued message must not run under the old ones.
  async function outdated() {
    try {
      await checkPersisted(home, thread, turn, threadOptions(turn, brief.cwd, modelProvider, desktop))
      return false
    } catch (error) {
      if (error.message === 'app-server-profile') return true
      throw error
    }
  }
  if (prior && !prior.initializing && !prior.cancelled && prior.turn === turn.turn_id && threadId.test(thread) &&
      !await started() && await findRollout(home, thread) && await outdated() &&
      (await inspect()).matches.length === 1) {
    await withdrawHandoff(codex, home, thread, source, open)
    if (await started()) return {thread, started: true}
    prior = thread = undefined
  }
  if (prior) {
    if (!threadId.test(thread) || prior.turn !== turn.turn_id || prior.cancelled) throw new Error('session-changed')
    if (await started()) return {thread, started: true}
    const {matches, branches, foreign} = await inspect()
    if (foreign || matches.length > 1 || branches.length > (desktop?.askBranch ? 1 : 0)) {
      await cancel()
      throw new Error('session-changed')
    }
    if (matches.length) return prepared()
    if (await started()) return {thread, started: true}
    // The handoff may be between dequeue and its rollout write. An empty
    // queue alone is insufficient evidence to submit a second message.
    // Old records with no submitted flag may already have been dequeued.
    if (prior.submitted !== false) return {...prepared(), confirming: true}
  }
  if (!prior || prior.initializing) {
    await prepareSuccessor(codex, home, {turn, cwd: brief.cwd, existing: thread, saveTarget, title, desktop, modelProvider}, open)
  } else if (!desktop || !(await inspect()).branches.length) {
    await verifyEmptyThread(codex, home, thread, turn, threadOptions(turn, brief.cwd, modelProvider, desktop), open)
  }
  await mkdir(path.dirname(surfaceFile(home, thread)), {recursive: true, mode: 0o700})
  await writeFile(surfaceFile(home, thread), JSON.stringify({surface, source, key,
    ...(turn.directProvider && {directProvider: turn.directProvider, promptDigest: digest(prompt)})}), {mode: 0o600})
  async function remember(submitted, cancelled = false, initializing = false, resubmitted = false, acked = false) {
    const tmp = saved + '.' + process.pid + '.tmp'
    await writeFile(tmp, JSON.stringify({thread, turn: turn.turn_id, submitted, cancelled, initializing,
      at: Date.now(), resubmitted, acked, ...(desktop && {macProvider: desktop.provider})}), {mode: 0o600})
    await rename(tmp, saved)
  }
  let attempted = false
  try {
    await open(codex, env, async server => {
      await checkDirectRoute(server, turn, brief.cwd)
      const {matches, branches, foreign} = await queueState(server, thread, source)
      if (foreign || matches.length || branches.length > (desktop?.askBranch ? 1 : 0)) throw new Error('queue-conflict')
      if (desktop?.askBranch && !branches.length) {
        if (!await allowed()) throw new Error('session-changed')
        await server.call('thread/queue/add', {threadId: thread, clientUserMessageId: 'pirten-branch-' + source,
          input: [{type: 'text', text: branchPrompt, text_elements: []}]})
      }
      await remember(true)
      if (!await allowed()) {
        await remember(false)
        throw new Error('session-changed')
      }
      attempted = true
      await server.call('thread/queue/add', handoff)
      await remember(true, false, false, false, true)
    })
  } catch (error) {
    if (!attempted) throw error
    if (!await allowed()) {
      await cancel()
      throw new Error('session-changed')
    }
    if (await started()) return {thread, started: true}
    const {matches, branches, foreign} = await inspect()
    if (foreign || matches.length > 1 || branches.length > (desktop?.askBranch ? 1 : 0)) {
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

// A live Codex keeps its writer lock file locked. One left by a dead process
// can be read.
export async function writerHeld(home, thread) {
  try {
    await readFile(path.join(home, 'thread-writer-locks', thread + '.lock'))
    return false
  } catch (error) {
    return error.code !== 'ENOENT'
  }
}

// Load an existing successor with its checked settings, so Codex runs what is
// queued. `input` also starts a turn, to continue a run that was cut off.
export async function resumeThread(codex, home, {turn, cwd, thread, modelProvider, desktop, input, clientId, onTurn, beforeResume}, shared, open = withServer) {
  if (!codex) throw new Error('app-server-missing')
  if (!shared && turn.approval_policy !== 'never') throw new Error('needs-open')
  const options = threadOptions(turn, cwd, modelProvider, desktop)
  return open(codex, environment(home), async server => {
    if (beforeResume && !await beforeResume(server)) return false
    if (!shared) server.holdForTurn(thread, onTurn)
    const response = await server.call('thread/resume', {...resumeSettings(options), threadId: thread, excludeTurns: true})
    try {
      checkThread(response, options, thread)
    } catch (error) {
      // Stop a queued message before it runs with other settings.
      await server.close?.()
      throw error
    }
    if (input) {
      const {start, update, policy} = options
      const reply = await server.call('turn/start', {threadId: thread, clientUserMessageId: clientId, input, cwd: start.cwd,
        model: start.model, approvalPolicy: start.approvalPolicy, approvalsReviewer: start.approvalsReviewer,
        ...(start.serviceTier && {serviceTier: start.serviceTier}), effort: update.effort, summary: update.summary,
        ...(update.permissions ? {permissions: update.permissions} : {sandboxPolicy: policy})})
      return reply?.turn?.id ?? true
    }
    return true
  }, shared)
}

// Queue one message on an existing thread, once per client id.
export async function queueMessage(codex, home, thread, clientId, input, open = withServer) {
  if (!codex) throw new Error('app-server-missing')
  await open(codex, environment(home), async server => {
    let cursor
    do {
      const page = await server.call('thread/queue/list', {threadId: thread, cursor})
      if (page.data.some(entry => entry.clientUserMessageId === clientId)) return
      cursor = page.nextCursor
    } while (cursor)
    await server.call('thread/queue/add', {threadId: thread, clientUserMessageId: clientId, input})
  })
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
// PowerShell takes a while to start, so keep the answer. An app update moves
// the package folder, and a missing saved binary is looked up again.
let bundledCache
export async function findDesktopCodex(query = run) {
  const cached = query === run && bundledCache
  if (cached && (cached.command ? existsSync(cached.command[0]) : Date.now() - cached.at < 60_000)) return cached.command
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  let command
  try {
    const {stdout} = await query(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'], {windowsHide: true, timeout: 15_000, encoding: 'utf8'})
    const bundled = path.join(stdout.trim().split(/\r?\n/)[0], 'app', 'resources', 'codex.exe')
    if (path.isAbsolute(bundled) && existsSync(bundled)) command = [bundled]
  } catch {
    // No desktop app, or PowerShell is unavailable.
  }
  if (query === run) bundledCache = {command, at: Date.now()}
  return command
}
