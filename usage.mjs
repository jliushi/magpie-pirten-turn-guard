import { digestOf, scanLog, usageArchives } from './logs.mjs'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { candidate, isLocalCodexUsage, isModelRoute, surfaceFile } from './handoff.mjs'
import { childCandidate } from './subagent.mjs'
import { supplierStop } from './stop.mjs'
import { childHint } from './threads.mjs'
import { threadId } from './successor.mjs'

const defaultHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const blockSize = 256 * 1024
export const requestKey = request => request.child
  ? ['child', request.id, request.ended, request.provider, request.model].join(':')
  : request.id + ':' + request.ended
// A failure older than this was not seen as it happened.
export const staleAfter = 5 * 60_000
// Rows first read long after the fact are history. A handoff already accepted
// is kept much longer, and is dropped once its thread has moved on.
const oldRow = 24 * 60 * 60_000
const oldHandoff = 7 * oldRow
export const fresh = (requests, now = Date.now()) => requests.filter(item => now - item.ended <= oldHandoff)
  .map(item => now - item.ended > staleAfter ? {...item, late: true} : item)
export const cursorFile = home => path.join(home, 'pirten-handoff', 'usage-cursor.json')

// A user switch-off discards outstanding work. Deleting the file here would
// replay the last minute as a first install when the switch turns back on.
export function pauseUsage(home) {
  return save(cursorFile(home), {paused:true,offset:0,providers:[],pending:[]})
}

// Mac 各客户端共用一个持久游标。只保留调度需要的字段，正文和拒绝原文不写入游标。
function requestsFor(root,row,now,mac,tracked=false) {
  const background = isSuccessor(root,row)
  if (!mac) return [candidate(row,now,row.provider,background,tracked),
    childCandidate(row,now,row.provider,tracked ? Infinity : undefined,background)]
  const target = row.agent==='belay' && mac.belay ? 'belay' : 'codexhost'
  if (row.agent==='pirten_guard' && !background) return []
  let cli = false
  if (background && row.status === 400) {
    try {
      const saved = JSON.parse(readFileSync(surfaceFile(root,row.session), 'utf8'))
      cli = saved.surface === 'cli' && threadId.test(saved.source) && saved.source !== row.session
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return []
      throw error
    }
  }
  const desktop = mac.desktop || cli
  const main=candidate(row,now,row.provider,target,desktop,{extended:!mac.strict,unread:tracked})
  const child=mac.children && childCandidate(row,now,row.provider,tracked ? Infinity : undefined,background,{target,desktop})
  if (cli) for (const request of [main,child]) {
    if (request) Object.assign(request, {desktopOnly:false,background:true})
  }
  return [main,child]
}

function isSuccessor(root, row) {
  return row.agent === 'pirten_guard' && isLocalCodexUsage(row, {includeGuard: true}) &&
    existsSync(surfaceFile(root, row.session))
}

async function readBlock(handle, start, end) {
  const bytes = Buffer.alloc(end - start)
  let read = 0
  while (read < bytes.length) {
    const {bytesRead} = await handle.read(bytes, read, bytes.length - read, start + read)
    if (!bytesRead) throw new Error('usage-truncated')
    read += bytesRead
  }
  return bytes
}

async function visitRows(bytes, visit, {parse = JSON.parse, strict = false} = {}) {
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = parse(line) } catch (error) {
      if (strict) throw error
      continue
    }
    if (row && typeof row === 'object') await visit(row)
  }
}

// Only complete lines advance the cursor. This also works when a restart or
// a chunk boundary falls inside a multi-byte character.
async function scan(handle, start, size, visit, options) {
  let offset = start
  let fragment = Buffer.alloc(0)
  for (let pos = start; pos < size; pos += blockSize) {
    const chunk = await readBlock(handle, pos, Math.min(size, pos + blockSize))
    const bytes = fragment.length ? Buffer.concat([fragment, chunk]) : chunk
    const end = bytes.lastIndexOf(10) + 1
    fragment = bytes.subarray(end)
    await visitRows(bytes.subarray(0, end), visit, options)
    offset += end
  }
  return offset
}

// No cursor on a first install. Read backwards until we cover the time
// window, even when a burst of unrelated rows fills multiple blocks.
async function recentStart(handle, size, since, block) {
  if (!(block > 0)) return 0
  for (let end = size; end > block; end -= block) {
    const chunk = await readBlock(handle, end - block, end)
    const start = chunk.indexOf(10) + 1
    const finish = chunk.lastIndexOf(10)
    if (!start || finish <= start) continue
    for (const line of chunk.subarray(start, finish).toString('utf8').split('\n')) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (Date.parse(row?.t) + Number(row?.ms) <= since) return end - block + start
    }
  }
  return 0
}

