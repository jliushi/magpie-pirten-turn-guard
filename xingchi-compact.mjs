// Magpie owns the job. Codex owns the conversation, its context and all model calls.
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { inScope, xingchiProviders } from './config.mjs'
import { openMacThread } from './desktop.mjs'
import { digest, findRollout, handoffFolder, readHandoff, samePath, sessionId, turnKey } from './handoff.mjs'
import { createExclusive, ownerAlive } from './launch.mjs'
import { finalTask, readTail } from './native-failures.mjs'
import { notify } from './runtime.mjs'
import { isStopped, recordStop } from './stop.mjs'
import { environment, loadOriginal, openDesktopThread, withServer, writerHeld } from './successor.mjs'
import { compactPrompt, xingchiFailure, xingchiLimit, xingchiRoute } from './xingchi.mjs'
import { windowAction } from './xingchi-window.mjs'

const controlSocket = home => path.join(home, 'app-server-control', 'app-server-control.sock')
const clientId = turn => 'pirten-compact-' + digest(turn).slice(0, 24)
const maxAge = 10 * 60_000
const queuedAge = 7 * 24 * 60 * 60_000
const input = [{type: 'text', text: compactPrompt, text_elements: []}]

async function claim(file, record) {
  try {
    await createExclusive(file, JSON.stringify(record))
    return true
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
}

// Revoke only an unedited continuation that Codex has not consumed yet.
async function withdraw(server, threadId, turn) {
  let cursor
  do {
    const page = await server.call('thread/queue/list', {threadId, cursor})
    for (const item of page.data) {
      if (item.clientUserMessageId !== clientId(turn) || item.input?.length !== 1 ||
          item.input[0].type !== 'text' || item.input[0].text !== compactPrompt) continue
      await server.call('thread/queue/delete', {threadId, queuedSubmissionId: item.id})
    }
    cursor = page.nextCursor
  } while (cursor)
}

// A restart can observe a compact turn that replaced the failure at the tail.
// Only a receipt written before dispatch can authorize finishing that job.
export async function reconcileCompactions(home, keep, command, open = withServer, now = Date.now()) {
  const root = path.join(home, 'pirten-handoff')
  const pending = []
  if (!existsSync(root)) return pending
  for (const name of await readdir(root)) {
    const [id, key] = name.split('.')
    if (!sessionId.test(id) || !/^[a-f0-9]{24}$/.test(key) || name !== id + '.' + key) continue
    const folder = path.join(root, name)
    const file = path.join(folder, 'compact.lock')
    if (!existsSync(file)) continue
    const receipt = path.join(folder, 'compact.json')
    const resume = path.join(folder, 'compact-resume.lock')
    if (existsSync(receipt) && !existsSync(resume)) continue
    let job
    try { job = JSON.parse(await readFile(file, 'utf8')) } catch { continue }
    if (job?.id !== id || typeof job.turn !== 'string' || digest(job.turn).slice(0, 24) !== key ||
        !Number.isSafeInteger(job.pid) || job.pid < 0 ||
        !Number.isSafeInteger(job.ended) || !Number.isSafeInteger(job.at) || job.at > now + 5000 ||
        !/^[a-f0-9]{64}$/.test(job.nativeError) || job.state !== 'compacting') continue
    const allowed = xingchiRoute(job) && keep(job.provider, job)
    if (!existsSync(resume)) {
      if (!existsSync(receipt) && allowed && now - job.at <= maxAge && !await ownerAlive(job.pid, file)) {
        pending.push({...job, xingchi: true, startedAt: job.ended, trigger: 'turn', recoveringCompact: true})
      }
      continue
    }
    if (allowed && now - job.at < queuedAge) continue
    let delivery
    try { delivery = JSON.parse(await readFile(resume, 'utf8')) } catch { continue }
    if (!delivery?.queued) continue
    const codex = await command()
    if (!codex) continue
    await open(codex, environment(home), server => withdraw(server, id, job.turn))
    await claim(receipt, {...job, state: 'retired'})
    await rm(resume, {force: true})
  }
  return pending
}

async function readThread(server, job, cwd) {
  const {thread} = await server.call('thread/read', {threadId: job.id, includeTurns: false})
  if (thread?.id !== job.id || thread.parentThreadId || thread.ephemeral || !thread.cwd ||
      (thread.threadSource && thread.threadSource !== 'user') || !samePath(thread.cwd, cwd) ||
      thread.modelProvider !== job.modelProvider || thread.model !== job.model) return
  return thread
}

async function emptyQueue(server, threadId) {
  const page = await server.call('thread/queue/list', {threadId})
  return page?.data?.length === 0 && !page.nextCursor
}

async function turns(server, threadId, full = false) {
  const page = await server.call('thread/turns/list', {threadId, limit: full ? 1 : 2,
    sortDirection: 'desc', itemsView: full ? 'full' : 'notLoaded', deferImages: true})
  return page.data
}

const idle = thread => thread?.canAcceptDirectInput === true && ['idle', 'systemError'].includes(thread.status?.type)

async function unchanged(file, job) {
  const end = finalTask(await readTail(file))
  return end?.turn === job.turn && end.ended === job.ended && !!end.error &&
    digest(JSON.stringify(end.error)) === job.nativeError && xingchiLimit(end.error, job) === 'turn'
}

function userTookOver(tail, turn) {
  const lines = tail.trimEnd().split('\n')
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
    try {
      const {type, payload} = JSON.parse(lines[i])
      if (type === 'response_item' && payload?.role === 'user') return true
      if (type !== 'event_msg') continue
      if (payload?.type === 'turn_aborted' && payload.turn_id === turn) return true
      if (payload?.type === 'task_started') return payload.turn_id !== turn
      if (payload?.type === 'task_complete') return false
    } catch { break }
  }
  return false
}

