import { createReadStream, existsSync, readFileSync, watch } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { cleanupReadBrief, expireRetainedBriefs, findRollout, selectedProviders, threadSurface } from './handoff.mjs'
import { pauseUsage, followUsage as readUsage, fresh, requestKey, staleAfter } from './usage.mjs'
export { rescan } from './usage.mjs'
import { archiveQueue, createGuard, handoffDelay } from './mac-guard.mjs'
export { archiveQueue, createGuard, handoffDelay }

// 兼容 Mac 原有的本地回放入口。
export function followUsage(file,consume,success,...args) {
  if (typeof args[0]!=='string') return readUsage(file,consume,success,...args)
  const [,belay,onFailure,desktop]=args
  return readUsage(file,consume,success,onFailure,undefined,{mac:{belay,desktop,strict:true}})
}
import { childThread, codexBinaries, findCodex, recoverDrafts, recoverFocus, recoverPending, transfer, watchRuns,
  withdrawPending } from './launch.mjs'
import { findDesktopCodex, resumeThread, threadId } from './successor.mjs'
import { clearNotice, notify, startStatus } from './runtime.mjs'
import { continueSubagents, recoverSubagents, withdrawSubagents } from './subagent.mjs'
import { observeChild } from './threads.mjs'
import { workerRequest, workerResponse } from './worker-gateway.mjs'
import { prepareImagePaths } from './images.mjs'
import { pollDesktopArchives } from './windows-archive.mjs'
import { continuation, handoffRetentionHours, inScope, installedPlugin, magpieConfigDir } from './config.mjs'
import { historyPanel } from './history.mjs'
export { installedPlugin } from './config.mjs'
import { isStopped, recordStop, supplierStop } from './stop.mjs'
import { createNativeGuard } from './codex-watcher.mjs'

const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const configDir = magpieConfigDir()
const usage = path.join(configDir, 'usage.jsonl')
const config = path.join(configDir, 'plugins.json')
const folder = fileURLToPath(new URL('.', import.meta.url))
const idleHelper = fileURLToPath(new URL('./idle_review.py', import.meta.url))

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

export function reviewScheduler(start, every = setInterval, cancel = clearInterval) {
  let timer, since, child, ready
  function tick() {
    try {
      if (!child) {
        const worker = start()
        if (!worker) return
        child = worker
        ready = true
        const forget = () => { if (worker === child) child = undefined }
        worker.on('error', error => { forget(); logError(error) })
        worker.on('close', forget)
        worker.stdin.on('error', forget)
        createInterface({input: worker.stdout}).on('line', line => {
          // The saved switch no longer matches: stop until a request brings new options.
          if (line === 'stopped' && worker === child) {
            cancel(timer)
            child = timer = since = undefined
          } else if (line === 'ready' && worker === child) ready = true
          else if (/^(?:[0-9a-f]{8}|worker) [a-zA-Z-]+$/.test(line)) console.info('[pirten-review]', line)
        })
      }
      if (ready && child.stdin.writable) {
        ready = false
        child.stdin.write(String(since) + '\n')
      }
    } catch (error) { logError(error) }
  }
  return options => {
    // An empty selection still tracks children, but can never dispatch a review.
    const next = options?.idleReview === true &&
      Number.isSafeInteger(options.reviewSince) && options.reviewSince > 0 ? options.reviewSince : undefined
    if (next === since) return
    if (timer) cancel(timer)
    child?.stdin.end()
    child = timer = undefined
    since = next
    if (!since) return
    timer = every(tick, 30000)
    timer?.unref?.()
    tick()
  }
}

const python = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')
export async function observedClient(home, id) {
  const file = await findRollout(home, id)
  if (!file) return
  const stream = createReadStream(file)
  try {
    for await (const line of createInterface({input: stream, crlfDelay: Infinity})) {
      if (!line.trim()) continue
      const record = JSON.parse(line)
      const meta = record.payload
      if (record.type !== 'session_meta' || meta?.id !== id ||
          (meta.thread_source && meta.thread_source !== 'user')) return
      return threadSurface(home, meta, id)
    }
  } finally { stream.destroy() }
}

const observed = {}
let recentSession, nextCheck = 0
async function observe(id) {
  const at = Date.now()
  if (recentSession === id && at < nextCheck) return
  if (recentSession !== id) delete observed.delivery
  recentSession = id
  nextCheck = at + 30000
  let client = await observedClient(home, id)
  if (!client && recentSession === id) {
    // On the first request Codex may still be flushing session_meta.
    await new Promise(resolve => setTimeout(resolve, 1200))
    client = await observedClient(home, id)
  }
  if (id !== recentSession) return
  if (!client) nextCheck = 0
  observed.client = client
  refreshStatus?.()
}

