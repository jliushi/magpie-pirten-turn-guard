// Codex writes a terminal task_complete even when there is no gateway row.
// Observe the local index and the ends of changed rollouts. No HTTP client,
// provider discovery, model probe or request middleware is involved here.
import { existsSync, readFileSync, watch } from 'node:fs'
import { lstat, readFile, readdir, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import { continuation, handoffRetentionHours, inScope } from './config.mjs'
import { cleanupReadBrief, digest, selectedProviders, sessionId, surfaceFile } from './handoff.mjs'
import { codexBinaries, macBinaries, recoverPending, transfer, watchRuns, withdrawPending } from './launch.mjs'
import { handoffDelay } from './mac-guard.mjs'
import { indexedFile, nativeFailure, readTail, terminalEvent } from './native-failures.mjs'
import { isStopped, recordStop } from './stop.mjs'
import { recentCodexThreads } from './threads.mjs'
import { pollDesktopArchives } from './windows-archive.mjs'
import { directXingchi } from './xingchi.mjs'
import { compactXingchi, reconcileCompactions } from './xingchi-compact.mjs'

const hour = 3600_000

export function configuredXingchi(home) {
  const file = path.join(home, 'config.toml')
  if (!existsSync(file)) return new Set()
  const config = Bun.TOML.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  return new Set(Object.keys(config.model_providers || {}).filter(id => directXingchi(config, id)))
}

// Remove only an acknowledged, unmodified direct brief. A partial read, a
// failed first reply, or a crash while copying it leaves the recovery file.
export async function expireDirectBriefs(home, now = Date.now(), options) {
  const retention = handoffRetentionHours(options) * hour
  const root = path.join(home, 'pirten-handoff')
  if (!existsSync(root)) return
  for (const entry of await readdir(root, {withFileTypes: true})) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}\.[a-f0-9]{24}$/.test(entry.name)) continue
    const folder = path.join(root, entry.name)
    const saved = path.join(folder, 'brief.json')
    if (!existsSync(saved)) continue
    try {
      const receipt = JSON.parse(await readFile(path.join(folder, 'launch.lock'), 'utf8'))
      if (!receipt.directProvider || !sessionId.test(receipt.reader) || !Number.isSafeInteger(receipt.verifiedAt) ||
          now - receipt.verifiedAt < retention || !(await lstat(saved)).isFile()) continue
      const body = await readFile(saved, 'utf8')
      if (digest(body.trim()) === receipt.digest && JSON.parse(body).directProvider === receipt.directProvider) await unlink(saved)
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    }
  }
}

