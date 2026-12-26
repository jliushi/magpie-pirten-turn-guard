import { statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { candidate, cleanupReadBrief, isLocalCodexUsage } from './handoff.mjs'
import { transfer } from './launch.mjs'

const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const usage = path.join(os.homedir(), '.config', 'magpie', 'usage.jsonl')

function logError(error) {
  const code = error.code || error.message
  console.warn('[pirten-handoff]', /^[a-zA-Z_-]+$/.test(code) ? code : 'read-error')
}

// Start at EOF on the first live request. The usage file is appended at response time.
// No request or response is modified. The watcher stops when traffic goes idle.
export function followUsage(file, consume, onSuccess) {
  let offset = statSync(file).size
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
        const request = candidate(row, now, provider)
        if (request) consume(request)
        if (row?.status === 200 && isLocalCodexUsage(row)) {
          onSuccess?.(row.session)
        }
      }
    } finally {
      await handle.close()
    }
  }
}

let timer, until, delay, tabMode, provider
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
  if (request.provider !== provider) return
  clearTimeout(pending.get(request.id))
  const task = setTimeout(async () => {
    pending.delete(request.id)
    if (request.provider !== provider) return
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
  clearInterval(timer)
  timer = undefined
  for (const task of pending.values()) clearTimeout(task)
  pending.clear()
  for (const task of cleaning.values()) clearTimeout(task)
  cleaning.clear()
}

export function onRequest(_body, ctx) {
  if (process.platform !== 'win32' || ctx.protocol !== 'responses') return
  if (ctx.options?.enabled === false || !ctx.options?.provider) {
    provider = undefined
    stop()
    return
  }
  provider = ctx.options.provider
  tabMode = ctx.options?.tabMode === 'new' ? 'new' : 'same'
  delay = Math.max(2, Math.min(30, Number(ctx.options?.delaySeconds) || 3)) * 1000
  until = Date.now() + 180000
  if (timer) return
  try {
    const readNew = followUsage(usage, schedule, scheduleCleanup)
    let busy = false
    timer = setInterval(async () => {
      if (busy) return
      if (Date.now() > until && !pending.size) return stop()
      busy = true
      try { await readNew(Date.now(), provider) } catch (error) { logError(error) }
      finally { busy = false }
    }, 1000)
    timer.unref()
  } catch (error) {
    logError(error)
  }
}