export function reviewLauncher(launch, lookup = findCodex, bundled = findDesktopCodex, report = () => {}) {
  let searching, command, retryAt = 0
  return () => {
    command ||= lookup()
    if (command) return launch(command)
    if (!searching && Date.now() >= retryAt) {
      searching = bundled().then(found => {
        command = found
        report(Boolean(found))
        retryAt = Date.now() + 60000
      }).catch(logError).finally(() => { searching = undefined })
    }
    // Keep recording child activity if the bundled executable was unavailable.
    if (!searching) return launch([])
  }
}

const startReview = reviewLauncher(codex =>
  spawn(python, ['-3', '-I', '-B', idleHelper, ...codex],
    {windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore']}), findCodex, findDesktopCodex,
  found => { observed.reviewAvailable = found; refreshStatus?.() })

// Only the optional original-window mode needs console access. A py.exe
// launcher can be installed without a working interpreter.
let pythonFailed = false
const consoleReview = reviewScheduler(() => {
  const child = startReview()
  if (child) {
    const fallback = () => {
      pythonFailed = true
      review(reviewOptions)
    }
    child.once('error', fallback)
    child.once('close', code => { if (code && !pythonFailed) fallback() })
  }
  return child
})

let reviewOptions, reviewTimer, worker, scanning = false
async function scanReviews() {
  if (scanning || !reviewTimer) return
  scanning = true
  try {
    const commands = []
    for await (const command of codexBinaries('cli')) commands.push(command)
    if (!reviewTimer) return
    if (!worker) {
      const next = new Worker(new URL('./review.worker.mjs', import.meta.url), {smol: true})
      worker = next
      next.unref?.()
      next.onmessage = ({data}) => {
        if (worker !== next) return
        scanning = false
        observed.reviewAvailable = data.available
        refreshStatus?.()
        if (data.stopped) review(undefined)
      }
      next.onerror = () => {
        if (worker !== next) return
        next.terminate()
        worker = undefined
        scanning = false
        observed.reviewAvailable = 'unavailable'
        refreshStatus?.()
      }
    }
    worker.postMessage({home, usage, config, folder, commands, since: reviewOptions.reviewSince})
  } catch (error) {
    scanning = false
    observed.reviewAvailable = 'unavailable'
    logError(error)
    refreshStatus?.()
  }
}

function review(options) {
  reviewOptions = options
  const enabled = options?.idleReview === true && Number.isSafeInteger(options.reviewSince) && options.reviewSince > 0
  const useConsole = enabled && deliveryMode(options) === 'window' && !pythonFailed && existsSync(python)
  consoleReview(useConsole ? options : undefined)
  if (!enabled || useConsole) {
    clearInterval(reviewTimer)
    reviewTimer = undefined
    scanning = false
    worker?.postMessage({stop: true})
    worker = undefined
  } else if (!reviewTimer) {
    reviewTimer = setInterval(scanReviews, 30_000)
    reviewTimer.unref()
    void scanReviews()
  }
}

let timer, settings, watcher, events, wake
let cursorTask = Promise.resolve()
const pending = new Map()
const running = new Map()
const checked = new Set()
const cleaning = new Map()
function viewerEnabled() {
  if (process.platform !== 'darwin' && !settings?.historyViewer) return false
  try {
    const {plugins} = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, ''))
    return installedOptions(plugins, folder)?.historyViewer === true
  } catch { return false }
}

const panel = historyPanel(home, {allowed: viewerEnabled})
const pluginHost = process.versions.bun && !import.meta.main
let refreshStatus = process.platform === 'win32' && pluginHost
  ? startStatus(home, () => Boolean(timer), observed, () => panel.read(viewerEnabled(), recentSession))
  : undefined

