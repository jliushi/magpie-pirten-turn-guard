import { createReadStream, existsSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { candidate, cleanupReadBrief, findRollout, isLocalCodexUsage, selectedProviders, surfaceFile, threadSurface } from './handoff.mjs'
import { findCodex, recoverFocus, recoverPending, transfer } from './launch.mjs'
import { findDesktopCodex } from './successor.mjs'
import { startStatus } from './runtime.mjs'
import { isStopped, recordStop, supplierStop } from './stop.mjs'

const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const usage = path.join(os.homedir(), '.config', 'magpie', 'usage.jsonl')
const idleHelper = fileURLToPath(new URL('./idle_review.py', import.meta.url))

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

// An idle review and a background continuation share an agent name. Only
// the latter has a recorded successor and a matching handoff in its history.
function isSuccessor(root, row) {
  return row?.agent === 'pirten_guard' && isLocalCodexUsage(row, {includeGuard: true}) &&
    existsSync(surfaceFile(root, row.session))
}

// Start at EOF. The usage file is appended at response time.
export function followUsage(file, consume, onSuccess, onFailure, root = home) {
  let offset = 0
  try { offset = statSync(file).size } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let fragment = Buffer.alloc(0)
  return async function readNew(now, provider) {
    let handle
    try { handle = await open(file, 'r') } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    try {
      const { size } = await handle.stat()
      if (size < offset) {
        offset = 0
        fragment = Buffer.alloc(0)
      }
      if (size === offset) return
      const chunk = Buffer.alloc(Math.min(size - offset, 1024 * 1024))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
      offset += bytesRead
      const data = Buffer.concat([fragment, chunk.subarray(0, bytesRead)])
      const boundary = data.lastIndexOf(10) + 1
      fragment = Buffer.from(data.subarray(boundary))
      for (const line of data.subarray(0, boundary).toString('utf8').split('\n')) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { continue }
        const selected = provider instanceof Set ? (provider.has(row?.provider) && row.provider) : provider
        // Judge a rejection before this row can schedule another continuation.
        if (row?.status >= 400 && await onFailure?.(row)) continue
        const background = isSuccessor(root, row)
        const request = candidate(row, now, selected, background)
        if (request) consume(request)
        // A routed handoff can finish reading its brief on a different provider.
        if (row?.status === 200 && !row.kind && (background || isLocalCodexUsage(row))) {
          onSuccess?.(row.session)
        }
      }
    } finally {
      await handle.close()
    }
  }
}

