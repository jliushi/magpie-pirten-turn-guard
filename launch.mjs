import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile, unlink } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { isDeepStrictEqual, promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isStopped } from './stop.mjs'
import { branchPrompt, findRollout, handoffFolder, isModelRoute, promptFor, readHandoff, turnKey } from './handoff.mjs'
import { findDesktopCodex, handoffStarted, openDesktopThread, successorFor, threadId } from './successor.mjs'

const helper = fileURLToPath(new URL('./same_tab.py', import.meta.url))
const python = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')

const runGit = promisify(execFile)

async function currentBranch(cwd) {
  try {
    const { stdout } = await runGit('git', ['--no-optional-locks', '-C', cwd, 'branch', '--show-current'],
      { windowsHide: true, timeout: 2000, maxBuffer: 4096, encoding: 'utf8' })
    return stdout.trim() || undefined
  } catch {
    // Git may be unavailable, or the original working directory may not be a repository.
    return undefined
  }
}

// Exists from the lock's creation until the first key or the desktop link.
// Whoever sends must remove it first.
const unsentMarker = saved => path.join(path.dirname(saved), 'launch.unsent')

// A restarted host leaves its lock behind. It may be taken over only while the
// marker proves nothing was sent and the owning process is gone.
async function abandoned(lock, unsent) {
  if (!existsSync(unsent)) return false
  const owner = Number(await readFile(lock, 'utf8'))
  if (!Number.isSafeInteger(owner) || owner <= 0) return false
  try {
    process.kill(owner, 0)
  } catch (error) {
    return error.code === 'ESRCH'
  }
  return false
}

function helperArgs(turn, brief, file, askBranch) {
  const args = ['-3', '-I', '-B', helper, file, turn.model, promptFor(brief.source, file)]
  if (askBranch === true) args.push(branchPrompt)
  return args
}

export function findCodex(search = process.env.PATH || '') {
  const dirs = search.split(path.delimiter).map(dir => dir.replaceAll('"', '')).filter(dir => path.isAbsolute(dir))
  const native = dirs.map(dir => path.join(dir, 'codex.exe')).find(existsSync)
  if (native) return [native]
  // A desktop app often has the npm directory on PATH, without the CLI's private bin.
  const node = dirs.map(dir => path.join(dir, 'node.exe')).find(existsSync)
  const script = dirs.map(dir => path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')).find(existsSync)
  if (node && script) return [node, script]
}

function switchTab(turn, brief, saved, askBranch, provider, resume = '', focusPid, successor, control = {}) {
  if (!existsSync(python)) return Promise.resolve(26)
  const args = helperArgs(turn, brief, saved, askBranch)
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, shell: false,
      env: { ...process.env, PIRTEN_GUARD_PROVIDER: provider || '', PIRTEN_GUARD_RESUME: resume,
        PIRTEN_GUARD_SHARED: control.surface === 'shared' ? '1' : '',
        PIRTEN_GUARD_PID: String(focusPid || ''), PIRTEN_GUARD_UNSENT: unsentMarker(saved),
        PIRTEN_GUARD_STOP: control.stopFile || '', PIRTEN_GUARD_RESUMED: String(control.resumeAfterStop || 0),
        PIRTEN_GUARD_CANCEL: control.cancelFile || '', PIRTEN_GUARD_SUCCESSOR: successor || '' } })
    let diagnostic = ''
    child.stderr.on('data', chunk => {
      if (diagnostic.length < 64) diagnostic += chunk.subarray(0, 64).toString('ascii')
    })
    child.once('error', reject)
    child.once('close', code => {
      // Cursor column, rows above and below. Explains a rejected screen.
      const shape = /^pirten-frame=-?\d+,\d+,\d+(?: (?:footer|history|hidden|caret)\b)?/.exec(diagnostic)
      if (shape) console.warn('[pirten-handoff]', brief.source.slice(0, 8), shape[0])
      const check = /^pirten-check=(?:paste|echo|enter)-\d{2}(?=\r?\n|$)/.exec(diagnostic)
      if (check) console.warn('[pirten-handoff]', brief.source.slice(0, 8), check[0].trim())
      resolve(helperResult(code, diagnostic))
    })
  })
}

