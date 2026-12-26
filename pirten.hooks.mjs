import { statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { candidate, cleanupReadBrief, isLocalCodexUsage, selectedProviders } from './handoff.mjs'
import { transfer } from './launch.mjs'
import { createMonitor, publish } from './monitor.mjs'

const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const usage = path.join(os.homedir(), '.config', 'magpie', 'usage.jsonl')

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

// Start at EOF on the first live request. The usage file is appended at response time.
// No request or response is modified. The watcher stops when traffic goes idle.
export function followUsage(file, consume, onSuccess, onRow, start = statSync(file).size) {
  let offset = start
  let fragment = Buffer.alloc(0)
  return async function readNew(now, provider) {
    const handle = await open(file, 'r')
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
        onRow?.(row, now)
        const selected = provider instanceof Set ? (provider.has(row?.provider) && row.provider) : provider
        const request = candidate(row, now, selected)
        if (request) consume(request)
        // A routed handoff can finish reading its brief on a different provider.
        if (row?.status === 200 && !row.kind && isLocalCodexUsage(row)) {
          onSuccess?.(row.session)
        }
      }
    } finally {
      await handle.close()
    }
  }
}

let timer, until, delay, tabMode, current, settings
const pending = new Map()
const checked = new Set()
const cleaning = new Map()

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

function schedule(request) {
  if (!settings.enabled || !settings.providers.has(request.provider)) return
  clearTimeout(pending.get(request.id))
  const task = setTimeout(async () => {
    pending.delete(request.id)
    if (!settings.enabled || !settings.providers.has(request.provider)) return
    try {
      const status = await transfer(home, { ...request, tabMode })
      console.info('[pirten-handoff]', request.id.slice(0, 8), status)
    } catch (error) {
      logError(error)
    }
  }, delay)
  pending.set(request.id, task)
}

function stop() {
  current = undefined
  clearInterval(timer)
  timer = undefined
  for (const task of pending.values()) clearTimeout(task)
  pending.clear()
  for (const task of cleaning.values()) clearTimeout(task)
  cleaning.clear()
}

export function onRequest(_body, ctx) {
  if (process.platform !== 'win32' || ctx.protocol !== 'responses' || (ctx.agent && ctx.agent !== 'codex')) return
  // A new turn takes priority over a delayed transfer, even if the new turn
  // goes to a different model and hasn't appeared in the usage log yet.
  if (ctx.session && !ctx.kind && pending.has(ctx.session)) {
    clearTimeout(pending.get(ctx.session))
    pending.delete(ctx.session)
  }
  const providers = selectedProviders(ctx.options)
  const quality = ctx.options?.quality !== false
  settings = { providers, enabled:ctx.options?.enabled !== false }
  if (!providers.size || (!settings.enabled && !quality)) {
    stop()
    return
  }
  tabMode = ctx.options?.tabMode === 'new' ? 'new' : 'same'
  delay = Math.max(2, Math.min(30, Number(ctx.options?.delaySeconds) || 3)) * 1000
  until = Date.now() + 1200000
  const key = JSON.stringify([quality, ...providers])
  if (timer && current === key) return
  stop()
  current = key
  try {
    const offset = statSync(usage).size
    const monitor = quality && createMonitor(home, providers)
    const readNew = followUsage(usage, schedule, scheduleCleanup, monitor?.add, offset)
    let busy = false
    let initial = true
    timer = setInterval(async () => {
      if (busy) return
      if (Date.now() > until && !pending.size) return stop()
      busy = true
      try {
        if (initial && monitor) {
          initial = false
          await monitor.seed(usage, Date.now(), offset)
        }
        if (key !== current) return
        await readNew(Date.now(), providers)
        if (monitor && current === key) {
          const snapshot = await monitor.refresh(Date.now())
          if (snapshot && current === key) await publish(snapshot)
        }
      } catch (error) { logError(error) }
      finally { busy = false }
    }, 1000)
    timer.unref()
  } catch (error) {
    logError(error)
  }
}