export function createNativeGuard(home, {options, gateway, report = () => {}, status = () => {},
    routes = configuredXingchi, index = recentCodexThreads, deliver = transfer, now = Date.now,
    binaries = process.platform === 'darwin' ? macBinaries : codexBinaries, open} = {}) {
  const changed = new Set(), cache = new Map(), running = new Map(), completed = new Set()
  const retry = new Map(), received = new Set()
  const started = now()
  let listener, root, timer, stopped = false, busy, lastScope, maintenance = 0, sweep = 0, state, baseState
  let enabledRoutes = new Set()

  function update(value) {
    baseState = value
    if (value === 'listening') {
      const current = [...running.values()].find(job => job.phase)
      if (current) value = current.phase
      else if ([...retry.values()].some(job => job.request.reason === 'compact-locked')) value = 'waiting-client'
    }
    if (value === state) return
    state = value
    status(value)
  }

  function listen() {
    if (stopped || listener || !root) return
    try {
      const events = watch(root, {recursive: true, persistent: false}, (_, name) => {
        const id = /-([a-f0-9-]{36})(?:_[a-f0-9-]{36})?\.jsonl$/i.exec(name || '')?.[1]
        if (sessionId.test(id)) changed.add(id)
      })
      listener = events
      events.on('error', () => { events.close(); if (listener === events) listener = undefined })
    } catch { /* The recent-thread query also runs on hosts without watch support. */ }
  }

  function allowed(provider, request) {
    if (stopped || !enabledRoutes.has(provider)) return false
    const saved = options()
    return saved?.enabled !== false && saved?.xingchiEnabled === true &&
      request.ended > (saved.xingchiSince || 0) && inScope(continuation(saved), request)
  }

  function stopListening() {
    listener?.close()
    listener = undefined
    changed.clear()
    retry.clear()
  }

  // Only the Magpie hook that started this guard can restart it after unload.
  function stop() {
    stopped = true
    clearInterval(timer)
    stopListening()
    enabledRoutes = new Set()
    for (const job of running.values()) job.controller.abort()
  }

  function submit(request, settings) {
    const key = request.id + ':' + request.turn
    if (stopped || running.has(key) || completed.has(key)) return
    if (request.direct && !allowed(request.provider, request)) return
    retry.delete(key)
    if (completed.size >= 512) completed.delete(completed.values().next().value)
    completed.add(key)
    if (!request.direct) {
      gateway?.(request)
      return
    }
    const controller = new AbortController()
    const compact = settings.xingchiStrategy !== 'handoff' && !request.pendingDelivery
    const job = {controller, request, compact}
    const active = () => {
      try {
        const current = options()
        if (!current || controller.signal.aborted) return false
        const usingCompact = current.xingchiStrategy !== 'handoff'
        if (usingCompact !== compact && !(request.pendingDelivery && current.xingchiFallback === true)) return false
        return allowed(request.provider, job.request) && routes(home).has(request.provider)
      }
      catch { return false }
    }
    running.set(key, job)
    job.done = (async () => {
      let outcome
      try {
        const task = {...request, active, signal: controller.signal,
          onScope: scope => { job.request = {...request, ...scope} },
          preferences: continuation(settings), resumeAfterStop: settings.xingchiResumeAfter,
          archiveOriginal: settings.archiveOriginal === true && process.platform === 'win32',
          deliveryMode: ['window', 'background'].includes(settings.deliveryMode) ? settings.deliveryMode : 'auto'}
        outcome = compact ? await compactXingchi(home, task, {options, binaries, open, deliver,
          phase(value) { job.phase = value; update(baseState) }}) : await deliver(home, task)
      } catch { outcome = 'app-server-failed' }
      finally { running.delete(key) }
      report(request.id, outcome)
      const locked = outcome === 'compact-locked'
      if ((locked || (['app-server-failed', 'codex-missing', 'claimed', 'missing'].includes(outcome) &&
          (request.retry || 0) < 3)) && active()) {
        const attempt = (request.retry || 0) + 1
        retry.set(key, {request: {...request, retry: attempt, reason: outcome}, after: now() + 5000 * attempt})
      }
      update(outcome === 'blocked' ? 'blocked' : baseState)
    })()
  }

  async function receipt(reader, provider) {
    if (received.has(reader) || !existsSync(surfaceFile(home, reader))) return
    const result = await cleanupReadBrief(home, reader, {directProvider: provider})
    if (result === 'received' || result === 'absent') {
      if (received.size >= 256) received.delete(received.values().next().value)
      received.add(reader)
    }
  }

  async function inspect(row, context) {
    const direct = context.routes.has(row.model_provider)
    if (!direct && (row.model_provider !== 'magpie' || !context.providers.has(row.model?.split('/')[0]))) return
    const file = indexedFile(root, row)
    if (!file) return
    const info = await lstat(file)
    if (!info.isFile()) return
    const stamp = [info.ino, info.size, info.mtimeMs, row.model, row.model_provider, row.originator, row.source].join('/')
    const cached = cache.get(file)
    if (cached?.stamp === stamp) return cached.request
    const tail = await readTail(file)
    if (direct && row.originator === 'pirten_guard' && tail.includes('"token_usage_record"')) {
      await receipt(row.id, row.model_provider)
    }
    const request = nativeFailure(row, terminalEvent(tail), context)
    if (cache.size >= 512) cache.delete(cache.keys().next().value)
    cache.set(file, {stamp, request})
    return request
  }

  async function reconcile(settings, time, blocked) {
    const sources = [...enabledRoutes]
    const scope = JSON.stringify([sources, blocked, settings.xingchiSince, settings.targets, settings.triggers,
      settings.xingchiStrategy, settings.xingchiContinue, settings.xingchiFallback])
    if (scope === lastScope) return
    const cancelling = []
    const compact = settings.xingchiStrategy !== 'handoff'
    const handoff = !compact || settings.xingchiFallback === true
    for (const {request, controller, done, compact: wasCompact} of running.values()) {
      if (allowed(request.provider, request) && (request.pendingDelivery ? handoff : compact === wasCompact)) continue
      controller.abort()
      cancelling.push(done)
    }
    // A transfer aborted while adding a message first withdraws its own item.
    // Sweep only after it has finished saving or removing the pending record.
    await Promise.allSettled(cancelling)
    for (const [key, {request}] of retry) {
      if (!allowed(request.provider, request) || (request.pendingDelivery && !handoff) ||
          (!compact && (request.recoveringCompact || request.reason === 'compact-locked'))) retry.delete(key)
    }
    const commands = []
    const command = async index => {
      if (!commands.length) for await (const binary of binaries('desktop')) commands.push(binary)
      return commands[index || 0]
    }
    await withdrawPending(home, command, (provider, job) => handoff && allowed(provider, job), open, true)
    const requests = await reconcileCompactions(home, (provider, job) => compact && settings.xingchiContinue !== false &&
      allowed(provider, job), command, open, time)
    if (enabledRoutes.size && handoff) {
      const deliveries = await recoverPending(home, enabledRoutes, settings.xingchiSince, true)
      for (const request of deliveries) requests.push({...request, pendingDelivery: true})
    }
    for (const request of requests) {
      if (!allowed(request.provider, request)) continue
      const key = request.id + ':' + request.turn
      if (time - request.ended <= 7 * 24 * hour && !running.has(key)) retry.set(key, {request, after: time})
    }
    lastScope = scope
  }

  async function scan() {
    const settings = options()
    const time = now()
    if (!settings) {
      // A retired host may outlive a plugin removal or a settings reload.
      stop()
      update('off')
      await reconcile({}, time, false)
      return
    }
    const enabled = settings.enabled !== false
    const direct = enabled && settings.xingchiEnabled === true
    const providers = enabled && gateway && settings.nativeFailures !== false ? selectedProviders(settings) : new Set()
    const routesNow = direct ? routes(home) : new Set()
    let paused = direct && await isStopped(home, settings.xingchiResumeAfter, true)
    if (stopped) return
    enabledRoutes = paused ? new Set() : routesNow
    if (!enabledRoutes.size) {
      update(!direct ? 'off' : paused ? 'blocked' : 'missing')
      if (lastScope || direct || settings.xingchiSince) await reconcile(settings, time, paused)
      if (!providers.size) {
        stopListening()
        return
      }
    }
    if (!root) {
      const folder = path.join(home, 'sessions')
      if (!existsSync(folder)) {
        update(direct ? 'waiting' : 'off')
        return
      }
      root = await realpath(folder)
    }
    listen()
    const context = {providers, routes: enabledRoutes, since: Math.max(started - 60_000, time - 120_000), now: time}
    const touched = [...changed]
    changed.clear()
    let rows
    try {
      rows = await index(home, context.since, touched)
    } finally {
      // Retain filesystem notifications across a busy or replaced index.
      if (!rows) for (const id of touched) changed.add(id)
    }
    if (stopped) return
    if (!rows) { update(direct ? 'waiting' : 'off'); return }
    const requests = []
    for (const row of rows) {
      let request
      try { request = await inspect(row, context) } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      if (!request || request.ended < context.since) continue
      if (request.direct && request.ended <= (settings.xingchiSince || started)) continue
      if (!request.direct && request.ended <= (settings.resumeAfterStop || 0)) continue
      if (request.blocked) {
        if (paused) continue
        paused = true
        enabledRoutes = new Set()
        await recordStop(home, {session: request.id, category: 'rejected'}, time, true)
      } else requests.push(request)
    }
    if (stopped) return
    update(!direct ? 'off' : !routesNow.size ? 'missing' : !enabledRoutes.size ? 'blocked' : 'listening')
    if (direct || lastScope || settings.xingchiSince) await reconcile(settings, time, paused)
    for (const request of requests) {
      // Some existing sessions retain an older updated_at_ms until the next
      // user message. Keep looking up the changed ID while the delay runs.
      const delay = request.direct ? settings.delaySeconds : Math.max(3, Number(settings.delaySeconds) || 1)
      if (handoffDelay(request.ended, delay, time)) changed.add(request.id)
      else if (!retry.has(request.id + ':' + request.turn)) submit(request, settings)
    }
    for (const [key, task] of retry) {
      if (task.after > time || running.has(key)) continue
      retry.delete(key)
      completed.delete(key)
      submit(task.request, settings)
    }
    if (enabledRoutes.size && time >= maintenance) {
      maintenance = time + 5000
      await watchRuns(home, enabledRoutes, {direct: true, active: allowed, binaries})
      if (process.platform === 'win32') {
        await pollDesktopArchives(home, {direct: true,
          active: job => options()?.archiveOriginal === true && allowed(job.provider, {...job, ended: job.at}),
          stopped: () => isStopped(home, settings.xingchiResumeAfter, true),
          cleanup: id => { changed.add(id) }, report})
      }
    }
    if (direct && time >= sweep) {
      sweep = time + hour
      await expireDirectBriefs(home, time, settings)
    }
  }

  function poll() {
    if (stopped) return Promise.resolve()
    busy ??= scan().catch(() => { update('unavailable') }).finally(() => { busy = undefined })
    return busy
  }

  return {
    poll,
    start() {
      if (timer || stopped) return
      timer = setInterval(poll, 1000)
      timer.unref()
      void poll()
      return timer
    },
    async close() {
      stop()
      await busy
      await Promise.allSettled([...running.values()].map(job => job.done))
    }
  }
}