// Only the low byte of the process exit status reaches us on Bun for
// Windows. Parse only the fixed diagnostic fields, never print raw stderr.
const ioStages = ['open-output', 'geometry', 'read', 'open-input', 'write', 'file', 'cursor']
export function helperResult(code, diagnostic) {
  // Only an idle source frame can start a pre-key focus wait. Older helpers
  // also emitted a PID after /new, when launch.unsent was already consumed.
  if (code === 25 || code === 28) {
    const focus = /^pirten-frame=-?\d+,\d+,\d+ (?:footer|history|hidden|caret) ([1-9]\d{0,9})$/.exec(diagnostic.trim())
    if (focus && Number(focus[1]) <= 0xffffffff) return {code, pid: Number(focus[1])}
  }
  const preflight = code >= 41 && code <= 47
  const stage = ioStages[code - (preflight ? 41 : 31)]
  if (!stage) return code
  const number = /^pirten-win32=(\d{1,10})$/.exec(diagnostic.trim())
  return (preflight ? 'terminal-io-before-' : 'terminal-io-') + stage + (number ? '-' + number[1] : '')
}

// Only fixed labels leave the helper. Never log terminal rows or drafts.
const switchFailures = new Map([
  [9, 'resume-unconfirmed'],
  [10, 'terminal-unavailable'],
  [13, 'new-command-not-recognized'],
  [14, 'new-command-changed'],
  [15, 'new-thread-not-found'],
  [16, 'new-composer-not-ready'],
  [17, 'handoff-text-unconfirmed'],
  [18, 'new-thread-active-or-closed'],
  [19, 'new-writer-not-exclusive'],
  [20, 'layout-unrecognized'],
  [21, 'model-mismatch'],
  [22, 'composer-not-empty'],
  [23, 'limit-not-visible'],
  [24, 'session-changed'],
  [25, 'composer-not-focused'],
  [26, 'python-missing'],
  [27, 'terminal-io-error'],
  [28, 'same-tab-not-ready'],
  [29, 'terminal-attach-retry']
])

export async function launchHandoff(turn, brief, file, options = {}, same = switchTab) {
  const askBranch = options.askBranch === true
  const result = await same(turn, brief, file, askBranch, options.provider, '', options.focusPid, options.successor, options)
  const code = result?.code ?? result
  if ((code === 25 || code === 28) && result?.pid) {
    if (options.focusPid && options.focusPid !== result.pid) return 'session-changed'
    options.focusPid = result.pid
    return 'waiting-for-focus'
  }
  // A successful /resume here is provisional until the queued input appears.
  if (code === 0) return options.successor ? 'resumed' : 'same-tab'
  if (code === 11) return 'busy'
  if (switchFailures.has(code)) return switchFailures.get(code)
  if (typeof code === 'string' && code.startsWith('terminal-io-')) return code
  if (code === 12) throw new Error('same-tab-incomplete')
  return Number.isInteger(code) ? 'helper-exit-' + code : 'helper-stopped'
}

// Retry only failures that occurred BEFORE the first key. Keep the same
// exclusive launch.lock across retries. No second attempt after a key.
const retryable = new Set(['layout-unrecognized', 'composer-not-empty',
  'composer-not-focused', 'limit-not-visible', 'model-mismatch', 'terminal-attach-retry',
  'same-tab-not-ready', 'waiting-for-focus'])
const transientView = new Set(['layout-unrecognized', 'composer-not-focused', 'terminal-attach-retry'])