function scheduleCleanup(reader) {
  if (checked.has(reader) || cleaning.has(reader)) return
  // The gateway can finish slightly before Codex flushes its usage record.
  const task = setTimeout(async () => {
    try {
      const result = await cleanupReadBrief(home, reader, undefined, undefined,
        settings?.handoffRetentionHours ?? handoffRetentionHours())
      if (result !== 'waiting') {
        if (checked.size >= 256) checked.delete(checked.values().next().value)
        checked.add(reader)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logError(error)
    } finally {
      cleaning.delete(reader)
    }
  }, 1500)
  cleaning.set(reader, task)
}

// Still undecided: the request stays in the cursor and is tried again.
const unfinished = new Set(['app-server-failed', 'codex-missing', 'subagent-waiting', 'claimed', 'resume-unconfirmed'])

export function retryDelay(retry, reason) {
  // An unconfirmed delivery opens windows again, so it backs off much further.
  return reason === 'resume-unconfirmed'
    ? Math.min(10 * 60_000, 30_000 * 2 ** (retry - 1)) : Math.min(60_000, 5000 * retry)
}

// A retired host gets no more requests, yet may still hold delayed work. The
// saved options say whether the user has since switched it off for a supplier.
export function savedSwitch(plugins, folder) {
  const plugin = installedPlugin(plugins, folder)
  if (plugin?.off || plugin?.disabled) return () => false
  if (!plugin) return (_, request) => !request?.nativeError
  const options = plugin.options || {}
  const providers = selectedProviders(options)
  const preferences = continuation(options)
  return (provider, request) => options.enabled !== false && providers.has(provider) && inScope(preferences, request) &&
    (!request?.nativeError || options.nativeFailures !== false)
}

function savedOn(provider, request) {
  try {
    return savedSwitch(JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, '')).plugins, folder)(provider, request)
  } catch {
    // A native event has no incoming Magpie request proving that we're enabled.
    return !request?.nativeError
  }
}

// A subagent request stays until its message reaches the conversation.
const childUnfinished = new Set(['app-server-failed', 'codex-missing', 'subagent-waiting', 'subagent-queued',
  'subagent-interrupted'])
// Whether a request stays in the cursor for another attempt.
export function retries(request, status, now = Date.now()) {
  if (!request.child && status === 'missing') return now - request.ended < 60_000
  return request.child ? childUnfinished.has(status)
    : unfinished.has(status) && now - request.ended < 7 * 24 * 60 * 60_000 &&
      !(status === 'resume-unconfirmed' && (request.retry || 0) >= 3)
}

// Outcomes of a subagent continuation the user should hear about.
const childOutcomes = new Set(['subagent-queued', 'subagent-interrupted', 'app-server-profile', 'missing-directory',
  'history-unreadable', 'codex-missing', 'app-server-failed', 'subagent-early-limit', 'subagent-loop-guard'])

async function reportSubagents(request, status) {
  if (['subagent-resumed', 'handled', 'cancelled', 'parent-unselected'].includes(status)) {
    return clearNotice(home, request.id, undefined, 'child')
  }
  if (!childOutcomes.has(status) || (status === 'app-server-failed' && !(request.retry >= 3))) return
  const thread = await childThread(home, request.id) || request.id
  await notify(home, request.id, status, {thread, surface: await observedClient(home, thread).catch(() => undefined),
    kind: 'child', event: request.ended})
}

function selected(provider, request) {
  return settings.enabled && settings.providers.has(provider) && inScope(settings.preferences, request) &&
    (!request?.nativeError || settings.nativeFailures)
}