// Separate lifetime: the limit watcher goes idle after 20 minutes, before
// the first 30-minute review would ever be due.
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
      if (record.type !== 'session_meta' || meta?.id !== id || meta.model_provider !== 'magpie' ||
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

const review = reviewScheduler(() => {
  if (!existsSync(python)) {
    observed.reviewAvailable = 'python-missing'
    return
  }
  if (observed.reviewAvailable === 'python-missing') delete observed.reviewAvailable
  return startReview()
})

let timer, until, settings, recovering
const pending = new Map()
const running = new Map()
const checked = new Set()
const cleaning = new Map()
const refreshStatus = process.platform === 'win32' && process.versions.bun
  ? startStatus(home, () => Boolean(timer), observed)
  : undefined

function scheduleCleanup(reader) {
  if (checked.has(reader) || cleaning.has(reader)) return
  // The gateway can finish slightly before Codex flushes its usage record.
  const task = setTimeout(async () => {
    try {
      const result = await cleanupReadBrief(home, reader)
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

// The usage watcher can see an error up to a poll interval after it ended.
// Count that interval toward the configured delay, not on top of it.
export function handoffDelay(ended, seconds, now = Date.now()) {
  const delay = Math.max(1, Math.min(30, Number(seconds) || 1)) * 1000
  return Math.max(0, delay - Math.max(0, now - ended))
}

function schedule(request) {
  if (!settings.enabled || !settings.providers.has(request.provider)) return
  // A different turn in the same source session can fail while this one is
  // still opening. The on-disk turn lock also deduplicates across hosts.
  const key = request.id + ':' + request.ended
  if (pending.has(key) || running.has(key)) return
  const delay = request.retry ? Math.min(60000, 5000 * request.retry) : handoffDelay(request.ended, settings.delaySeconds)
  const task = setTimeout(async () => {
    if (pending.get(key) !== task) return
    pending.delete(key)
    if (!settings.enabled || !settings.providers.has(request.provider)) return
    const job = {controller: new AbortController(), provider: request.provider}
    running.set(key, job)
    let retry = false
    try {
      if (settings.stopOnRejection && await isStopped(home, settings.resumeAfterStop)) {
        console.info('[pirten-handoff]', request.id.slice(0, 8), 'stopped-after-rejection')
        return
      }
      const status = await transfer(home, { ...request, signal: job.controller.signal,
        resumeAfterStop: settings.resumeAfterStop, stopOnRejection: settings.stopOnRejection,
        active: () => !job.controller.signal.aborted && settings.enabled && settings.providers.has(request.provider) })
      retry = status === 'app-server-failed'
      if (request.id === recentSession && ['app-server-profile', 'app-server-failed', 'resumed', 'desktop', 'desktop-not-opened',
        'early-limit', 'resume-unconfirmed', 'same-tab-not-ready'].includes(status)) {
        observed.delivery = status
        refreshStatus?.()
      }
      console.info('[pirten-handoff]', request.id.slice(0, 8), status)
    } catch (error) {
      logError(error)
    } finally {
      running.delete(key)
      if (retry && !job.controller.signal.aborted) schedule({...request, retry: (request.retry || 0) + 1})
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
    refreshStatus?.()
    console.warn('[pirten-handoff]', rejection.session.slice(0, 8), 'stopped-after-rejection', rejection.category)
  } catch (error) { logError(error) }
  return true
}

// Keep confirmed limit events independently of newer activity. For other
// errors, only the most recent request is a restart candidate.
export async function rescan(file, judgeRow, since, limit = 256 * 1024, providers = new Set(), now = Date.now()) {
  const recent = new Map()
  let handle
  try { handle = await open(file, 'r') } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  try {
    const { size } = await handle.stat()
    const chunk = Buffer.alloc(Math.min(size, limit))
    await handle.read(chunk, 0, chunk.length, size - chunk.length)
    for (const line of chunk.toString('utf8').split('\n')) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (!(Date.parse(row?.t) + Number(row?.ms) > since)) continue
      const blocked = row.status >= 400 && await judgeRow(row)
      if (row.kind || !isLocalCodexUsage(row, {includeGuard:true})) continue
      recent.delete(row.session)
      if (blocked || !providers.has(row.provider)) continue
      const request = candidate(row, now, row.provider, isSuccessor(home, row))
      if (request) recent.set(request.limit ? row.session + ':' + request.ended : row.session, request)
    }
    return [...recent.values()]
  } finally {
    await handle.close()
  }
}

function stop() {
  const wasRunning = Boolean(timer)
  recovering = undefined
  clearInterval(timer)
  timer = undefined
  if (wasRunning) refreshStatus?.()
  for (const task of pending.values()) clearTimeout(task)
  pending.clear()
  for (const job of running.values()) job.controller.abort()
  for (const task of cleaning.values()) clearTimeout(task)
  cleaning.clear()
}

export function onRequest(_body, ctx) {
  if (process.platform !== 'win32' || ctx.protocol !== 'responses' ||
      (ctx.agent && ctx.agent !== 'codex' && ctx.agent !== 'pirten_guard')) return
  if (ctx.agent !== 'pirten_guard') {
    review(ctx.options)
    if (ctx.session && !ctx.kind) void observe(ctx.session).catch(logError)
  }
  const providers = selectedProviders(ctx.options)
  settings = {
    providers,
    delaySeconds: ctx.options?.delaySeconds,
    enabled: ctx.options?.enabled !== false,
    stopOnRejection: ctx.options?.stopOnRejection !== false,
    resumeAfterStop: ctx.options?.resumeAfterStop
  }
  for (const job of running.values()) if (!providers.has(job.provider)) job.controller.abort()
  if (!providers.size || !settings.enabled) {
    stop()
    return
  }
  until = Date.now() + 1200000
  // Adding or removing a supplier must not cancel another supplier's wait;
  // each job checks the current selection itself.
  if (timer) return
  try {
    const readNew = followUsage(usage, schedule, scheduleCleanup, judge)
    const active = {}
    recovering = active
    const since = Math.max(Date.now() - 600_000, Number(settings.resumeAfterStop) || 0)
    void rescan(usage, judge, since, undefined, providers).catch(logError).then(async (recent = []) => {
      // The saved focus wait pins the original writer. Prefer it over a
      // simultaneous discovery of the same failure in the usage log.
      const requests = [...await recoverFocus(home, providers),
        ...await recoverPending(home, providers, settings.resumeAfterStop), ...recent]
      if (recovering !== active) return
      for (const request of requests) schedule(request)
    }).catch(logError).finally(() => {
      if (recovering === active) recovering = undefined
    })
    let busy = false
    timer = setInterval(async () => {
      if (busy) return
      busy = true
      try {
        // Read once more before going idle: the machine may have slept past the deadline.
        await readNew(Date.now(), settings.providers)
        if (Date.now() > until && !pending.size && !running.size) stop()
      } catch (error) { logError(error) }
      finally { busy = false }
    }, 1000)
    timer.unref()
    refreshStatus?.()
  } catch (error) {
    logError(error)
  }
}