async function scanRecent(handle, size, judge, since, block, providers, now, home, mac, manual=false) {
  const recent = new Map()
  const start = await recentStart(handle, size, since, block)
  const offset = await scan(handle, start, size, async row => {
    if (!(Date.parse(row.t) + Number(row.ms) > since)) return
    const blocked = row.status >= 400 && await judge?.(row)
    // A rejected subagent request names only its root conversation.
    const [request,child] = !blocked && providers.has(row.provider) ? requestsFor(home,row,now,mac,manual) : []
    if (child) recent.set(requestKey(child), child)
    if ((row.kind && row.kind !== 'compact') || !isLocalCodexUsage(row, {includeGuard:true}) && !(mac?.belay && isLocalCodexUsage(row,'belay'))) return
    recent.delete(row.session)
    if (blocked || !providers.has(row.provider)) return
    if (request) recent.set(request.limit && !manual ? requestKey(request) : request.id, request)
  })
  return {offset, requests: [...recent.values()]}
}

// 手动补接只读最近一天的记录，不移动自动监控的游标。只保留各会话的最后一次主请求。
export async function manualFailures(home,file,settings,now) {
  let handle
  try {
    handle=await open(file,'r')
    const since=Math.max(now-oldRow,Number(settings.resumeAfterStop)||0)
    const rejected=row=>supplierStop(row,settings.providers,settings.resumeAfterStop,settings)
    const result=await scanRecent(handle,(await handle.stat()).size,rejected,since,blockSize,
      settings.providers,now,home,{...settings,children:false},true)
    return result.requests.sort((a,b)=>b.ended-a.ended)
  } catch(error) {
    if (error.code==='ENOENT' && !handle) return []
    throw error
  } finally {await handle?.close()}
}

export async function rescan(file, judge, since, block = blockSize, providers = new Set(), now = Date.now()) {
  let handle
  try {
    handle = await open(file, 'r')
    const {size} = await handle.stat()
    return (await scanRecent(handle, size, judge, since, block, providers, now, defaultHome)).requests
  } catch (error) {
    if (error.code === 'ENOENT' && !handle) return []
    throw error
  } finally { await handle?.close() }
}

// A rotated or rewritten log can be larger than the previous one. Keep a
// digest at the last complete line, never contents from the usage log.
async function signature(handle, offset) {
  if (!offset) return ''
  const bytes = await readBlock(handle, Math.max(0, offset - 256), offset)
  return digestOf(bytes)
}

// Settings may start near EOF. Review counts need the entire log. Worker
// counts start at the job's original position, even after a process restart.
export async function readMeterRows(file, cursor, reset, visit,
    {maxBytes = 32 * 1024 * 1024, from, parse, reader, strict} = {}) {
  const handle = reader || await open(file, 'r')
  try {
    const {size, ino, dev, mtimeMs} = await handle.stat()
    let pos = cursor?.offset
    let valid = cursor?.ino === ino && cursor.dev === dev && pos <= size &&
      (size > cursor.size || (size === cursor.size && cursor.mtimeMs === mtimeMs))
    // The normal tick fits in one read, including both cursor boundaries.
    if (valid && size - pos <= blockSize) {
      const start = Math.max(0, pos - 256)
      const bytes = await readBlock(handle, start, size)
      const split = pos - start
      const digest = end => end ? digestOf(bytes.subarray(Math.max(0, end - 256), end)) : ''
      if (cursor.digest === digest(split)) {
        const end = split + bytes.subarray(split).lastIndexOf(10) + 1
        if (strict && start + end !== size) throw new Error('incomplete-record')
        await visitRows(bytes.subarray(split, end), visit, {parse, strict})
        return {ino, dev, size, mtimeMs, offset:start + end, digest:digest(end)}
      }
      valid = false
    }
    if (!valid || cursor.digest !== await signature(handle, pos)) {
      reset()
      pos = Math.max(0, size - maxBytes)
      if (from) pos = from.ino === ino && from.size <= size ? from.size : 0
      else if (pos) {
        const line = (await readBlock(handle, pos, Math.min(pos + blockSize, size))).indexOf(10)
        if (line < 0) throw Error('meter-line')
        pos += line + 1
      }
    }
    const offset = await scan(handle, pos, size, visit, {parse, strict})
    if (strict && offset !== size) throw new Error('incomplete-record')
    return {ino, dev, size, mtimeMs, offset, digest:await signature(handle, offset)}
  } finally { if (!reader) await handle.close() }
}