// An empty RPC reply only acknowledges dispatch. Verify the new turn, its
// predecessor and Codex's actual contextCompaction item before continuing.
async function compactResult(server, job, file, active, waitMs) {
  const until = Date.now() + waitMs
  let observed = job.compactTurn
  do {
    if (!await active()) return {status: 'continued'}
    const [latest, previous] = await turns(server, job.id)
    if (latest?.id !== job.turn) {
      if (!latest?.id || previous?.id !== job.turn || previous.status !== 'failed' ||
          (observed && observed !== latest.id)) return {status: 'continued'}
      observed = latest.id
      // An observer of an exclusive TUI sees an unfinished disk turn as
      // interrupted until that client flushes its task_complete.
      const tail = await readTail(file)
      const end = finalTask(tail)
      if (!end && userTookOver(tail, observed)) return {status: 'continued'}
      if (end?.turn === observed && ['completed', 'failed'].includes(latest.status)) {
        const [full] = await turns(server, job.id, true)
        if (full?.id !== observed || !Array.isArray(full.items) || full.items.some(item => item.type === 'userMessage')) {
          return {status: 'continued'}
        }
        if (latest.status === 'failed' && end.error) return {status: 'compact-failed', end}
        if (latest.status === 'completed' && !end.error && !latest.error &&
            full.items.some(item => item.type === 'contextCompaction')) return {status: 'compacted', end}
        return {status: 'compact-unconfirmed'}
      }
    }
    if (Date.now() >= until) break
    await sleep(500)
  } while (Date.now() <= until)
  return {status: 'compact-unconfirmed'}
}

// Invoking a native control is not an acknowledgement from the conversation.
async function windowContinuation(server, job, active, waitMs) {
  const until = Date.now() + Math.min(waitMs, 10_000)
  do {
    if (!await active()) return 'continued'
    const [latest, previous] = await turns(server, job.id)
    if (latest?.id !== job.compactTurn) {
      if (!latest?.id || previous?.id !== job.compactTurn) return 'continued'
      const [full] = await turns(server, job.id, true)
      if (full?.id !== latest.id) return 'continued'
      const message = full.items?.find(item => item.type === 'userMessage')
      if (message) {
        if (message.content?.length !== 1 || message.content[0].text !== compactPrompt) return 'continued'
        job.continuationTurn = latest.id
        return latest.status === 'failed' ? 'compact-resume-failed' : 'compact-resumed'
      }
    }
    if (Date.now() >= until) break
    await sleep(350)
  } while (Date.now() <= until)
  return 'compact-unconfirmed'
}