export async function launchPending(turn, brief, saved, options, launch = launchHandoff,
    pause = sleep, now = Date.now) {
  // Keep the same launch lock while the original composer recovers.
  const pendingUntil = now() + 5 * 60_000
  let deadline = pendingUntil
  let delay = 150
  let sawDraft = false
  let watching = Boolean(options.focusPid)
  let status
  for (;;) {
    if (options.claimed?.()) return 'duplicate'
    if (!await options.current()) return 'session-changed'
    status = await launch(turn, brief, saved, options)
    // The queue has an independent delivery path. Never wait for the user's
    // cursor when another client can open the exact same thread.
    if (options.singleAttempt) return status
    // The helper reports session-changed only before sending any keys.
    // A late command exit can change the file during its console wait.
    if (status === 'session-changed' && (watching || now() < pendingUntil) && await options.refresh?.()) continue
    if (!retryable.has(status) && !/^terminal-io-before-/.test(status)) return status
    if (status === 'composer-not-empty' && !sawDraft) {
      // A later unreadable frame does not prove the user cleared the draft.
      sawDraft = true
      deadline = pendingUntil
      delay = 2000
    }
    // A confirmed empty composer at the limit is a live wait, not a
    // generic failure. Keep checking only this writer, even after five
    // minutes. A draft permanently removes this exception for this turn.
    const waiting = status === 'waiting-for-focus' && options.focusPid && !sawDraft
    if (waiting) {
      if (!watching) await options.saveFocus?.(options.focusPid)
      watching = true
      // One redraw or attach hiccup after a long wait must not terminate it.
      deadline = Math.max(pendingUntil, now() + 60000)
    } else if (watching && !transientView.has(status) && !/^terminal-io-before-/.test(status)) {
      deadline = pendingUntil
      await options.clearFocus?.()
      watching = false
    }
    if (waiting && now() + delay + 1200 > pendingUntil) {
      await pause(30000)
      continue
    }
    // Reserve a full helper poll before sleeping, then recheck for timer
    // drift. A late retry would otherwise add another 1.2s to the wait.
    const latestStart = deadline - 1200
    if (now() + delay > latestStart) break
    await pause(delay)
    if (!waiting && now() > latestStart) break
    delay = Math.min(delay * 2, 15000)
  }
  return status
}

// A writer lock proves only that the window loaded the thread. Wait for
// its own user message without retyping the command or resending the prompt.
export async function confirmHandoff(home, thread, source, pause = sleep, current) {
  for (let poll = 0; poll < 20; poll++) {
    if (await handoffStarted(home, thread, source)) return true
    if (current && !await current()) return false
    await pause(1000)
  }
  return handoffStarted(home, thread, source)
}

// The desktop app has no console. Opening the prepared thread makes it run the
// queued handoff there, so nothing runs before the user's window shows it.
export async function launchDesktop(home, brief, thread, options, open = openDesktopThread, pause = sleep) {
  if (!await options.current()) return 'session-changed'
  if (!options.claim()) return 'duplicate'
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!await options.current()) return 'session-changed'
    await open(thread)
    if (await confirmHandoff(home, thread, brief.source, pause, options.current)) return 'desktop'
    if (!await options.current()) return 'session-changed'
  }
  return 'desktop-not-opened'
}

// Keep the original target and queue throughout a wait. A stop can withdraw
// the handoff while sleeping, even between two attempts to reach the daemon.
async function resumeElsewhere(home, brief, successor, allowed, pause, request) {
  do {
    // An unavailable daemon or an unconfirmed resume can both fall back to
    // a standalone server. Each attempt rechecks the original queued item.
    for (const shared of [true, false]) {
      if (await handoffStarted(home, successor.thread, brief.source)) return 'resumed'
      if (!await allowed()) return 'session-changed'
      try {
        await successor.activate(shared)
      } catch {
        if (shared) continue
      }
      if (await confirmHandoff(home, successor.thread, brief.source, pause, allowed)) return 'resumed'
      if (!await allowed()) return 'session-changed'
    }
  } while (request.active?.())
  return 'resume-unconfirmed'
}

