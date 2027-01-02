import { open } from 'node:fs/promises'
import path from 'node:path'
import { digest, nativeGatewayLimit, sessionId, sessionSurface, unsafeFailure } from './handoff.mjs'
import { xingchiFailure } from './xingchi.mjs'

// The index is a hint. Only the last completed task of a user conversation
// can trigger a handoff. readHandoff subsequently checks the full record.
const housekeeping = new Set(['thread_settings_applied', 'thread_name_updated', 'token_count'])
export function finalTask(tail) {
  if (!tail.endsWith('\n')) return
  const lines = tail.trimEnd().split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    let row
    try { row = JSON.parse(lines[index]) } catch { return }
    if (row.type === 'session_meta') continue
    if (row.type !== 'event_msg') return
    const event = row.payload
    if (housekeeping.has(event?.type)) continue
    if (event?.type === 'item_completed' && event.item?.type === 'CommandExecution' && Number.isInteger(event.item.exit_code)) continue
    if (event?.type !== 'task_complete' || typeof event.turn_id !== 'string' || !event.turn_id) return
    const ended = Date.parse(row.timestamp)
    if (Number.isFinite(ended)) return {turn: event.turn_id, ended, error: event.error}
    return
  }
}

export function terminalEvent(tail) {
  const task = finalTask(tail)
  if (task?.error) return task
}

// No raw errors, conversation content or file paths are persisted in the job.
export function nativeFailure(row, event, {providers, routes, since, now}) {
  if (!event || !sessionId.test(row.id) || !Number.isFinite(event.ended) || event.ended < since || event.ended > now + 5000) return
  const {id, model, model_provider: route} = row
  const direct = routes.has(route) && route !== 'magpie'
  if (!direct && route !== 'magpie') return
  const surface = sessionSurface(row, id, false, direct ? route : undefined)
  if (!surface || typeof model !== 'string') return
  const {error, turn, ended} = event
  const message = typeof error === 'string' ? error : error.message
  let trigger, provider
  if (direct) {
    if (!/^[\w.-]+$/.test(model)) return
    provider = route
    trigger = xingchiFailure(error)
    if (trigger === 'blocked') return {id, provider, turn, ended, direct, blocked: true}
    if (trigger !== 'turn' || unsafeFailure(message)) return
  } else {
    provider = model.split('/')[0]
    trigger = nativeGatewayLimit(error, model, provider)
    if (!providers.has(provider) || !trigger) return
  }
  return {id, provider, model, turn, ended, startedAt: ended, trigger, limit: true,
    nativeError: digest(JSON.stringify(error)), ...(direct && {direct: true})}
}

// Bound the fast path even for multi-gigabyte conversations. A partial write
// or oversized final event is never interpreted as an earlier failed turn.
export async function readTail(file) {
  const handle = await open(file, 'r')
  try {
    const {size} = await handle.stat()
    const bytes = Buffer.alloc(Math.min(192 * 1024, size))
    const read = await handle.read(bytes, 0, bytes.length, size - bytes.length)
    if (read.bytesRead !== bytes.length) return ''
    return bytes.toString('utf8')
  } finally { await handle.close() }
}

export function indexedFile(root, row) {
  if (!sessionId.test(row.id) || typeof row.rollout_path !== 'string' || !path.isAbsolute(row.rollout_path)) return
  const relative = path.relative(path.toNamespacedPath(root), path.toNamespacedPath(row.rollout_path))
  if (relative.startsWith('..') || path.isAbsolute(relative)) return
  const name = path.basename(relative)
  if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) return
  const stem = name.slice(0, -6)
  const branch = stem.split('-' + row.id + '_')[1]
  if (stem.endsWith('-' + row.id) || sessionId.test(branch)) return row.rollout_path
}