function schedule(request) {
  // Only a usage row owns a cursor entry. Native and usage timestamps can
  // differ, so both ultimately claim the same on-disk source/turn lock.
  const key = request.nativeError ? request.id + ':native:' + request.turn : requestKey(request)
  const origin = request.nativeError ? undefined : watcher
  if (!selected(request.provider, request)) return origin?.complete(request)
  if (pending.has(key) || running.has(key)) return
  const delay = request.retry ? retryDelay(request.retry, request.reason) : handoffDelay(request.ended, settings.delaySeconds)
  const task = setTimeout(async () => {
    if (pending.get(key) !== task) return
    pending.delete(key)
    if (!selected(request.provider, request)) {
      origin?.complete(request)
      return
    }
    if (!savedOn(request.provider, request)) {
      cancelQueued(savedOn)
      origin?.complete(request)
      return
    }
    const job = {controller: new AbortController(), provider: request.provider, scope: request}
    running.set(key, job)
    let retry = false, reason
    // A retry long after the failure must not repeat what the user has done since.
    const attempt = {...request, preferences: settings.preferences, archiveOriginal: settings.archiveOriginal}
    if (Date.now() - request.ended > staleAfter && request.retry) attempt.late = true
    // A retired host hears no more requests: watch the saved switch itself.
    const watch = setInterval(() => { if (!savedOn(request.provider, job.scope)) job.controller.abort() }, 1000)
    try {
      if (settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)) {
        console.info('[pirten-handoff]', request.id.slice(0, 8), 'stopped-after-rejection')
        return
      }
      let status
      if (!request.child && !request.followChild) {
        status = await transfer(home, {...attempt, signal: job.controller.signal, deliveryMode: settings.deliveryMode,
          resumeAfterStop: settings.resumeAfterStop, stopOnRejection: settings.stopOnRejection,
          onScope: scope => { job.scope = {...scope, nativeError: request.nativeError} },
          active: () => !job.controller.signal.aborted && selected(request.provider, job.scope) &&
            savedOn(request.provider, job.scope)})
      }
      if (request.child || request.followChild || (status === 'skipped' && request.hint)) {
        // Keep the original usage cursor key throughout this retry.
        if (!request.child) request = {...request, followChild: true}
        job.scope = {...attempt, child: true}
        status = await continueSubagents(home, job.scope, {usage, signal: job.controller.signal, deliveryMode: settings.deliveryMode,
          wake: async (dir, input) => {
            const command = findCodex() || await findDesktopCodex()
            return resumeThread(command, dir, input, false)
          },
          // The window's own Codex first, the other one as a fallback.
          codex: surface => surface === 'desktop' ? [findDesktopCodex, findCodex] : [findCodex, findDesktopCodex],
          // Both the interrupted child and the actual recipient must be selected.
          allowed: async (provider = request.provider) => selected(provider, job.scope) && savedOn(provider, job.scope) &&
            !(settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop))})
      }
      retry = retries(job.scope.child ? job.scope : request, status)
      reason = status
      panel.invalidate()
      if (job.scope.child) await reportSubagents(request, status)
      if (request.id === recentSession) {
        if (['app-server-failed', 'resumed', 'desktop', 'desktop-not-opened', 'same-tab-not-ready'].includes(status)) {
          observed.delivery = status
          // A later outcome replaces an earlier "retrying" line.
        } else delete observed.delivery
      }
      refreshStatus?.()
      // A queued subagent message is checked every minute: log only changes.
      if (!job.scope.child || status !== request.last) console.info('[pirten-handoff]', request.id.slice(0, 8), status)
      request = {...request, last: status}
    } catch (error) {
      logError(error)
      // A passing I/O error must not drop the failure from the cursor. Nothing
      // else records a subagent request, so that one is never given up.
      retry = Boolean(job.scope.child) || (request.retry || 0) < 5
    } finally {
      clearInterval(watch)
      running.delete(key)
      if (retry && !job.controller.signal.aborted) schedule({...request, retry: (request.retry || 0) + 1, reason})
      else origin?.complete(request)
    }
  }, delay)
  pending.set(key, task)
}

async function judge(row) {
  if (!settings.enabled || !settings.stopOnRejection) return
  const rejection = supplierStop(row, settings.providers, settings.resumeAfterStop)
  if (!rejection) return
  // Stop in-flight input immediately, including when persisting the stop is slow.
  for (const task of pending.values()) clearTimeout(task)
  pending.clear()
  for (const job of running.values()) job.controller.abort()
  try {
    if (await isStopped(home, settings.resumeAfterStop)) return true
    await recordStop(home, rejection)
    cancelQueued()
    refreshStatus?.()
    console.warn('[pirten-handoff]', rejection.session.slice(0, 8), 'stopped-after-rejection', rejection.category)
  } catch (error) { logError(error) }
  return true
}

// Messages already queued on a root must not run after a pause or a switch-off.
// `keep` says which suppliers' queued messages may still run.
function cancelQueued(keep = () => false) {
  let found
  // The desktop app's Codex first: an older CLI on PATH may not edit the queue.
  const codex = async (index = 0) => {
    found ??= (async () => {
      const list = []
      for await (const binary of codexBinaries('desktop')) list.push(binary)
      return list
    })()
    return (await found)[index]
  }
  void (async () => {
    await withdrawPending(home, codex, keep)
    await withdrawSubagents(home, codex, keep)
  })().catch(logError)
}

function stop() {
  const wasRunning = Boolean(timer)
  events?.close()
  events = undefined
  wake = undefined
  watcher = undefined
  clearInterval(timer)
  timer = undefined
  if (wasRunning) refreshStatus?.()
  // Wait for an earlier append before discarding the pending queue. A
  // re-enable must not rescan failures from the disabled interval.
  cursorTask = cursorTask.catch(logError).then(() => pauseUsage(home)).catch(logError)
  for (const task of pending.values()) clearTimeout(task)
  pending.clear()
  for (const job of running.values()) job.controller.abort()
  for (const task of cleaning.values()) clearTimeout(task)
  cleaning.clear()
}

