import { open } from 'node:fs/promises'
import path from 'node:path'
import { digest, isLocalCodexUsage, isResponsesEndpoint, nativeGatewayLimit, sessionId, sessionSurface, unsafeFailure } from './handoff.mjs'
import { xingchiFailure, xingchiLimit, xingchiRoute } from './xingchi.mjs'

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

// Keep only routing data for the most recent local main-thread request. A
// child, title or model-list request is not evidence for a failed user turn.
export function magpieUsage(row, since, now) {
  if (row?.kind || !isLocalCodexUsage(row, {includeGuard: true}) || !isResponsesEndpoint(row.ep) ||
      (row.thread_id && row.thread_id !== row.session) ||
      typeof row.provider !== 'string' || !row.provider) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < since || ended < startedAt || ended > now + 5000) return
  const model = row.req || row.model
  const status = row.upstream_status ?? row.status
  const reason = row.err || row.err_code || row.err_type
    ? xingchiFailure({message: row.err, code: row.err_code, type: row.err_type, status}) : undefined
  const cancelled = row.err_type === 'agent_canceled' || unsafeFailure(row.err)
  return {id: row.session, provider: row.provider, model, startedAt, ended,
    status: !cancelled && status === row.status ? status : undefined, reason}
}

// No raw errors, conversation content or file paths are persisted in the job.
export function nativeFailure(row, event, {providers, routes, since, now, usageBySession}) {
  if (!event || !sessionId.test(row.id) || !Number.isFinite(event.ended) || event.ended < since || event.ended > now + 5000) return
  const {id, model, model_provider: modelProvider} = row
  if (!sessionSurface(row, id) || typeof model !== 'string') return
  const {error, turn, ended} = event
  const message = typeof error === 'string' ? error : error.message
  const recent = usageBySession?.get(id)
  const usage = recent && Math.abs(recent.ended - ended) <= 10_000 ? recent : undefined
  const provider = model.includes('/') ? model.split('/')[0] : usage?.provider
  if (!provider) return
  const request = {id, provider, model, turn, ended, startedAt: ended, limit: true,
    nativeError: digest(JSON.stringify(error))}
  if (routes.has(provider)) {
    const job = {...request, xingchi: true, modelProvider, ...(usage && {usage})}
    if (!xingchiRoute(job)) return
    const trigger = xingchiLimit(error, job)
    if (trigger === 'blocked') return {id, provider, turn, ended, xingchi: true, blocked: true}
    if (trigger === 'turn' && !unsafeFailure(message)) return {...job, trigger}
    return
  }
  if (modelProvider !== 'magpie' || !providers.has(provider)) return
  const trigger = nativeGatewayLimit(error, model, provider)
  if (trigger) return {...request, trigger}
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