export async function transfer(home, request, launch = launchPending, prepare = successorFor,
    desktop = launchDesktop, pause = sleep) {
  const file = await findRollout(home, request.id)
  if (!file) return 'missing'
  // Magpie may finish before Codex flushes task_complete. Only re-read
  // when the file grows, within the same correlation window as readHandoff.
  let info = await stat(file)
  let result = await readHandoff(home, file, request)
  while (!result && request.active?.() && Date.now() < request.ended + 10000) {
    await sleep(200)
    const latest = await stat(file)
    if (latest.size === info.size && latest.mtimeMs === info.mtimeMs) continue
    info = latest
    result = await readHandoff(home, file, request)
  }
  if (request.active && !request.active()) return 'session-changed'
  if (!result) return 'skipped'
  // An ordinary error immediately after handoff must not create a loop.
  if (result.earlyLimit) return 'early-limit'
  const { turn, brief, surface } = result
  let { version } = result
  const recovery = request.focus
  if (request.turn && request.turn !== turn.turn_id) return 'session-changed'
  if (recovery && (recovery.turn !== turn.turn_id || recovery.stoppedAt !== brief.stoppedAt)) return 'session-changed'
  if (!(await stat(brief.cwd)).isDirectory()) return 'missing-directory'
  const queued = surface !== 'cli' || request.queue !== false
  const key = queued && !recovery ? await turnKey(home, brief.source, turn.turn_id) : undefined
  const folder = handoffFolder(home, brief.source, key)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const saved = path.join(folder, 'brief.json')
  const lock = path.join(folder, 'launch.lock')
  const owner = String(process.pid)
  const pendingFile = path.join(folder, 'pending.json')
  const focusFile = path.join(home, 'pirten-handoff', brief.source + '.focus.json')
  const clearFocus = () => rm(focusFile, {force: true})
  async function saveFocus(pid) {
    if (!existsSync(unsentMarker(saved)) || await readFile(lock, 'utf8') !== owner) return
    await writeFile(focusFile, JSON.stringify({owner, pid, provider: request.provider, model: turn.model,
      turn: turn.turn_id, stoppedAt: brief.stoppedAt}), {mode: 0o600})
  }
  let released = false, keepPending = false
  async function release() {
    if (released) return
    // cleanupReadBrief may already have replaced the PID with the receipt
    // for a reader that took over while this attempt was waiting.
    if (await readFile(lock, 'utf8') !== owner) return
    if (!key && existsSync(focusFile)) await clearFocus()
    // With a saved target, retrying opens the same queue even after a link
    // or key was sent. A legacy /new attempt has no such identity.
    if (!queued && !existsSync(unsentMarker(saved))) return
    if (key && !keepPending) await rm(pendingFile, {force: true})
    await rm(unsentMarker(saved), { force: true })
    await unlink(lock)
    released = true
  }
  let reclaim = Boolean(recovery)
  if (!reclaim) {
    try {
      await writeFile(lock, owner, { flag: 'wx', mode: 0o600 })
      await writeFile(unsentMarker(saved), '', { mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      reclaim = true
    }
  }
  if (reclaim) {
    // A completed transfer keeps its receipt. A pending transfer can resume
    // after a host exit even if the old process consumed the first-key marker.
    const proof = key ? pendingFile : unsentMarker(saved)
    if (!await abandoned(lock, proof)) return 'duplicate'
    if (recovery && await readFile(lock, 'utf8') !== recovery.owner) return 'duplicate'
    // Serialize competing restarts, then recheck the owner under this claim.
    const claimFile = path.join(folder, 'reclaim.lock')
    try {
      await writeFile(claimFile, owner, {flag: 'wx', mode: 0o600})
    } catch (error) {
      if (error.code === 'EEXIST') return 'duplicate'
      throw error
    }
    try {
      if (!await abandoned(lock, proof)) return 'duplicate'
      await writeFile(lock, owner, { mode: 0o600 })
    } finally {
      await rm(claimFile, {force:true})
    }
  }
  const cancelFile = path.join(folder, 'cancel-' + process.pid + '.flag')
  const stopFile = request.stopOnRejection === false ? undefined : path.join(home, 'pirten-handoff', 'stopped.json')
  let successor, withdrawing
  function withdraw() {
    if (successor?.cancel && !withdrawing) withdrawing = successor.cancel()
    return withdrawing
  }
  function cancel() {
    try { writeFileSync(cancelFile, '', {mode: 0o600}) } catch { /* The source is also checked before Enter. */ }
    withdraw()?.catch(() => {}) // awaited before releasing the lock
  }
  try {
    await rm(cancelFile, {force: true})
    request.signal?.addEventListener('abort', cancel, {once: true})
    if (recovery) await saveFocus(recovery.pid)
    else if (!key && existsSync(focusFile)) await clearFocus()
    brief.gitBranch = await currentBranch(brief.cwd)
    async function saveBrief() {
      brief.sourceBytes = version.size
      const tmp = saved + '.' + owner + '.tmp'
      await writeFile(tmp, JSON.stringify(brief, null, 2), {mode: 0o600})
      await rename(tmp, saved)
    }
    if (!queued || !existsSync(saved)) await saveBrief()
    async function refresh() {
      if (request.active && !request.active()) return false
      const latest = await readHandoff(home, file, request)
      if (!latest || latest.version.size <= version.size || !isDeepStrictEqual(latest.turn, turn) ||
          latest.brief.stoppedAt !== brief.stoppedAt || await readFile(lock, 'utf8') !== owner) return false
      if (latest.advanced) return false
      version = latest.version
      brief.lastCommand = latest.brief.lastCommand
      if (!queued) await saveBrief()
      const info = await stat(file)
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        (!request.active || request.active())
    }
    async function allowed() {
      if (stopFile && await isStopped(home, request.resumeAfterStop)) return false
      return !request.signal?.aborted && (!request.active || request.active())
    }
    async function current() {
      if (!await allowed() || result.advanced) return false
      const info = await stat(file)
      if (info.size > version.size) return refresh()
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        (!request.active || request.active())
    }
    function claim() {
      // Compete with claim_typing() in the helper using a single atomic unlink.
      // A surviving helper may have claimed it during the last source check.
      try {
        unlinkSync(unsentMarker(saved))
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
    }
    if (!await (queued ? allowed() : current())) {
      await release()
      return 'continued'
    }
    // Record the source turn before preparing a target. Recovery reuses
    // the same turn folder, even after a delayed desktop open.
    if (queued) {
      if (key && !existsSync(pendingFile)) {
        const {id, model, provider, startedAt, ended, limit, background} = request
        const tmp = pendingFile + '.' + owner + '.tmp'
        await writeFile(tmp, JSON.stringify({id, model, provider, startedAt, ended, limit, background,
          turn: turn.turn_id}), {mode: 0o600})
        await rename(tmp, pendingFile)
      }
      try {
        const codex = findCodex() || await findDesktopCodex()
        successor = await prepare(home, {turn, brief, surface, key, current: allowed, prompt: promptFor(brief.source, saved)}, codex)
      } catch (error) {
        console.warn('[pirten-handoff]', brief.source.slice(0, 8),
          /^[a-z-]+$/.test(error.message) ? error.message : 'app-server-failed')
        const stopped = error.message === 'session-changed' || error.message === 'app-server-profile'
        keepPending = !stopped && await allowed()
        await release()
        return stopped ? error.message : 'app-server-failed'
      }
    }
    if (successor?.started) return 'already-continued'
    const controls = {current, claim, surface, stopFile, cancelFile, resumeAfterStop: request.resumeAfterStop}
    let status
    try {
      if (!await current() || request.retry || successor?.confirming || (key && reclaim)) status = 'session-changed'
      else if (surface === 'desktop') status = await desktop(home, brief, successor.thread, controls)
      else status = await launch(turn, brief, saved, {...controls, provider: request.provider,
        singleAttempt: Boolean(successor), askBranch: !successor && request.askBranch === true, successor: successor?.thread,
        refresh, claimed: () => !existsSync(unsentMarker(saved)), focusPid: recovery?.pid, saveFocus, clearFocus})
    } catch (error) {
      if (!successor?.activate) throw error
      status = 'resume-unconfirmed'
    }
    if (!key && existsSync(focusFile)) await clearFocus()
    if (successor && (status === 'resumed' || status === 'resume-unconfirmed')) {
      if (await confirmHandoff(home, successor.thread, brief.source, pause, allowed)) return 'resumed'
      status = 'resume-unconfirmed'
    }
    const helperFailure = typeof status === 'string' && /^(?:terminal-io-|helper-)/.test(status)
    if (status === 'busy' || status === 'waiting-for-focus' || status === 'desktop-not-opened' ||
        helperFailure || [...switchFailures.values()].includes(status)) {
      if (successor?.activate && await allowed()) {
        status = await resumeElsewhere(home, brief, successor, allowed, pause, request)
        if (status === 'resumed') return status
        keepPending = status === 'resume-unconfirmed'
      }
      if (!successor?.activate || !await allowed()) {
        await withdraw()
        keepPending = false
      }
      await release()
    }
    return status ?? 'launched'
  } catch (error) {
    try { await withdraw() } finally { await release() }
    throw error
  } finally {
    request.signal?.removeEventListener('abort', cancel)
    try { await withdrawing } finally {
      await rm(cancelFile, {force: true})
      if (key && !released && !keepPending) await rm(pendingFile, {force: true})
    }
  }
}

// A host can exit after a link was sent, outside the short usage-log rescan
// window. Only persisted, in-flight transfers are eligible for recovery.
export async function recoverPending(home, providers, resumedAt = 0) {
  const root = path.join(home, 'pirten-handoff')
  if (!existsSync(root)) return []
  const requests = []
  for (const name of await readdir(root)) {
    const match = /^([a-f0-9-]{36})\.([a-f0-9]{24})$/.exec(name)
    if (!match || !threadId.test(match[1])) continue
    const folder = path.join(root, name)
    const file = path.join(folder, 'pending.json')
    if (!existsSync(file)) continue
    try {
      const {id, provider, startedAt, ended, model, turn, limit, background} = JSON.parse(await readFile(file, 'utf8'))
      if (id !== match[1] || !providers.has(provider) || !isModelRoute(model) || typeof turn !== 'string' ||
          !Number.isFinite(startedAt) || !Number.isFinite(ended) || startedAt > ended || ended <= resumedAt ||
          await turnKey(home, id, turn) !== match[2]) continue
      requests.push({id, provider, startedAt, ended, model, turn, limit, background, retry: 1})
    } catch {
      // An incomplete record cannot identify a specific turn.
    }
  }
  return requests
}

// Recover only an interrupted focus wait with its original
// unsent marker. transfer re-reads the exact turn and the helper pins the
// Codex writer. A leftover brief by itself is never scheduled.
export async function recoverFocus(home, providers) {
  const root = path.join(home, 'pirten-handoff')
  const requests = []
  if (!existsSync(root)) return requests
  for (const name of await readdir(root)) {
    const id = /^([a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12})\.focus\.json$/.exec(name)?.[1]
    if (!id) continue
    try {
      const focus = JSON.parse(await readFile(path.join(root, name), 'utf8'))
      const ended = Date.parse(focus.stoppedAt)
      const {provider, model, pid, turn, owner} = focus
      if (!providers.has(provider) || !isModelRoute(model) || !Number.isFinite(ended) ||
          !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff || !turn ||
          !existsSync(path.join(home, 'thread-writer-locks', id + '.lock'))) continue
      const lock = path.join(root, id, 'launch.lock')
      if (await readFile(lock, 'utf8') !== owner ||
          !await abandoned(lock, path.join(root, id, 'launch.unsent'))) continue
      requests.push({id, provider, model, ended, focus})
    } catch {
      // An incomplete marker or vanished source cannot authorize input.
    }
  }
  return requests
}

// Magpie may restart its plugin host while the CLI still owns both writers.
// Resume only the post-/new wait, never replay a 400 or open a second tab.
export async function recoverWaiting(home, providers, resume = switchTab, now = Date.now()) {
  const root = path.join(home, 'pirten-handoff')
  const results = []
  if (!existsSync(root)) return results
  for (const name of await readdir(root)) {
    const id = /^([a-f0-9-]{36})\.waiting\.json$/.exec(name)?.[1]
    if (!id) continue
    try {
      const marker = path.join(root, name)
      const raw = await readFile(marker, 'utf8')
      const pending = JSON.parse(raw)
      const age = now - pending.created
      if (!(age >= 0 && age <= 180000) || !providers.has(pending.provider) ||
          !isModelRoute(pending.model) || !Number.isSafeInteger(pending.pid) || pending.pid <= 0 ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(pending.target) ||
          pending.target === id) continue
      const folder = path.join(root, id)
      const saved = path.join(folder, 'brief.json')
      const owner = await readFile(path.join(folder, 'launch.lock'), 'utf8')
      if (!/^\d+$/.test(owner) || owner !== pending.owner) continue
      const brief = JSON.parse(await readFile(saved, 'utf8'))
      const source = await findRollout(home, id)
      if (!source || brief.source !== id) continue
      const original = await readHandoff(home, source, { id, model: pending.model, ended: Date.parse(brief.stoppedAt) })
      if (!original || original.version.size !== brief.sourceBytes || original.brief.cwd !== brief.cwd ||
          original.brief.stoppedAt !== brief.stoppedAt) continue
      const code = await resume(original.turn, brief, saved, pending.askBranch === true, pending.provider, raw)
      results.push([id.slice(0, 8), code === 0 ? 'same-tab-recovered' : switchFailures.get(code) || 'recovery-stopped'])
    } catch (error) {
      if (error.code !== 'ENOENT') results.push([id.slice(0, 8), 'recovery-stopped'])
    }
  }
  return results
}