export function onRequest(body, ctx) {
  if ((!macGuard && process.platform !== 'win32') || ctx.protocol !== 'responses' || ctx.signal?.aborted) return
  if (ctx.agent && !['codex', 'pirten_guard'].includes(ctx.agent) && !(macGuard && ctx.agent === 'belay')) return
  const rewritten = ctx.options?.imagesAsPaths === true
    ? prepareImagePaths(body, ctx, home, selectedProviders(ctx.options)) : undefined
  const session = typeof ctx.session === 'string' ? ctx.session : ctx.session?.id
  workerRequest(body, ctx, session)
  const child = observeChild(body, {session, kind: ctx.kind, state: ctx.state})
  if (ctx.state && threadId.test(session)) ctx.state.guardSession = session
  observed.requestAt = Date.now()
  if (macGuard) {
    if (threadId.test(session) && !ctx.kind && !child) recentSession = session
    macGuard.onRequest(body, {...ctx, session, kind:ctx.kind || (child ? 'collab_spawn' : undefined)})
    return rewritten
  }
  if (ctx.agent !== 'pirten_guard') {
    review(ctx.options)
    if (threadId.test(session) && !ctx.kind && !child) void observe(session).catch(logError)
  }
  if (ctx.options || !settings) configure(ctx.options || {})
  ctx.report?.(timer ? 'ready' : 'skipped', 0)
  return rewritten
}

// A failed capture can also mean a cancelled stream or a very large reply.
// Wake the durable reader immediately, but only an actual upstream 400 and
// the matching Codex task_complete authorize a transfer.
export function onResponse(reply, ctx) {
  workerResponse(reply, ctx)
  if ((!wake && !macGuard) || ctx.signal?.aborted || !threadId.test(ctx.state?.guardSession)) return
  const first = !observed.responseAt
  observed.responseAt = Date.now()
  if (ctx.success === false || reply?.status === 'failed' || reply?.error) {
    if (ctx.state.guardChild) ctx.state.guardChild.failedAt = observed.responseAt
    if (macGuard) void macGuard.poll()
    else wake()
  }
  if (first) refreshStatus?.()
}

export function deliveryMode(options) {
  return ['window', 'background'].includes(options?.deliveryMode) ? options.deliveryMode : 'auto'
}

