// Magpie's sandbox accepts styles from the page folder, but cannot fetch local
// files. Publish a fixed set of non-executable fields without dialogue text.
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readStop } from './stop.mjs'

const page = fileURLToPath(new URL('./page/', import.meta.url))

const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
// Outcomes the user should know about. Each source keeps its latest one, plus
// separate ones for sub-agents and drafts, until replaced, cleared or expired.
export { installedPlugin } from './config.mjs'

export const noticeStatuses = new Set(['resumed-background', 'needs-open', 'app-server-profile', 'missing-directory',
  'codex-missing', 'history-unreadable', 'subagent-queued', 'subagent-interrupted', 'draft-cut', 'early-limit',
  'resume-unconfirmed', 'app-server-failed', 'forwarded', 'forward-refused', 'subagent-early-limit',
  'subagent-loop-guard', 'run-stopped'])
export const noticeAge = 3 * 24 * 60 * 60_000
const noticeFolder = home => path.join(home, 'pirten-handoff', 'notices')
const noticeFile = (home, source, kind) => path.join(noticeFolder(home), source + (kind ? '.' + kind : '') + '.json')

async function readNotice(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return }
}

export async function notify(home, source, status, {thread = source, surface, done, kind, event} = {}) {
  if (!sessionId.test(source) || !sessionId.test(thread) || !noticeStatuses.has(status)) return
  await mkdir(noticeFolder(home), {recursive: true, mode: 0o700})
  const file = noticeFile(home, source, kind)
  const prior = await readNotice(file)
  // A job for an older failure can finish last: keep the newer news.
  if (event !== undefined && prior?.event > event) return
  // A retry of the same failure keeps its time, so a dismissal holds. A later
  // failure (`event`) is news again.
  const at = event !== undefined && prior?.event === event && prior.status === status && prior.thread === thread &&
    Boolean(prior.done) === Boolean(done) ? prior.at : Date.now()
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  await writeFile(tmp, JSON.stringify({source, status, thread, surface, done, kind, event, at}), {mode: 0o600})
  try { await rename(tmp, file) } finally { await rm(tmp, {force: true}) }
}

// Drop a source's notice, or only one of the given statuses.
export async function clearNotice(home, source, statuses, kind) {
  if (!sessionId.test(source)) return
  const file = noticeFile(home, source, kind)
  if (statuses && !statuses.includes((await readNotice(file))?.status)) return
  await rm(file, {force: true})
}

export async function readNotices(home, now = Date.now()) {
  let names
  try { names = await readdir(noticeFolder(home)) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const found = []
  for (const name of names.filter(name => name.endsWith('.json'))) {
    const file = path.join(noticeFolder(home), name)
    const notice = await readNotice(file)
    if (!sessionId.test(notice?.source) || !sessionId.test(notice.thread) || !noticeStatuses.has(notice.status)) continue
    if (now - notice.at > noticeAge) await rm(file, {force: true})
    else found.push(notice)
  }
  return found.sort((a, b) => b.at - a.at)
}

export async function publish({watching, stop, client, delivery, reviewAvailable, manual, notices, requestAt, responseAt, xingchi,
    history, at = Date.now()}, folder = page) {
  const shown = notices?.length ? notices.slice(0, 8)
    .map(({status, thread, surface, done, at}) => ({status, thread, surface, done, at})) : undefined
  const data = Buffer.from(JSON.stringify({at, watching, stop, client, delivery, reviewAvailable, manual, notices: shown,
    requestAt, responseAt, history, xingchi}))
    .toString('base64')
  const tmp = path.join(folder, 'runtime.' + process.pid + '.' + Date.now() + '.tmp')
  await writeFile(tmp, ':root{--pirten-runtime:' + data + '}\n', {mode: 0o600, flag: 'wx'})
  try {
    await rename(tmp, path.join(folder, 'runtime.css'))
  } catch (error) {
    await rm(tmp, {force: true})
    throw error
  }
}

export function startStatus(home, watching, observed, readHistory) {
  let pending, writing, failed
  async function refresh() {
    pending = true
    if (writing) return
    writing = true
    try {
      while (pending) {
        pending = false
        const stop = await readStop(home).catch(() => null)
        const notices = await readNotices(home).catch(() => undefined)
        const history = await readHistory?.().catch(() => undefined)
        await publish({watching: watching(), stop, notices, history, ...observed})
        failed = false
      }
    } catch {
      if (!failed) console.warn('[pirten-handoff] status-unavailable')
      failed = true
    } finally { writing = false }
  }
  void refresh()
  setInterval(refresh, 20000).unref()
  return refresh
}
