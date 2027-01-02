// The permanent index is made of existing launch receipts. No dialogue or
// prompt is copied to the plugin directory, settings, or usage log.
import { randomBytes } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { dialogue, surfaceFile } from './handoff.mjs'
import { threadId } from './successor.mjs'

const routes = new Set(['proxy', 'stdio', 'terminal', 'desktop', 'forwarded', 'needs-open', 'same-tab', 'resumed'])
const surfaces = new Set(['cli', 'shared', 'exec', 'desktop', 'belay', 'codexhost', 'orca'])

async function json(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) }
  catch { return undefined }
}

export async function handoffIndex(home) {
  const root = path.join(home, 'pirten-handoff')
  let folders
  try { folders = await readdir(root, {withFileTypes: true}) }
  catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const links = new Map()
  for (const folder of folders) {
    const match = /^([0-9a-f-]{36})(?:\.([0-9a-f]{24}))?$/.exec(folder.name)
    if (!folder.isDirectory() || !match || !threadId.test(match[1])) continue
    const source = match[1]
    const dir = path.join(root, folder.name)
    const lock = path.join(dir, 'launch.lock')
    const [receipt, target, record] = await Promise.all([
      json(lock), json(path.join(dir, 'successor.json')), json(path.join(dir, 'handoff.json'))
    ])
    // v1.9 and earlier can have only a receipt after cleanup.
    const read = threadId.test(receipt?.reader) && /^[a-f0-9]{64}$/.test(receipt?.digest)
    const thread = read ? receipt.reader : target?.thread
    if (!threadId.test(thread) || source === thread) continue
    if (!read && (target?.cancelled || target?.initializing || target?.submitted === false)) continue
    if (!read && await stat(path.join(dir, 'superseded')).catch(() => undefined)) continue
    const link = await json(surfaceFile(home, thread))
    if (!read && !target?.forwarded && (link?.source !== source || link.key !== match[2])) continue
    const surface = record?.surface || link?.surface || (read && receipt.surface)
    const via = routes.has(record?.via) ? record.via : target?.forwarded ? 'forwarded' : undefined
    const created = parseInt(thread.replaceAll('-', '').slice(0, 12), 16)
    const at = Number.isFinite(record?.ended) ? record.ended : created
    const key = source + ':' + thread
    if (links.get(key)?.at > at) continue
    links.set(key, {source, thread, at, via, surface: surfaces.has(surface) ? surface : undefined,
      ...(record?.preemptive === true && {preemptive:true}),
      confirmed: Boolean(read || (via && via !== 'needs-open'))})
  }
  return [...links.values()].sort((a, b) => b.at - a.at)
}

const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
}
const denied = () => new Response(null, {status: 404, headers})

// Follow the exact incoming path. At a fork stop at the shared predecessor
// rather than joining unrelated branches of work.
export function pathsFor(rows) {
  const parent = new Map(), children = new Map()
  for (const {source, thread} of rows) {
    if (!parent.has(thread)) parent.set(thread, source)
    if (!children.has(source)) children.set(source, new Set())
    children.get(source).add(thread)
  }
  return ({source, thread}) => {
    const path = [source, thread], seen = new Set(path)
    let id = source
    while (parent.has(id) && !seen.has(parent.get(id))) {
      id = parent.get(id)
      seen.add(id)
      path.unshift(id)
    }
    id = thread
    while (children.get(id)?.size === 1) {
      id = children.get(id).values().next().value
      if (seen.has(id)) break
      seen.add(id)
      path.push(id)
    }
    return path
  }
}

// A single-use, short-lived local link selects a known handoff. There is
// no file path, arbitrary thread lookup, launch action or gateway endpoint.
export function historyPanel(home, {serve = globalThis.Bun?.serve, now = Date.now, index = handoffIndex,
    read = dialogue, allowed = () => true} = {}) {
  let server, cached, until = 0, generation = 0
  const tickets = new Map()
  const origin = () => 'http://127.0.0.1:' + server.port
  function close() {
    tickets.clear()
    server?.stop(true)
    server = undefined
  }
  async function handle(request) {
    if (!server || new URL(request.url).origin !== origin() ||
        request.headers.get('host') !== '127.0.0.1:' + server.port) return denied()
    const {pathname} = new URL(request.url)
    if (request.method === 'GET' && (pathname === '/' || pathname === '/reader.js')) {
      const script = pathname === '/reader.js'
      const file = new URL(script ? './reader.js' : './reader.html', import.meta.url)
      return new Response(await readFile(file), {headers: {...headers,
        'Content-Type': (script ? 'text/javascript' : 'text/html') + '; charset=utf-8'}})
    }
    if (pathname !== '/dialogue' || request.method !== 'POST' || request.headers.get('origin') !== origin()) return denied()
    const token = request.headers.get('x-pirten-view')
    const ticket = tickets.get(token)
    if (!ticket || ticket.expires <= now() || !allowed()) return denied()
    tickets.delete(token)
    const parts = []
    let size = 0
    for (const thread of ticket.ids) {
      if (!server || !allowed()) return denied()
      const view = await read(home, thread).catch(() => ({status: 'unavailable', messages: []}))
      for (const message of view.messages) size += message.text.length
      if (size > 12_000_000) {
        parts.push({thread, status:'partial', messages:[]})
        break
      }
      parts.push({thread, ...view})
    }
    if (!server || !allowed()) return denied()
    return Response.json({parts}, {headers})
  }
  function ticket(...ids) {
    const token = randomBytes(24).toString('hex')
    tickets.set(token, {ids, expires: now() + 90_000})
    return token
  }
  return {
    invalidate() { generation++; until = 0 },
    close,
    async read(enabled, active) {
      if (!enabled && server) close()
      if (!cached || now() >= until) {
        const current = generation
        cached = await index(home)
        if (generation === current) until = now() + 60_000
      }
      if (!cached.length) {
        if (server) close()
        return
      }
      if (enabled && !server && serve) {
        try {
          server = serve({hostname: '127.0.0.1', port: 0, development: false, fetch: handle, maxRequestBodySize: 1024})
          server.unref?.()
        } catch { /* Command copying remains available. */ }
      }
      for (const [token, entry] of tickets) if (entry.expires <= now()) tickets.delete(token)
      const pathFor = pathsFor(cached)
      const rows = cached.map(row => {
        const current = row.source === active || row.thread === active
        if (!server) return {...row, current}
        const path = pathFor(row)
        return {...row, current, original: ticket(row.source), continuation: ticket(row.thread),
          chain: ticket(...path), length: path.length}
      })
      rows.sort((a, b) => Number(b.current) - Number(a.current))
      return {rows, port: server?.port}
    }
  }
}