function configure(options) {
  const providers = selectedProviders(options)
  const preferences = continuation(options)
  const scope = [preferences.targets.join(), preferences.triggers.join(), preferences.compact,
    options?.nativeFailures !== false, ...providers].join('|')
  const changed = settings?.scope !== scope
  settings = {
    providers, preferences, scope,
    nativeFailures: options?.nativeFailures !== false,
    historyViewer: options?.historyViewer === true,
    archiveOriginal: options?.archiveOriginal === true,
    deliveryMode: deliveryMode(options),
    delaySeconds: options?.delaySeconds,
    enabled: options?.enabled !== false,
    stopOnRejection: options?.stopOnRejection !== false,
    resumeAfterStop: options?.resumeAfterStop,
    handoffRetentionHours: handoffRetentionHours(options)
  }
  for (const job of running.values()) if (!selected(job.provider, job.scope)) job.controller.abort()
  const off = !providers.size || !settings.enabled
  // Magpie restarts the host on a settings change, so this process may have
  // never watched. Sweep once at its first configuration as well.
  if (changed || (off && timer)) cancelQueued(off ? undefined : selected)
  if (off) {
    if (changed || timer) stop()
    return
  }
  if (timer) return
  // A response is appended on completion. Stopping this timer based on the
  // request's start time drops long-running turns with no intervening request.
  const read = followUsage(usage, schedule, scheduleCleanup, judge, home, {durable:true})
  watcher = read
  let busy = false, restored = false, following = false, ticks = 0, requested = false
  // Background turns run for a long time, apart from the usage log.
  async function follow() {
    if (following) return
    following = true
    try {
      if (await watchRuns(home, settings.providers, {
        deliveryMode: settings.deliveryMode,
        active: (provider, request) => watcher === read && selected(provider, request) && savedOn(provider, request),
        stopped: async () => settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)
      })) refreshStatus?.()
    } catch (error) { logError(error) }
    finally { following = false }
  }
  let archiving = false
  async function archive() {
    if (archiving || watcher !== read) return
    archiving = true
    try {
      await pollDesktopArchives(home, {
        active: job => {
          if (watcher !== read || !settings.archiveOriginal || !selected(job.provider, job)) return false
          const {plugins} = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, ''))
          return installedOptions(plugins, folder)?.archiveOriginal === true && savedSwitch(plugins, folder)(job.provider, job)
        },
        stopped: async () => settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop),
        cleanup: scheduleCleanup,
        report: (id, result) => console.info('[pirten-handoff]', id.slice(0, 8), result)
      })
    } catch (error) { logError(error) }
    finally { archiving = false }
  }
  // React to local appends without holding a gateway request open. Directory
  // notifications survive log replacement. Polling also covers missed events.
  function listen() {
    if (events || watcher !== read) return
    try {
      const changes = watch(path.dirname(usage), {persistent: false}, (_, name) => {
        if (!name || name === path.basename(usage)) void tick(true)
      })
      events = changes
      changes.on('error', () => {
        changes.close()
        if (events === changes) events = undefined
      })
    } catch { /* The interval covers unavailable directory notifications. */ }
  }
  async function tick(changed = false) {
    if (watcher !== read) return
    if (busy) {
      requested ||= changed
      return
    }
    busy = true
    try {
      if (!restored) {
        await recoverDrafts(home)
        const requests = [...await recoverFocus(home, settings.providers),
          ...await recoverSubagents(home, settings.providers, settings.resumeAfterStop),
          ...fresh(await recoverPending(home, settings.providers, settings.resumeAfterStop))]
        if (watcher !== read) return
        for (const request of requests) schedule(request)
        restored = true
      }
      await cursorTask.catch(() => {})
      if (watcher !== read) return
      cursorTask = read(Date.now(), settings.providers, Number(settings.resumeAfterStop) || 0)
      await cursorTask
      if (!changed && ticks++ % 5 === 0) {
        void follow()
        void archive()
      }
      if (!changed && !events) listen()
    } catch (error) { logError(error) }
    finally {
      busy = false
      if (requested) {
        requested = false
        void tick(true)
      }
    }
  }
  wake = () => { void tick(true) }
  timer = setInterval(tick, 1000)
  timer.unref()
  refreshStatus?.()
  void tick()
}

// When Magpie reloads its Bun host there may be no next request. Use the
// installed plugin's own saved options, never defaults from another plugin.
export function installedOptions(plugins, folder) {
  const plugin = installedPlugin(plugins, folder)
  if (plugin && !plugin.off && !plugin.disabled) return plugin.options ?? {providers: ['pirten']}
}

// The gateway host imports the hook even before the first request. Recheck the
// installed copy on each scan and immediately before delivery. A partial write
// throws, so the guard waits for a valid snapshot instead of trusting stale options.
export function readPluginOptions(file, root) {
  try {
    const {plugins} = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return installedOptions(plugins, root)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const macGuard = process.platform === 'darwin' ? createGuard({
  home, usage, platform: 'darwin', durable: true, queue: archiveQueue(home, config), observed,
  statusPublisher(dir, watching, state) {
    refreshStatus = startStatus(dir, watching, state, () => panel.read(viewerEnabled(), recentSession))
    return refreshStatus
  }
}) : undefined

if (pluginHost && (refreshStatus || macGuard)) {
  try {
    const savedOptions = () => readPluginOptions(config, folder)
    const options = savedOptions()
    if (options) {
      // Expiry must keep running even when automatic continuation is off.
      let cleaningFiles = false
      const sweep = async () => {
        if (cleaningFiles) return
        cleaningFiles = true
        try { await expireRetainedBriefs(home) } catch (error) { logError(error) }
        finally { cleaningFiles = false }
      }
      void sweep()
      setInterval(sweep, 60_000).unref()
      if (macGuard) void macGuard.start(options).catch(logError)
      else configure(options)
      const guard = createNativeGuard(home, {
        options: savedOptions, usage,
        gateway: macGuard ? undefined : schedule,
        status(value) { observed.xingchi = value; refreshStatus?.() },
        report(id, outcome) {
          panel.invalidate()
          console.info('[pirten-handoff] xingchi', id.slice(0, 8), outcome)
          refreshStatus?.()
        }
      })
      process.once('exit', () => { void guard.close() })
      guard.start()
    }
  } catch (error) { logError(error) }
}