export async function compactXingchi(home, request, {binaries, options, deliver, open = withServer, action = windowAction,
    phase = () => {}, held = writerHeld, waitMs = 180_000, openDesktop = process.platform === 'darwin' ? openMacThread : openDesktopThread} = {}) {
  const {id, provider, modelProvider, model, turn, ended, nativeError, usage} = request
  if (!request.xingchi || !xingchiRoute(request) || !nativeError || request.trigger !== 'turn' || !sessionId.test(id) || !turn) return 'skipped'
  async function active() {
    if (request.signal?.aborted || !request.active() || await isStopped(home, request.resumeAfterStop, true)) return false
    const current = options()
    return current?.enabled !== false && current?.xingchiEnabled === true &&
      xingchiProviders(current).has(provider) && current.xingchiStrategy !== 'handoff'
  }
  if (!await active()) return 'continued'
  const folder = handoffFolder(home, id, await turnKey(home, id, turn))
  // Never replace a live lock on Windows. The dispatch, continuation and
  // result are separate write-once records, also across two Magpie hosts.
  const lock = path.join(folder, 'compact.lock')
  const receipt = path.join(folder, 'compact.json')
  if (existsSync(path.join(folder, 'launch.lock')) || existsSync(receipt) ||
      (!request.recoveringCompact && existsSync(lock))) return 'duplicate'
  const file = await findRollout(home, id)
  if (!file) return 'missing'
  const source = await readHandoff(home, file, {...request, forCompaction: true, archiveOriginal: false})
  if (source?.status === 'compact-resume-failed') {
    await notify(home, id, source.status, {surface: source.surface, event: ended})
    return source.status
  }
  if (!source?.turn || source.earlyLimit || (source.advanced && !request.recoveringCompact)) return 'continued'
  const {surface, brief} = source
  const cwd = brief.cwd
  request.onScope?.({surface})
  if (!inScope(request.preferences, {surface, trigger: 'turn'}) || !await active()) return 'out-of-scope'
  const job = {id, provider, modelProvider, model, turn, ended, nativeError, usage, surface, trigger: 'turn',
    at: Date.now(), pid: process.pid, state: 'compacting'}
  if (request.recoveringCompact) {
    const prior = JSON.parse(await readFile(lock, 'utf8'))
    if (prior.state !== 'compacting' || prior.turn !== turn || prior.nativeError !== nativeError ||
        prior.ended !== ended || prior.provider !== provider || prior.modelProvider !== modelProvider ||
        prior.model !== model || prior.id !== id) return 'duplicate'
    job.compactTurn = prior.compactTurn
    job.owner = prior.owner
  }
  let owned = Boolean(request.recoveringCompact), compactEnd
  async function ready(server, after = false, unloaded = false) {
    const thread = await readThread(server, job, cwd)
    if (unloaded ? thread?.status?.type !== 'notLoaded' : !idle(thread)) return false
    if (!await emptyQueue(server, id)) return false
    const [last, prev] = await turns(server, id)
    if (!samePath(await findRollout(home, id), file) || !await active()) return false
    if (!after) return last?.id === turn && last.status === 'failed' && await unchanged(file, job)
    const end = finalTask(await readTail(file))
    return prev?.id === turn && last?.id === job.compactTurn && last.status === 'completed' &&
      end?.turn === job.compactTurn && !end.error
  }
  const message = {threadId: id, clientUserMessageId: clientId(turn), input}
  async function start(owner) {
    if (owner) job.owner = owner
    await mkdir(folder, {recursive: true, mode: 0o700})
    if (!await claim(lock, job)) return false
    owned = true
    phase('compacting')
    return await active() && await unchanged(file, job)
  }
  async function inWindow(server, after) {
    const sent = await action(home, job, file, after ? compactPrompt : '/compact', async (stage, owner) => {
      if (options()?.deliveryMode === 'background' || !await held(home, id) || !await ready(server, after, true)) return false
      if (after) return options()?.xingchiContinue !== false
      return stage !== 'ready' || await start(owner)
    }, request.signal)
    if (sent === 'submitted') return after ? windowContinuation(server, job, active, waitMs) : 'started'
    if (sent === 'unconfirmed') return 'compact-unconfirmed'
    if (after) return 'compact-ready'
    return sent === 'unavailable' ? 'locked' : 'compact-window'
  }
  async function run(server, shared) {
    const thread = await readThread(server, job, cwd)
    if (!thread) return 'compact-settings'
    let window = false
    if (thread.status?.type === 'notLoaded') {
      if (shared) return 'not-loaded'
      window = await held(home, id)
      if (window && (request.deliveryMode === 'background' || !['cli', 'desktop'].includes(surface))) return 'locked'
      if (!await emptyQueue(server, id) || !await active()) return 'continued'
      if (!owned && !await unchanged(file, job)) return 'continued'
      if (!window) await loadOriginal(server, id, source.turn, cwd)
    }
    if (!owned) {
      if (!await ready(server, false, window)) return 'continued'
      if (window) {
        const result = await inWindow(server, false)
        if (result !== 'started') return result
      } else {
        if (!await start()) return 'duplicate'
        await server.call('thread/compact/start', {threadId: id})
      }
    }
    const result = await compactResult(server, job, file, active, waitMs)
    compactEnd = result.end
    if (compactEnd) job.compactTurn = compactEnd.turn
    if (result.status !== 'compacted') return result.status
    if (!await ready(server, true, window)) return 'continued'
    if (options()?.xingchiContinue === false) return 'compact-ready'
    // A second host recovering the same receipt may observe the same completion.
    const queued = !shared && !window && (source.turn.approval_policy !== 'never' || surface === 'exec')
    if (!await claim(path.join(folder, 'compact-resume.lock'), {turn: job.compactTurn, queued})) return 'duplicate'
    phase('resuming')
    if (window) return inWindow(server, true)
    if (queued) return 'queue'
    if (!await ready(server, true) || options()?.xingchiContinue === false) return 'compact-ready'
    if (!shared) server.holdForTurn(id)
    const started = await server.call('turn/start', message)
    if (!started?.turn?.id) return 'compact-unconfirmed'
    job.continuationTurn = started.turn.id
    return started.turn.status === 'failed' ? 'compact-resume-failed' : 'compact-resumed'
  }
  // A private helper cannot answer approvals. Close it before adding the
  // message: adding to a loaded thread starts it immediately on that helper.
  async function queue(codex) {
    const result = await open(codex, environment(home), async server => {
      if (!await ready(server, true, true) || options()?.xingchiContinue === false) return 'compact-ready'
      try {
        await server.call('thread/queue/add', message)
        if (await active() && options()?.xingchiContinue !== false) return 'compact-queued'
      } finally {
        if (!await active() || options()?.xingchiContinue === false) await withdraw(server, id, turn)
      }
      return 'continued'
    })
    if (result === 'compact-queued' && surface === 'desktop' && request.deliveryMode !== 'background' &&
        options()?.deliveryMode !== 'background' && await active()) {
      await openDesktop(id, ...(process.platform === 'darwin' ? [codex] : [])).catch(() => {})
    }
    return result
  }
  async function attempt() {
    for await (const codex of binaries(surface)) {
      try {
        if (existsSync(controlSocket(home))) {
          const result = await open(codex, environment(home), server => run(server, true), 'control')
            .catch(error => { if (!error.startup) throw error; return 'not-loaded' })
          if (result !== 'not-loaded') return result
        }
        const result = await open(codex, environment(home), server => run(server, false))
        return result === 'queue' ? await queue(codex) : result
      } catch (error) {
        if (owned || !error.startup) throw error
      }
    }
    return 'compact-unavailable'
  }
  let outcome
  try {
    outcome = await attempt()
  } catch (error) {
    outcome = error.message === 'app-server-profile' ? 'app-server-profile'
      : owned ? 'compact-unconfirmed' : 'compact-unavailable'
  }
  if (outcome === 'duplicate') return outcome
  if (outcome === 'locked') {
    if ((request.retry || 0) < 5 && await active()) return 'compact-locked'
    outcome = 'compact-unavailable'
  }
  const cause = compactEnd?.error && xingchiFailure(compactEnd.error)
  if (cause === 'blocked') {
    await recordStop(home, {session: id, category: 'rejected'}, Date.now(), true)
    outcome = 'blocked'
  }
  if (owned) await claim(receipt, {...job, state: outcome})
  if (!await active()) return outcome
  if (options()?.xingchiFallback === true && (cause === 'turn' || outcome === 'compact-unavailable')) {
    const fallback = cause === 'turn' ? {...request, compact: true, turn: compactEnd.turn, usage: undefined,
      ended: compactEnd.ended, startedAt: compactEnd.ended, nativeError: digest(JSON.stringify(compactEnd.error))} : request
    return deliver(home, {...fallback, active: () => request.active() && options()?.xingchiFallback === true &&
      options()?.xingchiStrategy !== 'handoff'})
  }
  if (outcome === 'app-server-profile') outcome = 'compact-settings'
  if (outcome.startsWith('compact-')) await notify(home, id, outcome, {surface, event: ended})
  return outcome
}
