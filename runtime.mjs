// Magpie's sandbox accepts styles from the page folder, but cannot fetch local
// files. Publish a fixed set of non-executable fields without dialogue text.
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { readStop } from './stop.mjs'

const page = fileURLToPath(new URL('./page/', import.meta.url))

const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
// Outcomes the user should know about. Each source keeps its latest one, plus
// separate ones for sub-agents and drafts, until replaced, cleared or expired.
export { installedPlugin } from './config.mjs'

// Outcomes the user should know about. Each source keeps its latest one, plus
// separate ones for sub-agents and drafts, until replaced, cleared or expired.
export const noticeStatuses = new Set(['resumed-background', 'needs-open', 'app-server-profile', 'missing-directory',
  'compact-unavailable', 'compact-unconfirmed', 'compact-failed', 'compact-ready', 'compact-resumed', 'compact-queued',
  'compact-window', 'compact-settings', 'compact-resume-failed',
  'codex-missing', 'history-unreadable', 'subagent-queued', 'subagent-interrupted', 'draft-cut', 'early-limit',
  'resume-unconfirmed', 'app-server-failed', 'forwarded', 'forward-refused', 'subagent-early-limit',
  'subagent-loop-guard', 'run-stopped',
  'handoff-started', 'handoff-stopped', 'handoff-unconfirmed', 'client-unavailable',
  'group-preparing', 'group-confirming', 'group-resumed', 'group-check-needed',
  'archive-waiting-commands', 'archive-waiting-reader', 'archive-idle-countdown', 'desktop-waiting-writer', 'archive-skipped', 'archive-unconfirmed',
  'codexhost-archived', 'desktop-archived', 'orca-archived', 'belay-delete-waiting', 'belay-delete-waiting-host',
  'belay-delete-skipped', 'belay-delete-unconfirmed', 'belay-source-gone', 'belay-deleted',
  'belay-codex-archived', 'belay-codex-skipped', 'belay-codex-unconfirmed', 'belay-codex-unavailable',
  'subagent-unconfirmed', 'receipt-expired'])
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
  const tmp = file + '.' + randomUUID() + '.tmp'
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

const workers = new Map()
let refreshWorkers
export function reportWorker({id, state, counts, previous, at}) {
  // Never publish a task handle, prompt, result or full thread ID through the page.
  workers.delete(id)
  if (state !== 'closed') workers.set(id, {short:id.slice(-8), state, at,
    questions:counts?.questions, replies:counts?.replies, firstTurnReplies:counts?.firstTurnReplies,
    confirmed:counts?.confirmed, met:counts?.met, continued:Boolean(previous)})
  if (workers.size > 64) workers.delete(workers.keys().next().value)
  void refreshWorkers?.()
}

export async function publish({watching, stop, client, delivery, reviewAvailable, manual, notices, meters, xingchi, requestAt, responseAt,
    history, at = Date.now()}, folder = page) {
  const shown = notices?.length ? notices.slice(0, 8)
    .map(({status, thread, surface, done, at}) => ({status, thread, surface, done, at})) : undefined
  const readings=meters?.slice(0,6).map(({suffix,provider,member,surface,rounds,calls,roundLimit,callLimit,peak,contextLimit,quiet,closed,level})=>
    ({suffix,provider,member,surface,rounds,calls,roundLimit,callLimit,peak,contextLimit,quiet,closed,level}))
  const data = Buffer.from(JSON.stringify({at, watching, stop, client, delivery, reviewAvailable, manual, notices: shown, meters:readings,
    requestAt, responseAt, history, xingchi, workers:workers.size ? [...workers.values()]
      .filter(row => Date.now() - row.at < 86400000).sort((a,b) => b.at - a.at).slice(0,12) : undefined}))
    .toString('base64')
  const tmp = path.join(folder, 'runtime.' + randomUUID() + '.tmp')
  await writeFile(tmp, ':root{--pirten-runtime:' + data + '}\n', {mode: 0o600, flag: 'wx'})
  try {
    // Windows can deny replacement while the Magpie page is reading the CSS.
    // Retry the same snapshot so a switch-off isn't shown as still listening.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, path.join(folder, 'runtime.css'))
        break
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 4) throw error
        await sleep(40 * 2 ** attempt)
      }
    }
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
  refreshWorkers = refresh
  void refresh()
  setInterval(refresh, 20000).unref()
  return refresh
}