async function recoverRotation(file, prior, visit) {
  if (!prior?.offset || !prior.digest) return false
  const archives = await usageArchives(file)
  async function check(archive, cursor) {
    try {
      return await scanLog(archive, visit, cursor)
    } catch (error) {
      // A missing or corrupt archive must not block the live log.
      if (!['ENOENT', 'Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(error.code)) throw error
      return false
    }
  }
  for (let i = archives.length - 1; i >= 0; i--) {
    if (!await check(archives[i], prior)) continue
    for (const later of archives.slice(i + 1)) await check(later)
    return true
  }
  return false
}

async function restore(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (Number.isSafeInteger(value?.offset) && value.offset >= 0 && Array.isArray(value.pending) &&
        Array.isArray(value.providers)) return value
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
}

async function save(file, state) {
  const tmp = file + '.' + process.pid + '.tmp'
  await mkdir(path.dirname(file), {recursive:true, mode:0o700})
  try {
    await writeFile(tmp, JSON.stringify(state), {mode:0o600})
    await rename(tmp, file)
  } finally { await rm(tmp, {force:true}) }
}

// The host persists the unread boundary and the delay queue together. A
// crash before dispatch replays that queue, protected by the per-turn lock.
export function followUsage(file, consume, onSuccess, onFailure, root = defaultHome, {durable = false,mac} = {}) {
  const checkpoint = cursorFile(root)
  const outstanding = new Map()
  let position, loaded = false, dirty = false
  if (!durable) {
    let offset = 0
    try { offset = statSync(file).size } catch (err) { if (err.code !== 'ENOENT') throw err }
    position = {offset}
  }
  async function readNew(now, selected, resumedAt = 0) {
    const providers = selected instanceof Set ? selected : new Set([selected])
    const found = new Map()
    function collect(request, oldest = oldRow) {
      if (!request || !providers.has(request.provider) || !(request.ended > resumedAt) ||
          now - request.ended > oldest) return
      const key = requestKey(request)
      if (!request.hint) {
        const hint = childHint(request)
        if (hint) request = {...request, hint}
      }
      if (!outstanding.has(key)) found.set(key, now - request.ended > staleAfter ? {...request, late: true} : request)
    }
    let prior = position
    if (durable && !loaded) {
      prior = await restore(checkpoint)
      for (const item of prior?.pending || []) {
        if (!item || item.preemptive || !isLocalCodexUsage({agent:'codex',session:item.id}) || (!isModelRoute(item.model) && !(mac?.desktop && item.desktopOnly && typeof item.model==='string' && /^[\w.-]+$/.test(item.model))) ||
            !Number.isFinite(item.startedAt) || !Number.isFinite(item.ended) || item.ended < item.startedAt) continue
        const {id, model, provider, startedAt, ended, compact, background, limit, child, trigger} = item
        if (mac && (item.target!=='codexhost' && !(mac.belay && item.target==='belay') ||
            item.desktopOnly && !mac.desktop || child && !mac.children || item.kind && !['compact','other400'].includes(item.kind))) continue
        if (!mac && item.target) continue
        const hint = item.hint
        const saved = {id, model, provider, startedAt, ended, compact, background, limit, child, trigger}
        if (child && item.sharedLimit === true) saved.sharedLimit = true
        if (threadId.test(hint?.thread) && threadId.test(hint?.turn)) saved.hint = {thread: hint.thread, turn: hint.turn}
        if (mac) Object.assign(saved, {target:item.target, desktopOnly:item.desktopOnly, kind:item.kind})
        collect(saved, oldHandoff)
      }
    }
    let handle
    try { handle = await open(file, 'r') } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    try {
      const size = handle ? (await handle.stat()).size : 0
      // During rotation the old file can vanish briefly. Wait for its replacement.
      if (!handle && prior?.offset) return
      const valid = prior && size >= prior.offset && (!durable || prior.digest === await signature(handle, prior.offset))
      let offset = valid ? prior.offset : 0
      const visit = async row => {
        const ended = Date.parse(row.t) + Number(row.ms)
        if (!(ended > resumedAt) || now - ended > oldRow) return
        const tracked = durable && prior.providers.includes(row.provider)
        if (!tracked && now - ended > 60_000 && durable) return
        if (row.status >= 400 && await onFailure?.(row)) return
        const background = isSuccessor(root, row)
        if (providers.has(row.provider)) {
          for (const req of requestsFor(root, row, now, mac, tracked)) collect(req)
        }
        if (row.status === 200 && !row.kind && onSuccess) {
          if (mac?.belay && isLocalCodexUsage(row, 'belay')) onSuccess(row.session, 'belay')
          else if (background || isLocalCodexUsage(row)) mac ? onSuccess(row.session, 'codexhost') : onSuccess(row.session)
        }
      }
      const rotated = durable && !valid && !prior?.paused && await recoverRotation(file, prior, visit)
      if (durable && prior?.paused) {
        offset = size
      } else if (durable && !valid && !rotated && size) {
        const recent = await scanRecent(handle, size, onFailure, Math.max(now - 60000, resumedAt),
          blockSize, providers, now, root, mac)
        offset = recent.offset
        for (const request of recent.requests) collect(request)
      } else if (offset < size) {
        offset = await scan(handle, offset, size, visit)
      }
      const ids = [...providers].sort()
      if (durable && (!loaded || !valid || dirty || offset !== prior.offset || ids.join() !== prior.providers.join())) {
        const digest = await signature(handle, offset)
        for (const [key, request] of outstanding) {
          if (!providers.has(request.provider) || request.ended <= resumedAt) outstanding.delete(key)
        }
        const pending = [...outstanding.values(), ...found.values()]
        dirty = false
        try { await save(checkpoint, {offset, digest, providers:ids, pending}) }
        catch (error) { dirty = true; throw error }
        position = {offset, digest, providers:ids}
      } else if (!durable) position = {offset}
      loaded = true
      for (const [key, request] of found) {
        if (durable) outstanding.set(key, request)
        consume(request)
      }
    } finally { await handle?.close() }
  }
  readNew.complete = request => {
    if (outstanding.delete(requestKey(request))) dirty = true
  }
  return readNew
}
